package server

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func ptr(v float64) *float64 { return &v }

func TestVoiceCost(t *testing.T) {
	s := (&MediaPriceSnapshot{}).withVoiceRates(ptr(15), ptr(0.0004)) // $15 / 1M chars, $0.0004 / sec
	if s.PerMillionChars != "15" || s.PerSecond != "0.0004" {
		t.Fatalf("snapshot rates = %q %q", s.PerMillionChars, s.PerSecond)
	}
	cost, known, _ := s.voiceCost("speech", 1_000_000, nil)
	if !known || math.Abs(cost-15) > 1e-9 {
		t.Fatalf("speech cost = %v known=%v, want 15", cost, known)
	}
	cost, known, _ = s.voiceCost("speech", 1000, nil)
	if !known || math.Abs(cost-0.015) > 1e-12 {
		t.Fatalf("speech cost = %v known=%v, want 0.015", cost, known)
	}
	if cost, known, _ := s.voiceCost("speech", 0, nil); !known || cost != 0 {
		t.Fatalf("empty speech with rate = %v known=%v, want 0 known", cost, known)
	}
	// Transcription: unknown duration must stay unknown, never zero.
	if _, known, _ := s.voiceCost("transcription", 0, nil); known {
		t.Fatal("transcription without duration must be unknown")
	}
	cost, known, _ = s.voiceCost("transcription", 0, ptr(10))
	if !known || math.Abs(cost-0.004) > 1e-12 {
		t.Fatalf("transcription cost = %v known=%v, want 0.004", cost, known)
	}
	// Explicit zero duration with configured rate is a real (free) zero.
	if cost, known, _ := s.voiceCost("transcription", 0, ptr(0)); !known || cost != 0 {
		t.Fatalf("zero duration with rate = %v known=%v, want 0 known", cost, known)
	}
	// Missing rate stays unknown even for zero units.
	if _, known, _ := (&MediaPriceSnapshot{}).voiceCost("speech", 10, nil); known {
		t.Fatal("missing rate must be unknown")
	}
	if _, known, src := (&MediaPriceSnapshot{}).voiceCost("speech", 0, nil); known || src != "unknown" {
		t.Fatalf("zero-char speech without rate must be unknown: known=%v src=%q", known, src)
	}
	if _, known, src := (&MediaPriceSnapshot{}).voiceCost("transcription", 0, ptr(0)); known || src != "unknown" {
		t.Fatalf("zero-duration transcription without rate must be unknown: known=%v src=%q", known, src)
	}
	// Poisoned durations are rejected.
	for _, bad := range []float64{math.NaN(), math.Inf(1), -1} {
		if _, known, _ := s.voiceCost("transcription", 0, &bad); known {
			t.Errorf("duration %v must be unknown", bad)
		}
	}
	// Finite duration * finite rate that overflows float64 must stay unknown, never +Inf.
	hugeRate := (&MediaPriceSnapshot{}).withVoiceRates(nil, ptr(10))
	if cost, known, src := hugeRate.voiceCost("transcription", 0, ptr(1e308)); known || src != "unknown" || math.IsInf(cost, 0) || math.IsNaN(cost) {
		t.Fatalf("overflowing voiceCost must be unknown: cost=%v known=%v src=%q", cost, known, src)
	}
}

func TestKeyPoolRejectsNonFiniteCost(t *testing.T) {
	pool := NewKeyPool([]KeyEntry{{ID: "k1", Key: "secret-k1"}}, time.Second)
	ks := pool.Next()
	pool.RecordSuccess(ks, 0, 0, 0, 1.25)
	pool.RecordSuccess(ks, 0, 0, 0, math.Inf(1))
	pool.RecordSuccess(ks, 0, 0, 0, math.NaN())
	pool.RecordSuccess(ks, 0, 0, 0, -5)
	stats := pool.Stats()
	if len(stats) != 1 || math.IsInf(stats[0].Cost, 0) || math.IsNaN(stats[0].Cost) || stats[0].Cost != 1.25 {
		t.Fatalf("key pool cost poisoned: %+v", stats)
	}
	if _, err := json.Marshal(stats); err != nil {
		t.Fatalf("Stats() must remain JSON-marshalable: %v", err)
	}
}

func TestControlStoreValidatesVoicePricing(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "mgmt")
	cs, err := OpenControlStore(filepath.Join(dir, "control.db"), filepath.Join(dir, "master.key"))
	if err != nil {
		t.Fatal(err)
	}
	defer cs.Close()

	baseCfg := func(perChars, perSec *float64) *Config {
		cfg := &Config{
			Listen:          ":0",
			DefaultProvider: "fish",
			Providers: map[string]*ProviderConfig{
				"fish": {
					BaseURL:   "https://api.fish.audio",
					APIFormat: "fish",
					Keys:      []KeyEntry{{Key: "k1"}},
				},
			},
			ModelMap: map[string]string{"fish/s1": "fish:s1"},
			ModelMeta: map[string]*ModelMeta{
				"fish/s1": {
					Operations:             []string{"speech", "transcription"},
					PricingPerMillionChars: perChars,
					PricingPerSecond:       perSec,
				},
			},
		}
		cfg.applyDefaults()
		return cfg
	}

	for _, tc := range []struct {
		name           string
		perChars, pSec *float64
	}{
		{"negative chars", ptr(-1), nil},
		{"huge chars", ptr(1e10), nil},
		{"negative sec", nil, ptr(-0.1)},
		{"huge sec", nil, ptr(1e10)},
		{"nan sec", nil, ptr(math.NaN())},
		{"inf chars", ptr(math.Inf(1)), nil},
	} {
		if err := cs.SaveConfig(baseCfg(tc.perChars, tc.pSec)); err == nil {
			t.Errorf("%s: expected ControlStore.SaveConfig to reject invalid voice pricing", tc.name)
		}
	}
	if err := cs.SaveConfig(baseCfg(ptr(15), ptr(0.0004))); err != nil {
		t.Fatalf("valid voice pricing rejected: %v", err)
	}
}

func TestHandlePricingExposesAudioRates(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {}, func(cfg *Config) {
		cfg.ModelMeta["voice/test"].PricingPerMillionChars = ptr(15)
		cfg.ModelMeta["voice/test"].PricingPerSecond = ptr(0.0004)
	})
	req := httptest.NewRequest(http.MethodGet, "/v1/pricing", nil)
	w := httptest.NewRecorder()
	s.handlePricing(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	var payload struct {
		Audio map[string]struct {
			PerMillionChars *float64 `json:"per_million_chars"`
			PerAudioSecond  *float64 `json:"per_audio_second"`
			Currency        string   `json:"currency"`
		} `json:"audio"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	got, ok := payload.Audio["voice/test"]
	if !ok || got.Currency != "USD" || got.PerMillionChars == nil || *got.PerMillionChars != 15 || got.PerAudioSecond == nil || *got.PerAudioSecond != 0.0004 {
		t.Fatalf("unexpected audio pricing entry: %+v", payload.Audio)
	}
}

func TestVoicePriceStringsExplicitZero(t *testing.T) {
	a, b := voicePriceStrings(ptr(0), nil)
	if a != "0" || b != "" {
		t.Fatalf("got %q %q, want explicit zero and absent", a, b)
	}
}

func TestValidateVoicePricing(t *testing.T) {
	if err := validateVoicePricing(ptr(1), ptr(2)); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []*float64{ptr(-1), ptr(math.NaN()), ptr(math.Inf(1))} {
		if err := validateVoicePricing(bad, nil); err == nil {
			t.Errorf("expected rejection for %v", *bad)
		}
	}
}

func TestSanitizeRecordPreservesAudioCost(t *testing.T) {
	r := sanitizeRecord(ReqRecord{Endpoint: "audio/speech", OK: true, Cost: 1.5, CostKnown: true, UsageKnown: false})
	if !r.CostKnown || r.Cost != 1.5 {
		t.Fatalf("audio cost wiped: known=%v cost=%v", r.CostKnown, r.Cost)
	}
	// Chat still loses unknown-usage cost, exactly as before.
	r = sanitizeRecord(ReqRecord{Endpoint: "chat", OK: true, Cost: 1.5, CostKnown: true, UsageKnown: false})
	if r.CostKnown {
		t.Fatal("chat unknown usage must clear cost knowledge")
	}
}
