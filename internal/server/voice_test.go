package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func voiceGateway(t *testing.T, apiFormat string, handler http.HandlerFunc, configure func(*Config)) *Server {
	t.Helper()
	upstream := httptest.NewServer(handler)
	t.Cleanup(upstream.Close)
	cfg := runtimeConfig(upstream.URL)
	cfg.Providers["primary"].APIFormat = apiFormat
	cfg.ModelMap = map[string]string{"voice/test": "primary:up-model"}
	cfg.ModelMeta = map[string]*ModelMeta{"voice/test": {Operations: []string{"speech", "transcription"}}}
	if configure != nil {
		configure(cfg)
	}
	return runtimeTestServer(t, cfg)
}

func voiceCall(s *Server, path, body string, contentType func() string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", contentType())
	if strings.HasSuffix(path, "/speech") {
		s.handleAudioSpeech(w, req)
	} else {
		s.handleAudioTranscriptions(w, req)
	}
	return w
}

func jsonType() string { return "application/json" }

func TestFishSpeechEndToEnd(t *testing.T) {
	var gotPath, gotModel, gotAuth, gotBody string
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotModel, gotAuth = r.URL.Path, r.Header.Get("model"), r.Header.Get("Authorization")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("X-Request-ID", "up-req-123")
		w.Write([]byte("AUDIOBYTES"))
	}, func(cfg *Config) {
		cfg.ModelMeta["voice/test"].PricingPerMillionChars = ptr(10)
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"hello","voice":"v1"}`, jsonType)
	if w.Code != 200 || w.Body.String() != "AUDIOBYTES" {
		t.Fatalf("status=%d body=%q", w.Code, w.Body.String())
	}
	if gotPath != "/v1/tts" || gotModel != "up-model" || gotAuth != "Bearer secret-credential-1" {
		t.Fatalf("upstream path=%q model=%q auth=%q", gotPath, gotModel, gotAuth)
	}
	var b map[string]any
	json.Unmarshal([]byte(gotBody), &b)
	if b["text"] != "hello" || b["reference_id"] != "v1" {
		t.Fatalf("upstream body=%v", b)
	}
	rec := runtimeRecord(t, s)
	if !rec.OK || rec.Endpoint != "audio/speech" || rec.Characters != 5 || rec.AudioBytes != int64(len("AUDIOBYTES")) || !rec.CostKnown || math.Abs(rec.Cost-5*10.0/1e6) > 1e-12 {
		t.Fatalf("record wrong: %+v", rec)
	}
	if rec.UsageKnown {
		t.Fatalf("audio speech must keep UsageKnown=false (not token-billed): %+v", rec)
	}
	if rec.UsageSource != "client" {
		t.Fatalf("speech UsageSource = %q, want client", rec.UsageSource)
	}
	if rec.UpstreamRequestID != "up-req-123" {
		t.Fatalf("UpstreamRequestID = %q, want up-req-123", rec.UpstreamRequestID)
	}
}

func TestElevenSpeechAuthAndPath(t *testing.T) {
	var gotPath, gotAuth, gotFormat string
	s := voiceGateway(t, "elevenlabs", func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotFormat = r.URL.Path, r.Header.Get("xi-api-key"), r.URL.Query().Get("output_format")
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Write([]byte("MP3"))
	}, nil)
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"héllo","voice":"Voice_1"}`, jsonType)
	if w.Code != 200 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if gotPath != "/v1/text-to-speech/Voice_1/stream" || gotAuth != "secret-credential-1" || gotFormat != "mp3_44100_128" {
		t.Fatalf("path=%q auth=%q format=%q", gotPath, gotAuth, gotFormat)
	}
	rec := runtimeRecord(t, s)
	if rec.Characters != 5 { // runes, not bytes
		t.Fatalf("elevenlabs characters=%d, want 5", rec.Characters)
	}
}

func TestVoiceRejectsTraversalVoiceID(t *testing.T) {
	s := voiceGateway(t, "elevenlabs", func(w http.ResponseWriter, r *http.Request) {
		t.Error("upstream must not be called")
	}, nil)
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"x","voice":"../../user"}`, jsonType)
	if w.Code != 400 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestVoiceEmpty200FailsOverAs502(t *testing.T) {
	calls := 0
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "audio/mpeg")
		// 200 with no bytes must not be committed as success.
	}, nil)
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"x"}`, jsonType)
	if w.Code != 502 {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if calls != 1 {
		t.Fatalf("empty 200 must not be retried: calls=%d", calls)
	}
}

func TestVoiceTextual200RejectedAs502(t *testing.T) {
	for _, ct := range []string{
		"application/json",
		"Application/JSON; charset=utf-8",
		"TEXT/PLAIN",
		"application/problem+json",
	} {
		t.Run(ct, func(t *testing.T) {
			s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", ct)
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, `{"error":"quota exceeded"}`)
			}, nil)
			w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"hello"}`, jsonType)
			if w.Code != http.StatusBadGateway {
				t.Fatalf("content-type %q: status=%d body=%q, want 502", ct, w.Code, w.Body.String())
			}
			rec := runtimeRecord(t, s)
			if rec.OK || rec.Characters != 0 {
				t.Fatalf("failed textual 200 must not record OK or Characters: %+v", rec)
			}
		})
	}
}

func TestVoiceMidStreamFailureDoesNotCorruptAudio(t *testing.T) {
	clientReadFirst := make(chan struct{})
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("Content-Length", "1000")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("FIRST_CHUNK"))
		_ = http.NewResponseController(w).Flush()
		select {
		case <-clientReadFirst:
		case <-r.Context().Done():
			return
		}
		// Close without writing the remaining bytes declared by Content-Length.
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
			}
		}
	}, nil)

	gw := httptest.NewServer(http.HandlerFunc(s.handleAudioSpeech))
	defer gw.Close()

	resp, err := gw.Client().Post(gw.URL+"/v1/audio/speech", "application/json", strings.NewReader(`{"model":"voice/test","input":"hello"}`))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200 (already committed)", resp.StatusCode)
	}
	first := make([]byte, len("FIRST_CHUNK"))
	if _, err := io.ReadFull(resp.Body, first); err != nil {
		t.Fatalf("read first chunk: %v", err)
	}
	if string(first) != "FIRST_CHUNK" {
		t.Fatalf("first chunk=%q, want FIRST_CHUNK", string(first))
	}
	close(clientReadFirst)

	rest, readErr := io.ReadAll(resp.Body)
	if readErr == nil {
		t.Fatalf("expected transport error on mid-stream upstream abort, got clean EOF with rest=%q", string(rest))
	}
	if len(rest) != 0 {
		t.Fatalf("trailing bytes=%q, want none (no appended error JSON)", string(rest))
	}
	rec := runtimeRecord(t, s)
	if rec.OK || rec.Status != 502 || rec.Outcome != "upstream_error" || rec.Characters != 0 {
		t.Fatalf("mid-stream failure record wrong: %+v", rec)
	}
}

type funcReader func([]byte) (int, error)

func (f funcReader) Read(p []byte) (int, error) { return f(p) }
func (f funcReader) Close() error               { return nil }

func TestStreamBinaryAudioFirstReadErrorsBeforeCommit(t *testing.T) {
	t.Run("first read returns bytes with unexpected EOF", func(t *testing.T) {
		w := httptest.NewRecorder()
		tw := &trackingResponseWriter{ResponseWriter: w}
		rc := http.NewResponseController(tw.ResponseWriter)
		resp := &http.Response{
			StatusCode:    http.StatusOK,
			Header:        http.Header{"Content-Type": []string{"audio/mpeg"}},
			ContentLength: -1,
			Body: funcReader(func(p []byte) (int, error) {
				copy(p, "AUDIO")
				return 5, io.ErrUnexpectedEOF
			}),
		}
		res := streamBinaryAudio(tw, rc, resp, "req-1", 5*time.Second, nil)
		if !res.upstreamErr {
			t.Fatalf("expected upstreamErr=true, got %+v", res)
		}
		if tw.wrote {
			t.Fatalf("must not commit 200 when first read returns error: status=%d body=%q", w.Code, w.Body.String())
		}
	})

	t.Run("first read returns short EOF relative to Content-Length", func(t *testing.T) {
		w := httptest.NewRecorder()
		tw := &trackingResponseWriter{ResponseWriter: w}
		rc := http.NewResponseController(tw.ResponseWriter)
		resp := &http.Response{
			StatusCode:    http.StatusOK,
			Header:        http.Header{"Content-Type": []string{"audio/mpeg"}},
			ContentLength: 1000,
			Body: funcReader(func(p []byte) (int, error) {
				copy(p, "AUDIO")
				return 5, io.EOF
			}),
		}
		res := streamBinaryAudio(tw, rc, resp, "req-2", 5*time.Second, nil)
		if !res.upstreamErr {
			t.Fatalf("expected upstreamErr=true on short Content-Length EOF, got %+v", res)
		}
		if tw.wrote {
			t.Fatalf("must not commit 200 on truncated first-read EOF: status=%d body=%q", w.Code, w.Body.String())
		}
	})

	t.Run("first read returns exact Content-Length with EOF", func(t *testing.T) {
		w := httptest.NewRecorder()
		tw := &trackingResponseWriter{ResponseWriter: w}
		rc := http.NewResponseController(tw.ResponseWriter)
		resp := &http.Response{
			StatusCode:    http.StatusOK,
			Header:        http.Header{"Content-Type": []string{"audio/mpeg"}},
			ContentLength: 5,
			Body: funcReader(func(p []byte) (int, error) {
				copy(p, "AUDIO")
				return 5, io.EOF
			}),
		}
		res := streamBinaryAudio(tw, rc, resp, "req-3", 5*time.Second, nil)
		if res.upstreamErr || res.clientErr || res.bytes != 5 {
			t.Fatalf("exact single-read EOF failed: %+v", res)
		}
		if !tw.wrote || w.Code != http.StatusOK || w.Body.String() != "AUDIO" {
			t.Fatalf("status=%d wrote=%v body=%q", w.Code, tw.wrote, w.Body.String())
		}
	})
}

type failingAudioWriter struct {
	header     http.Header
	status     int
	writes     int
	wroteFirst chan struct{}
	once       sync.Once
}

func (f *failingAudioWriter) Header() http.Header {
	if f.header == nil {
		f.header = make(http.Header)
	}
	return f.header
}

func (f *failingAudioWriter) WriteHeader(code int) { f.status = code }
func (f *failingAudioWriter) Flush()               {}
func (f *failingAudioWriter) Write(p []byte) (int, error) {
	f.writes++
	if f.writes == 1 {
		f.once.Do(func() { close(f.wroteFirst) })
		return len(p), nil
	}
	return 0, errors.New("broken pipe")
}

func TestVoiceSpeechClientDisconnectRecordsBilledSpend(t *testing.T) {
	wroteFirst := make(chan struct{})
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("FIRST_CHUNK"))
		_ = http.NewResponseController(w).Flush()
		select {
		case <-wroteFirst:
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte("SECOND_CHUNK"))
		_ = http.NewResponseController(w).Flush()
	}, func(cfg *Config) {
		cfg.ModelMeta["voice/test"].PricingPerMillionChars = ptr(10)
	})

	fw := &failingAudioWriter{wroteFirst: wroteFirst}
	req := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{"model":"voice/test","input":"hello"}`))
	req.Header.Set("Content-Type", "application/json")
	s.handleAudioSpeech(fw, req)

	wantCost := 5 * 10.0 / 1e6
	rec := runtimeRecord(t, s)
	if rec.OK || rec.Status != 499 || rec.Outcome != "canceled" {
		t.Fatalf("status/outcome wrong: %+v", rec)
	}
	if rec.Characters != 5 || rec.AudioBytes != int64(len("FIRST_CHUNK")) || rec.UsageSource != "client" {
		t.Fatalf("usage accounting dropped on client disconnect: %+v", rec)
	}
	if !rec.CostKnown || math.Abs(rec.Cost-wantCost) > 1e-12 {
		t.Fatalf("cost accounting dropped on client disconnect: costKnown=%v cost=%v want=%v", rec.CostKnown, rec.Cost, wantCost)
	}
	stats := s.runtime().backends["primary"].pool.Stats()
	if len(stats) == 0 || stats[0].OK != 1 || math.Abs(stats[0].Cost-wantCost) > 1e-12 {
		t.Fatalf("key pool did not record billed speech spend: %+v", stats)
	}
}

type deadlineSpyWriter struct {
	header    http.Header
	status    int
	body      bytes.Buffer
	deadlines []time.Time
	flushes   int
}

func (d *deadlineSpyWriter) Header() http.Header {
	if d.header == nil {
		d.header = make(http.Header)
	}
	return d.header
}
func (d *deadlineSpyWriter) WriteHeader(code int)        { d.status = code }
func (d *deadlineSpyWriter) Write(p []byte) (int, error) { return d.body.Write(p) }
func (d *deadlineSpyWriter) Flush()                      { d.flushes++ }
func (d *deadlineSpyWriter) SetWriteDeadline(t time.Time) error {
	d.deadlines = append(d.deadlines, t)
	return nil
}

func TestWriteChunkPreservesIdleWriteDeadline(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("AUDIOBYTES"))
	}, func(cfg *Config) {
		cfg.Limits.StreamIdleTimeoutSeconds = 3
	})

	start := time.Now()
	spy := &deadlineSpyWriter{}
	req := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{"model":"voice/test","input":"hello"}`))
	req.Header.Set("Content-Type", "application/json")
	s.handleAudioSpeech(spy, req)

	if spy.status != http.StatusOK || spy.body.String() != "AUDIOBYTES" {
		t.Fatalf("status=%d body=%q", spy.status, spy.body.String())
	}
	if spy.flushes == 0 {
		t.Fatal("expected audio chunk to be flushed")
	}
	nonZero := 0
	for _, dl := range spy.deadlines {
		if dl.IsZero() {
			continue
		}
		nonZero++
		remaining := dl.Sub(start)
		if remaining < time.Second || remaining > 10*time.Second {
			t.Fatalf("write deadline %v from start (want ~3s, must not be clobbered to 1m)", remaining)
		}
	}
	if nonZero == 0 {
		t.Fatal("expected at least one non-zero write deadline")
	}
}

func TestVoiceRetriesOn429BeforeFirstByte(t *testing.T) {
	var keys []string
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		keys = append(keys, r.Header.Get("Authorization"))
		if len(keys) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Write([]byte("OK"))
	}, func(cfg *Config) {
		cfg.Providers["primary"].Keys = []KeyEntry{{ID: "a", Key: "key-a"}, {ID: "b", Key: "key-b"}}
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"x"}`, jsonType)
	if w.Code != 200 || w.Body.String() != "OK" {
		t.Fatalf("status=%d body=%q", w.Code, w.Body.String())
	}
	rec := runtimeRecord(t, s)
	if rec.Failover != 1 || len(rec.AttemptLog) != 2 {
		t.Fatalf("failover not recorded: %+v", rec)
	}
}

func TestVoiceNoRetryOn500AndFixedErrMsg(t *testing.T) {
	calls := 0
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusBadRequest)
		io.WriteString(w, `{"message":"invalid voice reference"}`)
	}, func(cfg *Config) {
		cfg.Providers["primary"].Keys = []KeyEntry{{ID: "a", Key: "key-a"}, {ID: "b", Key: "key-b"}}
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"hello"}`, jsonType)
	if w.Code != 400 || calls != 1 {
		t.Fatalf("400 must not retry: status=%d calls=%d", w.Code, calls)
	}
	if !strings.Contains(w.Body.String(), "invalid voice reference") {
		t.Fatalf("client should receive sanitized upstream 400 message, got %q", w.Body.String())
	}
	rec := runtimeRecord(t, s)
	if strings.Contains(rec.ErrMsg, "invalid voice reference") {
		t.Fatalf("upstream 4xx message leaked into rec.ErrMsg: %q", rec.ErrMsg)
	}
	if rec.Characters != 0 {
		t.Fatalf("failed speech must not record characters: got %d", rec.Characters)
	}

	calls = 0
	s500 := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusInternalServerError)
		io.WriteString(w, `{"message":"boom"}`)
	}, func(cfg *Config) {
		cfg.Providers["primary"].Keys = []KeyEntry{{ID: "a", Key: "key-a"}, {ID: "b", Key: "key-b"}}
	})
	w500 := voiceCall(s500, "/v1/audio/speech", `{"model":"voice/test","input":"x"}`, jsonType)
	if w500.Code != 500 || calls != 1 {
		t.Fatalf("5xx must not retry (may already be billed): status=%d calls=%d", w500.Code, calls)
	}
}

func TestVoiceTranscription(t *testing.T) {
	var gotModelHeader string
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		gotModelHeader = r.Header.Get("model")
		if r.URL.Path != "/v1/asr" {
			t.Errorf("path=%s", r.URL.Path)
		}
		w.Header().Set("X-Request-ID", "asr-req-456")
		io.WriteString(w, `{"text":"hi","duration":2.5,"language_code":"en"}`)
	}, func(cfg *Config) {
		cfg.ModelMeta["voice/test"].PricingPerSecond = ptr(0.01)
	})
	raw, ct := multipartAudio(t, map[string]string{"model": "voice/test"}, "a.wav", []byte("RIFF"))
	w := voiceCall(s, "/v1/audio/transcriptions", string(raw), func() string { return ct })
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"text":"hi"`) {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if gotModelHeader != "up-model" {
		t.Fatalf("fish model header=%q", gotModelHeader)
	}
	rec := runtimeRecord(t, s)
	if rec.AudioSeconds == nil || *rec.AudioSeconds != 2.5 || !rec.CostKnown || math.Abs(rec.Cost-0.025) > 1e-12 {
		t.Fatalf("record wrong: %+v", rec)
	}
	if rec.UsageKnown {
		t.Fatalf("audio transcription must keep UsageKnown=false: %+v", rec)
	}
	if rec.UpstreamRequestID != "asr-req-456" {
		t.Fatalf("UpstreamRequestID = %q, want asr-req-456", rec.UpstreamRequestID)
	}
}

func TestVoiceTranscriptionSurvivesRetryBudgetAfter200(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = http.NewResponseController(w).Flush()
		time.Sleep(1200 * time.Millisecond)
		_, _ = io.WriteString(w, `{"text":"survived","duration":1.2}`)
	}, func(cfg *Config) {
		cfg.Limits.RetryBudgetSeconds = 1
		cfg.Limits.StreamIdleTimeoutSeconds = 5
	})
	raw, ct := multipartAudio(t, map[string]string{"model": "voice/test"}, "a.wav", []byte("RIFF"))
	w := voiceCall(s, "/v1/audio/transcriptions", string(raw), func() string { return ct })
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"text":"survived"`) {
		t.Fatalf("post-200 transcription should survive past RetryBudgetSeconds: status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestVoiceTranscriptionPreflightRejectsBadFormatAndExcessParts(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		t.Error("upstream must not be called on pre-flight rejection")
	}, nil)

	// Invalid response_format must be rejected with 400 before calling upstream.
	raw, ct := multipartAudio(t, map[string]string{"model": "voice/test", "response_format": "srt"}, "a.wav", []byte("RIFF"))
	w := voiceCall(s, "/v1/audio/transcriptions", string(raw), func() string { return ct })
	if w.Code != http.StatusBadRequest {
		t.Fatalf("bad response_format status=%d body=%s, want 400", w.Code, w.Body.String())
	}

	// Multipart with >64 parts must be rejected with 400 before upstream.
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("model", "voice/test")
	for i := range 65 {
		_ = mw.WriteField(fmt.Sprintf("extra_%d", i), "v")
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="file"; filename="a.wav"`)
	h.Set("Content-Type", "audio/wav")
	p, _ := mw.CreatePart(h)
	_, _ = p.Write([]byte("RIFF"))
	_ = mw.Close()
	wParts := voiceCall(s, "/v1/audio/transcriptions", buf.String(), mw.FormDataContentType)
	if wParts.Code != http.StatusBadRequest {
		t.Fatalf(">64 multipart parts status=%d body=%s, want 400", wParts.Code, wParts.Body.String())
	}
}

func TestVoiceRequiresExplicitOperation(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) { t.Error("must not call") }, func(cfg *Config) {
		cfg.ModelMeta["voice/test"].Operations = nil // legacy: does not authorize voice
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"x"}`, jsonType)
	if w.Code != 404 {
		t.Fatalf("status=%d, want 404", w.Code)
	}
}

func TestVoiceProviderFormatMismatchRejected(t *testing.T) {
	s := voiceGateway(t, "systemone", func(w http.ResponseWriter, r *http.Request) { t.Error("must not call") }, nil)
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"x"}`, jsonType)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("non-voice provider on audio endpoint: status=%d, want 400", w.Code)
	}
}

func TestVoiceBodyCap(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) { t.Error("must not call") }, func(cfg *Config) {
		cfg.Limits.MaxAudioBodyBytes = 10
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"a long input beyond cap"}`, jsonType)
	if w.Code != 413 {
		t.Fatalf("status=%d, want 413", w.Code)
	}
}

func TestVoiceFullHandlerAuthBodyCapAndNoGzip(t *testing.T) {
	secEnv := newSecurityTestEnv(t)
	cookie, csrf := secEnv.seedSession(t)
	clientKey, _ := createSecurityTestKey(t, secEnv, cookie, csrf, clientKeyRequest{Name: "voice-client", AllowedModels: []string{"*"}})

	audioPayload := strings.Repeat("AUDIO_FRAME_", 256) // large enough that gzip middleware would compress if not skipped
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/tts" {
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = io.WriteString(w, audioPayload)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"text":"hello","duration":1.0}`)
	}, func(cfg *Config) {
		cfg.Limits.MaxAudioBodyBytes = 4096
	})
	s.security = secEnv.security
	handler := s.Handler()

	// 1. Missing client key -> 401
	unauthReq := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{"model":"voice/test","input":"hi"}`))
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthW := httptest.NewRecorder()
	handler.ServeHTTP(unauthW, unauthReq)
	if unauthW.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated speech status=%d, want 401", unauthW.Code)
	}

	// 2. Valid vlk_ key + Accept-Encoding: gzip -> 200 uncompressed audio
	speechReq := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{"model":"voice/test","input":"hi"}`))
	speechReq.Header.Set("Content-Type", "application/json")
	speechReq.Header.Set("Authorization", "Bearer "+clientKey)
	speechReq.Header.Set("Accept-Encoding", "gzip")
	speechW := httptest.NewRecorder()
	handler.ServeHTTP(speechW, speechReq)
	if speechW.Code != http.StatusOK {
		t.Fatalf("authenticated speech status=%d body=%s", speechW.Code, speechW.Body.String())
	}
	if ce := speechW.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("speech audio must skip gzip, got Content-Encoding=%q", ce)
	}
	if speechW.Body.String() != audioPayload {
		t.Fatalf("speech body mismatch: len=%d", speechW.Body.Len())
	}

	// 3. Valid vlk_ key on /v1/audio/transcriptions -> 200
	raw, ct := multipartAudio(t, map[string]string{"model": "voice/test"}, "a.wav", []byte("RIFF"))
	txReq := httptest.NewRequest(http.MethodPost, "/v1/audio/transcriptions", bytes.NewReader(raw))
	txReq.Header.Set("Content-Type", ct)
	txReq.Header.Set("Authorization", "Bearer "+clientKey)
	txW := httptest.NewRecorder()
	handler.ServeHTTP(txW, txReq)
	if txW.Code != http.StatusOK || !strings.Contains(txW.Body.String(), `"text":"hello"`) {
		t.Fatalf("authenticated transcription status=%d body=%s", txW.Code, txW.Body.String())
	}

	// 4. Exceeding MaxAudioBodyBytes through full handler -> 413
	bigBody := `{"model":"voice/test","input":"` + strings.Repeat("a", 5000) + `"}`
	bigReq := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(bigBody))
	bigReq.Header.Set("Content-Type", "application/json")
	bigReq.Header.Set("Authorization", "Bearer "+clientKey)
	bigW := httptest.NewRecorder()
	handler.ServeHTTP(bigW, bigReq)
	if bigW.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized audio body status=%d, want 413", bigW.Code)
	}
}

func TestRequestFilterAcceptsAudioEndpoints(t *testing.T) {
	for _, ep := range []string{"audio/speech", "audio/transcriptions"} {
		f, err := requestFilter(url.Values{"endpoint": []string{ep}})
		if err != nil {
			t.Fatalf("requestFilter(%q) error = %v, want nil", ep, err)
		}
		if f.Endpoint != ep {
			t.Fatalf("requestFilter(%q).Endpoint = %q", ep, f.Endpoint)
		}
	}
	if _, err := requestFilter(url.Values{"endpoint": []string{"audio/bogus"}}); err == nil {
		t.Fatal("requestFilter(audio/bogus) must fail")
	}
}

func TestVoiceUpstreamURLNormalizesTrailingV1(t *testing.T) {
	var gotPath string
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("MP3"))
	}, func(cfg *Config) {
		cfg.Providers["primary"].BaseURL = strings.TrimRight(cfg.Providers["primary"].BaseURL, "/") + "/v1"
	})
	w := voiceCall(s, "/v1/audio/speech", `{"model":"voice/test","input":"hello"}`, jsonType)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if gotPath != "/v1/tts" {
		t.Fatalf("upstream path = %q, want /v1/tts (no doubled /v1)", gotPath)
	}
}
