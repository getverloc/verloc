package server

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"time"
)

// ---------------------------------------------------------------------------
// SSE translation: OpenAI chat.completion.chunk → Anthropic Messages events
// ---------------------------------------------------------------------------

// anthropicStreamState tracks where we are in the Anthropic event sequence:
// message_start once, then content_block_start/delta/stop around each block,
// and message_delta + message_stop at the end. Block indices are implicit in
// the emitted events' index fields.
type anthropicStreamState struct {
	model   string
	msgID   string
	started bool
	// block bookkeeping
	blockIndex int
	blockType  string // "text" | "thinking" | "tool_use"
	toolOpen   bool
	textOpen   bool
	thinkOpen  bool
	toolID   string
	toolName string
	// completion bookkeeping
	stopReason *string
	inputTok   uint64
	outputTok  uint64
	cacheTok   uint64
	usageKnown bool
	// reusable SSE frame buffer (owned by streamCopyAnthropic when buffered=true)
	outBuf   []byte
	buffered bool
}

func newAnthropicStreamState(model string) *anthropicStreamState {
	return &anthropicStreamState{model: model, msgID: "msg_" + randomUUID()}
}

// writeAnthropicEvent marshals one SSE event and writes it to the writer.
// Client write errors are wrapped in *streamClientError so forward() classifies
// client disconnects as 499 canceled rather than 502 upstream interruption.
func writeAnthropicEvent(w http.ResponseWriter, event string, payload any) error {
	var tmp anthropicStreamState
	return tmp.emitEvent(w, event, payload)
}

func (a *anthropicStreamState) flushBuf(w http.ResponseWriter) error {
	if len(a.outBuf) == 0 {
		return nil
	}
	_, err := w.Write(a.outBuf)
	a.outBuf = a.outBuf[:0]
	if err != nil {
		return &streamClientError{err}
	}
	return nil
}

func (a *anthropicStreamState) emitEvent(w http.ResponseWriter, event string, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	a.outBuf = append(a.outBuf, "event: "...)
	a.outBuf = append(a.outBuf, event...)
	a.outBuf = append(a.outBuf, "\ndata: "...)
	a.outBuf = append(a.outBuf, b...)
	a.outBuf = append(a.outBuf, "\n\n"...)
	if !a.buffered || len(a.outBuf) >= sseCoalesceFlushBytes {
		return a.flushBuf(w)
	}
	return nil
}

func (a *anthropicStreamState) emitDeltaQuoted(w http.ResponseWriter, deltaType, fieldName string, quoted []byte) error {
	a.outBuf = append(a.outBuf, "event: content_block_delta\ndata: {\"delta\":{\""...)
	a.outBuf = append(a.outBuf, fieldName...)
	a.outBuf = append(a.outBuf, "\":"...)
	a.outBuf = append(a.outBuf, quoted...)
	a.outBuf = append(a.outBuf, ",\"type\":\""...)
	a.outBuf = append(a.outBuf, deltaType...)
	a.outBuf = append(a.outBuf, "\"},\"index\":"...)
	a.outBuf = strconv.AppendInt(a.outBuf, int64(a.blockIndex), 10)
	a.outBuf = append(a.outBuf, ",\"type\":\"content_block_delta\"}\n\n"...)
	if !a.buffered || len(a.outBuf) >= sseCoalesceFlushBytes {
		return a.flushBuf(w)
	}
	return nil
}

// messageStart is emitted exactly once before the first content.
func (a *anthropicStreamState) messageStart() map[string]any {
	return map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id":            a.msgID,
			"type":          "message",
			"role":          "assistant",
			"model":         a.model,
			"content":       []any{},
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage": map[string]any{
				"input_tokens":                a.inputTok,
				"output_tokens":               0,
				"cache_creation_input_tokens": 0,
				"cache_read_input_tokens":     0,
			},
		},
	}
}

// beginBlock opens the next content block if the type changed, closing the
// previous one first. Consecutive same-type deltas reuse the open block.
func (a *anthropicStreamState) beginBlock(w http.ResponseWriter, kind string) error {
	if !a.started {
		if err := a.emitEvent(w, "message_start", a.messageStart()); err != nil {
			return err
		}
		a.started = true
	}
	if a.blockType == kind && (a.textOpen || a.thinkOpen || a.toolOpen) {
		return nil
	}
	if err := a.closeBlock(w); err != nil {
		return err
	}
	switch kind {
	case "text":
		a.textOpen = true
	case "thinking":
		a.thinkOpen = true
	case "tool_use":
		a.toolOpen = true
	}
	a.blockType = kind
	block := map[string]any{"type": "content_block_start", "index": a.blockIndex, "content_block": map[string]any{"type": kind}}
	if kind == "tool_use" {
		block["content_block"] = map[string]any{"type": "tool_use", "id": a.toolID, "name": a.toolName, "input": map[string]any{}}
	}
	if kind == "text" {
		block["content_block"] = map[string]any{"type": "text", "text": ""}
	}
	if kind == "thinking" {
		block["content_block"] = map[string]any{"type": "thinking", "thinking": ""}
	}
	return a.emitEvent(w, "content_block_start", block)
}

// closeBlock emits content_block_stop for the open block, if any.
func (a *anthropicStreamState) closeBlock(w http.ResponseWriter) error {
	if !a.textOpen && !a.thinkOpen && !a.toolOpen {
		return nil
	}
	if err := a.emitEvent(w, "content_block_stop", map[string]any{"type": "content_block_stop", "index": a.blockIndex}); err != nil {
		return err
	}
	a.textOpen, a.thinkOpen, a.toolOpen = false, false, false
	a.blockIndex++
	a.blockType = ""
	return nil
}

// finish writes message_delta (stop reason + usage) and message_stop. It
// must be the last thing written on a successful stream.
func (a *anthropicStreamState) finish(w http.ResponseWriter) error {
	if !a.started {
		if err := a.emitEvent(w, "message_start", a.messageStart()); err != nil {
			return err
		}
		a.started = true
	}
	if err := a.closeBlock(w); err != nil {
		return err
	}
	stop, _ := anthropicStop(a.stopReason, a.model)
	if err := a.emitEvent(w, "message_delta", map[string]any{
		"type": "message_delta",
		"delta": map[string]any{
			"stop_reason":   *stop,
			"stop_sequence": nil,
		},
		"usage": map[string]any{
			"input_tokens":            a.inputTok,
			"output_tokens":           a.outputTok,
			"cache_read_input_tokens": a.cacheTok,
		},
	}); err != nil {
		return err
	}
	return a.emitEvent(w, "message_stop", map[string]any{"type": "message_stop"})
}

// emitPing writes an SSE comment ping. Claude Code's idle watchdog measures
// inter-byte gaps, and OpenAI upstreams do not send pings of their own.
func emitPing(w http.ResponseWriter) error {
	if _, err := w.Write([]byte("event: ping\ndata: {\"type\":\"ping\"}\n\n")); err != nil {
		return &streamClientError{err}
	}
	return nil
}

// ingestChunk translates one OpenAI SSE data payload into Anthropic events.
// The payload may be a chat chunk or a Responses event; only chat chunks are
// translated, everything else is ignored.
func (a *anthropicStreamState) ingestChunk(w http.ResponseWriter, payload []byte, model string) error {
	return a.ingestChunkWithUsage(w, payload, model, false, 0, 0, 0, false)
}

func (a *anthropicStreamState) ingestChunkWithUsage(w http.ResponseWriter, payload []byte, model string, usageParsed bool, uIn, uOut, uCache uint64, uKnown bool) error {
	if contentQuoted, reasonQuoted, handled := parseSimpleChatDelta(payload); handled {
		if len(contentQuoted) > 0 {
			if err := a.beginBlock(w, "text"); err != nil {
				return err
			}
			if err := a.emitDeltaQuoted(w, "text_delta", "text", contentQuoted); err != nil {
				return err
			}
		}
		if len(reasonQuoted) > 0 {
			if err := a.beginBlock(w, "thinking"); err != nil {
				return err
			}
			if err := a.emitDeltaQuoted(w, "thinking_delta", "thinking", reasonQuoted); err != nil {
				return err
			}
		}
		a.applyUsage(payload, usageParsed, uIn, uOut, uCache, uKnown)
		return nil
	}
	var chunk struct {
		Type    string `json:"type"` // set on Responses events; absent on chat
		Choices []struct {
			Delta struct {
				Role      string `json:"role"`
				Content   string `json:"content"`
				Reason    string `json:"reasoning_content"`
				Reason2   string `json:"reasoning"`
				ToolCalls []struct {
					Index    *int   `json:"index"`
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
			FinishReason *string `json:"finish_reason"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(payload, &chunk); err != nil {
		return nil // not JSON we understand; ignore (byte passthrough is already handled upstream)
	}
	if chunk.Type != "" {
		return nil // Responses API event, not a chat chunk
	}
	if len(chunk.Choices) == 0 {
		// Usage-only chunk (stream_options.include_usage sends an empty-
		// choices chunk with usage last).
		a.applyUsage(payload, usageParsed, uIn, uOut, uCache, uKnown)
		return nil
	}
	choice := chunk.Choices[0]
	if choice.FinishReason != nil {
		a.stopReason = choice.FinishReason
	}
	d := choice.Delta
	if d.Content != "" {
		if err := a.beginBlock(w, "text"); err != nil {
			return err
		}
		if err := a.emitEvent(w, "content_block_delta", map[string]any{
			"type":  "content_block_delta",
			"index": a.blockIndex,
			"delta": map[string]any{"type": "text_delta", "text": d.Content},
		}); err != nil {
			return err
		}
	}
	thinking := d.Reason
	if thinking == "" {
		thinking = d.Reason2
	}
	if thinking != "" {
		if err := a.beginBlock(w, "thinking"); err != nil {
			return err
		}
		if err := a.emitEvent(w, "content_block_delta", map[string]any{
			"type":  "content_block_delta",
			"index": a.blockIndex,
			"delta": map[string]any{"type": "thinking_delta", "thinking": thinking},
		}); err != nil {
			return err
		}
	}
	for _, tc := range d.ToolCalls {
		// A tool call opens a fresh block (consecutive tool deltas for the
		// same call continue it). We detect a new call by id or name.
		if a.toolOpen && (tc.ID != "" && tc.ID != a.toolID || tc.Function.Name != "" && tc.Function.Name != a.toolName) {
			if err := a.closeBlock(w); err != nil {
				return err
			}
		}
		if !a.toolOpen {
			a.toolID = tc.ID
			a.toolName = tc.Function.Name
			if err := a.beginBlock(w, "tool_use"); err != nil {
				return err
			}
		}
		if tc.ID != "" {
			a.toolID = tc.ID
		}
		if tc.Function.Name != "" {
			a.toolName = tc.Function.Name
		}
		if err := a.emitEvent(w, "content_block_delta", map[string]any{
			"type":  "content_block_delta",
			"index": a.blockIndex,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": tc.Function.Arguments},
		}); err != nil {
			return err
		}
	}
	a.applyUsage(payload, usageParsed, uIn, uOut, uCache, uKnown)
	return nil
}

// ingestUsage extracts usage from a chunk payload if present.
func (a *anthropicStreamState) applyUsage(payload []byte, parsed bool, in, out, cache uint64, known bool) {
	if !parsed {
		if !bytes.Contains(payload, usageMarker) {
			return
		}
		in, out, cache, known = usageOf(payload)
	}
	if known {
		a.inputTok, a.outputTok, a.cacheTok = in, out, cache
		a.usageKnown = true
	}
}

// streamCopyAnthropic reads an OpenAI SSE stream from src and writes the
// translated Anthropic event sequence to w. It mirrors streamCopyWithUsage:
// usage extraction, TTFT, terminal detection, and per-event flush behavior.
// Returns the same error contract as streamCopyWithUsage (nil on success,
// streamClientError on client write failure, io.ErrUnexpectedEOF on truncation).
func streamCopyAnthropic(w http.ResponseWriter, src io.Reader, model string, onUsage func(in, out, cache uint64), onFirst func()) error {
	state := newAnthropicStreamState(model)
	bufPtr := sseEventBufPool.Get().(*[]byte)
	state.outBuf = (*bufPtr)[:0]
	state.buffered = true
	defer func() {
		if cap(state.outBuf) <= maxPooledBufCap {
			*bufPtr = state.outBuf[:0]
			sseEventBufPool.Put(bufPtr)
		}
	}()

	br := sseReaderPool.Get().(*bufio.Reader)
	br.Reset(src)
	defer func() {
		br.Reset(nil)
		sseReaderPool.Put(br)
	}()
	var lineScratch []byte

	terminal, finished := false, false
	flusher, _ := w.(http.Flusher)
	flushErr, hasFlushErr := w.(interface{ FlushError() error })
	// lastPing bounds the gap between client-visible events so Claude
	// Code's streaming idle watchdog is not tripped by long thinking
	// pauses upstream. 15s is comfortably under the 60s default watchdog.
	lastPing := time.Now()
	flush := func() error {
		if err := state.flushBuf(w); err != nil {
			return err
		}
		if hasFlushErr {
			if err := flushErr.FlushError(); err != nil {
				return &streamClientError{err}
			}
		} else if flusher != nil {
			flusher.Flush()
		}
		return nil
	}
	maybePing := func() error {
		if time.Since(lastPing) < 15*time.Second {
			return nil
		}
		lastPing = time.Now()
		if err := state.flushBuf(w); err != nil {
			return err
		}
		return emitPing(w)
	}
	for {
		line, nextScratch, eof, err := readSSELine(br, lineScratch, maxSSELineBytes)
		lineScratch = nextScratch
		if err != nil {
			return err
		}
		if eof {
			break
		}
		if bytes.HasPrefix(line, sseDataPrefix) {
			data := bytes.TrimSpace(line[len(sseDataPrefix):])
			if bytes.Equal(data, sseDonePayload) {
				terminal = true
			} else if len(data) > 0 {
				if needsSSEEventParse(data) {
					var event struct {
						Type    string          `json:"type"`
						Error   json.RawMessage `json:"error"`
						Choices []struct {
							Finish *string `json:"finish_reason"`
						} `json:"choices"`
					}
					if json.Unmarshal(data, &event) == nil {
						if event.Type == "response.completed" {
							terminal = true
						}
						if len(event.Error) > 0 && string(event.Error) != "null" {
							terminal = true
						}
						for _, c := range event.Choices {
							if c.Finish != nil {
								finished = true
							}
						}
					}
				}
				var uIn, uOut, uCache uint64
				usageParsed, uKnown := false, false
				if bytes.Contains(data, usageMarker) {
					usageParsed = true
					uIn, uOut, uCache, uKnown = usageOf(data)
					if uKnown && onUsage != nil {
						onUsage(uIn, uOut, uCache)
					}
				}
				if !terminal {
					if err := state.ingestChunkWithUsage(w, data, model, usageParsed, uIn, uOut, uCache, uKnown); err != nil {
						return err
					}
				}
			}
			firstChunk := false
			if onFirst != nil {
				onFirst()
				onFirst = nil
				firstChunk = true
			}
			if firstChunk || terminal || br.Buffered() == 0 || len(state.outBuf) >= sseCoalesceFlushBytes {
				if err := flush(); err != nil {
					return err
				}
			}
			// Idle-gap pings: only meaningful once the message has started
			// (a ping before message_start is harmless but noisy).
			if state.started {
				if err := maybePing(); err != nil {
					return err
				}
			}
		}
		if terminal {
			// Drain complete: close out the message.
			if err := state.finish(w); err != nil {
				return err
			}
			return flush()
		}
	}
	if !terminal && !finished {
		return io.ErrUnexpectedEOF
	}
	if err := state.finish(w); err != nil {
		return err
	}
	return flush()
}
