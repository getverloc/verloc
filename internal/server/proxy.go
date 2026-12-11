package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// maxSSELineBytes bounds a single SSE line. bufio.Scanner returns ErrTooLong
// past the limit, which would abort an otherwise healthy stream, so this is
// generous: providers occasionally coalesce large deltas (base64 images, big
// tool-call arguments) into one event. The buffer grows on demand, so a large
// limit costs nothing for ordinary traffic.
var balanceRe = regexp.MustCompile(`(?i)(insufficient|quota|balance|credit|rate.?limit|try again later|payment)`)

// Matches genuine client-side request errors that will fail identically on
// every key, so we must NOT fail over (doing so exhausts the whole pool).
var nonRetryableRe = regexp.MustCompile(`(?i)(context_length_exceeded|maximum context|reduce the length|invalid_request_error|context length|too long)`)

// Patterns scrubbed from upstream 4xx messages before returning to callers.
var (
	upstreamAuthPairRe  = regexp.MustCompile(`(?i)\b(bearer|basic|authorization|api[_-]?key|access[_-]?token|secret|password)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{6,}`)
	upstreamKeyPrefixRe = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-or-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|vlk_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16})\b`)
	upstreamURLCredRe   = regexp.MustCompile(`(?i)https?://[^/\s@]+@`)
)

const defaultUpstreamRejectedMsg = "upstream rejected request"

// safeUpstreamErrorMessage extracts a concise, sanitized error description from
// a structured JSON upstream 4xx response so inference clients can act on real
// validation errors (context length, bad parameters, tool schema, etc.) without
// exposing auth/billing details, raw HTML/stack traces, or upstream credentials.
// Analytics records NEVER store this string; callers must keep rec.ErrMsg fixed.
func safeUpstreamErrorMessage(status int, body []byte, secrets ...string) string {
	// Never forward error text on auth, billing, or 5xx responses.
	if status < 400 || status >= 500 {
		return defaultUpstreamRejectedMsg
	}
	switch status {
	case http.StatusUnauthorized, http.StatusPaymentRequired, http.StatusForbidden, http.StatusProxyAuthRequired:
		return defaultUpstreamRejectedMsg
	}
	msg := extractStructuredErrorMessage(body)
	if msg == "" {
		return defaultUpstreamRejectedMsg
	}
	// If the upstream echoed any known credential or account ID, refuse the
	// entire message rather than returning a partially redacted string.
	for _, secret := range secrets {
		if len(secret) < 4 {
			continue
		}
		if strings.Contains(msg, secret) || strings.Contains(msg, url.QueryEscape(secret)) {
			return defaultUpstreamRejectedMsg
		}
	}
	msg = sanitizeClientErrorText(msg)
	if msg == "" || msg == "[redacted]" {
		return defaultUpstreamRejectedMsg
	}
	return truncate(msg, 300)
}

func extractStructuredErrorMessage(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ""
	}
	var env struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
		Detail  json.RawMessage `json:"detail"`
		Errors  []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return ""
	}
	if len(env.Error) > 0 {
		var errObj struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(env.Error, &errObj) == nil && strings.TrimSpace(errObj.Message) != "" {
			return errObj.Message
		}
		var errStr string
		if json.Unmarshal(env.Error, &errStr) == nil && strings.TrimSpace(errStr) != "" {
			return errStr
		}
	}
	if strings.TrimSpace(env.Message) != "" {
		return env.Message
	}
	if len(env.Detail) > 0 {
		var detailStr string
		if json.Unmarshal(env.Detail, &detailStr) == nil && strings.TrimSpace(detailStr) != "" {
			return detailStr
		}
		// ElevenLabs: {"detail": {"message": "..."}} or {"detail": {"status": "...", "message": "..."}}.
		var detailObj struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(env.Detail, &detailObj) == nil && strings.TrimSpace(detailObj.Message) != "" {
			return detailObj.Message
		}
		// FastAPI validation errors: {"detail": [{"loc": [...], "msg": "...", "type": "..."}]}.
		var detailList []struct {
			Message string `json:"message"`
			Msg     string `json:"msg"`
		}
		if json.Unmarshal(env.Detail, &detailList) == nil {
			for _, d := range detailList {
				if msg := strings.TrimSpace(d.Message); msg != "" {
					return msg
				}
				if msg := strings.TrimSpace(d.Msg); msg != "" {
					return msg
				}
			}
		}
	}
	for _, e := range env.Errors {
		if strings.TrimSpace(e.Message) != "" {
			return e.Message
		}
	}
	return ""
}

func sanitizeClientErrorText(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	prevSpace := false
	for _, r := range raw {
		switch {
		case r == '\r' || r == '\n' || r == '\t' || r == ' ':
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
		case r < 0x20 || r == 0x7f:
			continue
		default:
			b.WriteRune(r)
			prevSpace = false
		}
	}
	s := strings.TrimSpace(b.String())
	if s == "" {
		return ""
	}
	s = upstreamURLCredRe.ReplaceAllString(s, "https://[redacted]@")
	s = upstreamKeyPrefixRe.ReplaceAllString(s, "[redacted]")
	s = upstreamAuthPairRe.ReplaceAllString(s, "[redacted]")
	return strings.TrimSpace(s)
}

// runtimeState is swapped atomically on live config apply so in-flight
// requests keep a stable cfg + backend map for the duration of the call.
type runtimeState struct {
	cfg               *Config
	backends          map[string]*backend
	modelPrices       map[string]requestPrice
	targetPrices      map[RouteTarget]requestPrice
	mediaPrices       map[string]*MediaPriceSnapshot
	targetMediaPrices map[RouteTarget]*MediaPriceSnapshot
	cache             *responseCache
}

type requestPrice struct {
	known                bool
	input, output, cache float64
}

func (p requestPrice) cost(in, out, cache uint64) float64 {
	if !p.known {
		return 0
	}
	cache = min(cache, in)
	return (float64(in-cache)*p.input + float64(out)*p.output + float64(cache)*p.cache) / 1e6
}

func newRuntimeState(cfg *Config, backends map[string]*backend) *runtimeState {
	rt := &runtimeState{
		cfg:          cfg,
		backends:     backends,
		modelPrices:  make(map[string]requestPrice, len(cfg.ModelMap)),
		targetPrices: make(map[RouteTarget]requestPrice, len(cfg.ModelMap)),
		cache:        newResponseCache(cfg.Cache),
	}
	rt.mediaPrices = map[string]*MediaPriceSnapshot{}
	rt.targetMediaPrices = map[RouteTarget]*MediaPriceSnapshot{}
	for id, mapped := range cfg.ModelMap {
		var price requestPrice
		var image *float64
		var imagePrices *ImagePricing
		var perChars, perSecond *float64
		if meta := cfg.ModelMeta[id]; meta != nil {
			price = requestPrice{known: meta.PricingKnown == nil || *meta.PricingKnown, input: meta.PricingInput, output: meta.PricingOutput, cache: meta.PricingCache}
			image, imagePrices = meta.PricingImage, meta.ImagePrices
			perChars, perSecond = meta.PricingPerMillionChars, meta.PricingPerSecond
		} else if model := catalog.Lookup(id); model != nil {
			p := model.PricingPerMillion
			price = requestPrice{known: model.PricingKnown, input: p.Input, output: p.Output, cache: p.CacheRead}
			// The embedded catalog carries OpenRouter-style per-image pricing
			// as a decimal string; it is already USD per image.
			if v, err := strconv.ParseFloat(model.Pricing.Image, 64); err == nil && finitePrice(v) {
				image = &v
			}
		}
		rt.modelPrices[id] = price
		rt.mediaPrices[id] = priceSnapshot(price, image, imagePrices).withVoiceRates(perChars, perSecond)
		target := primaryTarget(cfg, mapped).key()
		if previous, exists := rt.targetMediaPrices[target]; exists && !reflect.DeepEqual(previous, rt.mediaPrices[id]) {
			rt.targetMediaPrices[target] = &MediaPriceSnapshot{}
		} else if !exists {
			rt.targetMediaPrices[target] = rt.mediaPrices[id]
		}
		if previous, exists := rt.targetPrices[target]; exists && previous != price {
			// An ambiguous alias price cannot establish fallback cost coverage.
			rt.targetPrices[target] = requestPrice{}
		} else {
			rt.targetPrices[target] = price
		}
	}
	return rt
}

type Server struct {
	rt             atomic.Pointer[runtimeState]
	metrics        *Metrics
	recent         *RecentLog
	store          *Store
	hub            *Hub
	alerts         *AlertEngine
	ticker         *Ticker
	hints          *hintResolver
	logos          *logoCache
	reasonCache    *reasoningCache
	control        *ControlStore
	security       *Security
	updater        *Updater
	restartCh      chan string
	restartOnce    sync.Once
	shuttingDown   atomic.Bool
	routeRR        atomic.Uint64
	activeHedges   atomic.Int64
	keepWarmMu     sync.Mutex
	keepWarmCancel context.CancelFunc
	admissionState atomic.Uint64 // low 32 bits: active, high 32 bits: queued
	admissionOnce  sync.Once
	admissionMu    sync.Mutex
	admissionWake  chan struct{}
}

func (s *Server) maxConcurrentHedges(limits GatewayLimits) int64 {
	limits.applyDefaults()
	if limits.MaxConcurrentHedges > 0 {
		return int64(limits.MaxConcurrentHedges)
	}
	return max(int64(1), int64(limits.MaxInFlight)/4)
}

func (s *Server) tryAcquireHedgeSlot(limits GatewayLimits) bool {
	cap := s.maxConcurrentHedges(limits)
	for {
		cur := s.activeHedges.Load()
		if cur >= cap {
			return false
		}
		if s.activeHedges.CompareAndSwap(cur, cur+1) {
			return true
		}
	}
}

func (s *Server) releaseHedgeSlot() {
	s.activeHedges.Add(-1)
}

func (s *Server) runtime() *runtimeState {
	return s.rt.Load()
}

func (s *Server) requestRestart(exePath string) {
	if s.restartCh == nil {
		return
	}
	s.restartOnce.Do(func() {
		select {
		case s.restartCh <- exePath:
		default:
		}
	})
}

// SetTelemetry wires the analytics subsystems (store, live hub, alerts,
// recent-request log) into the server. Called once at startup after the
// store is opened; all fields are optional.
func (s *Server) SetTelemetry(store *Store, hub *Hub, alerts *AlertEngine, recent *RecentLog) {
	s.store = store
	s.hub = hub
	s.alerts = alerts
	if recent == nil {
		recent = NewRecentLog(10000)
	}
	s.recent = recent
	s.wirePoolHooks(s.runtime().backends)
}

func (s *Server) wirePoolHooks(backends map[string]*backend) {
	store, hub := s.store, s.hub
	for name, b := range backends {
		name := name
		b.pool.SetEventHook(func(key, event string, status int, msg string) {
			if store != nil {
				// Queued, never blocking: key failures can arrive in storms
				// (e.g. a fresh provider with bad keys) and must not hold
				// up request handling behind SQLite.
				store.QueueKeyEvent(time.Now().UnixMilli(), name, key, event, status, msg)
			}
			if hub.HasSubscribers() {
				hub.Publish(map[string]any{
					"type":  "key_event",
					"event": KeyEvent{TS: time.Now().UnixMilli(), Backend: name, Key: key, Event: event, Status: status, Msg: msg},
				})
			}
		})
	}
}

func (s *Server) handleChat(w http.ResponseWriter, r *http.Request) {
	s.forward(w, r, "/chat/completions", nil)
}

// handleResponses implements POST /v1/responses. The client speaks the OpenAI
// Responses API; forward() translates it to chat completions, so every
// chat-capable model serves the endpoint without its backend implementing
// /responses. This mirrors handleAnthropicMessages.
func (s *Server) handleResponses(w http.ResponseWriter, r *http.Request) {
	s.forward(w, r, "/chat/completions", &responsesContext{})
}

func (s *Server) handleSystemOne(w http.ResponseWriter, r *http.Request) {
	s.forward(w, r, "/systemone", nil)
}

func isCloudflareClef(baseURL, upstream string) bool {
	if upstream != "@cf/cloudflare/clef" && upstream != "@cf/cloudflare/clef-flash" {
		return false
	}
	base := strings.TrimRight(baseURL, "/")
	return strings.HasSuffix(base, "/ai/v1") && strings.Contains(base, "/accounts/")
}

// inferenceTarget keeps native API routing separate from chat normalization.
// Account placeholders remain intact until the credential is selected.
// voiceFormat reports whether a provider speaks a voice API. Voice providers
// are only valid on the audio endpoints: their request shapes are not
// OpenAI chat, so a chat request routed there must fail before any attempt.
// voiceFormat reports whether a provider speaks a dedicated voice-only API.
// Dedicated voice providers are only valid on audio endpoints.
func voiceFormat(apiFormat string) bool { return apiFormat == "fish" || apiFormat == "elevenlabs" }

// supportsVoiceFormat reports whether a provider can serve /audio/speech and
// /audio/transcriptions. Both standard OpenAI-compatible multi-endpoint
// providers and dedicated voice providers (fish, elevenlabs) support audio.
func supportsVoiceFormat(apiFormat string) bool {
	return apiFormat == "" || apiFormat == "openai" || voiceFormat(apiFormat)
}

func normalizedVoiceFormat(apiFormat string) string {
	if apiFormat == "" {
		return "openai"
	}
	return apiFormat
}

// voiceEndpoint reports whether an inference endpoint is a voice operation.
func voiceEndpoint(endpoint string) bool {
	return endpoint == "/audio/speech" || endpoint == "/audio/transcriptions"
}

func modelHasSystemOneOp(cfg *Config, modelID string) bool {
	if cfg == nil || modelID == "" {
		return false
	}
	meta := cfg.ModelMeta[modelID]
	return meta != nil && slices.Contains(meta.Operations, "systemone")
}

// isSystemOneTarget reports whether a model or route target uses the native
// System One endpoint (/systemone or Cloudflare Clef /run/...). A standard
// multi-endpoint provider can host System One models alongside chat, audio,
// embeddings, and images by marking the model's operations with "systemone".
func isSystemOneTarget(cfg *Config, target RouteTarget, modelID string) bool {
	if cfg == nil {
		return false
	}
	if p := cfg.Providers[target.Backend]; p != nil {
		if p.APIFormat == "systemone" || isCloudflareClef(p.BaseURL, target.Upstream) {
			return true
		}
	}
	if modelID != "" {
		return modelHasSystemOneOp(cfg, modelID)
	}
	tk := target.key()
	for id, mapping := range cfg.ModelMap {
		if primaryTarget(cfg, mapping).key() == tk && modelHasSystemOneOp(cfg, id) {
			return true
		}
	}
	return false
}

func inferenceTarget(baseURL, apiFormat, upstream, endpoint string) (url, model string, cloudflareEnvelope bool, err error) {
	return inferenceTargetForModel(baseURL, apiFormat, upstream, endpoint, false)
}

func inferenceTargetForModel(baseURL, apiFormat, upstream, endpoint string, modelSystemOne bool) (url, model string, cloudflareEnvelope bool, err error) {
	base := strings.TrimRight(baseURL, "/")
	clef := isCloudflareClef(base, upstream)
	native := apiFormat == "systemone" || clef || modelSystemOne
	if voiceFormat(apiFormat) && !voiceEndpoint(endpoint) {
		return "", "", false, errors.New("model does not support this inference endpoint")
	}
	if voiceEndpoint(endpoint) {
		if !supportsVoiceFormat(apiFormat) || modelSystemOne {
			return "", "", false, errors.New("model does not support this inference endpoint")
		}
		return base + endpoint, upstream, false, nil
	}
	if (endpoint == "/systemone") != native {
		return "", "", false, errors.New("model does not support this inference endpoint")
	}
	if clef {
		return strings.TrimSuffix(base, "/v1") + "/run/" + upstream, strings.TrimPrefix(upstream, "@cf/cloudflare/"), true, nil
	}
	return base + endpoint, upstream, false, nil
}

// Native model remapping preserves the raw JSON values of every other field,
// including exact numeric state and arbitrary typed question/image extensions.
func remapSystemOneBody(raw []byte, model string) []byte {
	if out, handled := spliceTopLevelModel(raw, model); handled {
		return out
	}
	var body map[string]json.RawMessage
	if json.Unmarshal(raw, &body) != nil || body == nil {
		return raw
	}
	body["model"], _ = json.Marshal(model)
	modified, err := json.Marshal(body)
	if err != nil {
		return raw
	}
	return modified
}

// The Workers AI REST API wraps the native result, unlike TypeSafe. Accept a
// direct native result too, but never report an API error envelope as success.
func systemOneResponse(body []byte, cloudflareEnvelope bool) ([]byte, error) {
	if cloudflareEnvelope {
		var envelope struct {
			Success *bool           `json:"success"`
			Result  json.RawMessage `json:"result"`
		}
		if json.Unmarshal(body, &envelope) != nil {
			return nil, errors.New("invalid native response")
		}
		if envelope.Success != nil || envelope.Result != nil {
			if envelope.Success == nil || !*envelope.Success || len(envelope.Result) == 0 {
				return nil, errors.New("unsuccessful native response")
			}
			body = envelope.Result
		}
	}
	var native struct {
		Model   string          `json:"model"`
		Answers json.RawMessage `json:"answers"`
	}
	if json.Unmarshal(body, &native) != nil || native.Model == "" {
		return nil, errors.New("invalid native response")
	}
	answers := bytes.TrimSpace(native.Answers)
	if len(answers) == 0 || answers[0] != '{' {
		return nil, errors.New("invalid native response")
	}
	return body, nil
}

// initGateway is safe for pure runtime constructors and direct handler tests.
func (s *Server) initGateway() {
	s.admissionOnce.Do(func() { s.admissionWake = make(chan struct{}) })
}

// Live settings and shutdown wake queued requests without replacing the gate.
func (s *Server) gatewayConfigChanged() {
	s.initGateway()
	s.admissionMu.Lock()
	close(s.admissionWake)
	s.admissionWake = make(chan struct{})
	s.admissionMu.Unlock()
}

func (s *Server) admissionLimits(fallback GatewayLimits) GatewayLimits {
	if rt := s.runtime(); rt != nil {
		fallback = rt.cfg.Limits
	}
	fallback.applyDefaults()
	return fallback
}

const admissionQueuedUnit = uint64(1) << 32

func (s *Server) admissionActive() int { return int(uint32(s.admissionState.Load())) }
func (s *Server) admissionQueued() int { return int(s.admissionState.Load() >> 32) }

func (s *Server) releaseGateway() {
	// Single-word atomic decrement totally orders with waiter CAS incrementing
	// queued while holding admissionMu, so no wakeup can be lost.
	prev := s.admissionState.Add(^uint64(0))
	if (prev >> 32) > 0 {
		s.initGateway()
		s.admissionMu.Lock()
		close(s.admissionWake)
		s.admissionWake = make(chan struct{})
		s.admissionMu.Unlock()
	}
}

func (s *Server) tryAcquireActive(maxInFlight int) bool {
	for {
		st := s.admissionState.Load()
		if int(uint32(st)) >= maxInFlight {
			return false
		}
		if s.admissionState.CompareAndSwap(st, st+1) {
			return true
		}
	}
}

func (s *Server) acquireGateway(ctx context.Context, limits GatewayLimits) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if s.shuttingDown.Load() {
		return errors.New("gateway shutting down")
	}
	limits = s.admissionLimits(limits)
	if s.tryAcquireActive(limits.MaxInFlight) {
		return nil
	}
	s.initGateway()
	s.admissionMu.Lock()
	limits = s.admissionLimits(limits)
	if ctx.Err() != nil {
		s.admissionMu.Unlock()
		return ctx.Err()
	}
	if s.shuttingDown.Load() {
		s.admissionMu.Unlock()
		return errors.New("gateway shutting down")
	}
	for {
		st := s.admissionState.Load()
		if int(uint32(st)) < limits.MaxInFlight {
			if s.admissionState.CompareAndSwap(st, st+1) {
				s.admissionMu.Unlock()
				return nil
			}
			continue
		}
		if int(st>>32) >= limits.MaxQueued {
			s.admissionMu.Unlock()
			return errors.New("gateway queue full")
		}
		if s.admissionState.CompareAndSwap(st, st+admissionQueuedUnit) {
			break
		}
	}
	wake := s.admissionWake
	s.admissionMu.Unlock()
	defer s.admissionState.Add(^uint64(admissionQueuedUnit - 1))
	timer := time.NewTimer(time.Duration(limits.QueueTimeoutSeconds) * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return errors.New("gateway queue timeout")
		case <-wake:
		}
		s.admissionMu.Lock()
		if s.shuttingDown.Load() {
			s.admissionMu.Unlock()
			return errors.New("gateway shutting down")
		}
		if ctx.Err() != nil {
			s.admissionMu.Unlock()
			return ctx.Err()
		}
		limits = s.admissionLimits(limits)
		if s.tryAcquireActive(limits.MaxInFlight) {
			s.admissionMu.Unlock()
			return nil
		}
		wake = s.admissionWake
		s.admissionMu.Unlock()
	}
}

func proxyError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": message, "type": "gateway_error"}})
}

// trackingResponseWriter records whether any bytes were committed to the
// client. The panic recovery in forward needs this: before the first write a
// 500 is still deliverable, after it the only correct action is to abort the
// connection (appending JSON to a half-written body would corrupt it).
type trackingResponseWriter struct {
	http.ResponseWriter
	rc      *http.ResponseController
	wrote   bool
	noFlush bool
}

// Unwrap lets http.ResponseController reach SetReadDeadline/SetWriteDeadline
// and Flush on the real writer through this wrapper.
func (w *trackingResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *trackingResponseWriter) WriteHeader(status int) {
	w.wrote = true
	w.ResponseWriter.WriteHeader(status)
}

func (w *trackingResponseWriter) Write(p []byte) (int, error) {
	w.wrote = true
	return w.ResponseWriter.Write(p)
}

// FlushError keeps the streaming path's interface check working through the
// wrapper; without it a wrapped writer silently loses per-chunk flushing.
func (w *trackingResponseWriter) FlushError() error {
	if w.noFlush {
		return nil
	}
	if w.rc == nil {
		w.rc = http.NewResponseController(w.ResponseWriter)
	}
	err := w.rc.Flush()
	if errors.Is(err, http.ErrNotSupported) {
		w.noFlush = true
		return nil
	}
	return err
}

type requestMetadata struct {
	Model         string `json:"model"`
	Stream        bool   `json:"stream"`
	MaxTokens     uint64 `json:"max_tokens"`
	MaxCompletion uint64 `json:"max_completion_tokens"`
	MaxOutput     uint64 `json:"max_output_tokens"`
}

func tokenReservation(p requestMetadata, bodyBytes int) uint64 {
	output := max(p.MaxTokens, p.MaxCompletion, p.MaxOutput)
	if output == 0 {
		output = 32768
		if m := catalog.Lookup(p.Model); m != nil && m.MaxTokens > 0 {
			output = uint64(m.MaxTokens)
		}
	}
	input := uint64(bodyBytes) // byte count is conservative for text tokenization.
	if output > ^uint64(0)-input {
		return ^uint64(0)
	}
	return input + output
}

// Non-text and referenced inputs cannot be bounded by serialized request bytes.
// Their reservation must use the configured model context upper bound.
func nonTextInput(value any) bool {
	switch value := value.(type) {
	case nil, string:
		return false
	case []any:
		for _, part := range value {
			if nonTextInput(part) {
				return true
			}
		}
		return false
	case map[string]any:
		if content, ok := value["content"]; ok {
			return nonTextInput(content)
		}
		kind, _ := value["type"].(string)
		switch kind {
		case "text", "input_text", "output_text", "refusal", "function_call":
			return false
		case "function_call_output":
			return nonTextInput(value["output"])
		}
		return true
	default:
		return true
	}
}

// Only TPM-limited clients require normalization. Chat output reservations are
// enforced in the forwarded body; native typed APIs reserve their full context.
func prepareTPMRequest(raw []byte, metadata requestMetadata, cfg *Config, endpoint string) ([]byte, uint64, error) {
	maxOutput, contextWindow := 32768, 0
	if model := catalog.Lookup(metadata.Model); model != nil {
		if model.MaxTokens > 0 {
			maxOutput = model.MaxTokens
		}
		contextWindow = model.ContextWindow
	}
	if model := cfg.ModelMeta[metadata.Model]; model != nil {
		if model.MaxTokens > 0 {
			maxOutput = model.MaxTokens
		}
		if model.ContextWindow > 0 {
			contextWindow = model.ContextWindow
		}
	}
	if endpoint == "/systemone" {
		if contextWindow <= 0 {
			return nil, 0, errors.New("TPM-limited System One requests require a configured model context window")
		}
		// Native typed evaluation has no max-token parameter. Reserve the full
		// context plus serialized schema/state rather than injecting chat limits;
		// actual native usage reconciles the lease when the call completes.
		return raw, saturatingTokenAdd(uint64(contextWindow), uint64(len(raw))), nil
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var body map[string]any
	if err := decoder.Decode(&body); err != nil {
		return nil, 0, err
	}
	output := uint64(maxOutput)
	if requested := max(metadata.MaxTokens, metadata.MaxCompletion, metadata.MaxOutput); requested > 0 {
		output = min(output, requested)
	}
	for _, field := range []string{"max_tokens", "max_completion_tokens", "max_output_tokens"} {
		if _, present := body[field]; present {
			body[field] = output
		}
	}
	if metadata.MaxTokens == 0 && metadata.MaxCompletion == 0 {
		body["max_tokens"] = output
	}
	multimodal := nonTextInput(body["input"])
	if messages, ok := body["messages"].([]any); ok {
		for _, message := range messages {
			if message, ok := message.(map[string]any); ok && nonTextInput(message["content"]) {
				multimodal = true
			}
		}
	}
	if reference, ok := body["previous_response_id"].(string); ok && reference != "" {
		multimodal = true
	}
	if body["conversation"] != nil {
		multimodal = true
	}
	input := uint64(len(raw))
	if multimodal {
		if contextWindow <= 0 {
			return nil, 0, errors.New("TPM-limited non-text input requires a configured model context window")
		}
		input = max(input, uint64(contextWindow))
	}
	reservation := ^uint64(0)
	if output <= ^uint64(0)-input {
		reservation = input + output
	}
	bounded, err := json.Marshal(body)
	return bounded, reservation, err
}

func (s *Server) forward(w http.ResponseWriter, r *http.Request, endpoint string, adapter inboundAdapter) {
	// Wrap first so the panic recovery below can determine whether a response
	// was already committed to the client.
	tw := &trackingResponseWriter{ResponseWriter: w}
	w = tw
	start := time.Now()
	rt := s.runtime()
	limits := rt.cfg.Limits
	limits.applyDefaults()
	id := randomUUID()
	w.Header().Set("X-Request-ID", id)
	rec := ReqRecord{TS: nowMs(), ID: id, IP: clientIP(r), UA: truncate(r.Header.Get("User-Agent"), 60),
		Status: http.StatusBadRequest, Outcome: "invalid_request", Endpoint: "chat"}
	rec.Endpoint = strings.TrimPrefix(endpoint, "/")
	if adapter != nil {
		// The forwarded endpoint is chat completions; the client-facing
		// protocol is what analytics should record.
		rec.Endpoint = adapter.endpointName()
	}
	if identity := ClientIdentityFromRequest(r); identity != nil {
		rec.ClientKeyID, rec.ClientName = identity.ID, identity.Name
	}
	var lease *ClientLease
	var selectedPrice requestPrice
	var heldSlot *routeMetrics
	var heldProbePool *KeyPool
	var heldProbeKey *KeyState
	releaseHeld := func() {
		if heldSlot != nil {
			heldSlot.releaseSlot()
			heldSlot = nil
		}
		if heldProbePool != nil && heldProbeKey != nil {
			heldProbePool.ReleaseProbe(heldProbeKey)
			heldProbePool, heldProbeKey = nil, nil
		}
	}
	defer func() {
		releaseHeld()
		// A panic anywhere in forward() must not take down the process or
		// lose the request record. net/http only recovers the connection, and
		// we have no other recover on the request path (proxy_test.go covers
		// the base64/regex/decoder paths but nothing will ever be complete).
		// The tracking writer tells us whether a 5xx is still sendable: once
		// bytes are committed mid-stream we can only abort the connection.
		if p := recover(); p != nil {
			rec.OK, rec.Status, rec.Outcome = false, 500, "internal_error"
			rec.ErrMsg = "gateway internal error"
			log.Printf("[panic] request=%s model=%s recovered: %v", rec.ID, rec.Model, p)
			if tw, ok := w.(*trackingResponseWriter); ok && !tw.wrote {
				proxyError(w, 500, "gateway internal error")
			}
		}
		if !rec.OK && r.Context().Err() != nil {
			rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = false, 499, "canceled", "client canceled"
		}
		rec.LatMs = float64(time.Since(start).Nanoseconds()) / 1e6
		rec.Failover = max(0, len(rec.AttemptLog)-1)
		if rec.Outcome != "cache_hit" {
			rec.CostKnown = rec.UsageKnown && selectedPrice.known
			rec.Cost = selectedPrice.cost(rec.TokIn, rec.TokOut, rec.TokCache)
		}
		if lease != nil {
			// No upstream attempt means no tokens could have been consumed.
			lease.Finish(rec.TokIn+rec.TokOut, rec.UsageKnown || len(rec.AttemptLog) == 0)
		}
		if s.metrics != nil {
			metered := rec
			if _, configured := rt.cfg.ModelMap[metered.Model]; !configured {
				metered.Model = "(unknown)"
			}
			s.metrics.RecordRequest(metered)
		}
		if s.store != nil {
			s.store.QueueRequest(rec)
		} else if s.recent != nil {
			// The in-memory ring is only the fallback source for
			// /dash/api/recent; when the analytics store is present it is the
			// authority and the ring would be a third copy of the same record
			// (plus a crypto/rand shortID) on every request.
			s.recent.Add(rec)
		}
		if s.hub.HasSubscribers() {
			s.hub.Publish(map[string]any{"type": "req", "req": rec})
		}
	}()
	fail := func(status int, outcome, message string) {
		rec.Status, rec.Outcome, rec.ErrMsg = status, outcome, message
		if r.Context().Err() == nil {
			if adapter != nil {
				adapter.errorWriter(w, status, message)
			} else {
				proxyError(w, status, message)
			}
		}
	}
	failUpstream := func(status int, clientMessage string) {
		rec.Status, rec.Outcome, rec.ErrMsg = status, "upstream_rejected", defaultUpstreamRejectedMsg
		if clientMessage == "" {
			clientMessage = defaultUpstreamRejectedMsg
		}
		if r.Context().Err() == nil {
			if adapter != nil {
				adapter.errorWriter(w, status, clientMessage)
			} else {
				proxyError(w, status, clientMessage)
			}
		}
	}
	if s.shuttingDown.Load() {
		fail(503, "unavailable", "gateway shutting down")
		return
	}
	if r.Body == nil {
		fail(400, "invalid_request", "request body required")
		return
	}
	if endpoint == "/systemone" {
		if encoding := r.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
			fail(http.StatusUnsupportedMediaType, "invalid_request", "System One requests require uncompressed JSON")
			return
		}
	}
	if err := s.acquireGateway(r.Context(), limits); err != nil {
		w.Header().Set("Retry-After", "1")
		fail(503, "overloaded", "gateway capacity unavailable")
		return
	}
	defer s.releaseGateway()
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(time.Duration(limits.QueueTimeoutSeconds) * time.Second))
	r.Body = http.MaxBytesReader(tw.ResponseWriter, r.Body, limits.MaxBodyBytes)
	raw, err := readRequestBody(r.Body, r.ContentLength, limits.MaxBodyBytes)
	_ = r.Body.Close()
	_ = controller.SetReadDeadline(time.Time{})
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			fail(413, "body_too_large", "request body too large")
		} else {
			fail(400, "invalid_request", "failed to read body")
		}
		return
	}
	if adapter != nil {
		// Inbound protocol adaptation: translate to a chat-completions body
		// once, before metadata parsing, admission accounting and any upstream
		// attempt. Everything downstream sees an ordinary chat request.
		if err := adapter.translateRequest(raw); err != nil {
			fail(400, "invalid_request", err.Error())
			return
		}
		raw = adapter.body()
	}
	metadata, bodyScan, err := parseRequestMetadata(raw)
	if err != nil {
		fail(400, "invalid_request", "invalid request JSON")
		return
	}
	rec.Model, rec.Stream = metadata.Model, metadata.Stream
	mapped, configured := rt.cfg.ModelMap[rec.Model]
	if !configured || rec.Model == "" || rt.cfg.DisabledModels[rec.Model] {
		fail(404, "model_unavailable", "unknown or disabled model")
		return
	}
	requiredOp := "chat"
	if endpoint == "/systemone" {
		requiredOp = "systemone"
	}
	primary := primaryTarget(rt.cfg, mapped)
	primarySystemOne := isSystemOneTarget(rt.cfg, primary, rec.Model)
	if endpoint == "/systemone" && metadata.Stream {
		fail(400, "invalid_request", "System One does not support streaming")
		return
	}
	if b := rt.backends[primary.Backend]; b != nil {
		if _, _, _, err := inferenceTargetForModel(b.baseURL, b.apiFormat, primary.Upstream, endpoint, primarySystemOne); err != nil {
			fail(400, "incompatible_endpoint", err.Error())
			return
		}
	}
	if !modelSupportsOperation(rt.cfg, rec.Model, requiredOp) {
		msg := "model does not support " + capabilityLabel(adapter)
		if requiredOp == "systemone" {
			msg = "model does not support systemone"
		}
		fail(404, "model_unavailable", msg)
		return
	}
	if s.security != nil {
		reservation := tokenReservation(metadata, len(raw))
		if identity := ClientIdentityFromRequest(r); identity != nil && identity.TPM > 0 {
			raw, reservation, err = prepareTPMRequest(raw, metadata, rt.cfg, endpoint)
			if err != nil {
				fail(400, "invalid_request", "TPM-limited input requires known model token bounds")
				return
			}
			bodyScan = topLevelScan{} // raw was rewritten by prepareTPMRequest
		}
		var policy *PolicyError
		lease, policy = s.security.AcquireClient(r, rec.Model, reservation)
		if policy != nil {
			if policy.RetryAfter > 0 {
				w.Header().Set("Retry-After", strconv.Itoa(policy.RetryAfter))
			}
			fail(policy.Status, "policy_rejected", policy.Message)
			return
		}
		if lease.Identity != nil {
			rec.ClientKeyID, rec.ClientName = lease.Identity.ID, lease.Identity.Name
		}
	}

	// Opt-in deterministic response cache (disabled unless Config.Cache.Enabled).
	cacheEligible := rt.cache != nil && rt.cache.isCacheEligible(endpoint, rec.Model, rec.Stream, raw, r.Header)
	var cacheKey [32]byte
	if cacheEligible {
		cacheKey = responseCacheKey(rec.ClientKeyID, rec.Endpoint, rec.Model, primary, raw)
		if hit, ok := rt.cache.Get(cacheKey); ok {
			w.Header().Set("Content-Type", hit.contentType)
			w.Header().Set("X-Request-ID", id)
			w.Header().Set("X-Verloc-Cache", "HIT")
			w.WriteHeader(http.StatusOK)
			_, writeErr := w.Write(hit.body)
			if writeErr != nil {
				rec.Status, rec.Outcome, rec.ErrMsg = 499, "canceled", "client write failed"
				return
			}
			rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = true, 200, "cache_hit", ""
			rec.Backend, rec.Upstream = "cache", primary.Upstream
			rec.Cost, rec.CostKnown = 0, true
			return
		}
	}

	// Budget applies until an attempt is ready to flush, never to the whole stream.
	deadline := time.Now().Add(time.Duration(limits.RetryBudgetSeconds) * time.Second)
	policy := modelRoutePolicy(rt.cfg, rec.Model)
	candidates := buildCandidateRoutes(primary, rt.cfg.ModelRoutes[rec.Model], rt, policy, &s.routeRR)
	rec.AttemptLog = make([]RequestAttempt, 0, limits.MaxAttempts)
	attempts := 0
	var previousBackend *backend
	var previousKey *KeyState
	lastStatus := http.StatusServiceUnavailable

	// deliver200 handles an HTTP 200 upstream response (for both hedged and
	// sequential attempts). Returns done=true when forward() should return,
	// or done=false when the caller may fail over to another attempt.
	deliver200 := func(
		resp *http.Response,
		b *backend,
		ks *KeyState,
		target RouteTarget,
		isPrimary bool,
		cloudflareEnvelope bool,
		replay reasoningContext,
		attemptStart time.Time,
		ctx context.Context,
		cancel context.CancelFunc,
		budgetTimer *time.Timer,
	) (done bool) {
		rec.Backend, rec.Upstream, rec.Key = b.name, target.Upstream, ks.maskedKey()
		selectedPrice = rt.modelPrices[rec.Model]
		if !isPrimary {
			selectedPrice = rt.targetPrices[target.key()]
		}
		attempt := RequestAttempt{Backend: b.name, Upstream: target.Upstream, Outcome: "upstream_error"}
		finishAttempt := func(status int, outcome string) {
			attempt.Status, attempt.Outcome = status, outcome
			attempt.LatMs = float64(time.Since(attemptStart).Nanoseconds()) / 1e6
			rec.AttemptLog = append(rec.AttemptLog, attempt)
		}

		if rec.Stream {
			idleTimeout := time.Duration(limits.StreamIdleTimeoutSeconds) * time.Second
			idle := newIdleReader(resp.Body, idleTimeout, cancel)
			streamWriter := &committedStreamWriter{ResponseWriter: w, response: resp, requestID: id, idle: idleTimeout,
				beforeCommit: func() error {
					if !budgetTimer.Stop() || ctx.Err() != nil {
						return errors.New("retry budget exhausted")
					}
					return nil
				}}
			var acc *sseReasoningAcc
			if !b.stripReasoning {
				acc = &sseReasoningAcc{}
			}
			absTimer := time.AfterFunc(maxPost200Duration, cancel)
			onUsage := func(i, o, c uint64) {
				rec.TokIn, rec.TokOut, rec.TokCache, rec.UsageKnown = i, o, c, true
			}
			onFirst := func() { rec.TTFTMs = float64(time.Since(start).Nanoseconds()) / 1e6 }
			var err error
			if adapter != nil {
				err = adapter.streamCopier(streamWriter, idle, onUsage, onFirst)
			} else {
				err = streamCopyWithUsage(streamWriter, idle, onUsage, onFirst, streamOptions{
					aliasReasoning: !b.stripReasoning,
					acc:            acc,
				})
			}
			budgetTimer.Stop()
			absTimer.Stop()
			idle.Close()
			cancel()
			_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
			if err == nil {
				acc.store(s.reasonCache, replay)
			} else {
				outcome := "interrupted"
				if idle.timedOut.Load() {
					outcome = "idle_timeout"
				}
				var clientErr *streamClientError
				if streamWriter.committed && errors.As(err, &clientErr) {
					outcome = "canceled"
				}
				if r.Context().Err() != nil {
					outcome = "canceled"
				}
				rec.Status, rec.Outcome, rec.ErrMsg = 502, outcome, "upstream stream interrupted"
				if outcome == "canceled" {
					rec.Status = 499
				}
				if outcome == "idle_timeout" {
					rec.Status = 504
				}
				if outcome != "canceled" {
					b.route.Observe(time.Since(attemptStart), false)
				}
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(rec.Status, outcome)
				if !streamWriter.committed && r.Context().Err() == nil {
					lastStatus = 502
					return false
				}
				return true // The first client write permanently commits this route.
			}
		} else {
			if !budgetTimer.Stop() || ctx.Err() != nil {
				_ = resp.Body.Close()
				cancel()
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(502, "interrupted")
				lastStatus = 502
				return false
			}
			idleTimeout := time.Duration(limits.StreamIdleTimeoutSeconds) * time.Second
			idle := newIdleReader(resp.Body, idleTimeout, cancel)
			absTimer := time.AfterFunc(maxPost200Duration, cancel)
			sb, rerr := readSpillBodyWithHint(io.LimitReader(idle, maxNonStreamBody+1), resp.ContentLength)
			absTimer.Stop()
			_ = idle.Close()
			err := rerr
			var body []byte
			var usageParsed bool
			var tokIn, tokOut, tokCache uint64
			var usageKnown bool
			spilled := sb.file != nil && endpoint != "/systemone" && b.stripReasoning
			if err == nil {
				if sb.size > maxNonStreamBody {
					err = errors.New("incomplete upstream response")
				} else if sb.file == nil && endpoint != "/systemone" {
					body = sb.mem
					var valid bool
					valid, tokIn, tokOut, tokCache, usageKnown = validateAndExtractUsage(body)
					if !valid {
						err = errors.New("incomplete upstream response")
					}
					usageParsed = true
				} else if !sb.validJSON() {
					err = errors.New("incomplete upstream response")
				}
			}
			cancel()
			if err == nil && !spilled && !usageParsed {
				body, err = sb.bytes()
			}
			if err == nil && endpoint == "/systemone" {
				body, err = systemOneResponse(body, cloudflareEnvelope)
			}
			if err != nil {
				sb.close()
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(502, "interrupted")
				lastStatus = 502
				return false
			}
			if spilled {
				rec.TokIn, rec.TokOut, rec.TokCache, rec.UsageKnown = usageFromReader(sb.reader())
			} else {
				if usageParsed {
					rec.TokIn, rec.TokOut, rec.TokCache, rec.UsageKnown = tokIn, tokOut, tokCache, usageKnown
				} else {
					rec.TokIn, rec.TokOut, rec.TokCache, rec.UsageKnown = usageOf(body)
				}
				if endpoint != "/systemone" && !b.stripReasoning {
					body = rememberFromResponse(body, s.reasonCache, replay)
				}
			}
			copyResponseHeaders(w, resp, false)
			w.Header().Del("Content-Length") // Reasoning aliases can change the body length.
			w.Header().Set("X-Request-ID", id)
			if adapter != nil {
				if spilled {
					if body, err = sb.bytes(); err != nil {
						sb.close()
						b.route.Observe(time.Since(attemptStart), false)
						b.pool.RecordErr(ks)
						releaseHeld()
						finishAttempt(502, "interrupted")
						lastStatus = 502
						return false
					}
				}
				translated := adapter.translateResponse(body)
				if translated == nil {
					sb.close()
					b.route.Observe(time.Since(attemptStart), false)
					b.pool.RecordErr(ks)
					releaseHeld()
					finishAttempt(502, "upstream_error")
					fail(502, "upstream_error", "upstream response could not be translated")
					return true
				}
				body = translated
				spilled = false
				w.Header().Set("Content-Type", "application/json")
				w.Header().Del("Content-Length")
			}
			if cacheEligible && !spilled {
				w.Header().Set("X-Verloc-Cache", "MISS")
				rt.cache.Put(cacheKey, body, w.Header().Get("Content-Type"), rec.TokIn, rec.TokOut, rec.TokCache, rec.UsageKnown)
			}
			w.WriteHeader(http.StatusOK)
			if spilled {
				_, err = w.Write(sb.mem)
				if err == nil {
					_, err = io.Copy(w, io.NewSectionReader(sb.file, 0, sb.fileSize))
				}
			} else {
				_, err = w.Write(body)
			}
			sb.close()
			if err != nil {
				rec.Status, rec.Outcome, rec.ErrMsg = 499, "canceled", "client write failed"
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(499, "canceled")
				return true
			}
		}

		lat := time.Since(attemptStart)
		b.route.Observe(lat, true)
		rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = true, 200, "completed", ""
		rec.CostKnown = rec.UsageKnown && selectedPrice.known
		rec.Cost = selectedPrice.cost(rec.TokIn, rec.TokOut, rec.TokCache)
		b.pool.RecordSuccess(ks, rec.TokIn, rec.TokOut, rec.TokCache, rec.Cost)
		heldProbePool, heldProbeKey = nil, nil // RecordSuccess cleared probeInFlight
		releaseHeld()
		finishAttempt(200, "completed")
		return true
	}

	// Opt-in speculative hedging for chat/responses/messages when configured.
	var skipRouteIdx map[int]bool
	if endpoint != "/systemone" && policy != nil && policy.HedgeDelayMs > 0 && len(candidates) >= 2 && limits.MaxAttempts >= 2 && time.Until(deadline) > time.Duration(policy.HedgeDelayMs)*time.Millisecond {
		if ho, ran := s.runHedgedChat(r, rt, candidates, endpoint, raw, bodyScan, id, &rec, deadline, policy); ran {
			attempts += ho.attempts
			lastStatus = ho.lastStatus
			previousBackend, previousKey = ho.previousBackend, ho.previousKey
			skipRouteIdx = ho.failedRoutes
			if ho.clientCanceled {
				return
			}
			if ho.nonRetry {
				failUpstream(ho.nonRetryStatus, ho.nonRetryMsg)
				return
			}
			if ho.winner != nil {
				win := ho.winner
				heldSlot = win.b.route
				heldProbePool, heldProbeKey = win.b.pool, win.ks
				if deliver200(win.resp, win.b, win.ks, win.target, win.isPrimary, false, win.replay, win.attemptStart, win.ctx, win.cancel, win.budgetTimer) {
					return
				}
			}
		}
	}

	for routeIndex, cand := range candidates {
		if skipRouteIdx != nil && skipRouteIdx[routeIndex] {
			continue
		}
		target := cand.target
		if !cand.isPrimary && !targetSupportsOperation(rt.cfg, target, requiredOp) {
			continue
		}
		b := rt.backends[target.Backend]
		if b == nil || target.Upstream == "" {
			continue
		}
		if p := rt.cfg.Providers[target.Backend]; p != nil && p.Disabled {
			continue
		}
		candSystemOne := primarySystemOne
		if !cand.isPrimary {
			candSystemOne = isSystemOneTarget(rt.cfg, target, "")
		}
		upstreamURL, upstreamModel, cloudflareEnvelope, routeErr := inferenceTargetForModel(b.baseURL, b.apiFormat, target.Upstream, endpoint, candSystemOne)
		if routeErr != nil {
			continue // Never convert typed evaluation into chat during failover.
		}
		var modified []byte
		var replay reasoningContext
		if endpoint == "/systemone" {
			if bodyScan.valid {
				modified = spliceFromScan(raw, bodyScan, upstreamModel, 0)
			} else {
				modified = remapSystemOneBody(raw, upstreamModel)
			}
		} else {
			modified, replay = prepareChatBody(raw, bodyScan, upstreamModel, b.name == "mistral", b.name, b.stripReasoning, b.maxTokens, s.reasonCache, reasoningScope{
				clientID: rec.ClientKeyID, model: rec.Model, provider: b.name,
				upstream: upstreamURL + "\x00" + upstreamModel,
			})
		}
		tried := make(map[credentialKey]bool, min(b.pool.Count(), limits.MaxAttempts))
		for attempts < limits.MaxAttempts && time.Now().Before(deadline) && r.Context().Err() == nil {
			// Per-provider concurrency bulkhead: if this backend is saturated,
			// fail over immediately to the next configured route.
			if !b.route.tryAcquireSlot() {
				lastStatus = http.StatusServiceUnavailable
				break
			}
			heldSlot = b.route
			ks := b.pool.NextUntried(tried)
			if ks == nil {
				releaseHeld()
				break
			}
			heldProbePool, heldProbeKey = b.pool, ks
			tried[keyIdentity(ks)] = true
			if previousKey != nil {
				previousBackend.pool.RecordFailover(previousKey)
				if s.metrics != nil {
					s.metrics.RecordFailover(rec.Model, previousBackend.name)
				}
			}
			previousBackend, previousKey = b, ks
			attempts++
			rec.Backend, rec.Upstream, rec.Key = b.name, target.Upstream, ks.maskedKey()
			selectedPrice = rt.modelPrices[rec.Model]
			if !cand.isPrimary {
				selectedPrice = rt.targetPrices[target.key()]
			}
			attemptStart := time.Now()
			ctx, cancel := context.WithCancel(r.Context())
			budgetTimer := time.AfterFunc(time.Until(deadline), cancel)
			upURL := strings.ReplaceAll(upstreamURL, "%ACCOUNT%", ks.AccountID)
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, upURL, bytes.NewReader(modified))
			if err != nil {
				budgetTimer.Stop()
				cancel()
				releaseHeld()
				fail(502, "upstream_error", "invalid upstream configuration")
				return
			}
			copyRequestHeaders(req, r)
			req.Header["X-Request-Id"] = []string{id}
			req.Header["Content-Type"] = jsonContentTypeHeader
			if !b.noAuth {
				b.setAuthHeader(req.Header, ks.Key)
			}
			if b.synthesizeCLI {
				req.Header.Set("User-Agent", "opencode-cli/1.0.0")
				req.Header.Set("x-opencode-client", "cli")
				req.Header.Set("x-opencode-project", "default")
				req.Header.Set("x-opencode-request", randomUUID())
				req.Header.Set("x-opencode-session", randomUUID())
			}
			attempt := RequestAttempt{Backend: b.name, Upstream: target.Upstream, Outcome: "upstream_error"}
			finishAttempt := func(status int, outcome string) {
				attempt.Status, attempt.Outcome = status, outcome
				attempt.LatMs = float64(time.Since(attemptStart).Nanoseconds()) / 1e6
				rec.AttemptLog = append(rec.AttemptLog, attempt)
			}
			resp, err := b.client.Do(req)
			if err != nil {
				budgetTimer.Stop()
				cancel()
				b.pool.RecordErr(ks)
				if r.Context().Err() != nil {
					releaseHeld()
					finishAttempt(499, "canceled")
					return
				}
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.MarkFailureStatus(ks, 0, 0)
				heldProbePool, heldProbeKey = nil, nil
				releaseHeld()
				finishAttempt(502, "upstream_error")
				lastStatus = 502
				continue
			}
			b.pool.ObserveHeaders(ks, resp.Header)
			lastStatus = resp.StatusCode
			if resp.StatusCode != http.StatusOK {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
				_ = resp.Body.Close()
				budgetTimer.Stop()
				cancel()
				retryable := isRetryableStatus(resp.StatusCode) ||
					(resp.StatusCode == 400 && balanceRe.Match(body) && !nonRetryableRe.Match(body))
				b.pool.RecordErr(ks)
				finishAttempt(resp.StatusCode, "upstream_rejected")
				if !retryable {
					releaseHeld()
					failUpstream(resp.StatusCode, safeUpstreamErrorMessage(resp.StatusCode, body, ks.Key, ks.AccountID))
					return
				}
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.MarkFailureStatus(ks, resp.StatusCode, retryAfterDuration(resp))
				heldProbePool, heldProbeKey = nil, nil
				releaseHeld()
				continue
			}
			if deliver200(resp, b, ks, target, cand.isPrimary, cloudflareEnvelope, replay, attemptStart, ctx, cancel, budgetTimer) {
				return
			}
		}
	}
	if !time.Now().Before(deadline) {
		fail(504, "retry_budget_exhausted", "upstream retry budget exhausted")
	} else {
		fail(lastStatus, "unavailable", "upstream unavailable")
	}
}

// remapBody rewrites the "model" field to the upstream model name. When
// `isMistral` is true it also normalises request shapes that Mistral
// rejects with 422 but that other backends (vercel, anthropic, ollama,
// nvidia, etc.) accept as-is. The full list of Mistral-specific
// normalisations is in the body below.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

var (
	jsonContentTypeHeader     = []string{"application/json"}[:1:1]
	accelBufferingNoHeader    = []string{"no"}[:1:1]
	cacheControlNoCacheHeader = []string{"no-cache"}[:1:1]
)

func isHopByHopHeader(k string) bool {
	switch len(k) {
	case 2:
		return k == "Te"
	case 7:
		return k == "Trailer" || k == "Upgrade"
	case 10:
		return k == "Connection" || k == "Keep-Alive"
	case 17:
		return k == "Transfer-Encoding"
	case 18:
		return k == "Proxy-Authenticate"
	case 19:
		return k == "Proxy-Authorization"
	default:
		return false
	}
}

func isCanonicalHeaderKey(k string) bool {
	if len(k) == 0 {
		return false
	}
	upper := true
	for i := range len(k) {
		c := k[i]
		if c >= 'a' && c <= 'z' {
			if upper {
				return false
			}
		} else if c >= 'A' && c <= 'Z' {
			if !upper {
				return false
			}
		} else if c < 0x21 || c > 0x7e {
			return false
		}
		upper = c == '-'
	}
	return true
}

func appendHeaderValues(dst http.Header, k string, vals []string) {
	if isCanonicalHeaderKey(k) {
		if existing, ok := dst[k]; !ok {
			dst[k] = slices.Clone(vals)
		} else {
			dst[k] = append(existing, vals...)
		}
		return
	}
	for _, v := range vals {
		dst.Add(k, v)
	}
}

func copyRequestHeaders(dst *http.Request, src *http.Request) {
	dstHdr := dst.Header
	connVals := src.Header["Connection"]
	hasConn := len(connVals) > 0
	for k, vals := range src.Header {
		if isHopByHopHeader(k) || k == "Authorization" || k == "Content-Length" || k == "Accept-Encoding" ||
			k == "Cookie" || k == "X-Api-Key" || k == "X-Csrf-Token" || (hasConn && connectionHeaderValues(connVals, k)) {
			continue
		}
		appendHeaderValues(dstHdr, k, vals)
	}
}

func connectionHeaderValues(connVals []string, name string) bool {
	for _, value := range connVals {
		for _, nominated := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(nominated), name) {
				return true
			}
		}
	}
	return false
}

func copyResponseHeaders(w http.ResponseWriter, resp *http.Response, streaming bool) {
	dstHdr := w.Header()
	connVals := resp.Header["Connection"]
	hasConn := len(connVals) > 0
	for k, vals := range resp.Header {
		if isHopByHopHeader(k) || k == "Set-Cookie" || (hasConn && connectionHeaderValues(connVals, k)) {
			continue
		}
		if streaming && k == "Content-Length" {
			continue
		}
		appendHeaderValues(dstHdr, k, vals)
	}
	if streaming {
		dstHdr["X-Accel-Buffering"] = accelBufferingNoHeader
		dstHdr["Cache-Control"] = cacheControlNoCacheHeader
	}
}

func isRetryableStatus(code int) bool {
	switch code {
	case http.StatusUnauthorized, http.StatusPaymentRequired,
		http.StatusTooManyRequests, http.StatusInternalServerError,
		http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

func retryAfterDuration(resp *http.Response) time.Duration {
	if h := resp.Header.Get("Retry-After"); h != "" {
		if secs, err := strconv.ParseInt(strings.TrimSpace(h), 10, 64); err == nil && secs > 0 {
			return time.Duration(min(secs, 3600)) * time.Second
		}
		if t, err := http.ParseTime(h); err == nil {
			if d := time.Until(t); d > 0 {
				return min(d, time.Hour)
			}
		}
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		var best time.Duration
		for _, key := range []string{
			"X-Ratelimit-Reset-Requests",
			"X-Ratelimit-Reset-Tokens",
			"Anthropic-Ratelimit-Requests-Reset",
			"Anthropic-Ratelimit-Tokens-Reset",
		} {
			if d := parseRateLimitReset(resp.Header.Get(key)); d > best {
				best = d
			}
		}
		if best > 0 {
			return min(best, time.Hour)
		}
	}
	return 0
}

func maskKey(k string) string {
	if len(k) <= 4 {
		return "****"
	}
	if len(k) == 7 && k[0] == '.' && k[1] == '.' && k[2] == '.' {
		return k
	}
	return "..." + k[len(k)-4:]
}

// randomUUID generates a version-4 UUID using crypto/rand. Used for
// X-Request-ID and x-opencode-request / x-opencode-session headers.
func randomUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	var out [36]byte
	hex.Encode(out[0:8], b[0:4])
	out[8] = '-'
	hex.Encode(out[9:13], b[4:6])
	out[13] = '-'
	hex.Encode(out[14:18], b[6:8])
	out[18] = '-'
	hex.Encode(out[19:23], b[8:10])
	out[23] = '-'
	hex.Encode(out[24:36], b[10:16])
	return string(out[:])
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return reasoningPrefix(s, n) + "..."
}

// handleMetrics exposes a live, depless JSON snapshot of all proxy activity.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	rt := s.runtime()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.metrics.Snapshot(rt.backends))
}

// usageOf supports Chat Completions, Responses, and native System One usage.
// Explicit zero usage is known; omitted token fields remain unknown.
// usageFromReader is usageOf over a stream, for spilled bodies that must
// not be materialized just to find the usage object.
