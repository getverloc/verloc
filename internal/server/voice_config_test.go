package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDefaultProviderAuth(t *testing.T) {
	cases := []struct {
		format, header, wantHeader, wantFormat string
	}{
		{"", "", "Authorization", "Bearer %s"},
		{"openai", "", "Authorization", "Bearer %s"},
		{"fish", "", "Authorization", "Bearer %s"},
		{"elevenlabs", "", "xi-api-key", "%s"},
		{"elevenlabs", "xi-api-key", "xi-api-key", "%s"},
		{"elevenlabs", "xi-api-key", "xi-api-key", "Token %s"}, // explicit format wins
		{"fish", "X-Custom", "X-Custom", "Bearer %s"},
	}
	for _, c := range cases {
		h, f := defaultProviderAuth(c.format, c.header, func() string {
			if c.wantFormat == "Token %s" {
				return "Token %s"
			}
			return ""
		}())
		if h != c.wantHeader || f != c.wantFormat {
			t.Errorf("defaultProviderAuth(%q,%q)=%q,%q want %q,%q", c.format, c.header, h, f, c.wantHeader, c.wantFormat)
		}
	}
}

func TestEmptyOperationsDoNotAuthorizeVoice(t *testing.T) {
	cfg := &Config{ModelMeta: map[string]*ModelMeta{"m": {Name: "m"}}}
	for _, op := range []string{"chat", "embeddings", "images"} {
		if !modelSupportsOperation(cfg, "m", op) {
			t.Errorf("empty operations must allow legacy op %q", op)
		}
	}
	for _, op := range []string{"speech", "transcription"} {
		if modelSupportsOperation(cfg, "m", op) {
			t.Errorf("empty operations must NOT allow voice op %q", op)
		}
	}
	cfg.ModelMeta["m"].Operations = []string{"speech"}
	if !modelSupportsOperation(cfg, "m", "speech") || modelSupportsOperation(cfg, "m", "chat") {
		t.Error("explicit speech opt-in must restrict operations")
	}
	if info := metaToModelInfo("m", cfg.ModelMeta["m"], "fish:s3-pro"); info.Type != "speech" {
		t.Errorf("metaToModelInfo speech Type=%q want speech", info.Type)
	}
	cfg.ModelMeta["m"].Operations = []string{"transcription"}
	if info := metaToModelInfo("m", cfg.ModelMeta["m"], "fish:transcribe-2-pro"); info.Type != "transcription" {
		t.Errorf("metaToModelInfo transcription Type=%q want transcription", info.Type)
	}
}

func TestVoiceFormatRejectedOnChatEndpoint(t *testing.T) {
	if _, _, _, err := inferenceTarget("https://api.fish.audio", "fish", "s3-pro", "/chat/completions"); err == nil {
		t.Fatal("fish provider must be rejected on chat endpoint")
	}
	if _, _, _, err := inferenceTarget("https://api.fish.audio", "fish", "s3-pro", "/audio/speech"); err != nil {
		t.Fatalf("fish provider on audio endpoint: %v", err)
	}
	if _, _, _, err := inferenceTarget("https://api.openai.test/v1", "openai", "m", "/audio/speech"); err != nil {
		t.Fatalf("openai multi-endpoint provider on audio endpoint: %v", err)
	}
	if _, _, _, err := inferenceTarget("https://api.systemone.test/v1", "systemone", "m", "/audio/speech"); err == nil {
		t.Fatal("systemone-only provider must be rejected on audio endpoint")
	}
}

func TestExtractStructuredErrorMessageVoiceShapes(t *testing.T) {
	cases := map[string]string{
		`{"detail":{"message":"voice not found"}}`:              "voice not found",
		`{"detail":[{"loc":["body","text"],"msg":"required"}]}`: "required",
		`{"detail":"plain detail"}`:                             "plain detail",
		`{"status":401,"message":"bad key","reason":null}`:      "bad key",
	}
	for body, want := range cases {
		if got := extractStructuredErrorMessage([]byte(body)); got != want {
			t.Errorf("extractStructuredErrorMessage(%s)=%q want %q", body, got, want)
		}
	}
}

func TestVoiceProviderAuthDefaultsResolved(t *testing.T) {
	cfg := &Config{
		Listen: ":0", DefaultProvider: "el",
		ModelMap:  map[string]string{"el/voice": "el:id"},
		Providers: map[string]*ProviderConfig{"el": {BaseURL: "https://api.elevenlabs.io", APIFormat: "elevenlabs", Keys: []KeyEntry{{Key: "sk-el-11111111"}}}},
	}
	cfg.applyDefaults()
	backends, err := cfg.resolveBackends()
	if err != nil {
		t.Fatal(err)
	}
	b := backends["el"]
	if b.authHeader != "xi-api-key" || b.authFormat != "%s" {
		t.Fatalf("elevenlabs auth = %q %q, want xi-api-key %%s", b.authHeader, b.authFormat)
	}
}

func TestAdminDiscoverVoiceProviders(t *testing.T) {
	srv, _ := testAdminServer(t)

	// ElevenLabs: root base_url -> GET /v1/models with xi-api-key, decodes model_id before name.
	var elPath, elKey string
	elUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		elPath, elKey = r.URL.Path, r.Header.Get("xi-api-key")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `[{"model_id":"eleven_multilingual_v2","name":"Eleven Multilingual v2"},{"model_id":"scribe_v1","name":"Scribe v1"}]`)
	}))
	defer elUp.Close()

	body, _ := json.Marshal(map[string]any{
		"base_url": elUp.URL, "api_format": "elevenlabs", "api_key": "el-key", "allow_private_upstreams": true,
	})
	req := httptest.NewRequest(http.MethodPost, "/dash/api/admin/discover", bytes.NewReader(body))
	authorizeAdminTest(t, srv, req)
	rec := httptest.NewRecorder()
	srv.handleAdminDiscover(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("elevenlabs discover: %d %s", rec.Code, rec.Body.String())
	}
	if elPath != "/v1/models" || elKey != "el-key" {
		t.Fatalf("elevenlabs request path=%q key=%q, want /v1/models el-key", elPath, elKey)
	}
	var elOut struct {
		Models []discoveredModel `json:"models"`
		Count  int               `json:"count"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &elOut); err != nil {
		t.Fatal(err)
	}
	if elOut.Count != 2 || elOut.Models[0].ID != "eleven_multilingual_v2" || elOut.Models[1].ID != "scribe_v1" {
		t.Fatalf("elevenlabs models = %+v, want [eleven_multilingual_v2, scribe_v1]", elOut.Models)
	}

	// Fish: root base_url -> GET /v1/models with Bearer auth.
	var fishPath, fishAuth string
	fishUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fishPath, fishAuth = r.URL.Path, r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"id":"s1"}]}`)
	}))
	defer fishUp.Close()

	body, _ = json.Marshal(map[string]any{
		"base_url": fishUp.URL, "api_format": "fish", "api_key": "fish-key", "allow_private_upstreams": true,
	})
	req = httptest.NewRequest(http.MethodPost, "/dash/api/admin/discover", bytes.NewReader(body))
	authorizeAdminTest(t, srv, req)
	rec = httptest.NewRecorder()
	srv.handleAdminDiscover(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("fish discover: %d %s", rec.Code, rec.Body.String())
	}
	if fishPath != "/v1/models" || fishAuth != "Bearer fish-key" {
		t.Fatalf("fish request path=%q auth=%q", fishPath, fishAuth)
	}
}

func TestAdminTestVoiceOperationsAndSpendGate(t *testing.T) {
	srv, _ := testAdminServer(t)

	var gotWav []byte
	var gotPath, gotModelHeader, gotELKey string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotModelHeader = r.Header.Get("model")
		gotELKey = r.Header.Get("xi-api-key")
		switch r.URL.Path {
		case "/v1/tts":
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write([]byte("FISH_MP3"))
		case "/v1/text-to-speech/Voice_1/stream":
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write([]byte("EL_MP3"))
		case "/v1/asr":
			_, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil {
				w.WriteHeader(400)
				return
			}
			mr := multipart.NewReader(r.Body, params["boundary"])
			for {
				p, err := mr.NextRawPart()
				if err != nil {
					break
				}
				if p.FormName() == "audio" {
					gotWav, _ = io.ReadAll(p)
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"","duration":0.25}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()

	call := func(payload map[string]any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/dash/api/admin/test", bytes.NewReader(b))
		authorizeAdminTest(t, srv, req)
		rec := httptest.NewRecorder()
		srv.handleAdminTest(rec, req)
		return rec
	}

	// 1. Spend gate rejects without confirm_audio_spend.
	for _, op := range []string{"speech", "transcription"} {
		rec := call(map[string]any{
			"base_url": up.URL, "api_format": "fish", "api_key": "k", "allow_private_upstreams": true,
			"upstream": "s1", "operation": op,
		})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s without confirm_audio_spend: status=%d, want 400", op, rec.Code)
		}
	}

	// 2. Fish speech test succeeds.
	rec := call(map[string]any{
		"base_url": up.URL, "api_format": "fish", "api_key": "k", "allow_private_upstreams": true,
		"upstream": "s1", "operation": "speech", "confirm_audio_spend": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("fish speech test: %d %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["ok"] != true || out["audio_bytes"] != float64(len("FISH_MP3")) || gotPath != "/v1/tts" || gotModelHeader != "s1" {
		t.Fatalf("fish speech test result=%v path=%q model=%q", out, gotPath, gotModelHeader)
	}

	// 3. ElevenLabs speech requires voice; succeeds with voice.
	rec = call(map[string]any{
		"base_url": up.URL, "api_format": "elevenlabs", "api_key": "el-k", "allow_private_upstreams": true,
		"upstream": "eleven_v2", "operation": "speech", "confirm_audio_spend": true,
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("elevenlabs speech without voice: status=%d, want 400", rec.Code)
	}
	rec = call(map[string]any{
		"base_url": up.URL, "api_format": "elevenlabs", "api_key": "el-k", "allow_private_upstreams": true,
		"upstream": "eleven_v2", "operation": "speech", "voice": "Voice_1", "confirm_audio_spend": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("elevenlabs speech with voice: %d %s", rec.Code, rec.Body.String())
	}
	out = map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["ok"] != true || out["audio_bytes"] != float64(len("EL_MP3")) || gotELKey != "el-k" {
		t.Fatalf("elevenlabs speech result=%v key=%q", out, gotELKey)
	}

	// 4. Fish transcription test sends valid 44-byte PCM WAV and decodes duration.
	rec = call(map[string]any{
		"base_url": up.URL, "api_format": "fish", "api_key": "k", "allow_private_upstreams": true,
		"upstream": "asr-1", "operation": "transcription", "confirm_audio_spend": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("fish transcription test: %d %s", rec.Code, rec.Body.String())
	}
	out = map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["ok"] != true || out["audio_seconds"] != 0.25 {
		t.Fatalf("fish transcription result=%v", out)
	}
	if len(gotWav) != 4044 || string(gotWav[0:4]) != "RIFF" || binary.LittleEndian.Uint16(gotWav[20:22]) != 1 || binary.LittleEndian.Uint32(gotWav[24:28]) != 8000 {
		t.Fatalf("upstream did not receive valid silent WAV: len=%d", len(gotWav))
	}
}
