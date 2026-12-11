package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Voice endpoints are OpenAI-shaped on the outside and translated per
// provider on the inside. They share the media lifecycle (admission, key
// rotation, failover before the first client byte, policy lease, price
// snapshot, analytics) but not the chat normalization.
//
// A voice provider's base_url is the API root documented by the provider
// (https://api.fish.audio, https://api.elevenlabs.io); adapters append the
// full versioned path.

func (s *Server) handleAudioSpeech(w http.ResponseWriter, r *http.Request) {
	s.forwardVoice(w, r, "speech")
}

func (s *Server) handleAudioTranscriptions(w http.ResponseWriter, r *http.Request) {
	s.forwardVoice(w, r, "transcription")
}

func parseVoiceRequest(operation string, raw []byte, contentType string) (voiceRequest, error) {
	req := voiceRequest{raw: raw, contentType: contentType}
	if operation == "transcription" {
		if strings.TrimSpace(contentType) == "" {
			return req, errors.New("transcriptions require multipart/form-data")
		}
		mediaType, params, err := mime.ParseMediaType(contentType)
		if err != nil {
			return req, errors.New("invalid content type")
		}
		if mediaType != "multipart/form-data" {
			return req, errors.New("transcriptions require multipart/form-data")
		}
		return parseVoiceMultipartWithBoundary(raw, contentType, params["boundary"])
	}
	if contentType != "" && contentType != "application/json" && strings.TrimSpace(contentType) != "" {
		mediaType, _, err := mime.ParseMediaType(contentType)
		if err != nil {
			return req, errors.New("invalid content type")
		}
		if mediaType != "application/json" {
			return req, errors.New("speech requires application/json")
		}
	}
	var body struct {
		Model          string   `json:"model"`
		Input          string   `json:"input"`
		Voice          string   `json:"voice"`
		ResponseFormat string   `json:"response_format"`
		Speed          *float64 `json:"speed"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return req, errors.New("invalid request JSON")
	}
	req.model, req.input, req.voice, req.responseFormat, req.speed = body.Model, body.Input, body.Voice, body.ResponseFormat, body.Speed
	if req.model == "" || strings.TrimSpace(req.input) == "" {
		return req, errors.New("model and input are required")
	}
	if req.speed != nil && (*req.speed < 0.25 || *req.speed > 4) {
		return req, errors.New("speed must be between 0.25 and 4")
	}
	return req, nil
}

func parseVoiceMultipart(raw []byte, contentType string) (voiceRequest, error) {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		return voiceRequest{raw: raw, contentType: contentType}, errors.New("invalid multipart content type")
	}
	return parseVoiceMultipartWithBoundary(raw, contentType, params["boundary"])
}

func parseVoiceMultipartWithBoundary(raw []byte, contentType, boundary string) (voiceRequest, error) {
	req := voiceRequest{raw: raw, contentType: contentType}
	if boundary == "" {
		return req, errors.New("invalid multipart content type")
	}
	mr := multipart.NewReader(bytes.NewReader(raw), boundary)
	var seen uint8
	parts := 0
	for {
		p, e := mr.NextRawPart()
		if e == io.EOF {
			break
		}
		if e != nil {
			return req, errors.New("malformed multipart form")
		}
		parts++
		if parts > 64 {
			return req, errors.New("too many multipart parts")
		}
		name := p.FormName()
		if name == "" {
			return req, errors.New("multipart field name required")
		}
		var bit uint8
		switch name {
		case "model":
			bit = 1 << 0
		case "language":
			bit = 1 << 1
		case "response_format":
			bit = 1 << 2
		}
		if bit != 0 {
			if seen&bit != 0 || p.FileName() != "" {
				return req, errors.New("duplicate or invalid multipart metadata")
			}
			seen |= bit
			b, e := io.ReadAll(io.LimitReader(p, 1025))
			if e != nil || len(b) > 1024 {
				return req, errors.New("multipart metadata too large")
			}
			v := string(b)
			switch name {
			case "model":
				req.model = v
			case "language":
				req.language = v
			case "response_format":
				req.responseFormat = v
			}
		} else if _, e = io.Copy(io.Discard, p); e != nil {
			return req, errors.New("malformed multipart body")
		}
	}
	if req.model == "" {
		return req, errors.New("model is required")
	}
	switch req.responseFormat {
	case "", "json", "text", "verbose_json":
	default:
		return req, fmt.Errorf("response_format %q is not supported", req.responseFormat)
	}
	return req, nil
}

// forwardVoice is the linear voice pipeline. It deliberately does not go
// through forwardMedia: audio responses are binary, the model may live in a
// header, and transcription responses are translated JSON.
func (s *Server) forwardVoice(w http.ResponseWriter, r *http.Request, operation string) {
	tw := &trackingResponseWriter{ResponseWriter: w}
	w = tw
	start := time.Now()
	rt := s.runtime()
	limits := rt.cfg.Limits
	limits.applyDefaults()
	endpoint := "/audio/transcriptions"
	if operation == "speech" {
		endpoint = "/audio/speech"
	}
	id := randomUUID()
	w.Header().Set("X-Request-ID", id)
	rec := ReqRecord{TS: nowMs(), ID: id, IP: clientIP(r), UA: truncate(r.Header.Get("User-Agent"), 60),
		Status: http.StatusBadRequest, Outcome: "invalid_request", Endpoint: strings.TrimPrefix(endpoint, "/")}
	if identity := ClientIdentityFromRequest(r); identity != nil {
		rec.ClientKeyID, rec.ClientName = identity.ID, identity.Name
	}
	var lease *ClientLease
	var selectedPrice *MediaPriceSnapshot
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
		aborted := false
		if p := recover(); p != nil {
			if p == http.ErrAbortHandler {
				aborted = true
			} else {
				rec.OK, rec.Status, rec.Outcome = false, 500, "internal_error"
				rec.ErrMsg = "gateway internal error"
				log.Printf("[panic] request=%s endpoint=%s recovered: %v", rec.ID, endpoint, p)
				if tw, ok := w.(*trackingResponseWriter); ok && !tw.wrote {
					proxyError(w, 500, "gateway internal error")
				}
			}
		}
		if !rec.OK && !aborted && r.Context().Err() != nil {
			rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = false, 499, "canceled", "client canceled"
		}
		rec.LatMs = float64(time.Since(start).Nanoseconds()) / 1e6
		rec.Failover = max(0, len(rec.AttemptLog)-1)
		if lease != nil {
			lease.Finish(0, true)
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
			s.recent.Add(rec)
		}
		if s.hub.HasSubscribers() {
			s.hub.Publish(map[string]any{"type": "req", "req": rec})
		}
		if aborted {
			panic(http.ErrAbortHandler)
		}
	}()
	fail := func(status int, outcome, message string) {
		rec.Status, rec.Outcome, rec.ErrMsg = status, outcome, message
		if r.Context().Err() == nil && !tw.wrote {
			proxyError(w, status, message)
		}
	}
	failUpstream := func(status int, clientMessage string) {
		rec.Status, rec.Outcome, rec.ErrMsg = status, "upstream_rejected", defaultUpstreamRejectedMsg
		if clientMessage == "" {
			clientMessage = defaultUpstreamRejectedMsg
		}
		if r.Context().Err() == nil && !tw.wrote {
			proxyError(w, status, clientMessage)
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
	if encoding := r.Header.Get("Content-Encoding"); encoding != "" && !strings.EqualFold(encoding, "identity") {
		fail(415, "invalid_request", "voice requests require uncompressed bodies")
		return
	}
	if err := s.acquireGateway(r.Context(), limits); err != nil {
		w.Header().Set("Retry-After", "1")
		fail(503, "overloaded", "gateway capacity unavailable")
		return
	}
	defer s.releaseGateway()
	controller := http.NewResponseController(tw.ResponseWriter)
	_ = controller.SetReadDeadline(time.Now().Add(time.Duration(limits.QueueTimeoutSeconds) * time.Second))
	r.Body = http.MaxBytesReader(tw.ResponseWriter, r.Body, limits.MaxAudioBodyBytes)
	raw, err := readRequestBody(r.Body, r.ContentLength, limits.MaxAudioBodyBytes)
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
	voice, err := parseVoiceRequest(operation, raw, r.Header.Get("Content-Type"))
	if err != nil {
		fail(400, "invalid_request", err.Error())
		return
	}
	rec.Model = voice.model
	mapped, configured := rt.cfg.ModelMap[rec.Model]
	if !configured || rec.Model == "" || rt.cfg.DisabledModels[rec.Model] {
		fail(404, "model_unavailable", "unknown or disabled model")
		return
	}
	if !modelSupportsOperation(rt.cfg, rec.Model, operation) {
		fail(404, "model_unavailable", "model does not support this endpoint")
		return
	}
	primary := primaryTarget(rt.cfg, mapped)
	if b := rt.backends[primary.Backend]; b != nil {
		if _, _, _, err := inferenceTarget(b.baseURL, b.apiFormat, primary.Upstream, endpoint); err != nil {
			fail(400, "incompatible_endpoint", err.Error())
			return
		}
	}
	if s.security != nil {
		var policy *PolicyError
		lease, policy = s.security.AcquireClient(r, rec.Model, 0)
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

	deadline := time.Now().Add(time.Duration(limits.RetryBudgetSeconds) * time.Second)
	policy := modelRoutePolicy(rt.cfg, rec.Model)
	candidates := buildCandidateRoutes(primary, rt.cfg.ModelRoutes[rec.Model], rt, policy, &s.routeRR)
	rec.AttemptLog = make([]RequestAttempt, 0, limits.MaxAttempts)
	attempts := 0
	var previousBackend *backend
	var previousKey *KeyState
	lastStatus := http.StatusServiceUnavailable
	primaryFormat := ""
	if b := rt.backends[primary.Backend]; b != nil {
		primaryFormat = normalizedVoiceFormat(b.apiFormat)
	}
	for _, cand := range candidates {
		target := cand.target
		b := rt.backends[target.Backend]
		if b == nil || target.Upstream == "" {
			continue
		}
		if p := rt.cfg.Providers[target.Backend]; p != nil && p.Disabled {
			continue
		}
		// Voice ids and parameters are provider-specific: a cross-format
		// fallback would silently send an ElevenLabs voice id to Fish.
		if normalizedVoiceFormat(b.apiFormat) != primaryFormat || !supportsVoiceFormat(b.apiFormat) {
			continue
		}
		if !cand.isPrimary && !targetSupportsOperation(rt.cfg, target, operation) {
			continue
		}
		adapter, err := voiceAdapterFor(b.apiFormat)
		if err != nil {
			continue
		}
		upstream, err := encodeVoice(adapter, operation, voice, target.Upstream)
		if err != nil {
			fail(400, "invalid_request", err.Error())
			return
		}
		upstreamURL := voiceUpstreamURL(b.baseURL, upstream.path)
		if upstream.query != nil {
			upstreamURL += "?" + upstream.query.Encode()
		}
		tried := make(map[credentialKey]bool, min(b.pool.Count(), limits.MaxAttempts))
		for attempts < limits.MaxAttempts && time.Now().Before(deadline) && r.Context().Err() == nil {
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
			selectedPrice = rt.mediaPrices[rec.Model]
			if !cand.isPrimary {
				selectedPrice = rt.targetMediaPrices[target.key()]
			}
			if selectedPrice == nil {
				selectedPrice = &MediaPriceSnapshot{}
			}
			rec.PriceSnapshot = selectedPrice
			attemptStart := time.Now()
			ctx, cancel := context.WithCancel(r.Context())
			budgetTimer := time.AfterFunc(time.Until(deadline), cancel)
			upURL := strings.ReplaceAll(upstreamURL, "%ACCOUNT%", ks.AccountID)
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, upURL, bytes.NewReader(upstream.body))
			if err != nil {
				budgetTimer.Stop()
				cancel()
				releaseHeld()
				fail(502, "upstream_error", "invalid upstream configuration")
				return
			}
			req.Header.Set("X-Request-ID", id)
			req.Header.Set("Content-Type", upstream.contentType)
			req.Header.Set("Accept", "*/*")
			for k, vals := range upstream.header {
				for _, v := range vals {
					req.Header.Set(k, v)
				}
			}
			if !b.noAuth {
				b.setAuthHeader(req.Header, ks.Key)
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
				// A transport error may mean the provider already started
				// generating (and billing); retrying could pay twice.
				fail(502, "upstream_error", "upstream request failed; generation may have started")
				return
			}
			b.pool.ObserveHeaders(ks, resp.Header)
			lastStatus = resp.StatusCode
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
				_ = resp.Body.Close()
				budgetTimer.Stop()
				cancel()
				retryable := mediaRetryable(resp.StatusCode, operation)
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
			// Retry budget applies only until the upstream accepts the request;
			// post-200 body delivery is bounded by idleTimeout and maxPost200Duration.
			if !budgetTimer.Stop() || ctx.Err() != nil {
				_ = resp.Body.Close()
				cancel()
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(502, "interrupted")
				lastStatus = 502
				fail(502, "upstream_error", "upstream accepted the request; generation may have started")
				return
			}
			if upstreamID := resp.Header.Get("X-Request-ID"); len(upstreamID) <= 128 && !strings.ContainsAny(upstreamID, "\r\n") {
				rec.UpstreamRequestID = upstreamID
			}
			idleTimeout := time.Duration(limits.StreamIdleTimeoutSeconds) * time.Second
			if operation == "speech" {
				absTimer := time.AfterFunc(maxPost200Duration, cancel)
				res := streamBinaryAudio(w, controller, resp, id, idleTimeout, cancel)
				absTimer.Stop()
				cancel()
				_ = controller.SetWriteDeadline(time.Time{})
				if res.clientErr {
					// Upstream already returned 200 and delivered audio; bill the
					// input characters and credit the route/key before recording 499.
					b.route.Observe(time.Since(attemptStart), true)
					rec.Characters = upstream.billedChars
					rec.AudioBytes = res.bytes
					rec.UsageSource = "client"
					rec.Cost, rec.CostKnown, rec.CostSource = selectedPrice.voiceCost(operation, upstream.billedChars, nil)
					b.pool.RecordSuccess(ks, 0, 0, 0, rec.Cost)
					heldProbePool, heldProbeKey = nil, nil
					releaseHeld()
					rec.Status, rec.Outcome, rec.ErrMsg = 499, "canceled", "client write failed"
					finishAttempt(resp.StatusCode, "completed")
					return
				}
				if res.upstreamErr {
					committed := tw.wrote
					b.route.Observe(time.Since(attemptStart), false)
					b.pool.RecordErr(ks)
					releaseHeld()
					finishAttempt(502, "interrupted")
					lastStatus = 502
					fail(502, "upstream_error", "upstream audio stream interrupted; generation may have completed")
					if committed {
						// Abort the already-committed HTTP response so the client
						// sees a transport error instead of clean EOF on truncated audio.
						panic(http.ErrAbortHandler)
					}
					return
				}
				b.route.Observe(time.Since(attemptStart), true)
				rec.Characters = upstream.billedChars
				rec.AudioBytes = res.bytes
				rec.UsageSource = "client"
				rec.Cost, rec.CostKnown, rec.CostSource = selectedPrice.voiceCost(operation, upstream.billedChars, nil)
				b.pool.RecordSuccess(ks, 0, 0, 0, rec.Cost)
				heldProbePool, heldProbeKey = nil, nil
				releaseHeld()
				rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = true, resp.StatusCode, "completed", ""
				finishAttempt(resp.StatusCode, "completed")
				return
			}
			// Transcription: the upstream body is JSON and must be fully read
			// before anything is written to the client.
			idle := newIdleReader(resp.Body, idleTimeout, cancel)
			absTimer := time.AfterFunc(maxPost200Duration, cancel)
			sb, rerr := readSpillBodyWithHint(io.LimitReader(idle, maxNonStreamBody+1), resp.ContentLength)
			absTimer.Stop()
			_ = idle.Close()
			cancel()
			if rerr == nil && sb.size > maxNonStreamBody {
				rerr = errors.New("upstream response too large")
			}
			var out []byte
			var audioSeconds *float64
			if rerr == nil {
				var body []byte
				body, rerr = sb.bytes()
				if rerr == nil {
					out, audioSeconds, rerr = adapter.decodeTranscription(body, voice.responseFormat)
				}
			}
			sb.close()
			if rerr != nil {
				b.route.Observe(time.Since(attemptStart), false)
				b.pool.RecordErr(ks)
				releaseHeld()
				finishAttempt(502, "interrupted")
				lastStatus = 502
				fail(502, "upstream_error", "upstream transcription failed")
				return
			}
			b.route.Observe(time.Since(attemptStart), true)
			rec.AudioSeconds = audioSeconds
			if audioSeconds != nil {
				rec.UsageSource = "provider"
			} else {
				rec.UsageSource = "unknown"
			}
			rec.Cost, rec.CostKnown, rec.CostSource = selectedPrice.voiceCost(operation, 0, audioSeconds)
			b.pool.RecordSuccess(ks, 0, 0, 0, rec.Cost)
			heldProbePool, heldProbeKey = nil, nil
			releaseHeld()
			contentType := "application/json"
			if voice.responseFormat == "text" {
				contentType = "text/plain; charset=utf-8"
			}
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("X-Request-ID", id)
			w.WriteHeader(http.StatusOK)
			_ = controller.SetWriteDeadline(time.Now().Add(idleTimeout))
			_, writeErr := w.Write(out)
			_ = controller.SetWriteDeadline(time.Time{})
			if writeErr != nil {
				rec.Status, rec.Outcome, rec.ErrMsg = 499, "canceled", "client write failed"
				finishAttempt(resp.StatusCode, "completed")
				return
			}
			rec.OK, rec.Status, rec.Outcome, rec.ErrMsg = true, resp.StatusCode, "completed", ""
			finishAttempt(resp.StatusCode, "completed")
			return
		}
	}
	if !time.Now().Before(deadline) {
		fail(504, "retry_budget_exhausted", "upstream retry budget exhausted")
	} else {
		fail(lastStatus, "unavailable", "upstream unavailable")
	}
}

// encodeVoice dispatches to the adapter for the operation.
func encodeVoice(a voiceAdapter, operation string, req voiceRequest, upstreamModel string) (*voiceUpstream, error) {
	if operation == "transcription" {
		return a.encodeTranscription(req, upstreamModel)
	}
	return a.encodeSpeech(req, upstreamModel)
}

// voiceUpstreamURL joins the provider root and the adapter path without
// doubling separators or a trailing /v1 segment.
func voiceUpstreamURL(baseURL, path string) string {
	base := strings.TrimRight(baseURL, "/")
	cleanPath := "/" + strings.TrimLeft(path, "/")
	if strings.HasSuffix(base, "/v1") && (cleanPath == "/v1" || strings.HasPrefix(cleanPath, "/v1/")) {
		base = strings.TrimSuffix(base, "/v1")
	}
	return base + cleanPath
}
