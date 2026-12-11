package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"hash"
	"log"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

// decodeChunkMap decodes one JSON object with UseNumber so integers above
// 2^53 and high-precision floats survive a decode→marshal round trip
// byte-faithfully (plain Unmarshal into map[string]any silently reformats
// them through float64).
func decodeChunkMap(payload []byte) (map[string]any, bool) {
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.UseNumber()
	var chunk map[string]any
	if err := dec.Decode(&chunk); err != nil {
		return nil, false
	}
	return chunk, true
}

const (
	maxReasoningEntries = 256
	maxReasoningBytes   = 512 * 1024
)

// Replay is private to an authenticated principal, public model, actual route,
// and the complete history ending in an exact assistant tool-call turn.
type reasoningScope struct {
	clientID, model, provider, upstream string
}

type reasoningKey struct {
	scope   reasoningScope
	history [sha256.Size]byte
}

type reasoningContext struct {
	key   reasoningKey
	valid bool
}

type reasoningCache struct {
	mu    sync.Mutex
	m     map[reasoningKey]string
	order []reasoningKey
	max   int
}

func newReasoningCache(max int) *reasoningCache {
	if max <= 0 {
		max = maxReasoningEntries
	}
	return &reasoningCache{m: make(map[reasoningKey]string, max), max: max}
}

func (c *reasoningCache) put(key reasoningKey, text string) {
	if c == nil || key.scope.clientID == "" || text == "" {
		return
	}
	if len(text) > maxReasoningBytes {
		// Do not retain an oversized decoded response's backing string.
		text = strings.Clone(reasoningPrefix(text, maxReasoningBytes))
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[key]; !ok {
		if len(c.order) >= c.max {
			old := c.order[0]
			c.order = c.order[1:]
			delete(c.m, old)
		}
		c.order = append(c.order, key)
	}
	c.m[key] = text
}

func (c *reasoningCache) get(key reasoningKey) string {
	if c == nil || key.scope.clientID == "" {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[key]
}

// Nil, omitted and empty assistant content are protocol-equivalent. Function
// names/arguments and every preceding user/tool message remain fingerprinted.
func reasoningHistoryNext(previous [sha256.Size]byte, message map[string]any) [sha256.Size]byte {
	h := sha256.New()
	return reasoningHistoryNextWith(h, json.NewEncoder(h), previous, message)
}

func reasoningHistoryNextWith(h hash.Hash, enc *json.Encoder, previous [sha256.Size]byte, message map[string]any) [sha256.Size]byte {
	isAssistant := stringField(message, "role") == "assistant"
	canonical := message
	if isAssistant {
		canonical = make(map[string]any, len(message))
		for k, v := range message {
			if k != "reasoning" && k != "reasoning_content" && v != nil {
				canonical[k] = v
			}
		}
		if text, ok := canonical["content"].(string); ok && text == "" {
			delete(canonical, "content")
		}
		if calls, ok := message["tool_calls"].([]any); ok {
			normalized := make([]any, 0, len(calls))
			for _, call := range calls {
				tc, ok := call.(map[string]any)
				if !ok {
					normalized = append(normalized, call)
					continue
				}
				copied := make(map[string]any, len(tc))
				for k, v := range tc {
					if k != "index" {
						copied[k] = v
					}
				}
				if stringField(copied, "type") == "" {
					copied["type"] = "function"
				}
				normalized = append(normalized, copied)
			}
			canonical["tool_calls"] = normalized
		}
	} else {
		_, hasR := message["reasoning"]
		_, hasRC := message["reasoning_content"]
		if hasR || hasRC {
			canonical = make(map[string]any, len(message))
			for k, v := range message {
				if k != "reasoning" && k != "reasoning_content" {
					canonical[k] = v
				}
			}
		}
	}
	h.Reset()
	_, _ = h.Write(previous[:])
	_ = enc.Encode(canonical)
	var digest [sha256.Size]byte
	h.Sum(digest[:0])
	return digest
}

type rawJSONKV struct {
	key []byte
	val []byte
}

var (
	jsonFunctionStringBytes = []byte(`"function"`)
	jsonTypeKeyBytes        = []byte("type")
	jsonEmptyStringBytes    = []byte(`""`)
)

func hasHTMLSpecial(b []byte) bool {
	return bytes.IndexByte(b, '<') >= 0 || bytes.IndexByte(b, '>') >= 0 || bytes.IndexByte(b, '&') >= 0
}

// isCanonicalJSONString reports whether a validated JSON string token raw
// (including surrounding quotes) is byte-for-byte identical to what
// encoding/json.Encoder (with default HTML escaping) outputs.
func isCanonicalJSONString(raw []byte) bool {
	if len(raw) < 2 || raw[0] != '"' || raw[len(raw)-1] != '"' {
		return false
	}
	inner := raw[1 : len(raw)-1]
	for i := 0; i < len(inner); i++ {
		c := inner[i]
		if c < 0x20 || c >= 0x80 || c == '<' || c == '>' || c == '&' {
			return false
		}
		if c == '\\' {
			i++
			if i >= len(inner) {
				return false
			}
			switch inner[i] {
			case '"', '\\', 'n', 'r', 't':
			default:
				return false
			}
		}
	}
	return true
}

func sortUniqueRawKVs(kvs []rawJSONKV) bool {
	for i := 1; i < len(kvs); i++ {
		cur := kvs[i]
		j := i - 1
		for j >= 0 && bytes.Compare(kvs[j].key, cur.key) > 0 {
			kvs[j+1] = kvs[j]
			j--
		}
		kvs[j+1] = cur
	}
	for i := 1; i < len(kvs); i++ {
		if bytes.Equal(kvs[i-1].key, kvs[i].key) {
			return false
		}
	}
	return true
}

func appendSortedRawObject(dst []byte, kvs []rawJSONKV) []byte {
	dst = append(dst, '{')
	for i, kv := range kvs {
		if i > 0 {
			dst = append(dst, ',')
		}
		dst = append(dst, '"')
		dst = append(dst, kv.key...)
		dst = append(dst, `":`...)
		dst = append(dst, kv.val...)
	}
	dst = append(dst, '}')
	return dst
}

func appendCanonicalFlatStringObject(dst, raw []byte) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		if skipJSONWS(raw, i+1) != len(raw) {
			return nil, false
		}
		return append(dst, '{', '}'), true
	}
	var kvBuf [8]rawJSONKV
	kvs := kvBuf[:0]
	for {
		if len(kvs) == len(kvBuf) {
			return nil, false
		}
		kStart := i
		kEnd, kEsc, kNonASCII, ok := scanJSONString(raw, i)
		if !ok || kEsc || kNonASCII {
			return nil, false
		}
		key := raw[kStart+1 : kEnd-1]
		if hasHTMLSpecial(key) {
			return nil, false
		}
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return nil, false
		}
		vStart := skipJSONWS(raw, i+1)
		vEnd, _, _, ok := scanJSONString(raw, vStart)
		if !ok || !isCanonicalJSONString(raw[vStart:vEnd]) {
			return nil, false
		}
		kvs = append(kvs, rawJSONKV{key: key, val: raw[vStart:vEnd]})
		i = skipJSONWS(raw, vEnd)
		if i >= len(raw) {
			return nil, false
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) || !sortUniqueRawKVs(kvs) {
				return nil, false
			}
			return appendSortedRawObject(dst, kvs), true
		}
		if raw[i] != ',' {
			return nil, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

func appendCanonicalToolCalls(dst, raw []byte) (out []byte, count int, ok bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '[' {
		return nil, 0, false
	}
	dst = append(dst, '[')
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == ']' {
		if skipJSONWS(raw, i+1) != len(raw) {
			return nil, 0, false
		}
		return append(dst, ']'), 0, true
	}
	var funcBuf [512]byte
	for {
		if raw[i] != '{' {
			return nil, 0, false
		}
		if count > 0 {
			dst = append(dst, ',')
		}
		count++
		i = skipJSONWS(raw, i+1)
		var kvBuf [8]rawJSONKV
		kvs := kvBuf[:0]
		hasType := false
		hasIndex := false
		if i >= len(raw) || raw[i] != '}' {
			for {
				if len(kvs) == len(kvBuf) {
					return nil, 0, false
				}
				kStart := i
				kEnd, kEsc, kNonASCII, scanned := scanJSONString(raw, i)
				if !scanned || kEsc || kNonASCII {
					return nil, 0, false
				}
				key := raw[kStart+1 : kEnd-1]
				if hasHTMLSpecial(key) {
					return nil, 0, false
				}
				i = skipJSONWS(raw, kEnd)
				if i >= len(raw) || raw[i] != ':' {
					return nil, 0, false
				}
				vStart := skipJSONWS(raw, i+1)
				vEnd, scanned := scanJSONValue(raw, vStart, 4)
				if !scanned {
					return nil, 0, false
				}
				val := raw[vStart:vEnd]
				switch string(key) {
				case "index":
					if hasIndex {
						return nil, 0, false
					}
					hasIndex = true
				case "type":
					if hasType || len(val) < 2 || val[0] != '"' {
						return nil, 0, false
					}
					hasType = true
					if bytes.Equal(val, jsonEmptyStringBytes) {
						val = jsonFunctionStringBytes
					} else if !isCanonicalJSONString(val) {
						return nil, 0, false
					}
					kvs = append(kvs, rawJSONKV{key: key, val: val})
				case "function":
					fb, fok := appendCanonicalFlatStringObject(funcBuf[:0], val)
					if !fok {
						return nil, 0, false
					}
					// Keep funcBuf safe if multiple fields existed; duplicate "function" fails sortUniqueRawKVs.
					kvs = append(kvs, rawJSONKV{key: key, val: fb})
				default:
					if !isCanonicalJSONString(val) {
						return nil, 0, false
					}
					kvs = append(kvs, rawJSONKV{key: key, val: val})
				}
				i = skipJSONWS(raw, vEnd)
				if i >= len(raw) {
					return nil, 0, false
				}
				if raw[i] == '}' {
					break
				}
				if raw[i] != ',' {
					return nil, 0, false
				}
				i = skipJSONWS(raw, i+1)
			}
		}
		if !hasType {
			if len(kvs) == len(kvBuf) {
				return nil, 0, false
			}
			kvs = append(kvs, rawJSONKV{key: jsonTypeKeyBytes, val: jsonFunctionStringBytes})
		}
		if !sortUniqueRawKVs(kvs) {
			return nil, 0, false
		}
		dst = appendSortedRawObject(dst, kvs)
		i = skipJSONWS(raw, i+1)
		if i >= len(raw) {
			return nil, 0, false
		}
		if raw[i] == ']' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return nil, 0, false
			}
			return append(dst, ']'), count, true
		}
		if raw[i] != ',' {
			return nil, 0, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

// appendEnsureReasoningReplayEdits computes the exact SHA-256 history digest
// (bit-identical to reasoningHistoryNext) and appends any reasoning_content
// splice edits for raw[arrStart:arrEnd] without decoding the body into maps.
// Returns handled == false on any non-canonical escaping, duplicate keys, or
// unsupported nested value shape so the caller falls back to decodeChunkMap.
func appendEnsureReasoningReplayEdits(raw []byte, arrStart, arrEnd int, cache *reasoningCache, scope reasoningScope, edits []byteEdit) ([]byteEdit, reasoningContext, bool, bool) {
	ctx := reasoningContext{key: reasoningKey{scope: scope}}
	if arrStart >= arrEnd || raw[arrStart] != '[' {
		return edits, ctx, false, true
	}
	ctx.valid = scope.clientID != ""
	i := skipJSONWS(raw, arrStart+1)
	if i < arrEnd && raw[i] == ']' {
		return edits, ctx, false, true
	}
	h := sha256.New()
	var msgStack [2048]byte
	msgBuf := msgStack[:0]
	var tcStack [1024]byte
	tcBuf := tcStack[:0]
	var nCopy, nCache, nEmpty int
	changed := false

	for i < arrEnd {
		if raw[i] != '{' {
			return nil, reasoningContext{}, false, false
		}
		i = skipJSONWS(raw, i+1)
		var kvBuf [8]rawJSONKV
		kvs := kvBuf[:0]
		var roleVal, reasoningVal []byte
		var hasRC, hasR, hasToolCallsField, hasNonEmptyTools bool
		var memberCount, closeBrace int
		if i < arrEnd && raw[i] == '}' {
			closeBrace = i
		} else {
			for {
				if len(kvs) == len(kvBuf) {
					return nil, reasoningContext{}, false, false
				}
				kStart := i
				kEnd, kEsc, kNonASCII, ok := scanJSONString(raw, i)
				if !ok || kEsc || kNonASCII || kEnd > arrEnd {
					return nil, reasoningContext{}, false, false
				}
				key := raw[kStart+1 : kEnd-1]
				if hasHTMLSpecial(key) {
					return nil, reasoningContext{}, false, false
				}
				i = skipJSONWS(raw, kEnd)
				if i >= arrEnd || raw[i] != ':' {
					return nil, reasoningContext{}, false, false
				}
				vStart := skipJSONWS(raw, i+1)
				if vStart >= arrEnd {
					return nil, reasoningContext{}, false, false
				}
				var vEnd int
				var vEsc, vNonASCII bool
				if raw[vStart] == '"' {
					vEnd, vEsc, vNonASCII, ok = scanJSONString(raw, vStart)
				} else {
					vEnd, ok = scanJSONValue(raw, vStart, 3)
				}
				if !ok || vEnd > arrEnd {
					return nil, reasoningContext{}, false, false
				}
				memberCount++
				val := raw[vStart:vEnd]
				switch string(key) {
				case "reasoning_content":
					if hasRC {
						return nil, reasoningContext{}, false, false
					}
					hasRC = true
				case "reasoning":
					if hasR {
						return nil, reasoningContext{}, false, false
					}
					hasR = true
					reasoningVal = val
				case "role":
					if raw[vStart] == '"' && !vEsc && !vNonASCII && !hasHTMLSpecial(val) {
						roleVal = val[1 : len(val)-1]
						kvs = append(kvs, rawJSONKV{key: key, val: val})
					} else {
						return nil, reasoningContext{}, false, false
					}
				case "tool_calls":
					if hasToolCallsField {
						return nil, reasoningContext{}, false, false
					}
					hasToolCallsField = true
					if bytes.Equal(val, jsonNullBytes) {
						kvs = append(kvs, rawJSONKV{key: key, val: val})
					} else {
						var tcCount int
						var tok bool
						tcBuf, tcCount, tok = appendCanonicalToolCalls(tcBuf[:0], val)
						if !tok {
							return nil, reasoningContext{}, false, false
						}
						hasNonEmptyTools = tcCount > 0
						kvs = append(kvs, rawJSONKV{key: key, val: tcBuf})
					}
				default:
					if raw[vStart] == '"' {
						if vEsc || vNonASCII {
							if !isCanonicalJSONString(val) {
								return nil, reasoningContext{}, false, false
							}
						} else if hasHTMLSpecial(val) {
							return nil, reasoningContext{}, false, false
						}
						kvs = append(kvs, rawJSONKV{key: key, val: val})
					} else if bytes.Equal(val, jsonNullBytes) || bytes.Equal(val, jsonTrueBytes) || bytes.Equal(val, jsonFalseBytes) {
						kvs = append(kvs, rawJSONKV{key: key, val: val})
					} else {
						return nil, reasoningContext{}, false, false
					}
				}
				i = skipJSONWS(raw, vEnd)
				if i >= arrEnd {
					return nil, reasoningContext{}, false, false
				}
				if raw[i] == '}' {
					closeBrace = i
					break
				}
				if raw[i] != ',' {
					return nil, reasoningContext{}, false, false
				}
				i = skipJSONWS(raw, i+1)
			}
		}

		isAssistant := len(roleVal) == 9 && string(roleVal) == "assistant"
		if isAssistant {
			// Check for duplicate keys before dropping null/empty fields.
			if !sortUniqueRawKVs(kvs) {
				return nil, reasoningContext{}, false, false
			}
			w := 0
			for _, kv := range kvs {
				if bytes.Equal(kv.val, jsonNullBytes) {
					continue
				}
				if len(kv.key) == 7 && string(kv.key) == "content" && bytes.Equal(kv.val, jsonEmptyStringBytes) {
					continue
				}
				kvs[w] = kv
				w++
			}
			kvs = kvs[:w]
		} else {
			if hasToolCallsField {
				// Non-assistant tool_calls normalization does not occur in reasoningHistoryNext; defer to fallback.
				return nil, reasoningContext{}, false, false
			}
			if !sortUniqueRawKVs(kvs) {
				return nil, reasoningContext{}, false, false
			}
		}

		if ctx.valid {
			msgBuf = appendSortedRawObject(msgBuf[:0], kvs)
			msgBuf = append(msgBuf, '\n')
			h.Reset()
			_, _ = h.Write(ctx.key.history[:])
			_, _ = h.Write(msgBuf)
			h.Sum(ctx.key.history[:0])
		}

		if isAssistant && !hasRC {
			var encodedVal []byte
			if hasR && len(reasoningVal) >= 2 && reasoningVal[0] == '"' {
				encodedVal = reasoningVal
				nCopy++
			} else if hasNonEmptyTools {
				filled := ""
				if ctx.valid {
					filled = cache.get(ctx.key)
				}
				if filled != "" {
					encodedVal = appendJSONString(nil, filled)
					nCache++
				} else {
					encodedVal = jsonEmptyStringBytes
					nEmpty++
				}
			}
			if encodedVal != nil {
				repl := make([]byte, 0, len(`,"reasoning_content":`)+len(encodedVal))
				if memberCount > 0 {
					repl = append(repl, ',')
				}
				repl = append(repl, `"reasoning_content":`...)
				repl = append(repl, encodedVal...)
				edits = append(edits, byteEdit{start: closeBrace, end: closeBrace, repl: repl})
				changed = true
			}
		}

		i = skipJSONWS(raw, closeBrace+1)
		if i >= arrEnd {
			return nil, reasoningContext{}, false, false
		}
		if raw[i] == ']' {
			if changed {
				log.Printf("[reasoning] replay copy=%d cache=%d empty=%d", nCopy, nCache, nEmpty)
			}
			return edits, ctx, changed, true
		}
		if raw[i] != ',' {
			return nil, reasoningContext{}, false, false
		}
		i = skipJSONWS(raw, i+1)
	}
	return nil, reasoningContext{}, false, false
}

func spliceFromScanReplay(raw []byte, scan topLevelScan, upstreamModel string, limit int, cache *reasoningCache, scope reasoningScope) ([]byte, reasoningContext, bool) {
	if scan.messagesAmbig {
		return nil, reasoningContext{}, false
	}
	var editsBuf [16]byteEdit
	edits := editsBuf[:0]
	ctx := reasoningContext{key: reasoningKey{scope: scope}}
	if scan.messages.set {
		var ok bool
		edits, ctx, _, ok = appendEnsureReasoningReplayEdits(raw, scan.messages.start, scan.messages.end, cache, scope, edits)
		if !ok {
			return nil, reasoningContext{}, false
		}
	}
	var modelBuf [128]byte
	modelJSON := appendJSONString(modelBuf[:0], upstreamModel)
	var insertBuf [140]byte
	if scan.model.set {
		if !bytes.Equal(raw[scan.model.start:scan.model.end], modelJSON) {
			edits = append(edits, byteEdit{start: scan.model.start, end: scan.model.end, repl: modelJSON})
		}
	} else {
		ins := insertBuf[:0]
		if scan.memberCount > 0 {
			ins = append(ins, ',')
		}
		ins = append(ins, `"model":`...)
		ins = append(ins, modelJSON...)
		edits = append(edits, byteEdit{start: scan.closeBrace, end: scan.closeBrace, repl: ins})
	}
	if limit > 0 {
		uLimit := uint64(limit)
		var limitBytes []byte
		for idx := range scan.capSpans {
			sp := scan.capSpans[idx]
			if sp.set && scan.capVals[idx] > uLimit {
				if limitBytes == nil {
					limitBytes = strconv.AppendInt(nil, int64(limit), 10)
				}
				edits = append(edits, byteEdit{start: sp.start, end: sp.end, repl: limitBytes})
			}
		}
	}
	if len(edits) == 0 {
		return raw, ctx, true
	}
	return applyByteEdits(raw, edits), ctx, true
}

func ensureReasoningReplayFast(raw []byte, cache *reasoningCache, scope reasoningScope) ([]byte, reasoningContext, bool) {
	sp, scanned := findTopLevelFieldSpan(raw, "messages")
	if !scanned {
		return nil, reasoningContext{}, false
	}
	ctx := reasoningContext{key: reasoningKey{scope: scope}}
	if !sp.set || sp.start >= sp.end || raw[sp.start] != '[' {
		return raw, ctx, true
	}
	var editsBuf [8]byteEdit
	edits, ctx, changed, ok := appendEnsureReasoningReplayEdits(raw, sp.start, sp.end, cache, scope, editsBuf[:0])
	if !ok {
		return nil, reasoningContext{}, false
	}
	if !changed {
		return raw, ctx, true
	}
	return applyByteEdits(raw, edits), ctx, true
}

func reasoningPrefix(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	end := limit
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return text[:end]
}

func ensureReasoningReplayMap(parsed map[string]any, cache *reasoningCache, scope reasoningScope) (bool, reasoningContext) {
	ctx := reasoningContext{key: reasoningKey{scope: scope}}
	msgs, ok := parsed["messages"].([]any)
	if !ok {
		return false, ctx
	}
	ctx.valid = scope.clientID != ""
	var h hash.Hash
	var enc *json.Encoder
	if ctx.valid {
		h = sha256.New()
		enc = json.NewEncoder(h)
	}
	var nCopy, nCache, nEmpty int
	changed := false
	for _, m := range msgs {
		mm, ok := m.(map[string]any)
		if !ok {
			ctx.valid = false
			continue
		}
		if ctx.valid {
			ctx.key.history = reasoningHistoryNextWith(h, enc, ctx.key.history, mm)
		}
		if stringField(mm, "role") != "assistant" {
			continue
		}
		// An explicitly supplied field, including "", is authoritative.
		if _, supplied := mm["reasoning_content"]; supplied {
			continue
		}
		if alt, supplied := mm["reasoning"].(string); supplied {
			mm["reasoning_content"] = alt
			nCopy++
			changed = true
			continue
		}
		if !hasToolCalls(mm) {
			continue
		}
		filled := ""
		if ctx.valid {
			filled = cache.get(ctx.key)
		}
		if filled != "" {
			mm["reasoning_content"] = filled
			nCache++
		} else {
			mm["reasoning_content"] = ""
			nEmpty++
		}
		changed = true
	}
	if changed {
		log.Printf("[reasoning] replay copy=%d cache=%d empty=%d", nCopy, nCache, nEmpty)
	}
	return changed, ctx
}

// ensureReasoningReplay also fingerprints the request history for response
// capture. It is only called for backends that preserve reasoning.
func ensureReasoningReplay(raw []byte, cache *reasoningCache, scope reasoningScope) ([]byte, reasoningContext) {
	if out, ctx, handled := ensureReasoningReplayFast(raw, cache, scope); handled {
		return out, ctx
	}
	ctx := reasoningContext{key: reasoningKey{scope: scope}}
	parsed, ok := decodeChunkMap(raw)
	if !ok {
		return raw, ctx
	}
	changed, ctx := ensureReasoningReplayMap(parsed, cache, scope)
	if !changed {
		return raw, ctx
	}
	out, err := json.Marshal(parsed)
	if err != nil {
		return raw, ctx
	}
	return out, ctx
}

func stringField(mm map[string]any, key string) string {
	s, _ := mm[key].(string)
	return s
}

func hasToolCalls(mm map[string]any) bool {
	tcs, ok := mm["tool_calls"].([]any)
	return ok && len(tcs) > 0
}

// Both reasoning and tool payload capture are bounded while ingesting. A turn
// whose payload cannot be captured exactly is not eligible for cache storage.
type sseReasoningAcc struct {
	choices        map[int]*reasoningChoice
	reasoningBytes int
	payloadBytes   int
}

type reasoningChoice struct {
	buf       []byte
	truncated bool
	content   strings.Builder
	calls     map[int]*reasoningToolCall
	invalid   bool
}

type reasoningToolCall struct {
	id, kind, name, arguments strings.Builder
}

// Typed SSE chunk structs used by ingestBytes to avoid allocating map[string]any
// trees on every streaming chunk when reasoning aliasing does not need to
// rewrite the line.
type sseIngestChunk struct {
	Choices []sseIngestChoice `json:"choices"`
}

type sseIngestChoice struct {
	Index   json.RawMessage `json:"index"`
	Delta   sseIngestMsg    `json:"delta"`
	Message sseIngestMsg    `json:"message"`
}

type sseIngestMsg struct {
	ReasoningContent json.RawMessage   `json:"reasoning_content"`
	Reasoning        json.RawMessage   `json:"reasoning"`
	Content          json.RawMessage   `json:"content"`
	ToolCalls        []json.RawMessage `json:"tool_calls"`
}

type sseIngestToolCall struct {
	Index    json.RawMessage `json:"index"`
	ID       json.RawMessage `json:"id"`
	Type     json.RawMessage `json:"type"`
	Function sseIngestFunc   `json:"function"`
}

type sseIngestFunc struct {
	Name      json.RawMessage `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

func reasoningIndexRaw(raw json.RawMessage, fallback int) int {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return fallback
	}
	if v, ok := parsePureUint64(raw); ok && v < maxReasoningEntries {
		return int(v)
	}
	return fallback
}

// jsonStringRawBytes returns the decoded UTF-8 bytes of a JSON string token
// without allocating when the string is plain unescaped ASCII.
func jsonStringRawBytes(raw json.RawMessage) ([]byte, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) < 2 || raw[0] != '"' {
		return nil, false
	}
	inner := raw[1 : len(raw)-1]
	for i := range len(inner) {
		c := inner[i]
		if c == '\\' || c >= 0x80 {
			var s string
			if json.Unmarshal(raw, &s) != nil {
				return nil, false
			}
			return []byte(s), true
		}
	}
	return inner, true
}

// ingestBytes decodes one SSE JSON chunk into a reusable typed struct instead
// of a generic map[string]any tree. Any non-standard JSON shape falls back to
// decodeChunkMap + ingestMap so semantics remain identical.
func (a *sseReasoningAcc) ingestBytes(data []byte, scratch *sseIngestChunk) {
	if a == nil {
		return
	}
	for i := range scratch.Choices {
		scratch.Choices[i] = sseIngestChoice{}
	}
	scratch.Choices = scratch.Choices[:0]
	if err := json.Unmarshal(data, scratch); err != nil {
		if chunk, ok := decodeChunkMap(data); ok {
			a.ingestMap(chunk)
		}
		return
	}
	for position := range scratch.Choices {
		c := &scratch.Choices[position]
		index := reasoningIndexRaw(c.Index, position)
		choice := a.getOrCreateChoice(index)
		if choice == nil {
			continue
		}
		a.ingestMsg(choice, &c.Delta)
		a.ingestMsg(choice, &c.Message)
	}
}

func (a *sseReasoningAcc) getOrCreateChoice(index int) *reasoningChoice {
	if a.choices == nil {
		a.choices = make(map[int]*reasoningChoice, 1)
	}
	choice := a.choices[index]
	if choice == nil {
		if len(a.choices) >= maxReasoningEntries {
			return nil
		}
		choice = &reasoningChoice{}
		a.choices[index] = choice
	}
	return choice
}

func (a *sseReasoningAcc) ingestMsg(choice *reasoningChoice, m *sseIngestMsg) {
	text, _ := jsonStringRawBytes(m.ReasoningContent)
	if len(text) == 0 {
		text, _ = jsonStringRawBytes(m.Reasoning)
	}
	if choice.truncated {
		text = nil
	} else if remaining := maxReasoningBytes - a.reasoningBytes; len(text) > remaining {
		text = reasoningPrefixBytes(text, remaining)
		choice.truncated = true
	}
	if len(text) > 0 {
		if needed := len(choice.buf) + len(text); needed > cap(choice.buf) {
			size := min(maxReasoningBytes, max(needed, 2*cap(choice.buf)))
			buf := make([]byte, len(choice.buf), size)
			copy(buf, choice.buf)
			choice.buf = buf
		}
		choice.buf = append(choice.buf, text...)
		a.reasoningBytes += len(text)
	}
	if content := bytes.TrimSpace(m.Content); len(content) > 0 && !bytes.Equal(content, jsonNullBytes) {
		if b, ok := jsonStringRawBytes(content); ok {
			a.capturePayloadBytes(choice, &choice.content, b)
		} else {
			choice.invalid = true
		}
	}
	for position, rawTC := range m.ToolCalls {
		rawTC = bytes.TrimSpace(rawTC)
		if len(rawTC) == 0 || rawTC[0] != '{' {
			choice.invalid = true
			continue
		}
		var tc sseIngestToolCall
		if err := json.Unmarshal(rawTC, &tc); err != nil {
			choice.invalid = true
			continue
		}
		if choice.calls == nil {
			choice.calls = make(map[int]*reasoningToolCall, 1)
		}
		index := reasoningIndexRaw(tc.Index, position)
		call := choice.calls[index]
		if call == nil {
			if len(choice.calls) >= maxReasoningEntries {
				choice.invalid = true
				continue
			}
			call = &reasoningToolCall{}
			choice.calls[index] = call
		}
		if b, ok := jsonStringRawBytes(tc.ID); ok {
			a.capturePayloadBytes(choice, &call.id, b)
		}
		if b, ok := jsonStringRawBytes(tc.Type); ok {
			a.capturePayloadBytes(choice, &call.kind, b)
		}
		if b, ok := jsonStringRawBytes(tc.Function.Name); ok {
			a.capturePayloadBytes(choice, &call.name, b)
		}
		if b, ok := jsonStringRawBytes(tc.Function.Arguments); ok {
			a.capturePayloadBytes(choice, &call.arguments, b)
		}
	}
}

func reasoningPrefixBytes(text []byte, limit int) []byte {
	if len(text) <= limit {
		return text
	}
	end := limit
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return text[:end]
}

// ingestMap is ingest for an already-decoded chunk, so the streaming path
// can decode once and share the result with the reasoning alias.
func (a *sseReasoningAcc) ingestMap(chunk map[string]any) {
	if a == nil {
		return
	}
	choices, _ := chunk["choices"].([]any)
	for position, c := range choices {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		index := reasoningIndex(cm, position)
		choice := a.getOrCreateChoice(index)
		if choice == nil {
			continue
		}
		a.ingestObj(choice, cm["delta"])
		a.ingestObj(choice, cm["message"])
	}
}

func reasoningIndex(obj map[string]any, fallback int) int {
	if number, ok := obj["index"].(json.Number); ok {
		if value, err := number.Int64(); err == nil && value >= 0 && value < maxReasoningEntries {
			return int(value)
		}
	}
	return fallback
}

func (a *sseReasoningAcc) ingestObj(choice *reasoningChoice, v any) {
	mm, ok := v.(map[string]any)
	if !ok {
		return
	}
	text := stringField(mm, "reasoning_content")
	if text == "" {
		text = stringField(mm, "reasoning")
	}
	if choice.truncated {
		text = ""
	} else if remaining := maxReasoningBytes - a.reasoningBytes; len(text) > remaining {
		text = reasoningPrefix(text, remaining)
		choice.truncated = true
	}
	if len(text) > 0 {
		// Cap allocation growth as well as the visible buffer length.
		if needed := len(choice.buf) + len(text); needed > cap(choice.buf) {
			size := min(maxReasoningBytes, max(needed, 2*cap(choice.buf)))
			buf := make([]byte, len(choice.buf), size)
			copy(buf, choice.buf)
			choice.buf = buf
		}
		choice.buf = append(choice.buf, text...)
		a.reasoningBytes += len(text)
	}
	if content, present := mm["content"]; present && content != nil {
		if text, ok := content.(string); ok {
			a.capturePayload(choice, &choice.content, text)
		} else {
			choice.invalid = true
		}
	}
	calls, _ := mm["tool_calls"].([]any)
	for position, value := range calls {
		tc, ok := value.(map[string]any)
		if !ok {
			choice.invalid = true
			continue
		}
		if choice.calls == nil {
			choice.calls = make(map[int]*reasoningToolCall)
		}
		index := reasoningIndex(tc, position)
		call := choice.calls[index]
		if call == nil {
			if len(choice.calls) >= maxReasoningEntries {
				choice.invalid = true
				continue
			}
			call = &reasoningToolCall{}
			choice.calls[index] = call
		}
		a.capturePayload(choice, &call.id, stringField(tc, "id"))
		a.capturePayload(choice, &call.kind, stringField(tc, "type"))
		if function, ok := tc["function"].(map[string]any); ok {
			a.capturePayload(choice, &call.name, stringField(function, "name"))
			a.capturePayload(choice, &call.arguments, stringField(function, "arguments"))
		}
	}
}

func (a *sseReasoningAcc) capturePayload(choice *reasoningChoice, dst *strings.Builder, text string) {
	if choice.invalid {
		return
	}
	if len(text) > maxReasoningBytes-a.payloadBytes {
		choice.invalid = true
		return
	}
	dst.WriteString(text)
	a.payloadBytes += len(text)
}

func (a *sseReasoningAcc) capturePayloadBytes(choice *reasoningChoice, dst *strings.Builder, text []byte) {
	if choice.invalid || len(text) == 0 {
		return
	}
	if len(text) > maxReasoningBytes-a.payloadBytes {
		choice.invalid = true
		return
	}
	_, _ = dst.Write(text)
	a.payloadBytes += len(text)
}

func (a *sseReasoningAcc) store(cache *reasoningCache, ctx reasoningContext) {
	if a == nil || !ctx.valid {
		return
	}
	for _, choice := range a.choices {
		if choice.invalid || len(choice.buf) == 0 {
			continue
		}
		indices := make([]int, 0, len(choice.calls))
		for index := range choice.calls {
			indices = append(indices, index)
		}
		sort.Ints(indices)
		calls := make([]any, 0, len(indices))
		for _, index := range indices {
			call := choice.calls[index]
			if call.id.Len() == 0 || call.name.Len() == 0 {
				choice.invalid = true
				break
			}
			kind := call.kind.String()
			if kind == "" {
				kind = "function"
			}
			calls = append(calls, map[string]any{"id": call.id.String(), "type": kind,
				"function": map[string]any{"name": call.name.String(), "arguments": call.arguments.String()}})
		}
		if choice.invalid || len(calls) == 0 {
			continue
		}
		message := map[string]any{"role": "assistant", "content": choice.content.String(), "tool_calls": calls}
		key := ctx.key
		key.history = reasoningHistoryNext(key.history, message)
		cache.put(key, string(choice.buf))
	}
}

// aliasReasoningMap applies the reasoning alias to an already-decoded
// chunk in place, reporting whether anything changed.
func aliasReasoningMap(chunk map[string]any) bool {
	choices, ok := chunk["choices"].([]any)
	if !ok {
		return false
	}
	changed := false
	for _, c := range choices {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		for _, key := range []string{"delta", "message"} {
			mm, ok := cm[key].(map[string]any)
			if !ok {
				continue
			}
			if stringField(mm, "reasoning_content") == "" {
				if alt := stringField(mm, "reasoning"); alt != "" {
					mm["reasoning_content"] = alt
					changed = true
				}
			}
		}
	}
	return changed
}

var toolCallsMarker = []byte(`"tool_calls"`)

func rememberFromResponse(body []byte, cache *reasoningCache, ctx reasoningContext) []byte {
	if !hasReasoningMarkers(body) {
		return body
	}
	if !ctx.valid || !bytes.Contains(body, toolCallsMarker) {
		if out, changed, handled := processSSEChunkFast(body, nil, true); handled {
			if changed {
				return out
			}
			return body
		}
	}
	chunk, ok := decodeChunkMap(body)
	if !ok {
		return body
	}
	if ctx.valid {
		choices, _ := chunk["choices"].([]any)
		for _, value := range choices {
			choice, ok := value.(map[string]any)
			if !ok {
				continue
			}
			message, ok := choice["message"].(map[string]any)
			if !ok || !hasToolCalls(message) {
				continue
			}
			text := stringField(message, "reasoning_content")
			if text == "" {
				text = stringField(message, "reasoning")
			}
			if text == "" {
				continue
			}
			if _, present := message["role"]; !present {
				copy := make(map[string]any, len(message)+1)
				for k, v := range message {
					copy[k] = v
				}
				copy["role"] = "assistant"
				message = copy
			}
			key := ctx.key
			key.history = reasoningHistoryNext(key.history, message)
			cache.put(key, text)
		}
	}
	if aliasReasoningMap(chunk) {
		if rewritten, err := json.Marshal(chunk); err == nil {
			return rewritten
		}
	}
	return body
}

type fastSSEMsg struct {
	set            bool
	closeBrace     int
	memberCount    int
	rc             byteSpan
	rcPlain        bool
	reasoning      byteSpan
	reasoningPlain bool
	content        byteSpan
	contentPlain   bool
}

type fastSSEChoice struct {
	index   int
	delta   fastSSEMsg
	message fastSSEMsg
}

func scanFastSSEMsg(raw []byte, start int) (fastSSEMsg, int, bool) {
	var m fastSSEMsg
	if start >= len(raw) || raw[start] != '{' {
		return m, 0, false
	}
	m.set = true
	i := skipJSONWS(raw, start+1)
	if i < len(raw) && raw[i] == '}' {
		m.closeBrace = i
		return m, i + 1, true
	}
	var seenTC bool
	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(raw, i)
		if !ok || kEsc {
			return m, 0, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return m, 0, false
		}
		vStart := skipJSONWS(raw, i+1)
		if vStart >= len(raw) {
			return m, 0, false
		}
		var vEnd int
		var vEsc, vNonASCII bool
		if raw[vStart] == '"' {
			vEnd, vEsc, vNonASCII, ok = scanJSONString(raw, vStart)
		} else {
			vEnd, ok = scanJSONValue(raw, vStart, 4)
		}
		if !ok {
			return m, 0, false
		}
		m.memberCount++
		switch len(key) {
		case 7:
			if string(key) == "content" {
				if m.content.set {
					return m, 0, false
				}
				m.content = byteSpan{start: vStart, end: vEnd, set: true}
				m.contentPlain = raw[vStart] == '"' && !vEsc && !vNonASCII
			} else if equalFoldASCII(key, "content") {
				return m, 0, false
			}
		case 9:
			if string(key) == "reasoning" {
				if m.reasoning.set {
					return m, 0, false
				}
				m.reasoning = byteSpan{start: vStart, end: vEnd, set: true}
				m.reasoningPlain = raw[vStart] == '"' && !vEsc && !vNonASCII
			} else if equalFoldASCII(key, "reasoning") {
				return m, 0, false
			}
		case 10:
			if string(key) == "tool_calls" {
				if seenTC {
					return m, 0, false
				}
				seenTC = true
				val := raw[vStart:vEnd]
				if !bytes.Equal(val, jsonNullBytes) && !(len(val) == 2 && val[0] == '[' && val[1] == ']') {
					return m, 0, false
				}
			} else if equalFoldASCII(key, "tool_calls") {
				return m, 0, false
			}
		case 17:
			if string(key) == "reasoning_content" {
				if m.rc.set {
					return m, 0, false
				}
				m.rc = byteSpan{start: vStart, end: vEnd, set: true}
				m.rcPlain = raw[vStart] == '"' && !vEsc && !vNonASCII
			} else if equalFoldASCII(key, "reasoning_content") {
				return m, 0, false
			}
		}
		i = skipJSONWS(raw, vEnd)
		if i >= len(raw) {
			return m, 0, false
		}
		if raw[i] == '}' {
			m.closeBrace = i
			return m, i + 1, true
		}
		if raw[i] != ',' {
			return m, 0, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

func fastSSEStringBytes(raw []byte, sp byteSpan, plain bool) ([]byte, bool) {
	if !sp.set {
		return nil, false
	}
	if plain {
		return raw[sp.start+1 : sp.end-1], true
	}
	return jsonStringRawBytes(raw[sp.start:sp.end])
}

func (a *sseReasoningAcc) ingestFastMsg(choice *reasoningChoice, raw []byte, m *fastSSEMsg) {
	if !m.set {
		return
	}
	text, _ := fastSSEStringBytes(raw, m.rc, m.rcPlain)
	if len(text) == 0 {
		text, _ = fastSSEStringBytes(raw, m.reasoning, m.reasoningPlain)
	}
	if choice.truncated {
		text = nil
	} else if remaining := maxReasoningBytes - a.reasoningBytes; len(text) > remaining {
		text = reasoningPrefixBytes(text, remaining)
		choice.truncated = true
	}
	if len(text) > 0 {
		if needed := len(choice.buf) + len(text); needed > cap(choice.buf) {
			size := min(maxReasoningBytes, max(needed, 2*cap(choice.buf)))
			buf := make([]byte, len(choice.buf), size)
			copy(buf, choice.buf)
			choice.buf = buf
		}
		choice.buf = append(choice.buf, text...)
		a.reasoningBytes += len(text)
	}
	if m.content.set {
		val := raw[m.content.start:m.content.end]
		if !bytes.Equal(val, jsonNullBytes) {
			if b, ok := fastSSEStringBytes(raw, m.content, m.contentPlain); ok {
				a.capturePayloadBytes(choice, &choice.content, b)
			} else {
				choice.invalid = true
			}
		}
	}
}

func appendFastAliasEdit(raw []byte, m *fastSSEMsg, edits []byteEdit) []byteEdit {
	if !m.set || !m.reasoning.set || raw[m.reasoning.start] != '"' {
		return edits
	}
	if rcText, ok := fastSSEStringBytes(raw, m.rc, m.rcPlain); ok && len(rcText) > 0 {
		return edits
	}
	rText, ok := fastSSEStringBytes(raw, m.reasoning, m.reasoningPlain)
	if !ok || len(rText) == 0 {
		return edits
	}
	rRaw := raw[m.reasoning.start:m.reasoning.end]
	if m.rc.set {
		return append(edits, byteEdit{start: m.rc.start, end: m.rc.end, repl: rRaw})
	}
	repl := make([]byte, 0, len(`,"reasoning_content":`)+len(rRaw))
	if m.memberCount > 0 {
		repl = append(repl, ',')
	}
	repl = append(repl, `"reasoning_content":`...)
	repl = append(repl, rRaw...)
	return append(edits, byteEdit{start: m.closeBrace, end: m.closeBrace, repl: repl})
}

// processSSEChunkFast ingests SSE delta/message reasoning fields into acc and
// optionally splices reasoning_content aliases without reflection or map
// allocation. Returns handled == false before mutating acc on complex chunks
// (tool_calls, >2 choices, escaped/duplicate keys) so callers can fall back.
func processSSEChunkFast(data []byte, acc *sseReasoningAcc, alias bool) ([]byte, bool, bool) {
	sp, scanned := findTopLevelFieldSpan(data, "choices")
	if !scanned {
		return nil, false, false
	}
	if !sp.set || bytes.Equal(data[sp.start:sp.end], jsonNullBytes) {
		return nil, false, true
	}
	if data[sp.start] != '[' {
		return nil, false, false
	}
	arrEnd := sp.end
	i := skipJSONWS(data, sp.start+1)
	if i < arrEnd && data[i] == ']' {
		return nil, false, true
	}
	var choicesBuf [2]fastSSEChoice
	nChoices := 0
	for i < arrEnd {
		if nChoices == len(choicesBuf) || data[i] != '{' {
			return nil, false, false
		}
		c := fastSSEChoice{index: nChoices}
		hasIndex, hasDelta, hasMessage := false, false, false
		i = skipJSONWS(data, i+1)
		if i < arrEnd && data[i] == '}' {
			i = skipJSONWS(data, i+1)
		} else {
			for {
				kStart := i
				kEnd, kEsc, _, ok := scanJSONString(data, i)
				if !ok || kEsc || kEnd > arrEnd {
					return nil, false, false
				}
				key := data[kStart+1 : kEnd-1]
				i = skipJSONWS(data, kEnd)
				if i >= arrEnd || data[i] != ':' {
					return nil, false, false
				}
				vStart := skipJSONWS(data, i+1)
				if vStart >= arrEnd {
					return nil, false, false
				}
				var vEnd int
				switch string(key) {
				case "index":
					if hasIndex {
						return nil, false, false
					}
					hasIndex = true
					vEnd, ok = scanJSONValue(data, vStart, 3)
					if !ok || vEnd > arrEnd {
						return nil, false, false
					}
					c.index = reasoningIndexRaw(data[vStart:vEnd], nChoices)
				case "delta":
					if hasDelta {
						return nil, false, false
					}
					hasDelta = true
					if vStart+4 <= arrEnd && bytes.Equal(data[vStart:vStart+4], jsonNullBytes) {
						vEnd = vStart + 4
					} else {
						c.delta, vEnd, ok = scanFastSSEMsg(data, vStart)
						if !ok || vEnd > arrEnd {
							return nil, false, false
						}
					}
				case "message":
					if hasMessage {
						return nil, false, false
					}
					hasMessage = true
					if vStart+4 <= arrEnd && bytes.Equal(data[vStart:vStart+4], jsonNullBytes) {
						vEnd = vStart + 4
					} else {
						c.message, vEnd, ok = scanFastSSEMsg(data, vStart)
						if !ok || vEnd > arrEnd {
							return nil, false, false
						}
					}
				default:
					if equalFoldASCII(key, "index") || equalFoldASCII(key, "delta") || equalFoldASCII(key, "message") {
						return nil, false, false
					}
					vEnd, ok = scanJSONValue(data, vStart, 3)
					if !ok || vEnd > arrEnd {
						return nil, false, false
					}
				}
				i = skipJSONWS(data, vEnd)
				if i >= arrEnd {
					return nil, false, false
				}
				if data[i] == '}' {
					i = skipJSONWS(data, i+1)
					break
				}
				if data[i] != ',' {
					return nil, false, false
				}
				i = skipJSONWS(data, i+1)
			}
		}
		choicesBuf[nChoices] = c
		nChoices++
		if i >= arrEnd {
			return nil, false, false
		}
		if data[i] == ']' {
			break
		}
		if data[i] != ',' {
			return nil, false, false
		}
		i = skipJSONWS(data, i+1)
	}
	if acc != nil {
		for idx := range nChoices {
			c := &choicesBuf[idx]
			ch := acc.getOrCreateChoice(c.index)
			if ch == nil {
				continue
			}
			acc.ingestFastMsg(ch, data, &c.delta)
			acc.ingestFastMsg(ch, data, &c.message)
		}
	}
	if alias {
		var editsBuf [4]byteEdit
		edits := editsBuf[:0]
		for idx := range nChoices {
			c := &choicesBuf[idx]
			edits = appendFastAliasEdit(data, &c.delta, edits)
			edits = appendFastAliasEdit(data, &c.message, edits)
		}
		if len(edits) > 0 {
			return applyByteEdits(data, edits), true, true
		}
	}
	return nil, false, true
}
