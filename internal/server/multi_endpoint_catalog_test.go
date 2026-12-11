package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSingleOpenAIProviderServesAllEndpoints(t *testing.T) {
	var paths []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		switch r.URL.Path {
		case "/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"chat-1","object":"chat.completion","model":"gpt-chat","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`)
		case "/systemone":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"model":"snap","answers":{"ok":true}}`)
		case "/embeddings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1,0.2]}],"model":"embed-v1","usage":{"prompt_tokens":4,"total_tokens":4}}`)
		case "/audio/speech":
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write([]byte("OPENAI_MP3"))
		case "/audio/transcriptions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"text":"hello world","duration":1.5}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	cfg := &Config{
		Listen:          ":0",
		DefaultProvider: "subq",
		Providers: map[string]*ProviderConfig{
			"subq": {
				BaseURL:               upstream.URL,
				APIFormat:             "openai",
				Keys:                  []KeyEntry{{ID: "k1", Key: "sk-subq-12345678"}},
				AllowPrivateUpstreams: true,
			},
		},
		ModelMap: map[string]string{
			"subq/chat":  "subq:gpt-chat",
			"subq/snap":  "subq:snap",
			"subq/embed": "subq:embed-v1",
			"subq/tts":   "subq:tts-1",
			"subq/stt":   "subq:whisper-1",
		},
		ModelMeta: map[string]*ModelMeta{
			"subq/chat":  {Name: "SubQ Chat", Operations: []string{"chat"}},
			"subq/snap":  {Name: "SubQ Snap", Operations: []string{"systemone"}},
			"subq/embed": {Name: "SubQ Embed", Operations: []string{"embeddings"}},
			"subq/tts":   {Name: "SubQ TTS", Operations: []string{"speech"}},
			"subq/stt":   {Name: "SubQ STT", Operations: []string{"transcription"}},
		},
	}
	s := runtimeTestServer(t, cfg)

	// 1. Chat model -> /v1/chat/completions succeeds
	wChat := httptest.NewRecorder()
	reqChat := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"subq/chat","messages":[{"role":"user","content":"hi"}]}`))
	reqChat.Header.Set("Content-Type", "application/json")
	s.handleChat(wChat, reqChat)
	if wChat.Code != http.StatusOK {
		t.Fatalf("chat status=%d body=%s", wChat.Code, wChat.Body.String())
	}

	// 2. System One model (snap) on the SAME standard subq provider -> /v1/systemone succeeds
	wS1 := httptest.NewRecorder()
	reqS1 := httptest.NewRequest(http.MethodPost, "/v1/systemone", strings.NewReader(`{"model":"subq/snap","input":"hello"}`))
	reqS1.Header.Set("Content-Type", "application/json")
	s.handleSystemOne(wS1, reqS1)
	if wS1.Code != http.StatusOK || !strings.Contains(wS1.Body.String(), `"answers"`) {
		t.Fatalf("systemone status=%d body=%s", wS1.Code, wS1.Body.String())
	}

	// 3. Strict endpoint isolation: systemone model must be rejected on /v1/chat/completions (400)
	wMismatch1 := httptest.NewRecorder()
	reqMismatch1 := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"subq/snap","messages":[{"role":"user","content":"hi"}]}`))
	reqMismatch1.Header.Set("Content-Type", "application/json")
	s.handleChat(wMismatch1, reqMismatch1)
	if wMismatch1.Code != http.StatusBadRequest {
		t.Fatalf("systemone model on /chat/completions status=%d want 400 body=%s", wMismatch1.Code, wMismatch1.Body.String())
	}

	// 4. Strict endpoint isolation: chat model must be rejected on /v1/systemone (400)
	wMismatch2 := httptest.NewRecorder()
	reqMismatch2 := httptest.NewRequest(http.MethodPost, "/v1/systemone", strings.NewReader(`{"model":"subq/chat","input":"hi"}`))
	reqMismatch2.Header.Set("Content-Type", "application/json")
	s.handleSystemOne(wMismatch2, reqMismatch2)
	if wMismatch2.Code != http.StatusBadRequest {
		t.Fatalf("chat model on /systemone status=%d want 400 body=%s", wMismatch2.Code, wMismatch2.Body.String())
	}

	// 5. Embeddings on the same provider -> /v1/embeddings succeeds
	wEmb := httptest.NewRecorder()
	reqEmb := httptest.NewRequest(http.MethodPost, "/v1/embeddings", strings.NewReader(`{"model":"subq/embed","input":"hello"}`))
	reqEmb.Header.Set("Content-Type", "application/json")
	s.handleEmbeddings(wEmb, reqEmb)
	if wEmb.Code != http.StatusOK {
		t.Fatalf("embeddings status=%d body=%s", wEmb.Code, wEmb.Body.String())
	}

	// 6. OpenAI-compatible speech on the same provider -> /v1/audio/speech succeeds
	wTTS := voiceCall(s, "/v1/audio/speech", `{"model":"subq/tts","input":"hello","voice":"alloy"}`, jsonType)
	if wTTS.Code != http.StatusOK || wTTS.Body.String() != "OPENAI_MP3" {
		t.Fatalf("openai speech status=%d body=%q", wTTS.Code, wTTS.Body.String())
	}

	// 7. OpenAI-compatible transcription on the same provider -> /v1/audio/transcriptions succeeds
	raw, ct := multipartAudio(t, map[string]string{"model": "subq/stt"}, "clip.wav", []byte("RIFF"))
	wSTT := voiceCall(s, "/v1/audio/transcriptions", string(raw), func() string { return ct })
	if wSTT.Code != http.StatusOK || !strings.Contains(wSTT.Body.String(), `"hello world"`) {
		t.Fatalf("openai transcription status=%d body=%s", wSTT.Code, wSTT.Body.String())
	}

	wantPaths := []string{"/chat/completions", "/systemone", "/embeddings", "/audio/speech", "/audio/transcriptions"}
	if strings.Join(paths, ",") != strings.Join(wantPaths, ",") {
		t.Fatalf("upstream paths = %v, want %v", paths, wantPaths)
	}
}

func TestAdminTestSystemOneOnStandardProvider(t *testing.T) {
	var gotPath string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"model":"snap","answers":{"pong":"PONG"}}`)
	}))
	defer up.Close()

	srv, _ := testAdminServer(t)
	cfg := srv.runtime().cfg
	cfg.Providers["subq"] = &ProviderConfig{
		BaseURL:               up.URL,
		APIFormat:             "openai",
		Keys:                  []KeyEntry{{ID: "k1", Key: "sk-subq"}},
		AllowPrivateUpstreams: true,
	}

	body, _ := json.Marshal(map[string]any{
		"provider":  "subq",
		"upstream":  "snap",
		"operation": "systemone",
	})
	req := httptest.NewRequest(http.MethodPost, "/dash/api/admin/test", bytes.NewReader(body))
	authorizeAdminTest(t, srv, req)
	rec := httptest.NewRecorder()
	srv.handleAdminTest(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin test systemone status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotPath != "/systemone" {
		t.Fatalf("upstream path = %q, want /systemone", gotPath)
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out["ok"] != true || out["kind"] != "systemone" {
		t.Fatalf("unexpected test result: %+v", out)
	}
}

func TestAdminCatalogProvidersAndLogoProxy(t *testing.T) {
	prevClient := hintHTTPClient
	hintHTTPClient = func(timeout time.Duration, _ bool) *http.Client {
		return &http.Client{Timeout: timeout}
	}
	t.Cleanup(func() { hintHTTPClient = prevClient })

	var logoHits atomic.Int32
	mockMD := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{
				"openai":{"id":"openai","name":"OpenAI","api":"https://api.openai.com/v1","doc":"https://platform.openai.com","env":["OPENAI_API_KEY"],"models":{"gpt-4o":{"id":"gpt-4o"}}},
				"anthropic":{"id":"anthropic","name":"Anthropic","api":"https://api.anthropic.com/v1","env":["ANTHROPIC_API_KEY"],"models":{"claude-3.5-sonnet":{"id":"claude-3.5-sonnet"},"claude-3.7-sonnet":{"id":"claude-3.7-sonnet"}}}
			}`)
		case "/logos/openai.svg":
			logoHits.Add(1)
			w.Header().Set("Content-Type", "image/svg+xml")
			_, _ = io.WriteString(w, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>`)
		case "/logos/labs/anthropic.svg":
			logoHits.Add(1)
			w.Header().Set("Content-Type", "image/svg+xml")
			_, _ = io.WriteString(w, `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="10"/></svg>`)
		case "/logos/not-svg.svg":
			logoHits.Add(1)
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, `<html><body>not an svg</body></html>`)
		case "/logos/sparkle-fallback.svg":
			logoHits.Add(1)
			w.Header().Set("Content-Type", "image/svg+xml")
			_, _ = io.WriteString(w, `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M9.8132 15.9038L9 18.75L8.1868 15.9038Z"/></svg>`)
		default:
			logoHits.Add(1)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockMD.Close()

	prevLogoBase := modelsDevLogoBaseURL
	modelsDevLogoBaseURL = mockMD.URL + "/logos"
	t.Cleanup(func() { modelsDevLogoBaseURL = prevLogoBase })

	srv, _ := testAdminServer(t)
	srv.hints.modelsDevURL = mockMD.URL + "/api.json"
	srv.logos = newLogoCache()

	// 1. Provider catalog endpoint
	req := httptest.NewRequest(http.MethodGet, "/dash/api/admin/catalog/providers", nil)
	authorizeAdminTest(t, srv, req)
	rec := httptest.NewRecorder()
	srv.handleAdminCatalogProviders(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("catalog providers status=%d body=%s", rec.Code, rec.Body.String())
	}
	var catOut struct {
		Providers []modelsDevProvider `json:"providers"`
		Count     int                 `json:"count"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &catOut); err != nil {
		t.Fatal(err)
	}
	if catOut.Count != 2 || len(catOut.Providers) != 2 {
		t.Fatalf("catalog providers = %+v, want 2", catOut)
	}
	if catOut.Providers[0].ID != "anthropic" || catOut.Providers[0].ModelCount != 2 || catOut.Providers[1].ID != "openai" {
		t.Fatalf("unexpected providers order/content: %+v", catOut.Providers)
	}

	// 2. Valid provider SVG logo -> 200, sandbox CSP, cached on second call
	fetchLogo := func(q string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/dash/api/admin/logo?"+q, nil)
		authorizeAdminTest(t, srv, r)
		w := httptest.NewRecorder()
		srv.handleAdminLogo(w, r)
		return w
	}

	w1 := fetchLogo("kind=provider&id=openai")
	if w1.Code != http.StatusOK || !strings.Contains(w1.Body.String(), "<svg") {
		t.Fatalf("logo openai status=%d body=%q", w1.Code, w1.Body.String())
	}
	if csp := w1.Header().Get("Content-Security-Policy"); csp != "sandbox" {
		t.Fatalf("logo CSP = %q, want sandbox", csp)
	}
	hitsAfterFirst := logoHits.Load()
	w2 := fetchLogo("kind=provider&id=openai")
	if w2.Code != http.StatusOK || logoHits.Load() != hitsAfterFirst {
		t.Fatalf("logo cache miss: status=%d hits=%d->%d", w2.Code, hitsAfterFirst, logoHits.Load())
	}

	// 3. Valid lab SVG logo
	wLab := fetchLogo("kind=lab&id=anthropic")
	if wLab.Code != http.StatusOK || !strings.Contains(wLab.Body.String(), "<svg") {
		t.Fatalf("lab logo status=%d body=%q", wLab.Code, wLab.Body.String())
	}

	// 4. Invalid slug / traversal / bad kind rejected without upstream call
	hitsBeforeBad := logoHits.Load()
	for _, bad := range []string{"kind=provider&id=../etc/passwd", "kind=other&id=openai", "kind=provider&id=", "kind=lab&id=foo/bar"} {
		wBad := fetchLogo(bad)
		if wBad.Code != http.StatusNotFound {
			t.Fatalf("bad query %q status=%d want 404", bad, wBad.Code)
		}
	}
	if logoHits.Load() != hitsBeforeBad {
		t.Fatalf("bad logo query reached upstream: hits %d->%d", hitsBeforeBad, logoHits.Load())
	}

	// 5. Non-SVG payload rejected and negative-cached
	wNotSVG := fetchLogo("kind=provider&id=not-svg")
	if wNotSVG.Code != http.StatusNotFound {
		t.Fatalf("non-svg status=%d want 404", wNotSVG.Code)
	}
	hitsAfterNotSVG := logoHits.Load()
	wNotSVG2 := fetchLogo("kind=provider&id=not-svg")
	if wNotSVG2.Code != http.StatusNotFound || logoHits.Load() != hitsAfterNotSVG {
		t.Fatalf("non-svg negative cache miss: status=%d hits=%d->%d", wNotSVG2.Code, hitsAfterNotSVG, logoHits.Load())
	}

	// 6. Generic models.dev 3-star sparkle fallback SVG rejected as 404 and negative-cached
	wSparkle := fetchLogo("kind=provider&id=sparkle-fallback")
	if wSparkle.Code != http.StatusNotFound {
		t.Fatalf("sparkle fallback status=%d want 404", wSparkle.Code)
	}
	hitsAfterSparkle := logoHits.Load()
	wSparkle2 := fetchLogo("kind=provider&id=sparkle-fallback")
	if wSparkle2.Code != http.StatusNotFound || logoHits.Load() != hitsAfterSparkle {
		t.Fatalf("sparkle fallback negative cache miss: status=%d hits=%d->%d", wSparkle2.Code, hitsAfterSparkle, logoHits.Load())
	}

	// 7. 404 missing logo is negative-cached
	wMiss := fetchLogo("kind=provider&id=does-not-exist")
	if wMiss.Code != http.StatusNotFound {
		t.Fatalf("missing logo status=%d want 404", wMiss.Code)
	}
	hitsAfterMiss := logoHits.Load()
	wMiss2 := fetchLogo("kind=provider&id=does-not-exist")
	if wMiss2.Code != http.StatusNotFound || logoHits.Load() != hitsAfterMiss {
		t.Fatalf("404 negative cache miss: status=%d hits=%d->%d", wMiss2.Code, hitsAfterMiss, logoHits.Load())
	}
}
