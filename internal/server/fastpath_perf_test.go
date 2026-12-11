package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"crypto/sha256"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestScanJSONStringSWARBoundaries(t *testing.T) {
	for base := range 18 {
		plain := strings.Repeat("a", base)
		raw := []byte(`"` + plain + `"`)
		end, esc, nonASCII, ok := scanJSONString(raw, 0)
		if !ok || end != len(raw) || esc || nonASCII {
			t.Fatalf("len=%d: got end=%d esc=%v nonASCII=%v ok=%v", base, end, esc, nonASCII, ok)
		}
		for _, okByte := range []byte{0x20, 0x21, 0x23, 0x5b, 0x5d, 0x7f} {
			buf := append([]byte{'"'}, plain...)
			buf = append(buf, okByte)
			buf = append(buf, "zzzzzzzz\""...)
			end, esc, nonASCII, ok = scanJSONString(buf, 0)
			if !ok || end != len(buf) || esc || nonASCII {
				t.Fatalf("len=%d byte=0x%02x: got end=%d esc=%v nonASCII=%v ok=%v", base, okByte, end, esc, nonASCII, ok)
			}
		}
		for _, nonASCIIByte := range []byte{0x80, 0xa2, 0xc3, 0xff} {
			buf := append([]byte{'"'}, plain...)
			buf = append(buf, nonASCIIByte)
			buf = append(buf, "tail\""...)
			end, esc, nonASCII, ok = scanJSONString(buf, 0)
			if !ok || end != len(buf) || esc || !nonASCII {
				t.Fatalf("len=%d nonASCII=0x%02x: got end=%d esc=%v nonASCII=%v ok=%v", base, nonASCIIByte, end, esc, nonASCII, ok)
			}
		}
		for _, ctrl := range []byte{0x00, 0x01, 0x0a, 0x1f} {
			buf := append([]byte{'"'}, plain...)
			buf = append(buf, ctrl)
			buf = append(buf, "tail\""...)
			if _, _, _, ok = scanJSONString(buf, 0); ok {
				t.Fatalf("len=%d ctrl=0x%02x: expected invalid", base, ctrl)
			}
		}
		buf := append([]byte{'"'}, plain...)
		buf = append(buf, `\n\u12aFtail"`...)
		end, esc, nonASCII, ok = scanJSONString(buf, 0)
		if !ok || end != len(buf) || !esc || nonASCII {
			t.Fatalf("len=%d escaped: got end=%d esc=%v nonASCII=%v ok=%v", base, end, esc, nonASCII, ok)
		}
	}
	for _, bad := range []string{`"unterminated`, `"bad\x"`, `"short\u12"`, `notquoted`} {
		if _, _, _, ok := scanJSONString([]byte(bad), 0); ok {
			t.Fatalf("expected invalid for %q", bad)
		}
	}
}

func TestValidateAndExtractUsageEquivalence(t *testing.T) {
	cases := []string{
		`{"id":"1","usage":{"prompt_tokens":12,"completion_tokens":34,"prompt_tokens_details":{"cached_tokens":5}}}`,
		`{"id":"1","usage":{"input_tokens":7,"output_tokens":9,"input_tokens_details":{"cached_tokens":2}}}`,
		`{"response":{"usage":{"input_tokens":10,"output_tokens":20}}}`,
		`{"usage":null}`,
		`{"usage":{}}`,
		`{"USAGE":{"prompt_tokens":3,"completion_tokens":4}}`,
		`{"\u0075sage":{"prompt_tokens":8,"completion_tokens":6}}`,
		`{"usage":{"prompt_tokens":1,"prompt_tokens":2,"completion_tokens":3}}`,
		`{"usage":{"prompt_tokens":1.5,"completion_tokens":3}}`,
		`[1,2,3]`,
		`123`,
		`{"unterminated":`,
		`{"ok":true} trailing`,
		``,
	}
	for _, tc := range cases {
		raw := []byte(tc)
		gotValid, gotIn, gotOut, gotCache, gotOK := validateAndExtractUsage(raw)
		wantValid := json.Valid(raw)
		var wantIn, wantOut, wantCache uint64
		var wantOK bool
		if wantValid {
			var p struct {
				Usage    *usageJSON `json:"usage"`
				Response struct {
					Usage *usageJSON `json:"usage"`
				} `json:"response"`
			}
			if json.Unmarshal(raw, &p) == nil {
				u := p.Usage
				if u == nil {
					u = p.Response.Usage
				}
				wantIn, wantOut, wantCache, wantOK = extractUsage(u)
			}
		}
		if gotValid != wantValid || gotOK != wantOK || gotIn != wantIn || gotOut != wantOut || gotCache != wantCache {
			t.Fatalf("input=%s: got (%v,%d,%d,%d,%v) want (%v,%d,%d,%d,%v)",
				tc, gotValid, gotIn, gotOut, gotCache, gotOK, wantValid, wantIn, wantOut, wantCache, wantOK)
		}
	}
}

func assertJSONSemanticallyEqual(t *testing.T, label string, got, want []byte) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatalf("%s: got invalid JSON %q: %v", label, got, err)
	}
	if err := json.Unmarshal(want, &w); err != nil {
		t.Fatalf("%s: want invalid JSON %q: %v", label, want, err)
	}
	if !reflect.DeepEqual(g, w) {
		t.Fatalf("%s:\ngot:  %s\nwant: %s", label, got, want)
	}
}

func TestStripReasoningContentFastMatchesMap(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"only_reasoning", `{"model":"m","messages":[{"reasoning":"r"}]}`},
		{"only_both", `{"model":"m","messages":[{"reasoning":"r","reasoning_content":"rc"}]}`},
		{"leading", `{"model":"m","messages":[{"reasoning":"r","role":"assistant","content":"hi"}]}`},
		{"leading_two", `{"model":"m","messages":[{"reasoning":"r", "reasoning_content":"rc" , "role":"assistant"}]}`},
		{"middle_consecutive", `{"model":"m","messages":[{"role":"assistant","reasoning":"r","reasoning_content":"rc","content":"ok"}]}`},
		{"trailing", `{"model":"m","messages":[{"role":"assistant","content":"ok","reasoning_content":"rc"}]}`},
		{"trailing_two", `{"model":"m","messages":[{"role":"assistant","reasoning":"r","reasoning_content":"rc"}]}`},
		{"alternating", `{"model":"m","messages":[{"reasoning":"1","a":1,"reasoning_content":"2","b":2,"reasoning":"3"}]}`},
		{"escaped_key_fallback", `{"model":"m","messages":[{"reasoning":"a","role":"assistant"},{"reasonin\u0067":"r","role":"assistant"}]}`},
		{"marker_in_user_text", `{"model":"m","messages":[{"role":"user","content":"say \"reasoning\":\"hi\""}]}`},
		{"non_object_elem", `{"model":"m","messages":[null,{"role":"assistant","reasoning":"r","content":"x"},42]}`},
		{"whitespace", "{\n  \"model\": \"m\",\n  \"max_tokens\": 9000,\n  \"messages\": [ {\t\"role\" : \"assistant\" ,\n \"reasoning\" : {\"nested\": [1,2]} ,\n \"content\" : \"ok\" } ]\n}"},
		{"empty_messages", `{"model":"m","messages":[]}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(tc.body)
			ref, ok := decodeChunkMap(raw)
			if !ok {
				t.Fatalf("bad test fixture")
			}
			stripReasoningContentMap(ref)
			wantStrip, _ := json.Marshal(ref)
			gotStrip := stripReasoningContent(raw, true)
			assertJSONSemanticallyEqual(t, "stripReasoningContent", gotStrip, wantStrip)

			// Also verify fused prepareChatBody path.
			_, scan, err := parseRequestMetadata(raw)
			if err != nil {
				t.Fatalf("parseRequestMetadata: %v", err)
			}
			gotPrep, _ := prepareChatBody(raw, scan, "up-model", false, "primary", true, 4096, nil, reasoningScope{})
			ref2, _ := decodeChunkMap(raw)
			applyBackendRemapMap(ref2, "up-model", false, "primary")
			stripReasoningContentMap(ref2)
			capMaxTokensMap(ref2, 4096)
			wantPrep, _ := json.Marshal(ref2)
			assertJSONSemanticallyEqual(t, "prepareChatBody", gotPrep, wantPrep)
		})
	}
}

func TestEnsureReasoningReplayFastMatchesMap(t *testing.T) {
	scope := reasoningScope{clientID: "client-1", provider: "primary", model: "up"}
	cache := newReasoningCache(16)

	seedRaw := []byte(`{"model":"m","messages":[{"content":"hello","role":"user"},{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":1}","name":"fn"},"id":"c\u0031"}],"content":"","role":"assistant"}]}`)
	seedMap, _ := decodeChunkMap(seedRaw)
	_, seedCtx := ensureReasoningReplayMap(seedMap, cache, scope)
	cache.put(seedCtx.key, "cached-thought")

	cases := []struct {
		name  string
		body  string
		scope reasoningScope
	}{
		{"cache_hit", string(seedRaw), scope},
		{"cache_miss_empty", `{"model":"m","messages":[{"role":"user","content":"other"},{"role":"assistant","content":null,"tool_calls":[{"id":"c2","type":"","function":{"name":"fn","arguments":"{}"}}]}]}`, scope},
		{"copy_reasoning_alias", `{"model":"m","messages":[{"role":"user","content":"q"},{"role":"assistant","reasoning":"step1","content":"ans"}]}`, scope},
		{"explicit_rc_preserved", `{"model":"m","messages":[{"role":"assistant","reasoning":"step1","reasoning_content":"","content":"ans"}]}`, scope},
		{"html_escape_fallback", `{"model":"m","messages":[{"role":"user","content":"a < b & c > d"},{"role":"assistant","reasoning":"r<1>","content":"ok"}]}`, scope},
		{"unicode_fallback", `{"model":"m","messages":[{"role":"user","content":"café \u0041"},{"role":"assistant","reasoning":"r","content":"ok"}]}`, scope},
		{"duplicate_key_fallback", `{"model":"m","messages":[{"role":"user","content":"a","content":"b"}]}`, scope},
		{"no_client_scope", string(seedRaw), reasoningScope{provider: "primary", model: "up"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(tc.body)
			refMap, ok := decodeChunkMap(raw)
			if !ok {
				t.Fatal("invalid fixture")
			}
			_, wantCtx := ensureReasoningReplayMap(refMap, cache, tc.scope)
			wantOut, _ := json.Marshal(refMap)

			gotOut, gotCtx := ensureReasoningReplay(raw, cache, tc.scope)
			if gotCtx != wantCtx {
				t.Fatalf("ctx mismatch:\ngot:  %+v\nwant: %+v", gotCtx, wantCtx)
			}
			assertJSONSemanticallyEqual(t, "ensureReasoningReplay", gotOut, wantOut)

			_, scan, err := parseRequestMetadata(raw)
			if err != nil {
				t.Fatalf("parseRequestMetadata: %v", err)
			}
			gotPrep, gotPrepCtx := prepareChatBody(raw, scan, "up", false, "primary", false, 4096, cache, tc.scope)
			refMap2, _ := decodeChunkMap(raw)
			applyBackendRemapMap(refMap2, "up", false, "primary")
			_, wantPrepCtx := ensureReasoningReplayMap(refMap2, cache, tc.scope)
			capMaxTokensMap(refMap2, 4096)
			wantPrepOut, _ := json.Marshal(refMap2)
			if gotPrepCtx != wantPrepCtx {
				t.Fatalf("prepareChatBody ctx mismatch:\ngot:  %+v\nwant: %+v", gotPrepCtx, wantPrepCtx)
			}
			assertJSONSemanticallyEqual(t, "prepareChatBody", gotPrep, wantPrepOut)
		})
	}
}

func TestProcessSSEChunkFastMatchesMap(t *testing.T) {
	cases := []struct {
		name        string
		chunk       string
		wantHandled bool
		wantChanged bool
	}{
		{"content_only", `{"id":"c","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}`, true, false},
		{"alias_insert", `{"id":"c","choices":[{"index":0,"delta":{"reasoning":"think","content":"hi"},"finish_reason":null}]}`, true, true},
		{"alias_keep_existing_rc", `{"id":"c","choices":[{"index":0,"delta":{"reasoning":"alt","reasoning_content":"orig"}}]}`, true, false},
		{"alias_replace_empty_rc", `{"id":"c","choices":[{"index":0,"delta":{"reasoning":"alt","reasoning_content":""}}]}`, true, true},
		{"alias_replace_null_rc", `{"id":"c","choices":[{"index":0,"delta":{"reasoning":"alt","reasoning_content":null}}]}`, true, true},
		{"tool_calls_fallback", `{"id":"c","choices":[{"index":0,"delta":{"content":"pre","tool_calls":[{"index":0,"id":"id1","function":{"name":"f"}}]}}]}`, false, false},
		{"dup_null_delta_fallback", `{"id":"c","choices":[{"index":0,"delta":null,"delta":{"content":"x"}}]}`, false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(tc.chunk)
			fastAcc := &sseReasoningAcc{}
			gotOut, gotChanged, gotHandled := processSSEChunkFast(raw, fastAcc, true)
			if gotHandled != tc.wantHandled || gotChanged != tc.wantChanged {
				t.Fatalf("got handled=%v changed=%v, want %v/%v", gotHandled, gotChanged, tc.wantHandled, tc.wantChanged)
			}
			if !gotHandled {
				if len(fastAcc.choices) != 0 {
					t.Fatalf("acc mutated on unhandled chunk: %+v", fastAcc.choices)
				}
				return
			}
			refAcc := &sseReasoningAcc{}
			refChunk, _ := decodeChunkMap(raw)
			refAcc.ingestMap(refChunk)
			refChanged := aliasReasoningMap(refChunk)
			if gotChanged != refChanged {
				t.Fatalf("changed=%v want %v", gotChanged, refChanged)
			}
			if gotChanged {
				wantOut, _ := json.Marshal(refChunk)
				assertJSONSemanticallyEqual(t, "alias", gotOut, wantOut)
			}
			if string(fastAcc.choices[0].buf) != string(refAcc.choices[0].buf) ||
				fastAcc.choices[0].content.String() != refAcc.choices[0].content.String() {
				t.Fatalf("acc mismatch: fast=(%q,%q) ref=(%q,%q)",
					fastAcc.choices[0].buf, fastAcc.choices[0].content.String(),
					refAcc.choices[0].buf, refAcc.choices[0].content.String())
			}
		})
	}
}

func TestAggregatorSuperBucketsMatchScan(t *testing.T) {
	bruteSum := func(ticks []tickAgg, capTicks int, cutoff int64) tickAgg {
		start := max(0, len(ticks)-capTicks)
		var out tickAgg
		for _, tk := range ticks[start:] {
			if tk.TS >= cutoff && tk.TS > 0 {
				out.add(tk)
			}
		}
		out.finalize()
		return out
	}

	now := time.Now().UnixMilli()
	for _, tc := range []struct {
		name      string
		capTicks  int
		count     int
		unordered bool
	}{
		{"partial", 200, 95, false},
		{"wrapped_mid_chunk", 130, 273, false},
		{"non_monotonic", 130, 150, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := NewAggregator(tc.capTicks, 60)
			ticks := make([]tickAgg, 0, tc.count)
			for i := range tc.count {
				ts := now - 500 - int64(tc.count-i)*1000
				if tc.unordered && i == 80 {
					ts -= 25_000
				}
				tk := tickAgg{
					TS: ts, Req: int64(i%5 + 1), Err: int64(i % 2),
					TokIn: 10, TokOut: 20, Cost: 0.01,
					LatN: 1, LatSumMs: 50,
				}
				tk.LatHist[i%len(tk.LatHist)] = 1
				a.Feed(tk, nil, nil)
				ticks = append(ticks, tk)
			}
			for _, sec := range []int{1, 15, 64, 65, 128, 300} {
				a.mu.Lock()
				cutoff := now - int64(sec)*1000
				var got tickAgg
				if a.monotonic {
					done := a.addRangeBackward(0, a.gHead, cutoff, &got)
					if !done && a.gFull {
						a.addRangeBackward(a.gHead, len(a.global), cutoff, &got)
					}
					got.finalize()
				} else {
					a.mu.Unlock()
					got = a.Sum(sec)
					a.mu.Lock()
				}
				a.mu.Unlock()

				want := bruteSum(ticks, tc.capTicks, cutoff)
				if got.Req != want.Req || got.Err != want.Err || got.TokIn != want.TokIn ||
					got.LatHist != want.LatHist || got.P95Ms != want.P95Ms || math.Abs(got.Cost-want.Cost) > 1e-9 {
					t.Fatalf("sec=%d: got=%+v want=%+v", sec, got, want)
				}
			}
			if tc.unordered && a.monotonic {
				t.Fatal("expected monotonic=false after out-of-order tick")
			}
		})
	}
}

type countingNoDeadlineWriter struct {
	httptest.ResponseRecorder
	deadlineCalls int
}

func (w *countingNoDeadlineWriter) SetWriteDeadline(time.Time) error {
	w.deadlineCalls++
	return fmt.Errorf("wrap: %w", http.ErrNotSupported)
}

func TestCommittedStreamWriterCachesUnsupportedDeadline(t *testing.T) {
	base := &countingNoDeadlineWriter{ResponseRecorder: *httptest.NewRecorder()}
	tw := &trackingResponseWriter{ResponseWriter: base}
	cw := &committedStreamWriter{
		ResponseWriter: tw,
		response:       &http.Response{Header: http.Header{}},
		requestID:      "req-1",
		idle:           5 * time.Second,
		beforeCommit:   func() error { return nil },
	}
	for range 10 {
		if _, err := cw.Write([]byte("data: hi\n\n")); err != nil {
			t.Fatal(err)
		}
		if err := cw.FlushError(); err != nil {
			t.Fatal(err)
		}
	}
	if base.deadlineCalls != 1 {
		t.Fatalf("SetWriteDeadline called %d times, want 1", base.deadlineCalls)
	}
}

func TestReadRequestBodyClampsHugeContentLength(t *testing.T) {
	got, err := readRequestBody(strings.NewReader(`{"ok":true}`), 1<<60, 10<<20)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"ok":true}` {
		t.Fatalf("got %q", got)
	}
}

func TestAdmissionGateAtomicStress(t *testing.T) {
	s := &Server{}
	limits := GatewayLimits{MaxInFlight: 2, MaxQueued: 16, QueueTimeoutSeconds: 5}
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				if err := s.acquireGateway(context.Background(), limits); err != nil {
					errCh <- err
					return
				}
				time.Sleep(50 * time.Microsecond)
				s.releaseGateway()
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	if s.admissionActive() != 0 || s.admissionQueued() != 0 {
		t.Fatalf("leaked active=%d queued=%d", s.admissionActive(), s.admissionQueued())
	}
	// Verify queue full rejection (MaxQueued=0 is normalized to the default by applyDefaults).
	tight := GatewayLimits{MaxInFlight: 1, MaxQueued: 1, QueueTimeoutSeconds: 5}
	if err := s.acquireGateway(context.Background(), tight); err != nil {
		t.Fatal(err)
	}
	waitCtx, cancelWait := context.WithCancel(context.Background())
	waitDone := make(chan error, 1)
	go func() { waitDone <- s.acquireGateway(waitCtx, tight) }()
	for s.admissionQueued() != 1 {
		time.Sleep(time.Millisecond)
	}
	err := s.acquireGateway(context.Background(), tight)
	cancelWait()
	<-waitDone
	s.releaseGateway()
	if err == nil || !strings.Contains(err.Error(), "queue full") {
		t.Fatalf("expected queue full error, got %v", err)
	}
}

func TestMediaSkipStringCrossesBufferBoundary(t *testing.T) {
	prefix := strings.Repeat("A", (32<<10)-3)
	payload := `{"data":[{"b64_json":"` + prefix + `\"\\\u0041éxyz123"}],"usage":{"input_tokens":4,"output_tokens":6}}`
	res, err := readMediaResponse(bytes.NewBufferString(payload), "images")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !res.TokensKnown || res.Input != 4 || res.Output != 6 || res.Images != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	for _, bad := range []string{
		`{"data":[{"b64_json":"` + prefix + "\x01" + `"}]}`,
		`{"data":[{"b64_json":"` + prefix + `\z"}]}`,
	} {
		if _, err := readMediaResponse(strings.NewReader(bad), "images"); err == nil {
			t.Fatalf("expected error for malformed media JSON")
		}
	}
}

type perfDiscardWriter struct {
	hdr http.Header
}

func (w *perfDiscardWriter) Header() http.Header {
	if w.hdr == nil {
		w.hdr = make(http.Header)
	}
	return w.hdr
}
func (*perfDiscardWriter) WriteHeader(int)           {}
func (*perfDiscardWriter) Write(p []byte) (int, error) { return len(p), nil }
func (*perfDiscardWriter) Flush()                    {}

func perfThinkingSSE() string {
	var sb strings.Builder
	for range 100 {
		sb.WriteString(`data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"step "},"finish_reason":null}]}` + "\n\n")
	}
	for range 100 {
		sb.WriteString(`data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"token "},"finish_reason":null}]}` + "\n\n")
	}
	sb.WriteString(`data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":200}}` + "\n\n")
	sb.WriteString("data: [DONE]\n\n")
	return sb.String()
}

func BenchmarkStreamCopyAnthropic(b *testing.B) {
	raw := perfThinkingSSE()
	w := &perfDiscardWriter{}
	var r strings.Reader
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		r.Reset(raw)
		if err := streamCopyAnthropic(w, &r, "claude-test", func(uint64, uint64, uint64) {}, func() {}); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkStreamCopyResponses(b *testing.B) {
	raw := perfStream
	w := &perfDiscardWriter{}
	var r strings.Reader
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		r.Reset(raw)
		if err := streamCopyResponses(w, &r, "gpt-test", func(uint64, uint64, uint64) {}, func() {}); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkHubInFlightParallel(b *testing.B) {
	h := NewHub()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			id := h.beginInference("chat")
			h.finishInference(id)
		}
	})
}

func BenchmarkRememberFromResponseAlias(b *testing.B) {
	cache := newReasoningCache(16)
	ctx := reasoningContext{valid: true, key: reasoningKey{scope: reasoningScope{clientID: "c\u0031", provider: "p1", model: "m1"}}}
	body := []byte(`{"id":"x","choices":[{"index":0,"message":{"role":"assistant","reasoning":"` + strings.Repeat("r", 2000) + `","content":"` + strings.Repeat("word ", 6000) + `"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":200}}`)
	b.SetBytes(int64(len(body)))
	b.ResetTimer()
	for b.Loop() {
		out := rememberFromResponse(body, cache, ctx)
		if len(out) <= len(body) {
			b.Fatal("expected reasoning_content alias")
		}
	}
}

func BenchmarkStreamBinaryAudio(b *testing.B) {
	payload := bytes.Repeat([]byte{0x55}, 1<<20)
	hdr := http.Header{"Content-Type": {"audio/mpeg"}}
	w := &perfDiscardWriter{}
	rc := http.NewResponseController(w)
	var r bytes.Reader
	b.SetBytes(int64(len(payload)))
	b.ResetTimer()
	for b.Loop() {
		clear(w.Header())
		r.Reset(payload)
		resp := &http.Response{
			StatusCode:    http.StatusOK,
			Header:        hdr,
			ContentLength: int64(len(payload)),
			Body:          io.NopCloser(&r),
		}
		res := streamBinaryAudio(w, rc, resp, "req-1", 5*time.Second, nil)
		if res.clientErr || res.upstreamErr || res.bytes != int64(len(payload)) {
			b.Fatalf("unexpected result: %+v", res)
		}
	}
}

func BenchmarkTickerDrainDeltaIdle(b *testing.B) {
	mt, _ := perfMetrics(60, 19)
	_ = mt.DrainDelta()
	b.ResetTimer()
	for b.Loop() {
		_ = mt.DrainDelta()
	}
}

func BenchmarkEndToEndPreEncodedNonStream(b *testing.B) {
	payload := []byte(fmt.Sprintf(`{"id":"x","choices":[{"message":{"role":"assistant","content":%q},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":200}}`, strings.Repeat("word ", 7000)))
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(payload)
	}))
	defer up.Close()
	s := perfServer(b, up.URL, true)
	body := []byte(strings.Replace(string(perfBody), `"stream":true`, `"stream":false`, 1))
	b.SetBytes(int64(len(body)))
	b.ResetTimer()
	for b.Loop() {
		perfCall(s, body)
	}
}

func TestScanPlainASCIIJSONString32BUnrollBoundaries(t *testing.T) {
	for n := range 70 {
		raw := make([]byte, n+2)
		raw[0] = '"'
		for i := range n {
			raw[1+i] = 'a' + byte(i%26)
		}
		raw[n+1] = '"'
		end, esc, nonASCII, ok := scanJSONString(raw, 0)
		if !ok || end != len(raw) || esc || nonASCII {
			t.Fatalf("n=%d: got end=%d esc=%v nonASCII=%v ok=%v", n, end, esc, nonASCII, ok)
		}
		for _, pos := range []int{0, 7, 8, 15, 16, 23, 24, 31, 32, 33, 63, n - 1} {
			if pos < 0 || pos >= n {
				continue
			}
			for _, bad := range []byte{0x00, 0x1f} {
				cp := append([]byte(nil), raw...)
				cp[1+pos] = bad
				if _, _, _, ok := scanJSONString(cp, 0); ok {
					t.Fatalf("n=%d pos=%d byte=0x%02x: expected invalid", n, pos, bad)
				}
			}
			cp := append([]byte(nil), raw...)
			cp[1+pos] = 0xc3
			end, esc, nonASCII, ok := scanJSONString(cp, 0)
			if !ok || end != len(cp) || esc || !nonASCII {
				t.Fatalf("n=%d pos=%d nonASCII: got end=%d esc=%v nonASCII=%v ok=%v", n, pos, end, esc, nonASCII, ok)
			}
			cp = append([]byte(nil), raw...)
			cp[1+pos] = '"'
			end, esc, nonASCII, ok = scanJSONString(cp, 0)
			if !ok || end != 1+pos+1 || esc || nonASCII {
				t.Fatalf("n=%d pos=%d quote: got end=%d esc=%v nonASCII=%v ok=%v", n, pos, end, esc, nonASCII, ok)
			}
		}
	}
}

func TestSpliceBackendRemapMatchesMap(t *testing.T) {
	// Build a >16 unique tool call body followed by a duplicate of call_3.
	var manyMsgs []string
	for i := range 18 {
		id := fmt.Sprintf("call_%d", i)
		manyMsgs = append(manyMsgs,
			fmt.Sprintf(`{"role":"assistant","content":"","tool_calls":[{"id":%q,"type":"function","function":{"name":"f","arguments":"{}"}}]}`, id),
			fmt.Sprintf(`{"role":"tool","tool_call_id":%q,"content":"ok"}`, id),
		)
	}
	manyMsgs = append(manyMsgs,
		`{"role":"assistant","content":"","tool_calls":[{"id":"call_3","type":"function","function":{"name":"f","arguments":"{}"}}]}`,
		`{"tool_call_id":"call_3","role":"tool","content":"ok2"}`,
	)
	manyBody := `{"model":"old","messages":[` + strings.Join(manyMsgs, ",") + `]}`

	cases := []struct {
		name           string
		body           string
		isMistral      bool
		backend        string
		stripReasoning bool
		maxTokens      int
	}{
		{"mistral_developer_and_drops", `{"reasoning_effort":"high","model":"old","thinking":{"type":"enabled"},"store":true,"messages":[{"role":"develope\u0072","content":"sys","reasoning":"r1","reasoning_content":"r2"},{"role":"user","content":"hi"}],"max_tokens":9000}`, true, "mistral", true, 4096},
		{"mistral_only_dropped_fields_no_model", `{"reasoning_effort":"low","store":false}`, true, "mistral", false, 0},
		{"mistral_interleaved_dup_tool_id", `{"model":"old","messages":[{"role":"assistant","content":"","tool_calls":[{"id":"chatcmplt","type":"function","function":{"name":"a","arguments":"{}"}}]},{"role":"tool","tool_call_id":"chatcmplt","content":"r1"},{"role":"assistant","content":"","tool_calls":[{"id":"chatcmplt","type":"function","function":{"name":"b","arguments":"{}"}}]},{"tool_call_id":"chatcmplt","role":"tool","content":"r2"}]}`, true, "mistral", false, 0},
		{"mistral_batched_dup_tool_id", `{"model":"old","messages":[{"role":"assistant","content":"","tool_calls":[{"id":"dup","type":"function","function":{"name":"a","arguments":"{}"}},{"id":"dup","type":"function","function":{"name":"b","arguments":"{}"}}]},{"role":"tool","tool_call_id":"dup","content":"r1"},{"role":"tool","tool_call_id":"dup","content":"r2"}]}`, true, "mistral", false, 0},
		{"mistral_over_16_tool_ids_plus_dup", manyBody, true, "mistral", false, 0},
		{"mistral_tools_no_strict", `{"model":"old","tools":[{"type":"function","function":{"name":"f"}}],"messages":[{"role":"user","content":"hi"}]}`, true, "mistral", false, 0},
		{"mistral_tools_with_strict_fallback", `{"model":"old","tools":[{"type":"function","function":{"name":"f","strict":true}}],"messages":[{"role":"user","content":"hi"}]}`, true, "mistral", false, 0},
		{"mistral_max_completion_tokens_fallback", `{"model":"old","max_completion_tokens":500,"messages":[{"role":"user","content":"hi"}]}`, true, "mistral", false, 200},
		{"mistral_array_content_fallback", `{"model":"old","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}]}`, true, "mistral", false, 0},
		{"mistral_escaped_role_and_id_fallback", `{"model":"old","messages":[{"role":"develope\u0072","content":"sys"},{"role":"assistant","tool_calls":[{"id":"c\u0031","type":"function","function":{"name":"f","arguments":"{}"}}]}]}`, true, "mistral", false, 0},
		{"freeinference_keeps_store_remaps_dev", `{"model":"old","store":true,"max_completion_tokens":500,"messages":[{"role":"develope\u0072","content":"sys","reasoning":"r"}]}`, false, "freeinference", true, 256},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := []byte(tc.body)
			ref, ok := decodeChunkMap(raw)
			if !ok {
				t.Fatal("bad fixture")
			}
			applyBackendRemapMap(ref, "up-model", tc.isMistral, tc.backend)
			wantRemap, _ := json.Marshal(ref)
			gotRemap := remapBody(raw, "up-model", tc.isMistral, tc.backend)
			assertJSONSemanticallyEqual(t, "remapBody", gotRemap, wantRemap)

			_, scan, err := parseRequestMetadata(raw)
			if err != nil {
				t.Fatalf("parseRequestMetadata: %v", err)
			}
			gotPrep, _ := prepareChatBody(raw, scan, "up-model", tc.isMistral, tc.backend, tc.stripReasoning, tc.maxTokens, nil, reasoningScope{})
			ref2, _ := decodeChunkMap(raw)
			applyBackendRemapMap(ref2, "up-model", tc.isMistral, tc.backend)
			if tc.stripReasoning {
				stripReasoningContentMap(ref2)
			} else {
				ensureReasoningReplayMap(ref2, nil, reasoningScope{})
			}
			if tc.maxTokens > 0 {
				capMaxTokensMap(ref2, tc.maxTokens)
			}
			wantPrep, _ := json.Marshal(ref2)
			assertJSONSemanticallyEqual(t, "prepareChatBody", gotPrep, wantPrep)
		})
	}
}

func TestParseSimpleChatDeltaCases(t *testing.T) {
	if c, r, ok := parseSimpleChatDelta([]byte(`{"id":"1","choices":[{"index":0,"delta":{"content":"hi","reasoning_content":"th"},"finish_reason":null}]}`)); !ok || string(c) != `"hi"` || string(r) != `"th"` {
		t.Fatalf("got (%q,%q,%v)", c, r, ok)
	}
	if c, r, ok := parseSimpleChatDelta([]byte(`{"choices":[{"delta":{"content":null,"reasoning":"alt"}}]}`)); !ok || c != nil || string(r) != `"alt"` {
		t.Fatalf("got (%q,%q,%v)", c, r, ok)
	}
	for _, fallback := range []string{
		`{"choices":[{"delta":{"content":"a<b>"}}]}`,
		`{"choices":[{"delta":{"content":"line\n"}}]}`,
		`{"choices":[{"delta":{"content":"café"}}]}`,
		`{"choices":[{"delta":{"tool_calls":[]}}]}`,
		`{"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}`,
		`{"type":"response.completed","choices":[{"delta":{"content":"x"}}]}`,
		`{"choices":[]}`,
		`{"choices":[{"delta":{"content":"x"}}]} trailing`,
	} {
		if _, _, ok := parseSimpleChatDelta([]byte(fallback)); ok {
			t.Fatalf("expected fallback for %s", fallback)
		}
	}
}

func TestStreamCopyTranslatorsFastAndFallback(t *testing.T) {
	stream := strings.Join([]string{
		`data: {"id":"1","choices":[{"index":0,"delta":{"reasoning_content":"plan "},"finish_reason":null}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{"content":"hi "},"finish_reason":null}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{"content":"<tag>&é\n"},"finish_reason":null}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":22,"prompt_tokens_details":{"cached_tokens":3}}}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	for _, kind := range []string{"anthropic", "responses"} {
		rec := httptest.NewRecorder()
		var usageCalls int
		var gotIn, gotOut, gotCache uint64
		firstCalls := 0
		onUsage := func(in, out, cache uint64) {
			usageCalls++
			gotIn, gotOut, gotCache = in, out, cache
		}
		onFirst := func() { firstCalls++ }
		var err error
		if kind == "anthropic" {
			err = streamCopyAnthropic(rec, strings.NewReader(stream), "claude-x", onUsage, onFirst)
		} else {
			err = streamCopyResponses(rec, strings.NewReader(stream), "gpt-x", onUsage, onFirst)
		}
		if err != nil {
			t.Fatalf("%s: unexpected err: %v", kind, err)
		}
		if usageCalls != 1 || gotIn != 11 || gotOut != 22 || gotCache != 3 || firstCalls != 1 {
			t.Fatalf("%s: usageCalls=%d (%d,%d,%d) firstCalls=%d", kind, usageCalls, gotIn, gotOut, gotCache, firstCalls)
		}
		body := rec.Body.String()
		if !strings.Contains(body, "plan ") || !strings.Contains(body, `\u003ctag\u003e\u0026é\n`) {
			t.Fatalf("%s: unexpected body: %s", kind, body)
		}
	}
	if err := streamCopyAnthropic(httptest.NewRecorder(), strings.NewReader(`data: {"choices":[{"delta":{"content":"x"}}]}` + "\n\n"), "m", nil, nil); err != io.ErrUnexpectedEOF {
		t.Fatalf("anthropic truncated: got %v", err)
	}
	if err := streamCopyResponses(httptest.NewRecorder(), strings.NewReader(`data: {"choices":[{"delta":{"content":"x"}}]}` + "\n\n"), "m", nil, nil); err != io.ErrUnexpectedEOF {
		t.Fatalf("responses truncated: got %v", err)
	}
}

func TestHubShardedConcurrencyAndSubscribeBarrier(t *testing.T) {
	h := NewHub()
	const workers = 12
	const iters = 150
	var wg sync.WaitGroup
	stopSub := make(chan struct{})
	subDone := make(chan struct{})
	go func() {
		defer close(subDone)
		for {
			select {
			case <-stopSub:
				return
			default:
				ch := h.Subscribe()
				_ = h.startSnapshot()
				h.Unsubscribe(ch)
			}
		}
	}()
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range iters {
				id := h.beginInference("chat")
				h.finishInference(id)
			}
		}()
	}
	wg.Wait()
	close(stopSub)
	<-subDone
	snap := h.startSnapshot()
	if len(snap.Active) != 0 {
		t.Fatalf("expected 0 active requests, got %d", len(snap.Active))
	}
	wantRev := uint64(workers * iters * 2)
	if snap.Revision != wantRev {
		t.Fatalf("revision=%d want %d", snap.Revision, wantRev)
	}
}

func TestRememberFromResponseAliasFastAndFallback(t *testing.T) {
	cache := newReasoningCache(8)
	ctx := reasoningContext{valid: true, key: reasoningKey{scope: reasoningScope{clientID: "c", provider: "p", model: "m"}}}
	plain := []byte(`{"id":"1","choices":[{"index":0,"message":{"role":"assistant","reasoning":"think","content":"ok"}}]}`)
	got := rememberFromResponse(plain, cache, ctx)
	ref, _ := decodeChunkMap(plain)
	aliasReasoningMap(ref)
	want, _ := json.Marshal(ref)
	assertJSONSemanticallyEqual(t, "rememberFromResponse plain", got, want)

	withTC := []byte(`{"id":"2","choices":[{"index":0,"message":{"role":"assistant","reasoning":"tool-thought","content":"","tool_calls":[{"id":"c\u0031","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}`)
	gotTC := rememberFromResponse(withTC, cache, ctx)
	if !bytes.Contains(gotTC, []byte(`"reasoning_content":"tool-thought"`)) {
		t.Fatalf("expected aliased reasoning_content, got %s", gotTC)
	}
	tcKey := ctx.key
	tcMap, _ := decodeChunkMap(withTC)
	tcMsg := tcMap["choices"].([]any)[0].(map[string]any)["message"].(map[string]any)
	tcKey.history = reasoningHistoryNext(tcKey.history, tcMsg)
	if cached := cache.get(tcKey); cached != "tool-thought" {
		t.Fatalf("expected cached reasoning %q, got %q", "tool-thought", cached)
	}
}

func TestMetricsDrainDeltaDirtyAndRareStatus(t *testing.T) {
	mt, backends := perfMetrics(0, 0)
	const workers = 8
	const perWorker = 100
	var total uint64
	var mu sync.Mutex
	var wg sync.WaitGroup
	done := make(chan struct{})
	drainerDone := make(chan struct{})
	go func() {
		defer close(drainerDone)
		for {
			select {
			case <-done:
				return
			default:
				td := mt.DrainDelta()
				mu.Lock()
				total += td.Total.Req
				mu.Unlock()
			}
		}
	}()
	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			status := 200
			if id == 0 {
				status = 418
			}
			for range perWorker {
				mt.RecordRequest(ReqRecord{Model: "m1", Backend: "b1", Status: status, OK: status == 200})
			}
		}(i)
	}
	wg.Wait()
	close(done)
	<-drainerDone
	total += mt.DrainDelta().Total.Req
	if total != workers*perWorker {
		t.Fatalf("drained total=%d want %d", total, workers*perWorker)
	}
	if idle := mt.DrainDelta(); idle.Total.Req != 0 || len(idle.Models) != 0 || len(idle.Backends) != 0 {
		t.Fatalf("expected empty idle drain, got %+v", idle)
	}
	snap := mt.Snapshot(backends)
	st := snap["per_model"].(map[string]any)["m1"].(map[string]any)["status"].(map[string]uint64)
	if st["418"] != perWorker || st["200"] != (workers-1)*perWorker {
		t.Fatalf("unexpected status counts: %+v", st)
	}
}

func TestMaskKeyIdempotentAndBinaryChunkWriter(t *testing.T) {
	if got := maskKey("...abcd"); got != "...abcd" {
		t.Fatalf("got %q", got)
	}
	if got := maskKey("sk-123456abcd"); got != "...abcd" {
		t.Fatalf("got %q", got)
	}
	if got := maskKey("1234"); got != "****" {
		t.Fatalf("got %q", got)
	}
	base := &countingNoDeadlineWriter{ResponseRecorder: *httptest.NewRecorder()}
	payload := bytes.Repeat([]byte{0x2a}, 96<<10)
	resp := &http.Response{
		StatusCode:    http.StatusOK,
		Header:        http.Header{"Content-Type": {"audio/mpeg"}},
		ContentLength: int64(len(payload)),
		Body:          io.NopCloser(bytes.NewReader(payload)),
	}
	res := streamBinaryAudio(base, http.NewResponseController(base), resp, "req-audio", 5*time.Second, nil)
	if res.clientErr || res.upstreamErr || res.bytes != int64(len(payload)) || !bytes.Equal(base.Body.Bytes(), payload) {
		t.Fatalf("unexpected audio stream result: %+v len=%d", res, base.Body.Len())
	}
	if base.deadlineCalls != 1 {
		t.Fatalf("SetWriteDeadline called %d times, want 1", base.deadlineCalls)
	}
}

var (
	p3BytesSink  []byte
	p3KeySink    [32]byte
	p3BoolSink   bool
	p3ModelSink  *modelInfo
	p3PriceSink  map[string]pricingPer1M
	p3StringSink string
	p3PageSink   RequestPage
)

func buildBenchAnthropicBody() []byte {
	msgs := make([]map[string]any, 0, 20)
	for i := range 5 {
		msgs = append(msgs,
			map[string]any{
				"role": "user",
				"content": []map[string]any{
					{"type": "text", "text": fmt.Sprintf("Inspect module %d and summarize its exported types and allocation patterns.", i)},
				},
			},
			map[string]any{
				"role": "assistant",
				"content": []map[string]any{
					{"type": "thinking", "thinking": "Let me read the relevant file first.", "signature": "sig_abc123"},
					{"type": "text", "text": "Reading the file now."},
					{"type": "tool_use", "id": fmt.Sprintf("toolu_%02d", i), "name": "read_file", "input": map[string]any{"path": fmt.Sprintf("internal/server/mod_%d.go", i), "start_line": 1, "end_line": 200}},
				},
			},
			map[string]any{
				"role": "user",
				"content": []map[string]any{
					{
						"type":        "tool_result",
						"tool_use_id": fmt.Sprintf("toolu_%02d", i),
						"content": []map[string]any{
							{"type": "text", "text": strings.Repeat("func handle(w http.ResponseWriter, r *http.Request) {}\n", 12)},
						},
					},
				},
			},
			map[string]any{
				"role": "assistant",
				"content": []map[string]any{
					{"type": "text", "text": fmt.Sprintf("Module %d looks clean with no blocking calls on the hot path.", i)},
				},
			},
		)
	}
	tools := make([]map[string]any, 0, 15)
	for i := range 15 {
		tools = append(tools, map[string]any{
			"name":        fmt.Sprintf("tool_%02d", i),
			"description": "Execute a structured repository inspection operation and return bounded UTF-8 text.",
			"input_schema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]any{"type": "string", "description": "Relative repository path"},
					"start_line": map[string]any{"type": "integer", "minimum": 1},
					"end_line":   map[string]any{"type": "integer", "maximum": 5000},
					"flags":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				},
				"required":             []string{"path"},
				"additionalProperties": false,
			},
		})
	}
	payload := map[string]any{
		"model":      "claude-sonnet-4-5",
		"max_tokens": 4096,
		"stream":     true,
		"system": []map[string]any{
			{"type": "text", "text": strings.Repeat("Follow repository conventions carefully. ", 16)},
			{"type": "text", "text": "Return concise, verified results."},
		},
		"messages":    msgs,
		"tools":       tools,
		"tool_choice": map[string]any{"type": "auto"},
	}
	b, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	return b
}

func buildBenchResponsesBody() []byte {
	items := make([]map[string]any, 0, 20)
	for i := range 5 {
		items = append(items,
			map[string]any{
				"type": "message",
				"role": "user",
				"content": []map[string]any{
					{"type": "input_text", "text": fmt.Sprintf("Inspect module %d and summarize its hot path.", i)},
				},
			},
			map[string]any{
				"type":      "function_call",
				"call_id":   fmt.Sprintf("call_%02d", i),
				"name":      "read_file",
				"arguments": fmt.Sprintf(`{"path":"internal/server/mod_%d.go","start_line":1,"end_line":200}`, i),
			},
			map[string]any{
				"type":    "function_call_output",
				"call_id": fmt.Sprintf("call_%02d", i),
				"output":  strings.Repeat("func handle(w http.ResponseWriter, r *http.Request) {}\n", 12),
			},
			map[string]any{
				"type": "message",
				"role": "assistant",
				"content": []map[string]any{
					{"type": "output_text", "text": fmt.Sprintf("Module %d inspected cleanly.", i)},
				},
			},
		)
	}
	tools := make([]map[string]any, 0, 15)
	for i := range 15 {
		tools = append(tools, map[string]any{
			"type":        "function",
			"name":        fmt.Sprintf("tool_%02d", i),
			"description": "Execute a structured repository inspection operation.",
			"parameters": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":       map[string]any{"type": "string"},
					"start_line": map[string]any{"type": "integer"},
					"end_line":   map[string]any{"type": "integer"},
				},
				"required": []string{"path"},
			},
		})
	}
	payload := map[string]any{
		"model":        "gpt-5",
		"instructions": strings.Repeat("Follow repository conventions carefully. ", 16),
		"input":        items,
		"tools":        tools,
		"tool_choice":  "auto",
		"stream":       true,
	}
	b, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	return b
}

func buildBenchOpenAICompletion() []byte {
	payload := map[string]any{
		"id":      "chatcmpl_bench_1234567890",
		"created": 1735689600,
		"model":   "upstream-model-v1",
		"choices": []map[string]any{
			{
				"index": 0,
				"message": map[string]any{
					"role":    "assistant",
					"content": strings.Repeat("The gateway forwards requests with bounded memory and deterministic failover. ", 200),
					"tool_calls": []map[string]any{
						{"id": "call_1", "type": "function", "function": map[string]any{"name": "read_file", "arguments": `{"path":"internal/server/proxy.go","start":1}`}},
						{"id": "call_2", "type": "function", "function": map[string]any{"name": "run_tests", "arguments": `{"pkg":"./internal/server"}`}},
					},
				},
				"finish_reason": "tool_calls",
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     8192,
			"completion_tokens": 1024,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": 4096,
			},
		},
	}
	b, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	return b
}

func BenchmarkAnthropicTranslateRequest(b *testing.B) {
	raw := buildBenchAnthropicBody()
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		var ctx anthropicContext
		if err := ctx.translateRequest(raw); err != nil {
			b.Fatal(err)
		}
		p3BytesSink = ctx.chatBody
	}
}

func BenchmarkOpenAIToAnthropic(b *testing.B) {
	body := buildBenchOpenAICompletion()
	b.ReportAllocs()
	b.SetBytes(int64(len(body)))
	b.ResetTimer()
	for b.Loop() {
		out, err := openAIToAnthropic(body, "claude-sonnet-4-5")
		if err != nil {
			b.Fatal(err)
		}
		p3BytesSink = out
	}
}

func BenchmarkAnthropicCountTokens(b *testing.B) {
	raw := buildBenchAnthropicBody()
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		out, err := anthropicCountTokens(raw)
		if err != nil {
			b.Fatal(err)
		}
		p3BytesSink = out
	}
}

func BenchmarkResponsesTranslateRequest(b *testing.B) {
	raw := buildBenchResponsesBody()
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		var ctx responsesContext
		if err := ctx.translateRequest(raw); err != nil {
			b.Fatal(err)
		}
		p3BytesSink = ctx.chatBody
	}
}

func BenchmarkOpenAIToResponses(b *testing.B) {
	body := buildBenchOpenAICompletion()
	b.ReportAllocs()
	b.SetBytes(int64(len(body)))
	b.ResetTimer()
	for b.Loop() {
		out, err := openAIToResponses(body, "gpt-5")
		if err != nil {
			b.Fatal(err)
		}
		p3BytesSink = out
	}
}

func BenchmarkResponseCacheEligibleAndKey(b *testing.B) {
	c := newResponseCache(&ResponseCacheConfig{Enabled: true, MaxEntries: 64, MaxBytes: 1 << 20, TTLSeconds: 60})
	raw := []byte(`{"model":"gpt-4o","temperature":0.0,"messages":[{"role":"user","content":"` + strings.Repeat("hello world ", 300) + `"}]}`)
	hdr := http.Header{"Cache-Control": {"Max-Age=60, No-Transform"}}
	target := RouteTarget{Backend: "openai", Upstream: "gpt-4o-2024-11-20"}
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		ok := c.isCacheEligible("/chat/completions", "gpt-4o", false, raw, hdr)
		if !ok {
			b.Fatal("expected cache eligible")
		}
		p3BoolSink = ok
		p3KeySink = responseCacheKey("ck_0123456789abcdef", "chat/completions", "gpt-4o", target, raw)
	}
}

func BenchmarkClientMiddlewareAndAcquire(b *testing.B) {
	dir := b.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		b.Fatal(err)
	}
	cs, err := OpenControlStore(filepath.Join(dir, "control.db"), filepath.Join(dir, "master.key"))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = cs.Close() })
	secret := "vlk_" + strings.Repeat("a", 43)
	sum := sha256.Sum256([]byte(secret))
	allowed := make([]string, 64)
	for i := range allowed {
		allowed[i] = fmt.Sprintf("provider/model-%02d", i)
	}
	allowedJSON, _ := json.Marshal(allowed)
	now := time.Now().Truncate(time.Minute)
	if _, err := cs.db.Exec(
		`INSERT INTO client_keys(id,name,key_hash,prefix,allowed_models,expires_at,rpm,tpm,max_concurrent,created_at,revoked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		"ck_bench", "bench", sum[:], "vlk_aaaa", string(allowedJSON), 0, 1_000_000_000, 1_000_000_000_000, 1000, now.UnixMilli(), 0,
	); err != nil {
		b.Fatal(err)
	}
	sec, err := NewSecurity(cs, SecurityOptions{SetupToken: strings.Repeat("x", 32)})
	if err != nil {
		b.Fatal(err)
	}
	targetModel := allowed[len(allowed)-1]
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	req.Header.Set("Authorization", "Bearer "+secret)
	rec := httptest.NewRecorder()
	at := now.Add(15 * time.Second)
	var mwErr error
	handler := sec.ClientMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lease, pol := sec.acquireClientAt(r, targetModel, 128, true, at)
		if pol != nil {
			mwErr = pol
			return
		}
		lease.Finish(100, true)
	}))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		handler.ServeHTTP(rec, req)
		if mwErr != nil {
			b.Fatal(mwErr)
		}
	}
}

func BenchmarkCatalogLookupParallel(b *testing.B) {
	catalog.mu.RLock()
	id := catalog.all[0].ID
	catalog.mu.RUnlock()
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		var m *modelInfo
		var pm map[string]pricingPer1M
		for pb.Next() {
			m = catalog.Lookup(id)
			pm = catalog.PricingMap()
		}
		p3ModelSink = m
		p3PriceSink = pm
	})
}

func BenchmarkPricingPer1MMarshalJSON(b *testing.B) {
	p := pricingPer1M{
		Input:     2.5,
		Output:    10.0,
		CacheRead: 0.25,
		Currency:  "USD",
		Per:       "1M",
		Fields:    []string{"input", "output"},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		out, err := json.Marshal(p)
		if err != nil {
			b.Fatal(err)
		}
		p3BytesSink = out
	}
}

func BenchmarkRewriteMultipartModel(b *testing.B) {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("model", "gpt-image-1")
	_ = mw.WriteField("size", "1024x1024")
	fw, _ := mw.CreateFormFile("image", "input.png")
	_, _ = fw.Write(bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 128<<10))
	_ = mw.Close()
	raw := body.Bytes()
	ct := mw.FormDataContentType()
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for b.Loop() {
		media, err := parseMediaRequest(raw, ct)
		if err != nil {
			b.Fatal(err)
		}
		out, outCT, err := remapMediaBody(raw, media, "upstream/gpt-image-1")
		if err != nil {
			b.Fatal(err)
		}
		p3BytesSink = out
		p3StringSink = outCT
	}
}

func BenchmarkStoreRequestsPage(b *testing.B) {
	dir := b.TempDir()
	st, err := OpenStore(filepath.Join(dir, "telemetry.db"))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = st.Close() })
	baseTS := nowMs() - 60_000
	for i := range 200 {
		st.QueueRequest(ReqRecord{
			TS:         baseTS + int64(i)*100,
			ID:         fmt.Sprintf("req-%04d", i),
			Model:      "gpt-4o",
			Upstream:   "gpt-4o-2024-11-20",
			Backend:    "openai",
			Endpoint:   "chat/completions",
			Status:     200,
			OK:         true,
			Outcome:    "completed",
			UsageKnown: true,
			CostKnown:  true,
			TokIn:      512,
			TokOut:     128,
			Cost:       0.0025,
			LatMs:      142.5,
		})
	}
	if err := st.flushPending(); err != nil {
		b.Fatal(err)
	}
	ctx := context.Background()
	filter := RequestFilter{Limit: 100, Q: "GPT-4O"}
	// Warm the summary cache so this measures row scanning and decoding.
	if _, err := st.Requests(ctx, filter); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		page, err := st.Requests(ctx, filter)
		if err != nil {
			b.Fatal(err)
		}
		if len(page.Requests) != 100 {
			b.Fatalf("got %d rows, want 100", len(page.Requests))
		}
		p3PageSink = page
	}
}

func TestPass3AnthropicAndResponsesEquivalence(t *testing.T) {
	// High-precision integer in input_schema, whitespace tool_use compaction,
	// empty user text block, and count_tokens formatting.
	anthReq := []byte(`{
		"model":"claude-sonnet-4-5",
		"max_tokens":512,
		"tools":[{"name":"t","description":"","input_schema":{"type":"object","maximum":9007199254740993}}],
		"messages":[
			{"role":"assistant","content":[{"type":"tool_use","id":"c1","name":"t","input":{ "a" : 1, "b" : "x y" }}]},
			{"role":"user","content":[{"type":"text","text":""}]}
		]
	}`)
	encoded, parsed, err := anthropicToOpenAIJSON(anthReq)
	if err != nil {
		t.Fatalf("anthropicToOpenAIJSON: %v", err)
	}
	if parsed.Model != "claude-sonnet-4-5" {
		t.Fatalf("model=%q", parsed.Model)
	}
	if !bytes.Contains(encoded, []byte("9007199254740993")) {
		t.Fatalf("lost integer precision in input_schema: %s", encoded)
	}
	if !bytes.Contains(encoded, []byte(`"description":""`)) {
		t.Fatalf("expected empty description field to be preserved: %s", encoded)
	}
	if !bytes.Contains(encoded, []byte(`"arguments":"{\"a\":1,\"b\":\"x y\"}"`)) {
		t.Fatalf("expected compacted tool_use arguments: %s", encoded)
	}
	ctOut, err := anthropicCountTokens(anthReq)
	if err != nil || string(ctOut) != fmt.Sprintf(`{"input_tokens":%d}`, len(anthReq)/4) {
		t.Fatalf("unexpected count_tokens output: %s err=%v", ctOut, err)
	}

	// Responses input_file prefix preservation (inline FileData vs prefixed FileID).
	respReq := []byte(`{
		"model":"gpt-5",
		"input":[{"role":"user","content":[
			{"type":"input_text","text":"check"},
			{"type":"input_file","file_data":"QUJD","filename":"a.bin"},
			{"type":"input_file","file_id":"data:application/octet-stream;base64,REVGAQ==","filename":"b.bin"}
		]}]
	}`)
	var rctx responsesContext
	if err := rctx.translateRequest(respReq); err != nil {
		t.Fatalf("responses translateRequest: %v", err)
	}
	if !bytes.Contains(rctx.chatBody, []byte(`"file_data":"QUJD"`)) || !bytes.Contains(rctx.chatBody, []byte(`"file_data":"REVGAQ=="`)) {
		t.Fatalf("unexpected input_file encoding: %s", rctx.chatBody)
	}

	// openAIToResponses envelope contract: explicit null fields, non-nil [] slices, and {}.
	comp := []byte(`{"id":"123","created":1700000000,"model":"up","choices":[{"message":{"role":"assistant","content":"hi \"there\""},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":2}}}`)
	out, err := openAIToResponses(comp, "gpt-5")
	if err != nil {
		t.Fatalf("openAIToResponses: %v", err)
	}
	var env map[string]any
	if err := json.Unmarshal(out, &env); err != nil {
		t.Fatalf("unmarshal responses envelope: %v", err)
	}
	for _, nullKey := range []string{"error", "incomplete_details", "instructions", "max_output_tokens", "previous_response_id"} {
		v, ok := env[nullKey]
		if !ok || v != nil {
			t.Fatalf("key %q: present=%v val=%#v, want explicit null", nullKey, ok, v)
		}
	}
	if tools, ok := env["tools"].([]any); !ok || len(tools) != 0 {
		t.Fatalf("tools=%#v want empty slice", env["tools"])
	}
	if meta, ok := env["metadata"].(map[string]any); !ok || len(meta) != 0 {
		t.Fatalf("metadata=%#v want empty object", env["metadata"])
	}
	if env["output_text"] != `hi "there"` {
		t.Fatalf("output_text=%#v", env["output_text"])
	}
	if got := responsesTextOf(json.RawMessage(`null`), "blocked"); got != "blocked" {
		t.Fatalf("responsesTextOf refusal fallback=%q", got)
	}
	// Unknown usage must return typed nil so streaming does not attach "usage": null.
	if u := responsesUsage(0, 0, 0, false); u != nil {
		t.Fatalf("expected nil usage when unknown, got %#v", u)
	}
}

func TestPass3ClientIdentityAllowsModel(t *testing.T) {
	var nilID *ClientIdentity
	if nilID.AllowsModel("m1") {
		t.Fatal("nil identity must deny")
	}
	empty := newClientIdentity("id", "name", nil, 0, [32]byte{})
	if empty.AllowsModel("m1") {
		t.Fatal("empty allowlist must deny")
	}
	wild := newClientIdentity("id", "name", []string{"m1", "*"}, 0, [32]byte{})
	if !wild.AllowsModel("anything") {
		t.Fatal("wildcard must allow")
	}
	many := make([]string, 16)
	for i := range many {
		many[i] = fmt.Sprintf("m-%d", i)
	}
	indexed := newClientIdentity("id", "name", many, 0, [32]byte{})
	if !indexed.AllowsModel("m-15") || indexed.AllowsModel("m-99") {
		t.Fatal("indexed allowlist lookup mismatch")
	}
	literal := &ClientIdentity{AllowedModels: many}
	if !literal.AllowsModel("m-15") || literal.AllowsModel("m-99") {
		t.Fatal("unindexed struct literal fallback mismatch")
	}
}

func TestPass3CacheHelpersAndPricingMarshal(t *testing.T) {
	c := newResponseCache(&ResponseCacheConfig{Enabled: true, MaxEntries: 8, MaxBytes: 1 << 20, TTLSeconds: 60})
	rawZero := []byte(`{"model":"m","temperature": 0.0 }`)
	if !c.isCacheEligible("/chat/completions", "m", false, rawZero, http.Header{"Cache-Control": {"Max-Age=30"}}) {
		t.Fatal("expected eligible")
	}
	for _, cc := range []string{"no-store", "NO-STORE", "public, No-Cache"} {
		if c.isCacheEligible("/chat/completions", "m", false, rawZero, http.Header{"Cache-Control": {cc}}) {
			t.Fatalf("Cache-Control %q must bypass cache", cc)
		}
	}
	for _, tc := range []struct {
		raw  string
		want bool
	}{
		{`{"temperature":0}`, true},
		{`{"temperature":0.0}`, true},
		{`{"temperature":0.00}`, true},
		{`{"temperature":-0}`, true},
		{`{"temperature":0e0}`, true},
		{`{"temperature":0.2}`, false},
	} {
		if got := hasZeroTemperature([]byte(tc.raw)); got != tc.want {
			t.Fatalf("hasZeroTemperature(%s)=%v want %v", tc.raw, got, tc.want)
		}
	}
	longModel := strings.Repeat("m", 300)
	target := RouteTarget{Backend: "openai", Upstream: "gpt-4o"}
	body := []byte(`{"k":"v"}`)
	gotKey := responseCacheKey("ck", "chat/completions", longModel, target, body)
	wantKey := sha256.Sum256([]byte("ck\x00chat/completions\x00" + longModel + "\x00openai\x00gpt-4o\x00" + string(body)))
	if gotKey != wantKey {
		t.Fatalf("responseCacheKey mismatch for long metadata")
	}

	partial := pricingPer1M{Input: 0, Output: 5, CacheRead: 1, Currency: "USD", Per: "1M", Fields: []string{"input"}}
	b, err := json.Marshal(partial)
	if err != nil {
		t.Fatal(err)
	}
	var pm map[string]any
	if err := json.Unmarshal(b, &pm); err != nil {
		t.Fatal(err)
	}
	if v, ok := pm["input"]; !ok || v != float64(0) {
		t.Fatalf("expected explicit zero input, got %s", b)
	}
	if _, ok := pm["output"]; ok {
		t.Fatalf("unexpected output in partial pricing: %s", b)
	}
	if _, ok := pm["cache_read"]; ok {
		t.Fatalf("unexpected cache_read in partial pricing: %s", b)
	}
}

func TestPass3VoiceTranscriptionDecodeFailureReturns502(t *testing.T) {
	s := voiceGateway(t, "fish", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		io.WriteString(w, `{not-json`)
	}, nil)
	raw, ct := multipartAudio(t, map[string]string{"model": "voice/test"}, "a.wav", []byte("RIFF"))
	w := voiceCall(s, "/v1/audio/transcriptions", string(raw), func() string { return ct })
	if w.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s, want 502 on invalid upstream transcription JSON", w.Code, w.Body.String())
	}
}
