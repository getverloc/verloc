package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"math/bits"
	"strconv"
)

const maxJSONNestingDepth = 10000

// byteSpan locates a JSON value slice [start, end) inside a raw request body.
type byteSpan struct {
	start int
	end   int
	set   bool
}

// topLevelScan captures byte offsets discovered during the single top-level
// JSON scan in parseRequestMetadata so downstream transforms (model splice,
// max-token capping) can rewrite the body without rescanning it.
type topLevelScan struct {
	valid       bool
	closeBrace  int
	memberCount int
	model         byteSpan
	messages      byteSpan
	messagesAmbig bool
	capSpans      [3]byteSpan // max_tokens, max_completion_tokens, max_output_tokens
	capVals       [3]uint64
}

func skipJSONWS(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case ' ', '\t', '\n', '\r':
			i++
		default:
			return i
		}
	}
	return i
}

func isJSONHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// scanPlainASCIIJSONString advances i across runs of unescaped printable ASCII
// JSON string bytes (0x20..0x7f excluding '"' and '\\') 8 bytes at a time.
func scanPlainASCIIJSONString(b []byte, i int) int {
	const (
		lo = 0x0101010101010101
		hi = 0x8080808080808080
		qt = 0x2222222222222222
		bs = 0x5c5c5c5c5c5c5c5c
		sp = 0x2020202020202020
	)
	if i+8 > len(b) {
		return i
	}
	w := binary.LittleEndian.Uint64(b[i:])
	q := w ^ qt
	e := w ^ bs
	// No lane strictly below the first matching byte borrows across lanes,
	// so the lowest set high bit identifies that byte's lane exactly.
	if mask := (w | ((w - sp) & ^w) | ((q - lo) & ^q) | ((e - lo) & ^e)) & hi; mask != 0 {
		return i + bits.TrailingZeros64(mask)>>3
	}
	i += 8
	if i+8 <= len(b) {
		return scanPlainASCIIJSONStringLong(b, i)
	}
	return i
}

// scanPlainASCIIJSONStringLong continues SWAR scanning at 32 bytes/iteration
// once the inlined first 8-byte word contains only plain ASCII characters.
func scanPlainASCIIJSONStringLong(b []byte, i int) int {
	const (
		lo = 0x0101010101010101
		hi = 0x8080808080808080
		qt = 0x2222222222222222
		bs = 0x5c5c5c5c5c5c5c5c
		sp = 0x2020202020202020
	)
	for i+32 <= len(b) {
		s := b[i : i+32]
		w0 := binary.LittleEndian.Uint64(s[0:8])
		w1 := binary.LittleEndian.Uint64(s[8:16])
		w2 := binary.LittleEndian.Uint64(s[16:24])
		w3 := binary.LittleEndian.Uint64(s[24:32])
		q0, e0 := w0^qt, w0^bs
		q1, e1 := w1^qt, w1^bs
		q2, e2 := w2^qt, w2^bs
		q3, e3 := w3^qt, w3^bs
		m0 := w0 | ((w0 - sp) & ^w0) | ((q0 - lo) & ^q0) | ((e0 - lo) & ^e0)
		m1 := w1 | ((w1 - sp) & ^w1) | ((q1 - lo) & ^q1) | ((e1 - lo) & ^e1)
		m2 := w2 | ((w2 - sp) & ^w2) | ((q2 - lo) & ^q2) | ((e2 - lo) & ^e2)
		m3 := w3 | ((w3 - sp) & ^w3) | ((q3 - lo) & ^q3) | ((e3 - lo) & ^e3)
		if (m0|m1|m2|m3)&hi != 0 {
			break
		}
		i += 32
	}
	for i+8 <= len(b) {
		w := binary.LittleEndian.Uint64(b[i:])
		q := w ^ qt
		e := w ^ bs
		mask := (w | ((w - sp) & ^w) | ((q - lo) & ^q) | ((e - lo) & ^e)) & hi
		if mask != 0 {
			return i + bits.TrailingZeros64(mask)>>3
		}
		i += 8
	}
	return i
}

// scanJSONString scans a JSON string starting at b[i] == '"', returning the
// byte index immediately after the closing quote, whether any backslash escape
// or non-ASCII byte was present, and whether the string syntax was valid.
func scanJSONString(b []byte, i int) (end int, hasEscape bool, hasNonASCII bool, ok bool) {
	if i >= len(b) || b[i] != '"' {
		return 0, false, false, false
	}
	i++
	for i < len(b) {
		i = scanPlainASCIIJSONString(b, i)
		if i >= len(b) {
			break
		}
		c := b[i]
		if c >= 0x20 && c != '"' && c != '\\' {
			if c >= 0x80 {
				hasNonASCII = true
			}
			i++
			continue
		}
		if c == '"' {
			return i + 1, hasEscape, hasNonASCII, true
		}
		if c < 0x20 {
			return 0, hasEscape, hasNonASCII, false
		}
		// c == '\\'
		hasEscape = true
		i++
		if i >= len(b) {
			return 0, true, hasNonASCII, false
		}
		switch b[i] {
		case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
			i++
		case 'u':
			if i+4 >= len(b) || !isJSONHex(b[i+1]) || !isJSONHex(b[i+2]) || !isJSONHex(b[i+3]) || !isJSONHex(b[i+4]) {
				return 0, true, hasNonASCII, false
			}
			i += 5
		default:
			return 0, true, hasNonASCII, false
		}
	}
	return 0, hasEscape, hasNonASCII, false
}

func scanJSONNumber(b []byte, i int) (int, bool) {
	n := len(b)
	if i < n && b[i] == '-' {
		i++
	}
	if i >= n {
		return 0, false
	}
	if b[i] == '0' {
		i++
	} else if b[i] >= '1' && b[i] <= '9' {
		i++
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	} else {
		return 0, false
	}
	if i < n && b[i] == '.' {
		i++
		if i >= n || b[i] < '0' || b[i] > '9' {
			return 0, false
		}
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	}
	if i < n && (b[i] == 'e' || b[i] == 'E') {
		i++
		if i < n && (b[i] == '+' || b[i] == '-') {
			i++
		}
		if i >= n || b[i] < '0' || b[i] > '9' {
			return 0, false
		}
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	}
	return i, true
}

func scanJSONValue(b []byte, i int, depth int) (int, bool) {
	if i >= len(b) {
		return 0, false
	}
	switch b[i] {
	case '"':
		end, _, _, ok := scanJSONString(b, i)
		return end, ok
	case '{':
		depth++
		if depth > maxJSONNestingDepth {
			return 0, false
		}
		i = skipJSONWS(b, i+1)
		if i < len(b) && b[i] == '}' {
			return i + 1, true
		}
		for {
			end, _, _, ok := scanJSONString(b, i)
			if !ok {
				return 0, false
			}
			i = skipJSONWS(b, end)
			if i >= len(b) || b[i] != ':' {
				return 0, false
			}
			i = skipJSONWS(b, i+1)
			i, ok = scanJSONValue(b, i, depth)
			if !ok {
				return 0, false
			}
			i = skipJSONWS(b, i)
			if i >= len(b) {
				return 0, false
			}
			if b[i] == '}' {
				return i + 1, true
			}
			if b[i] != ',' {
				return 0, false
			}
			i = skipJSONWS(b, i+1)
		}
	case '[':
		depth++
		if depth > maxJSONNestingDepth {
			return 0, false
		}
		i = skipJSONWS(b, i+1)
		if i < len(b) && b[i] == ']' {
			return i + 1, true
		}
		for {
			var ok bool
			i, ok = scanJSONValue(b, i, depth)
			if !ok {
				return 0, false
			}
			i = skipJSONWS(b, i)
			if i >= len(b) {
				return 0, false
			}
			if b[i] == ']' {
				return i + 1, true
			}
			if b[i] != ',' {
				return 0, false
			}
			i = skipJSONWS(b, i+1)
		}
	case 't':
		if i+4 <= len(b) && b[i+1] == 'r' && b[i+2] == 'u' && b[i+3] == 'e' {
			return i + 4, true
		}
		return 0, false
	case 'f':
		if i+5 <= len(b) && b[i+1] == 'a' && b[i+2] == 'l' && b[i+3] == 's' && b[i+4] == 'e' {
			return i + 5, true
		}
		return 0, false
	case 'n':
		if i+4 <= len(b) && b[i+1] == 'u' && b[i+2] == 'l' && b[i+3] == 'l' {
			return i + 4, true
		}
		return 0, false
	default:
		if b[i] == '-' || (b[i] >= '0' && b[i] <= '9') {
			return scanJSONNumber(b, i)
		}
		return 0, false
	}
}

// validateJSON is a fast, zero-allocation RFC 8259 validator equivalent to
// encoding/json.Valid without indirect state-machine calls per byte.
func validateJSON(b []byte) bool {
	i := skipJSONWS(b, 0)
	if i >= len(b) {
		return false
	}
	end, ok := scanJSONValue(b, i, 0)
	if !ok {
		return false
	}
	return skipJSONWS(b, end) == len(b)
}

func parsePureUint64(b []byte) (uint64, bool) {
	if len(b) == 0 {
		return 0, false
	}
	var v uint64
	for _, c := range b {
		if c < '0' || c > '9' {
			return 0, false
		}
		d := uint64(c - '0')
		if v > (^uint64(0)-d)/10 {
			return 0, false
		}
		v = v*10 + d
	}
	return v, true
}

func equalFoldASCII(b []byte, target string) bool {
	if len(b) != len(target) {
		return false
	}
	for i := range len(b) {
		c := b[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != target[i] {
			return false
		}
	}
	return true
}

// appendJSONString encodes s as a JSON string identical to encoding/json.Marshal.
// For ordinary ASCII strings without special characters it writes directly into
// dst with zero allocations; otherwise it falls back to encoding/json.Marshal.
func appendJSONString(dst []byte, s string) []byte {
	for i := range len(s) {
		c := s[i]
		if c < 0x20 || c >= 0x80 || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			encoded, err := json.Marshal(s)
			if err != nil {
				return dst
			}
			return append(dst, encoded...)
		}
	}
	dst = append(dst, '"')
	dst = append(dst, s...)
	dst = append(dst, '"')
	return dst
}

// parseRequestMetadata validates raw JSON and extracts requestMetadata in a
// single byte-level pass while recording top-level byte spans for zero-rescan
// downstream transforms. Any edge case (escaped or case-folded keys, duplicate
// tracked keys, non-integer numbers, non-object JSON, syntax errors) falls back
// to encoding/json.Unmarshal so accept/reject behavior is identical.
func parseRequestMetadata(raw []byte) (requestMetadata, topLevelScan, error) {
	var md requestMetadata
	var scan topLevelScan
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return md, scan, json.Unmarshal(raw, &md)
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		if skipJSONWS(raw, i+1) == len(raw) {
			scan.valid = true
			scan.closeBrace = i
			return md, scan, nil
		}
		return md, scan, json.Unmarshal(raw, &md)
	}
	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(raw, i)
		if !ok || kEsc {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		valStart := skipJSONWS(raw, i+1)
		if valStart >= len(raw) {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		var valEnd int
		var valEsc, valNonASCII bool
		if raw[valStart] == '"' {
			valEnd, valEsc, valNonASCII, ok = scanJSONString(raw, valStart)
		} else {
			valEnd, ok = scanJSONValue(raw, valStart, 1)
		}
		if !ok {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		scan.memberCount++
		val := raw[valStart:valEnd]
		switch len(key) {
		case 5:
			if string(key) == "model" {
				if scan.model.set {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
				scan.model = byteSpan{start: valStart, end: valEnd, set: true}
				if raw[valStart] == '"' {
					if valEsc || valNonASCII {
						if err := json.Unmarshal(val, &md.Model); err != nil {
							return md, topLevelScan{}, json.Unmarshal(raw, &md)
						}
					} else {
						md.Model = string(raw[valStart+1 : valEnd-1])
					}
				} else if !bytes.Equal(val, jsonNullBytes) {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
			} else if equalFoldASCII(key, "model") {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
		case 8:
			if string(key) == "messages" {
				if scan.messages.set {
					scan.messagesAmbig = true
				} else {
					scan.messages = byteSpan{start: valStart, end: valEnd, set: true}
				}
			}
		case 6:
			if string(key) == "stream" {
				switch {
				case bytes.Equal(val, jsonTrueBytes):
					md.Stream = true
				case bytes.Equal(val, jsonFalseBytes):
					md.Stream = false
				case bytes.Equal(val, jsonNullBytes):
				default:
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
			} else if equalFoldASCII(key, "stream") {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
		case 10:
			if string(key) == "max_tokens" {
				if scan.capSpans[0].set {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
				if bytes.Equal(val, jsonNullBytes) {
					scan.capSpans[0] = byteSpan{start: valStart, end: valEnd, set: true}
				} else if v, ok := parsePureUint64(val); ok {
					md.MaxTokens = v
					scan.capSpans[0] = byteSpan{start: valStart, end: valEnd, set: true}
					scan.capVals[0] = v
				} else {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
			} else if equalFoldASCII(key, "max_tokens") {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
		case 17:
			if string(key) == "max_output_tokens" {
				if scan.capSpans[2].set {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
				if bytes.Equal(val, jsonNullBytes) {
					scan.capSpans[2] = byteSpan{start: valStart, end: valEnd, set: true}
				} else if v, ok := parsePureUint64(val); ok {
					md.MaxOutput = v
					scan.capSpans[2] = byteSpan{start: valStart, end: valEnd, set: true}
					scan.capVals[2] = v
				} else {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
			} else if equalFoldASCII(key, "max_output_tokens") {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
		case 21:
			if string(key) == "max_completion_tokens" {
				if scan.capSpans[1].set {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
				if bytes.Equal(val, jsonNullBytes) {
					scan.capSpans[1] = byteSpan{start: valStart, end: valEnd, set: true}
				} else if v, ok := parsePureUint64(val); ok {
					md.MaxCompletion = v
					scan.capSpans[1] = byteSpan{start: valStart, end: valEnd, set: true}
					scan.capVals[1] = v
				} else {
					return md, topLevelScan{}, json.Unmarshal(raw, &md)
				}
			} else if equalFoldASCII(key, "max_completion_tokens") {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return md, topLevelScan{}, json.Unmarshal(raw, &md)
			}
			scan.valid = true
			scan.closeBrace = i
			return md, scan, nil
		}
		if raw[i] != ',' {
			return md, topLevelScan{}, json.Unmarshal(raw, &md)
		}
		i = skipJSONWS(raw, i+1)
	}
}

var (
	jsonNullBytes  = []byte("null")
	jsonTrueBytes  = []byte("true")
	jsonFalseBytes = []byte("false")
)

type byteEdit struct {
	start int
	end   int
	repl  []byte
}

// applyByteEdits splices non-overlapping edits (in any order) into raw in a
// single allocation.
func applyByteEdits(raw []byte, edits []byteEdit) []byte {
	// Insertion sort — edits are tiny or already sorted except for model/cap spans.
	for i := 1; i < len(edits); i++ {
		e := edits[i]
		j := i - 1
		for j >= 0 && edits[j].start > e.start {
			edits[j+1] = edits[j]
			j--
		}
		edits[j+1] = e
	}
	newLen := len(raw)
	for _, e := range edits {
		newLen += len(e.repl) - (e.end - e.start)
	}
	out := make([]byte, 0, newLen)
	pos := 0
	for _, e := range edits {
		out = append(out, raw[pos:e.start]...)
		out = append(out, e.repl...)
		pos = e.end
	}
	out = append(out, raw[pos:]...)
	return out
}

// spliceFromScan rewrites top-level "model" (and caps output-token fields when
// limit > 0) using byte spans already discovered by parseRequestMetadata.
func spliceFromScan(raw []byte, scan topLevelScan, upstreamModel string, limit int) []byte {
	out, _ := spliceFromScanOpts(raw, scan, upstreamModel, limit, false)
	return out
}

func spliceFromScanStrip(raw []byte, scan topLevelScan, upstreamModel string, limit int) ([]byte, bool) {
	return spliceFromScanOpts(raw, scan, upstreamModel, limit, true)
}

func spliceFromScanOpts(raw []byte, scan topLevelScan, upstreamModel string, limit int, stripReasoning bool) ([]byte, bool) {
	var modelBuf [128]byte
	modelJSON := appendJSONString(modelBuf[:0], upstreamModel)

	var insertBuf [140]byte
	var limitBytes []byte

	var editsBuf [16]byteEdit
	edits := editsBuf[:0]

	if stripReasoning {
		if scan.messagesAmbig {
			return nil, false
		}
		if scan.messages.set && hasReasoningMarkers(raw[scan.messages.start:scan.messages.end]) {
			var ok bool
			edits, ok = appendStripReasoningEdits(raw, scan.messages.start, scan.messages.end, edits)
			if !ok {
				return nil, false
			}
		}
	}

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
		return raw, true
	}
	return applyByteEdits(raw, edits), true
}

// appendStripReasoningEdits appends sorted, non-overlapping deletion spans
// removing "reasoning" and "reasoning_content" members from object elements of
// the JSON array raw[arrStart:arrEnd]. Returns ok == false on escaped object
// keys or unexpected syntax so callers fall back to decodeChunkMap.
func appendStripReasoningEdits(raw []byte, arrStart, arrEnd int, edits []byteEdit) ([]byteEdit, bool) {
	if arrStart >= arrEnd || raw[arrStart] != '[' {
		return edits, true
	}
	i := skipJSONWS(raw, arrStart+1)
	if i < arrEnd && raw[i] == ']' {
		return edits, true
	}
	for i < arrEnd {
		if raw[i] != '{' {
			end, ok := scanJSONValue(raw, i, 2)
			if !ok || end > arrEnd {
				return nil, false
			}
			i = skipJSONWS(raw, end)
		} else {
			i = skipJSONWS(raw, i+1)
			if i < arrEnd && raw[i] == '}' {
				i = skipJSONWS(raw, i+1)
			} else {
				keptCount := 0
				lastKeptEnd := -1
				firstDropStart := -1
				mergingDrop := false
				for {
					kStart := i
					kEnd, kEsc, _, ok := scanJSONString(raw, i)
					if !ok || kEsc || kEnd > arrEnd {
						return nil, false
					}
					key := raw[kStart+1 : kEnd-1]
					i = skipJSONWS(raw, kEnd)
					if i >= arrEnd || raw[i] != ':' {
						return nil, false
					}
					valStart := skipJSONWS(raw, i+1)
					valEnd, ok := scanJSONValue(raw, valStart, 3)
					if !ok || valEnd > arrEnd {
						return nil, false
					}
					drop := (len(key) == 9 && string(key) == "reasoning") ||
						(len(key) == 17 && string(key) == "reasoning_content")
					if drop {
						if keptCount == 0 {
							if firstDropStart < 0 {
								firstDropStart = kStart
							}
						} else if mergingDrop {
							edits[len(edits)-1].end = valEnd
						} else {
							edits = append(edits, byteEdit{start: lastKeptEnd, end: valEnd})
							mergingDrop = true
						}
					} else {
						if firstDropStart >= 0 {
							edits = append(edits, byteEdit{start: firstDropStart, end: kStart})
							firstDropStart = -1
						}
						keptCount++
						lastKeptEnd = valEnd
						mergingDrop = false
					}
					i = skipJSONWS(raw, valEnd)
					if i >= arrEnd {
						return nil, false
					}
					if raw[i] == '}' {
						if firstDropStart >= 0 {
							edits = append(edits, byteEdit{start: firstDropStart, end: i})
						}
						i = skipJSONWS(raw, i+1)
						break
					}
					if raw[i] != ',' {
						return nil, false
					}
					i = skipJSONWS(raw, i+1)
				}
			}
		}
		if i >= arrEnd {
			return nil, false
		}
		if raw[i] == ']' {
			return edits, true
		}
		if raw[i] != ',' {
			return nil, false
		}
		i = skipJSONWS(raw, i+1)
	}
	return nil, false
}

// stripReasoningContentFast deletes "reasoning" and "reasoning_content" fields
// from top-level messages[] elements directly in bytes without decoding the
// JSON tree. Returns handled == false on escaped/duplicate keys or syntax edges.
func stripReasoningContentFast(raw []byte) ([]byte, bool) {
	sp, scanned := findTopLevelFieldSpan(raw, "messages")
	if !scanned {
		return nil, false
	}
	if !sp.set || sp.start >= sp.end || raw[sp.start] != '[' || !hasReasoningMarkers(raw[sp.start:sp.end]) {
		return raw, true
	}
	var editsBuf [16]byteEdit
	edits, ok := appendStripReasoningEdits(raw, sp.start, sp.end, editsBuf[:0])
	if !ok {
		return nil, false
	}
	if len(edits) == 0 {
		return raw, true
	}
	return applyByteEdits(raw, edits), true
}

// spliceTopLevelModel rewrites or inserts the top-level "model" JSON field in
// place without decoding nested structures. Returns (result, handled):
//   - handled == true: result is final (either spliced body or original raw on
//     syntax error / non-object JSON).
//   - handled == false: edge case (escaped key, duplicate "model" key) — caller
//     should fall back to encoding/json.
func spliceTopLevelModel(raw []byte, upstreamModel string) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		// Non-object or empty JSON: preserve remapBody's contract of returning raw.
		return raw, true
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		if skipJSONWS(raw, i+1) != len(raw) {
			return raw, true
		}
		var buf [140]byte
		out := append(buf[:0], `{"model":`...)
		out = appendJSONString(out, upstreamModel)
		out = append(out, '}')
		res := make([]byte, len(out))
		copy(res, out)
		return res, true
	}
	var modelSpan byteSpan
	memberCount := 0
	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(raw, i)
		if !ok {
			return raw, true
		}
		if kEsc {
			return nil, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return raw, true
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, ok := scanJSONValue(raw, valStart, 1)
		if !ok {
			return raw, true
		}
		memberCount++
		if len(key) == 5 && string(key) == "model" {
			if modelSpan.set {
				return nil, false // duplicate "model" key: let encoding/json canonicalize
			}
			modelSpan = byteSpan{start: valStart, end: valEnd, set: true}
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return raw, true
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return raw, true
			}
			var modelBuf [128]byte
			modelJSON := appendJSONString(modelBuf[:0], upstreamModel)
			if modelSpan.set {
				if bytes.Equal(raw[modelSpan.start:modelSpan.end], modelJSON) {
					return raw, true
				}
				out := make([]byte, 0, len(raw)-(modelSpan.end-modelSpan.start)+len(modelJSON))
				out = append(out, raw[:modelSpan.start]...)
				out = append(out, modelJSON...)
				out = append(out, raw[modelSpan.end:]...)
				return out, true
			}
			// Missing "model": insert before closing brace.
			out := make([]byte, 0, len(raw)+len(`,"model":`)+len(modelJSON))
			out = append(out, raw[:i]...)
			if memberCount > 0 {
				out = append(out, ',')
			}
			out = append(out, `"model":`...)
			out = append(out, modelJSON...)
			out = append(out, raw[i:]...)
			return out, true
		}
		if raw[i] != ',' {
			return raw, true
		}
		i = skipJSONWS(raw, i+1)
	}
}

// capMaxTokensFast scans top-level output-limit fields without decoding nested
// trees. Returns (result, handled); handled == false triggers the full decoder
// fallback for escaped/duplicate keys or floating-point values.
func capMaxTokensFast(raw []byte, limit int) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return raw, true
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return raw, true
	}
	uLimit := uint64(limit)
	var seen [3]bool
	var editsBuf [3]byteEdit
	edits := editsBuf[:0]
	var limitBytes []byte

	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(raw, i)
		if !ok {
			return raw, true
		}
		if kEsc {
			return nil, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return raw, true
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, ok := scanJSONValue(raw, valStart, 1)
		if !ok {
			return raw, true
		}
		fieldIdx := -1
		switch len(key) {
		case 10:
			if string(key) == "max_tokens" {
				fieldIdx = 0
			}
		case 21:
			if string(key) == "max_completion_tokens" {
				fieldIdx = 1
			}
		case 17:
			if string(key) == "max_output_tokens" {
				fieldIdx = 2
			}
		}
		if fieldIdx >= 0 {
			if seen[fieldIdx] {
				return nil, false
			}
			seen[fieldIdx] = true
			val := raw[valStart:valEnd]
			if raw[valStart] >= '0' && raw[valStart] <= '9' {
				v, pure := parsePureUint64(val)
				if !pure {
					return nil, false // float or scientific notation
				}
				if v > uLimit {
					if limitBytes == nil {
						limitBytes = strconv.AppendInt(nil, int64(limit), 10)
					}
					edits = append(edits, byteEdit{start: valStart, end: valEnd, repl: limitBytes})
				}
			} else if raw[valStart] == '-' {
				// Negative number cannot exceed positive limit, no edit needed.
			}
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return raw, true
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return raw, true
			}
			if len(edits) == 0 {
				return raw, true
			}
			return applyByteEdits(raw, edits), true
		}
		if raw[i] != ',' {
			return raw, true
		}
		i = skipJSONWS(raw, i+1)
	}
}

// findTopLevelField returns the raw JSON value slice for a single top-level key
// inside a JSON object without decoding sibling fields. Returns (val, found, ok);
// ok == false indicates escaped/duplicate/case-folded keys or non-object syntax
// so callers can fall back to encoding/json.
func findTopLevelFieldSpan(raw []byte, target string) (byteSpan, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return byteSpan{}, false
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return byteSpan{}, skipJSONWS(raw, i+1) == len(raw)
	}
	var match byteSpan
	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(raw, i)
		if !ok || kEsc {
			return byteSpan{}, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return byteSpan{}, false
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, ok := scanJSONValue(raw, valStart, 1)
		if !ok {
			return byteSpan{}, false
		}
		if len(key) == len(target) && string(key) == target {
			if match.set {
				return byteSpan{}, false
			}
			match = byteSpan{start: valStart, end: valEnd, set: true}
		} else if equalFoldASCII(key, target) {
			return byteSpan{}, false
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return byteSpan{}, false
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return byteSpan{}, false
			}
			return match, true
		}
		if raw[i] != ',' {
			return byteSpan{}, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

func findTopLevelField(raw []byte, target string) ([]byte, bool, bool) {
	sp, ok := findTopLevelFieldSpan(raw, target)
	if !ok || !sp.set {
		return nil, false, ok
	}
	return raw[sp.start:sp.end], true, true
}

// findTopLevelUsageOrResponse scans top-level keys of a JSON response once and
// returns raw slices for "usage" and/or "response". ok == false signals an
// edge case (escaped, case-folded, duplicate key, or syntax error) where the
// caller should fall back to encoding/json.Unmarshal.
func findTopLevelUsageOrResponse(raw []byte) (usageVal, respVal []byte, ok bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, nil, false
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return nil, nil, skipJSONWS(raw, i+1) == len(raw)
	}
	hasUsage, hasResp := false, false
	for {
		kStart := i
		kEnd, kEsc, _, scanned := scanJSONString(raw, i)
		if !scanned || kEsc {
			return nil, nil, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return nil, nil, false
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, scanned := scanJSONValue(raw, valStart, 1)
		if !scanned {
			return nil, nil, false
		}
		switch len(key) {
		case 5:
			if string(key) == "usage" {
				if hasUsage {
					return nil, nil, false
				}
				usageVal = raw[valStart:valEnd]
				hasUsage = true
			} else if equalFoldASCII(key, "usage") {
				return nil, nil, false
			}
		case 8:
			if string(key) == "response" {
				if hasResp {
					return nil, nil, false
				}
				respVal = raw[valStart:valEnd]
				hasResp = true
			} else if equalFoldASCII(key, "response") {
				return nil, nil, false
			}
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return nil, nil, false
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return nil, nil, false
			}
			return usageVal, respVal, true
		}
		if raw[i] != ',' {
			return nil, nil, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

func parseCachedTokensObject(raw []byte) (cached uint64, handled bool) {
	if bytes.Equal(raw, jsonNullBytes) {
		return 0, true
	}
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return 0, false
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return 0, skipJSONWS(raw, i+1) == len(raw)
	}
	seen := false
	for {
		kStart := i
		kEnd, kEsc, _, scanned := scanJSONString(raw, i)
		if !scanned || kEsc {
			return 0, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return 0, false
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, scanned := scanJSONValue(raw, valStart, 2)
		if !scanned {
			return 0, false
		}
		if len(key) == 13 && string(key) == "cached_tokens" {
			if seen {
				return 0, false
			}
			seen = true
			val := raw[valStart:valEnd]
			if !bytes.Equal(val, jsonNullBytes) {
				v, pure := parsePureUint64(val)
				if !pure {
					return 0, false
				}
				cached = v
			}
		} else if equalFoldASCII(key, "cached_tokens") {
			return 0, false
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return 0, false
		}
		if raw[i] == '}' {
			return cached, skipJSONWS(raw, i+1) == len(raw)
		}
		if raw[i] != ',' {
			return 0, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

// parseUsageObject extracts token counters from a JSON "usage" object without
// allocation. Returns handled == false on escaped, case-folded, duplicate keys
// or non-integer values so the caller falls back to encoding/json.
func parseUsageObject(raw []byte) (in, out, cache uint64, ok, handled bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return 0, 0, 0, false, false
	}
	i = skipJSONWS(raw, i+1)
	if i < len(raw) && raw[i] == '}' {
		return 0, 0, 0, false, skipJSONWS(raw, i+1) == len(raw)
	}
	var prompt, completion, input, output, promptCached, inputCached uint64
	var hasPrompt, hasCompletion, hasInput, hasOutput bool
	var seen [6]bool
	for {
		kStart := i
		kEnd, kEsc, _, scanned := scanJSONString(raw, i)
		if !scanned || kEsc {
			return 0, 0, 0, false, false
		}
		key := raw[kStart+1 : kEnd-1]
		i = skipJSONWS(raw, kEnd)
		if i >= len(raw) || raw[i] != ':' {
			return 0, 0, 0, false, false
		}
		valStart := skipJSONWS(raw, i+1)
		valEnd, scanned := scanJSONValue(raw, valStart, 1)
		if !scanned {
			return 0, 0, 0, false, false
		}
		val := raw[valStart:valEnd]
		switch len(key) {
		case 12:
			switch string(key) {
			case "input_tokens":
				if seen[2] {
					return 0, 0, 0, false, false
				}
				seen[2] = true
				if !bytes.Equal(val, jsonNullBytes) {
					v, pure := parsePureUint64(val)
					if !pure {
						return 0, 0, 0, false, false
					}
					input, hasInput = v, true
				}
			default:
				if equalFoldASCII(key, "input_tokens") {
					return 0, 0, 0, false, false
				}
			}
		case 13:
			switch string(key) {
			case "prompt_tokens":
				if seen[0] {
					return 0, 0, 0, false, false
				}
				seen[0] = true
				if !bytes.Equal(val, jsonNullBytes) {
					v, pure := parsePureUint64(val)
					if !pure {
						return 0, 0, 0, false, false
					}
					prompt, hasPrompt = v, true
				}
			case "output_tokens":
				if seen[3] {
					return 0, 0, 0, false, false
				}
				seen[3] = true
				if !bytes.Equal(val, jsonNullBytes) {
					v, pure := parsePureUint64(val)
					if !pure {
						return 0, 0, 0, false, false
					}
					output, hasOutput = v, true
				}
			default:
				if equalFoldASCII(key, "prompt_tokens") || equalFoldASCII(key, "output_tokens") {
					return 0, 0, 0, false, false
				}
			}
		case 17:
			if string(key) == "completion_tokens" {
				if seen[1] {
					return 0, 0, 0, false, false
				}
				seen[1] = true
				if !bytes.Equal(val, jsonNullBytes) {
					v, pure := parsePureUint64(val)
					if !pure {
						return 0, 0, 0, false, false
					}
					completion, hasCompletion = v, true
				}
			} else if equalFoldASCII(key, "completion_tokens") {
				return 0, 0, 0, false, false
			}
		case 20:
			if string(key) == "input_tokens_details" {
				if seen[5] {
					return 0, 0, 0, false, false
				}
				seen[5] = true
				c, h := parseCachedTokensObject(val)
				if !h {
					return 0, 0, 0, false, false
				}
				inputCached = c
			} else if equalFoldASCII(key, "input_tokens_details") {
				return 0, 0, 0, false, false
			}
		case 21:
			if string(key) == "prompt_tokens_details" {
				if seen[4] {
					return 0, 0, 0, false, false
				}
				seen[4] = true
				c, h := parseCachedTokensObject(val)
				if !h {
					return 0, 0, 0, false, false
				}
				promptCached = c
			} else if equalFoldASCII(key, "prompt_tokens_details") {
				return 0, 0, 0, false, false
			}
		}
		i = skipJSONWS(raw, valEnd)
		if i >= len(raw) {
			return 0, 0, 0, false, false
		}
		if raw[i] == '}' {
			if skipJSONWS(raw, i+1) != len(raw) {
				return 0, 0, 0, false, false
			}
			if hasPrompt && hasCompletion {
				return prompt, completion, promptCached, true, true
			}
			if hasInput && hasOutput {
				return input, output, inputCached, true, true
			}
			return 0, 0, 0, false, true
		}
		if raw[i] != ',' {
			return 0, 0, 0, false, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

var (
	strictFieldMarker = []byte(`"strict"`)
	jsonSystemRole    = []byte(`"system"`)
	jsonDeveloperRole = []byte(`"developer"`)
	jsonToolRole      = []byte(`"tool"`)
)

func isPlainJSONStringBytes(inner []byte, hasEsc, hasNonASCII bool) bool {
	return !hasEsc && !hasNonASCII && !hasHTMLSpecial(inner)
}

// parseSimpleChatDelta parses the common OpenAI chat.completion.chunk payload
// without reflection or allocation when choices[0].delta only contains plain
// ASCII text/reasoning strings (free of escapes and HTML-escaped characters),
// no tool_calls, and finish_reason is absent or null. The returned slices retain
// their enclosing double quotes so callers can splice them verbatim into SSE
// frames. Any unexpected shape, duplicate/case-folded key, or syntax error
// returns handled == false so callers fall back to encoding/json.
func parseSimpleChatDelta(payload []byte) (contentQuoted, reasonQuoted []byte, handled bool) {
	i := skipJSONWS(payload, 0)
	if i >= len(payload) || payload[i] != '{' {
		return nil, nil, false
	}
	i = skipJSONWS(payload, i+1)
	if i >= len(payload) || payload[i] == '}' {
		return nil, nil, false
	}
	sawChoices := false
	for {
		kStart := i
		kEnd, kEsc, _, ok := scanJSONString(payload, i)
		if !ok || kEsc {
			return nil, nil, false
		}
		key := payload[kStart+1 : kEnd-1]
		i = skipJSONWS(payload, kEnd)
		if i >= len(payload) || payload[i] != ':' {
			return nil, nil, false
		}
		vStart := skipJSONWS(payload, i+1)
		if vStart >= len(payload) {
			return nil, nil, false
		}
		var vEnd int
		if len(key) == 7 && string(key) == "choices" {
			if sawChoices || payload[vStart] != '[' {
				return nil, nil, false
			}
			sawChoices = true
			var okc bool
			contentQuoted, reasonQuoted, vEnd, okc = parseSimpleChoicesArray(payload, vStart)
			if !okc {
				return nil, nil, false
			}
		} else {
			if equalFoldASCII(key, "type") || equalFoldASCII(key, "choices") {
				return nil, nil, false
			}
			vEnd, ok = scanJSONValue(payload, vStart, 1)
			if !ok {
				return nil, nil, false
			}
		}
		i = skipJSONWS(payload, vEnd)
		if i >= len(payload) {
			return nil, nil, false
		}
		if payload[i] == '}' {
			i = skipJSONWS(payload, i+1)
			return contentQuoted, reasonQuoted, sawChoices && i == len(payload)
		}
		if payload[i] != ',' {
			return nil, nil, false
		}
		i = skipJSONWS(payload, i+1)
	}
}

func parseSimpleChoicesArray(b []byte, arrStart int) (contentQuoted, reasonQuoted []byte, end int, ok bool) {
	i := skipJSONWS(b, arrStart+1)
	if i >= len(b) || b[i] != '{' {
		return nil, nil, 0, false
	}
	// Parse choices[0].
	i = skipJSONWS(b, i+1)
	if i >= len(b) {
		return nil, nil, 0, false
	}
	if b[i] == '}' {
		i = skipJSONWS(b, i+1)
	} else {
		sawDelta, sawFinish := false, false
		for {
			kStart := i
			kEnd, kEsc, _, oks := scanJSONString(b, i)
			if !oks || kEsc {
				return nil, nil, 0, false
			}
			key := b[kStart+1 : kEnd-1]
			i = skipJSONWS(b, kEnd)
			if i >= len(b) || b[i] != ':' {
				return nil, nil, 0, false
			}
			vStart := skipJSONWS(b, i+1)
			if vStart >= len(b) {
				return nil, nil, 0, false
			}
			var vEnd int
			switch string(key) {
			case "delta":
				if sawDelta {
					return nil, nil, 0, false
				}
				sawDelta = true
				if vStart+4 <= len(b) && bytes.Equal(b[vStart:vStart+4], jsonNullBytes) {
					vEnd = vStart + 4
				} else {
					var okd bool
					contentQuoted, reasonQuoted, vEnd, okd = parseSimpleDeltaObject(b, vStart)
					if !okd {
						return nil, nil, 0, false
					}
				}
			case "finish_reason":
				if sawFinish || vStart+4 > len(b) || !bytes.Equal(b[vStart:vStart+4], jsonNullBytes) {
					return nil, nil, 0, false
				}
				sawFinish = true
				vEnd = vStart + 4
			default:
				if equalFoldASCII(key, "delta") || equalFoldASCII(key, "finish_reason") {
					return nil, nil, 0, false
				}
				var okv bool
				vEnd, okv = scanJSONValue(b, vStart, 3)
				if !okv {
					return nil, nil, 0, false
				}
			}
			i = skipJSONWS(b, vEnd)
			if i >= len(b) {
				return nil, nil, 0, false
			}
			if b[i] == '}' {
				i = skipJSONWS(b, i+1)
				break
			}
			if b[i] != ',' {
				return nil, nil, 0, false
			}
			i = skipJSONWS(b, i+1)
		}
	}
	// Skip and syntax-validate any trailing elements of choices.
	for i < len(b) {
		if b[i] == ']' {
			return contentQuoted, reasonQuoted, i + 1, true
		}
		if b[i] != ',' {
			return nil, nil, 0, false
		}
		i = skipJSONWS(b, i+1)
		vEnd, okv := scanJSONValue(b, i, 2)
		if !okv {
			return nil, nil, 0, false
		}
		i = skipJSONWS(b, vEnd)
	}
	return nil, nil, 0, false
}

func parseSimpleDeltaObject(b []byte, objStart int) (contentQuoted, reasonQuoted []byte, end int, ok bool) {
	if objStart >= len(b) || b[objStart] != '{' {
		return nil, nil, 0, false
	}
	i := skipJSONWS(b, objStart+1)
	if i >= len(b) {
		return nil, nil, 0, false
	}
	if b[i] == '}' {
		return nil, nil, i + 1, true
	}
	var rcQuoted, rQuoted []byte
	sawContent, sawRC, sawR := false, false, false
	for {
		kStart := i
		kEnd, kEsc, _, oks := scanJSONString(b, i)
		if !oks || kEsc {
			return nil, nil, 0, false
		}
		key := b[kStart+1 : kEnd-1]
		i = skipJSONWS(b, kEnd)
		if i >= len(b) || b[i] != ':' {
			return nil, nil, 0, false
		}
		vStart := skipJSONWS(b, i+1)
		if vStart >= len(b) {
			return nil, nil, 0, false
		}
		var vEnd int
		var target *[]byte
		switch string(key) {
		case "content":
			if sawContent {
				return nil, nil, 0, false
			}
			sawContent = true
			target = &contentQuoted
		case "reasoning_content":
			if sawRC {
				return nil, nil, 0, false
			}
			sawRC = true
			target = &rcQuoted
		case "reasoning":
			if sawR {
				return nil, nil, 0, false
			}
			sawR = true
			target = &rQuoted
		default:
			if equalFoldASCII(key, "tool_calls") || equalFoldASCII(key, "content") ||
				equalFoldASCII(key, "reasoning_content") || equalFoldASCII(key, "reasoning") {
				return nil, nil, 0, false
			}
			var okv bool
			vEnd, okv = scanJSONValue(b, vStart, 4)
			if !okv {
				return nil, nil, 0, false
			}
		}
		if target != nil {
			if vStart+4 <= len(b) && bytes.Equal(b[vStart:vStart+4], jsonNullBytes) {
				vEnd = vStart + 4
			} else {
				var vEsc, vNonASCII, okv bool
				vEnd, vEsc, vNonASCII, okv = scanJSONString(b, vStart)
				if !okv || !isPlainJSONStringBytes(b[vStart+1:vEnd-1], vEsc, vNonASCII) {
					return nil, nil, 0, false
				}
				if vEnd-vStart > 2 {
					*target = b[vStart:vEnd]
				}
			}
		}
		i = skipJSONWS(b, vEnd)
		if i >= len(b) {
			return nil, nil, 0, false
		}
		if b[i] == '}' {
			if len(rcQuoted) > 0 {
				reasonQuoted = rcQuoted
			} else {
				reasonQuoted = rQuoted
			}
			return contentQuoted, reasonQuoted, i + 1, true
		}
		if b[i] != ',' {
			return nil, nil, 0, false
		}
		i = skipJSONWS(b, i+1)
	}
}

type tcDedupState struct {
	callCount   int
	resultCount int
	queue       []string
}

type tcDedupTracker struct {
	seenBuf  [16]byteSpan
	resCount [16]int
	seenN    int
	states   map[string]*tcDedupState
	counter  int
}

func (t *tcDedupTracker) promote(raw []byte) {
	t.states = make(map[string]*tcDedupState, t.seenN+8)
	for i := range t.seenN {
		sp := t.seenBuf[i]
		t.states[string(raw[sp.start:sp.end])] = &tcDedupState{callCount: 1, resultCount: t.resCount[i]}
	}
}

func (t *tcDedupTracker) recordCall(raw []byte, inner byteSpan) (fresh string, replaced bool) {
	idBytes := raw[inner.start:inner.end]
	if len(idBytes) == 0 {
		return "", false
	}
	if t.states == nil {
		for i := range t.seenN {
			sp := t.seenBuf[i]
			if bytes.Equal(raw[sp.start:sp.end], idBytes) {
				t.promote(raw)
				break
			}
		}
	}
	if t.states == nil {
		if t.seenN < len(t.seenBuf) {
			t.seenBuf[t.seenN] = inner
			t.seenN++
			return "", false
		}
		t.promote(raw)
	}
	s := t.states[string(idBytes)]
	if s == nil {
		t.states[string(idBytes)] = &tcDedupState{callCount: 1}
		return "", false
	}
	s.callCount++
	if s.callCount > 1 {
		t.counter++
		fresh = "verloc_tc_" + strconv.Itoa(t.counter)
		s.queue = append(s.queue, fresh)
		return fresh, true
	}
	return "", false
}

func (t *tcDedupTracker) recordResult(raw []byte, inner byteSpan) (fresh string, replaced bool) {
	if inner.start >= inner.end {
		return "", false
	}
	if t.states == nil {
		idBytes := raw[inner.start:inner.end]
		for i := range t.seenN {
			sp := t.seenBuf[i]
			if bytes.Equal(raw[sp.start:sp.end], idBytes) {
				t.resCount[i]++
				return "", false
			}
		}
		return "", false
	}
	s := t.states[string(raw[inner.start:inner.end])]
	if s == nil {
		return "", false
	}
	s.resultCount++
	if s.resultCount > 1 && len(s.queue) > 0 {
		fresh = s.queue[0]
		s.queue = s.queue[1:]
		return fresh, true
	}
	return "", false
}

// spliceBackendRemap applies Mistral / freeinference request normalization
// (and optional reasoning strip and max-token capping) in a single byte-level
// pass with zero map decoding on the common string-content shape. Falls back
// (handled == false) to decodeChunkMap + applyBackendRemapMap on array message
// content, top-level max_completion_tokens (for Mistral), tools carrying
// "strict", escaped keys/roles/tool-call IDs, duplicate special keys, or syntax
// edges.
func spliceBackendRemap(raw []byte, upstreamModel string, isMistral bool, stripReasoning bool, maxTokens int) ([]byte, bool) {
	i := skipJSONWS(raw, 0)
	if i >= len(raw) || raw[i] != '{' {
		return nil, false
	}
	i = skipJSONWS(raw, i+1)
	if i >= len(raw) {
		return nil, false
	}
	var modelBuf [128]byte
	modelJSON := appendJSONString(modelBuf[:0], upstreamModel)
	var insertBuf [140]byte
	var limitBytes []byte
	var editsBuf [16]byteEdit
	edits := editsBuf[:0]
	var tracker tcDedupTracker

	sawModel := false
	sawMessages := false
	sawMaxTok, sawMaxComp, sawMaxOut := false, false, false
	sawEffort, sawThinking, sawStore, sawTools := false, false, false, false

	keptCount := 0
	lastKeptEnd := -1
	firstDropStart := -1
	mergingDrop := false
	closeBrace := -1

	if raw[i] == '}' {
		closeBrace = i
	} else {
		for {
			kStart := i
			kEnd, kEsc, _, ok := scanJSONString(raw, i)
			if !ok || kEsc {
				return nil, false
			}
			key := raw[kStart+1 : kEnd-1]
			i = skipJSONWS(raw, kEnd)
			if i >= len(raw) || raw[i] != ':' {
				return nil, false
			}
			valStart := skipJSONWS(raw, i+1)
			if valStart >= len(raw) {
				return nil, false
			}
			var valEnd int
			drop := false
			switch string(key) {
			case "model":
				if sawModel {
					return nil, false
				}
				sawModel = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				if !bytes.Equal(raw[valStart:valEnd], modelJSON) {
					edits = append(edits, byteEdit{start: valStart, end: valEnd, repl: modelJSON})
				}
			case "messages":
				if sawMessages {
					return nil, false
				}
				sawMessages = true
				if raw[valStart] == '[' {
					edits, valEnd, ok = appendBackendRemapMessageEdits(raw, valStart, isMistral, stripReasoning, &tracker, edits)
				} else {
					valEnd, ok = scanJSONValue(raw, valStart, 1)
				}
				if !ok {
					return nil, false
				}
			case "reasoning_effort":
				if sawEffort {
					return nil, false
				}
				sawEffort = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				drop = isMistral
			case "thinking":
				if sawThinking {
					return nil, false
				}
				sawThinking = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				drop = isMistral
			case "store":
				if sawStore {
					return nil, false
				}
				sawStore = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				drop = isMistral
			case "max_completion_tokens":
				if sawMaxComp || isMistral {
					return nil, false
				}
				sawMaxComp = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				if maxTokens > 0 {
					edits, limitBytes, ok = maybeAppendCapEdit(raw, valStart, valEnd, maxTokens, limitBytes, edits)
					if !ok {
						return nil, false
					}
				}
			case "max_tokens":
				if sawMaxTok {
					return nil, false
				}
				sawMaxTok = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				if maxTokens > 0 {
					edits, limitBytes, ok = maybeAppendCapEdit(raw, valStart, valEnd, maxTokens, limitBytes, edits)
					if !ok {
						return nil, false
					}
				}
			case "max_output_tokens":
				if sawMaxOut {
					return nil, false
				}
				sawMaxOut = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				if maxTokens > 0 {
					edits, limitBytes, ok = maybeAppendCapEdit(raw, valStart, valEnd, maxTokens, limitBytes, edits)
					if !ok {
						return nil, false
					}
				}
			case "tools":
				if sawTools {
					return nil, false
				}
				sawTools = true
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
				if isMistral && raw[valStart] == '[' && bytes.Contains(raw[valStart:valEnd], strictFieldMarker) {
					return nil, false
				}
			default:
				valEnd, ok = scanJSONValue(raw, valStart, 1)
				if !ok {
					return nil, false
				}
			}
			if drop {
				if keptCount == 0 {
					if firstDropStart < 0 {
						firstDropStart = kStart
					}
				} else if mergingDrop {
					edits[len(edits)-1].end = valEnd
				} else {
					edits = append(edits, byteEdit{start: lastKeptEnd, end: valEnd})
					mergingDrop = true
				}
			} else {
				if firstDropStart >= 0 {
					edits = append(edits, byteEdit{start: firstDropStart, end: kStart})
					firstDropStart = -1
				}
				keptCount++
				lastKeptEnd = valEnd
				mergingDrop = false
			}
			i = skipJSONWS(raw, valEnd)
			if i >= len(raw) {
				return nil, false
			}
			if raw[i] == '}' {
				if firstDropStart >= 0 {
					edits = append(edits, byteEdit{start: firstDropStart, end: i})
				}
				closeBrace = i
				break
			}
			if raw[i] != ',' {
				return nil, false
			}
			i = skipJSONWS(raw, i+1)
		}
	}
	if skipJSONWS(raw, closeBrace+1) != len(raw) {
		return nil, false
	}
	if !sawModel {
		ins := insertBuf[:0]
		if keptCount > 0 {
			ins = append(ins, ',')
		}
		ins = append(ins, `"model":`...)
		ins = append(ins, modelJSON...)
		edits = append(edits, byteEdit{start: closeBrace, end: closeBrace, repl: ins})
	}
	if len(edits) == 0 {
		return raw, true
	}
	return applyByteEdits(raw, edits), true
}

func maybeAppendCapEdit(raw []byte, valStart, valEnd, limit int, limitBytes []byte, edits []byteEdit) ([]byteEdit, []byte, bool) {
	v, ok := parsePureUint64(raw[valStart:valEnd])
	if !ok {
		return nil, nil, false
	}
	if v > uint64(limit) {
		if limitBytes == nil {
			limitBytes = strconv.AppendInt(nil, int64(limit), 10)
		}
		edits = append(edits, byteEdit{start: valStart, end: valEnd, repl: limitBytes})
	}
	return edits, limitBytes, true
}

func appendBackendRemapMessageEdits(raw []byte, arrStart int, isMistral, stripReasoning bool, tracker *tcDedupTracker, edits []byteEdit) ([]byteEdit, int, bool) {
	i := skipJSONWS(raw, arrStart+1)
	if i >= len(raw) {
		return nil, 0, false
	}
	if raw[i] == ']' {
		return edits, i + 1, true
	}
	for {
		if raw[i] != '{' {
			end, ok := scanJSONValue(raw, i, 2)
			if !ok {
				return nil, 0, false
			}
			i = skipJSONWS(raw, end)
		} else {
			i = skipJSONWS(raw, i+1)
			if i >= len(raw) {
				return nil, 0, false
			}
			if raw[i] == '}' {
				i = skipJSONWS(raw, i+1)
			} else {
				sawRole, sawContent, sawTC, sawTCID := false, false, false, false
				isToolRole := false
				var tcIDSpan byteSpan
				keptCount := 0
				lastKeptEnd := -1
				firstDropStart := -1
				mergingDrop := false
				for {
					kStart := i
					kEnd, kEsc, _, ok := scanJSONString(raw, i)
					if !ok || kEsc {
						return nil, 0, false
					}
					key := raw[kStart+1 : kEnd-1]
					i = skipJSONWS(raw, kEnd)
					if i >= len(raw) || raw[i] != ':' {
						return nil, 0, false
					}
					valStart := skipJSONWS(raw, i+1)
					if valStart >= len(raw) {
						return nil, 0, false
					}
					var valEnd int
					drop := false
					switch string(key) {
					case "role":
						if sawRole {
							return nil, 0, false
						}
						sawRole = true
						if raw[valStart] == '"' {
							var vEsc bool
							valEnd, vEsc, _, ok = scanJSONString(raw, valStart)
							if !ok || vEsc {
								return nil, 0, false
							}
							val := raw[valStart:valEnd]
							if bytes.Equal(val, jsonDeveloperRole) {
								edits = append(edits, byteEdit{start: valStart, end: valEnd, repl: jsonSystemRole})
							} else if bytes.Equal(val, jsonToolRole) {
								isToolRole = true
							}
						} else {
							valEnd, ok = scanJSONValue(raw, valStart, 3)
							if !ok {
								return nil, 0, false
							}
						}
					case "content":
						if sawContent {
							return nil, 0, false
						}
						sawContent = true
						if isMistral && raw[valStart] == '[' {
							return nil, 0, false
						}
						valEnd, ok = scanJSONValue(raw, valStart, 3)
						if !ok {
							return nil, 0, false
						}
					case "tool_calls":
						if sawTC {
							return nil, 0, false
						}
						sawTC = true
						if isMistral && raw[valStart] == '[' {
							edits, valEnd, ok = appendMistralToolCallEdits(raw, valStart, tracker, edits)
						} else {
							valEnd, ok = scanJSONValue(raw, valStart, 3)
						}
						if !ok {
							return nil, 0, false
						}
					case "tool_call_id":
						if sawTCID {
							return nil, 0, false
						}
						sawTCID = true
						if isMistral && raw[valStart] == '"' {
							var vEsc bool
							valEnd, vEsc, _, ok = scanJSONString(raw, valStart)
							if !ok || vEsc {
								return nil, 0, false
							}
							tcIDSpan = byteSpan{start: valStart + 1, end: valEnd - 1, set: true}
						} else {
							valEnd, ok = scanJSONValue(raw, valStart, 3)
							if !ok {
								return nil, 0, false
							}
						}
					case "reasoning", "reasoning_content":
						valEnd, ok = scanJSONValue(raw, valStart, 3)
						if !ok {
							return nil, 0, false
						}
						drop = stripReasoning
					default:
						valEnd, ok = scanJSONValue(raw, valStart, 3)
						if !ok {
							return nil, 0, false
						}
					}
					if drop {
						if keptCount == 0 {
							if firstDropStart < 0 {
								firstDropStart = kStart
							}
						} else if mergingDrop {
							edits[len(edits)-1].end = valEnd
						} else {
							edits = append(edits, byteEdit{start: lastKeptEnd, end: valEnd})
							mergingDrop = true
						}
					} else {
						if firstDropStart >= 0 {
							edits = append(edits, byteEdit{start: firstDropStart, end: kStart})
							firstDropStart = -1
						}
						keptCount++
						lastKeptEnd = valEnd
						mergingDrop = false
					}
					i = skipJSONWS(raw, valEnd)
					if i >= len(raw) {
						return nil, 0, false
					}
					if raw[i] == '}' {
						if firstDropStart >= 0 {
							edits = append(edits, byteEdit{start: firstDropStart, end: i})
						}
						if isMistral && isToolRole && tcIDSpan.set {
							if fresh, replaced := tracker.recordResult(raw, tcIDSpan); replaced {
								edits = append(edits, byteEdit{start: tcIDSpan.start, end: tcIDSpan.end, repl: []byte(fresh)})
							}
						}
						i = skipJSONWS(raw, i+1)
						break
					}
					if raw[i] != ',' {
						return nil, 0, false
					}
					i = skipJSONWS(raw, i+1)
				}
			}
		}
		if i >= len(raw) {
			return nil, 0, false
		}
		if raw[i] == ']' {
			return edits, i + 1, true
		}
		if raw[i] != ',' {
			return nil, 0, false
		}
		i = skipJSONWS(raw, i+1)
	}
}

func appendMistralToolCallEdits(raw []byte, arrStart int, tracker *tcDedupTracker, edits []byteEdit) ([]byteEdit, int, bool) {
	i := skipJSONWS(raw, arrStart+1)
	if i >= len(raw) {
		return nil, 0, false
	}
	if raw[i] == ']' {
		return edits, i + 1, true
	}
	for {
		if raw[i] != '{' {
			end, ok := scanJSONValue(raw, i, 4)
			if !ok {
				return nil, 0, false
			}
			i = skipJSONWS(raw, end)
		} else {
			i = skipJSONWS(raw, i+1)
			if i >= len(raw) {
				return nil, 0, false
			}
			if raw[i] == '}' {
				i = skipJSONWS(raw, i+1)
			} else {
				sawID := false
				for {
					kStart := i
					kEnd, kEsc, _, ok := scanJSONString(raw, i)
					if !ok || kEsc {
						return nil, 0, false
					}
					key := raw[kStart+1 : kEnd-1]
					i = skipJSONWS(raw, kEnd)
					if i >= len(raw) || raw[i] != ':' {
						return nil, 0, false
					}
					valStart := skipJSONWS(raw, i+1)
					if valStart >= len(raw) {
						return nil, 0, false
					}
					var valEnd int
					if len(key) == 2 && string(key) == "id" {
						if sawID {
							return nil, 0, false
						}
						sawID = true
						if raw[valStart] == '"' {
							var vEsc bool
							valEnd, vEsc, _, ok = scanJSONString(raw, valStart)
							if !ok || vEsc {
								return nil, 0, false
							}
							inner := byteSpan{start: valStart + 1, end: valEnd - 1}
							if fresh, replaced := tracker.recordCall(raw, inner); replaced {
								edits = append(edits, byteEdit{start: inner.start, end: inner.end, repl: []byte(fresh)})
							}
						} else {
							valEnd, ok = scanJSONValue(raw, valStart, 5)
							if !ok {
								return nil, 0, false
							}
						}
					} else {
						valEnd, ok = scanJSONValue(raw, valStart, 5)
						if !ok {
							return nil, 0, false
						}
					}
					i = skipJSONWS(raw, valEnd)
					if i >= len(raw) {
						return nil, 0, false
					}
					if raw[i] == '}' {
						i = skipJSONWS(raw, i+1)
						break
					}
					if raw[i] != ',' {
						return nil, 0, false
					}
					i = skipJSONWS(raw, i+1)
				}
			}
		}
		if i >= len(raw) {
			return nil, 0, false
		}
		if raw[i] == ']' {
			return edits, i + 1, true
		}
		if raw[i] != ',' {
			return nil, 0, false
		}
		i = skipJSONWS(raw, i+1)
	}
}
