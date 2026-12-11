package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const maxSSELineBytes = 8 << 20

// maxEventBufBytes bounds the buffered bytes of one SSE event. Events flush
// at blank-line boundaries, but an upstream that sends data lines forever
// without one would otherwise grow the buffer without limit while the
// client sees nothing. Past this cap the partial event is flushed as-is —
// byte-identical passthrough, since the client parser also waits for the
// blank line — so memory stays bounded without ever aborting a healthy
// stream for sending a legitimately large event.
const maxEventBufBytes = 2 << 20

const (
	maxPooledBufCap       = 64 << 10
	spillMemInitCap       = 64 << 10
	maxPooledSpillMemCap  = 128 << 10
	maxPreallocBodyBytes  = 1 << 20
	sseCoalesceFlushBytes = 4 << 10
)

var (
	spillChunkPool = sync.Pool{
		New: func() any {
			b := make([]byte, 32<<10)
			return &b
		},
	}
	spillMemPool = sync.Pool{
		New: func() any {
			b := make([]byte, 0, spillMemInitCap)
			return &b
		},
	}
	sseReaderPool = sync.Pool{
		New: func() any {
			return bufio.NewReaderSize(nil, 16<<10)
		},
	}
	sseEventBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, 0, 4096)
			return &b
		},
	}
)

// maxPost200Duration is the absolute ceiling on a healthy upstream response
// once a 200 is in hand. The retry budget (correctly) stops at that point
// and the idle reader only bounds gaps between reads, so without this a
// slow-drip upstream (one byte per idle window) could pin an in-flight
// slot forever. Ten minutes is far beyond any legitimate generation —
// production long-tail requests finish in tens of seconds — while still
// bounding the drip.
const maxPost200Duration = 10 * time.Minute

// Matches balance / rate-limit style errors in a 400 body so we can fail over.
type committedStreamWriter struct {
	http.ResponseWriter
	rc           *http.ResponseController
	response     *http.Response
	requestID    string
	idle         time.Duration
	lastDeadline time.Time
	beforeCommit func() error
	committed    bool
	noDeadline   bool
	noFlush      bool
}

func (w *committedStreamWriter) controller() *http.ResponseController {
	if w.rc == nil {
		w.rc = http.NewResponseController(w.ResponseWriter)
	}
	return w.rc
}

func (w *committedStreamWriter) extendDeadline() {
	if w.noDeadline || w.idle <= 0 {
		return
	}
	now := time.Now()
	step := min(w.idle/4, time.Second)
	if !w.lastDeadline.IsZero() && now.Sub(w.lastDeadline) < step {
		return
	}
	if err := w.controller().SetWriteDeadline(now.Add(w.idle)); errors.Is(err, http.ErrNotSupported) {
		w.noDeadline = true
		return
	}
	w.lastDeadline = now
}

func (w *committedStreamWriter) Write(p []byte) (int, error) {
	if !w.committed {
		if err := w.beforeCommit(); err != nil {
			return 0, err
		}
		copyResponseHeaders(w.ResponseWriter, w.response, true)
		w.Header().Set("X-Request-ID", w.requestID)
		w.ResponseWriter.WriteHeader(http.StatusOK)
		w.committed = true
	}
	w.extendDeadline()
	return w.ResponseWriter.Write(p)
}

func (w *committedStreamWriter) FlushError() error {
	w.extendDeadline()
	if w.noFlush {
		return nil
	}
	err := w.controller().Flush()
	if errors.Is(err, http.ErrNotSupported) {
		w.noFlush = true
		return nil
	}
	return err
}

// Non-stream responses are buffered before anything is written to the
// client (usage must be extracted and failover must still be possible).
// Holding up to 64 MiB per in-flight request in RAM does not scale, so
// past nonStreamMemLimit the tail spills to a temp file. The hard ceiling
// is unchanged: oversized or invalid bodies are still rejected.
const maxNonStreamBody = int64(64 << 20)

var nonStreamMemLimit = int64(8 << 20) // var so tests can shrink it

// spillTempDir is where oversized non-stream bodies spill. It must be
// DISK-backed: /tmp is tmpfs (RAM) on typical hosts, including the
// production box, so spilling there would defeat the point. Set once at
// server construction to the analytics DB's directory; empty falls back
// to os.TempDir.
var spillTempDir string

func setSpillTempDir(dir string) { spillTempDir = dir }

func createSpillFile() (*os.File, error) {
	if spillTempDir != "" {
		if f, err := os.CreateTemp(spillTempDir, "verloc-body-*"); err == nil {
			return f, nil
		}
	}
	return os.CreateTemp("", "verloc-body-*")
}

type spillBody struct {
	mem      []byte  // prefix, up to nonStreamMemLimit
	memPtr   *[]byte // pooled backing handle returned in close()
	file     *os.File
	fileSize int64
	size     int64
}

// readRequestBody reads an HTTP request body while honoring a bounded
// Content-Length pre-allocation hint to avoid repeated slice growth doublings
// and protect against spoofed huge Content-Length headers.
func readRequestBody(r io.Reader, contentLength, maxBodyBytes int64) ([]byte, error) {
	if contentLength <= 0 {
		return io.ReadAll(r)
	}
	hint := contentLength
	if maxBodyBytes > 0 && hint > maxBodyBytes {
		hint = maxBodyBytes
	}
	if hint > maxPreallocBodyBytes {
		hint = maxPreallocBodyBytes
	}
	buf := make([]byte, 0, hint+1)
	for {
		n, err := r.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if err != nil {
			if err == io.EOF {
				err = nil
			}
			return buf, err
		}
		if len(buf) == cap(buf) {
			buf = append(buf, 0)[:len(buf)]
		}
	}
}

func readSpillBody(r io.Reader) (*spillBody, error) {
	return readSpillBodyWithHint(r, -1)
}

func readSpillBodyWithHint(r io.Reader, contentLength int64) (*spillBody, error) {
	b := &spillBody{}
	memLimit := nonStreamMemLimit
	if contentLength > maxPooledSpillMemCap && memLimit > maxPooledSpillMemCap {
		hint := min(contentLength+1, memLimit, maxPreallocBodyBytes)
		b.mem = make([]byte, 0, hint)
	} else if memLimit > 0 {
		ptr := spillMemPool.Get().(*[]byte)
		b.memPtr = ptr
		b.mem = (*ptr)[:0]
	}
	var chunkPtr *[]byte
	for {
		room := memLimit - int64(len(b.mem))
		if b.file == nil && room > 0 {
			if len(b.mem) == cap(b.mem) {
				nextCap := cap(b.mem) * 2
				if nextCap == 0 {
					nextCap = 32 << 10
				}
				if int64(nextCap) > memLimit {
					nextCap = int(memLimit)
				}
				grown := make([]byte, len(b.mem), nextCap)
				copy(grown, b.mem)
				if b.memPtr != nil && nextCap > maxPooledSpillMemCap {
					*b.memPtr = (*b.memPtr)[:0]
					spillMemPool.Put(b.memPtr)
					b.memPtr = nil
				}
				b.mem = grown
			}
			avail := cap(b.mem) - len(b.mem)
			if int64(avail) > room {
				avail = int(room)
			}
			n, err := r.Read(b.mem[len(b.mem) : len(b.mem)+avail])
			if n > 0 {
				b.mem = b.mem[:len(b.mem)+n]
				b.size += int64(n)
			}
			if err == io.EOF {
				return b, nil
			}
			if err != nil {
				return b, err
			}
			continue
		}
		if chunkPtr == nil {
			chunkPtr = spillChunkPool.Get().(*[]byte)
			defer spillChunkPool.Put(chunkPtr)
		}
		chunk := *chunkPtr
		n, err := r.Read(chunk)
		if n > 0 {
			if b.file == nil {
				f, ferr := createSpillFile()
				if ferr != nil {
					return b, ferr
				}
				b.file = f
			}
			if _, werr := b.file.Write(chunk[:n]); werr != nil {
				return b, werr
			}
			b.fileSize += int64(n)
			b.size += int64(n)
		}
		if err == io.EOF {
			return b, nil
		}
		if err != nil {
			return b, err
		}
	}
}

// reader streams the whole body without materializing it.
func (b *spillBody) reader() io.Reader {
	if b.file == nil {
		return bytes.NewReader(b.mem)
	}
	return io.MultiReader(bytes.NewReader(b.mem), io.NewSectionReader(b.file, 0, b.fileSize))
}

// bytes materializes the whole body. Callers that rewrite bytes use it;
// the common spilled path streams instead.
func (b *spillBody) bytes() ([]byte, error) {
	if b.file == nil {
		return b.mem, nil
	}
	out := make([]byte, 0, b.size)
	out = append(out, b.mem...)
	if _, err := b.file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	tail, err := io.ReadAll(b.file)
	if err != nil {
		return nil, err
	}
	return append(out, tail...), nil
}

func (b *spillBody) validJSON() bool {
	if b.file == nil {
		return validateJSON(b.mem)
	}
	// Stream tokens instead of decoding: Decode(&any) would materialize
	// the entire JSON tree (measured +611 MB heap on a 52 MB body),
	// defeating the spill. A token drain validates syntax in O(depth)
	// memory. It must also reject trailing content after the top-level
	// value, which json.Valid does and a naive token loop would not.
	dec := json.NewDecoder(b.reader())
	dec.UseNumber() // Token must not range-check numbers into float64
	depth := 0
	completed := false
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			return completed && depth == 0
		}
		if err != nil || completed {
			return false
		}
		if delim, ok := tok.(json.Delim); ok {
			switch delim {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					completed = true
				}
			}
		} else if depth == 0 {
			completed = true // scalar top-level value
		}
	}
}

func (b *spillBody) close() {
	if b.file != nil {
		name := b.file.Name()
		_ = b.file.Close()
		_ = os.Remove(name)
		b.file = nil
	}
	if b.memPtr != nil {
		if cap(b.mem) <= maxPooledSpillMemCap {
			*b.memPtr = b.mem[:0]
		} else {
			*b.memPtr = (*b.memPtr)[:0]
		}
		spillMemPool.Put(b.memPtr)
		b.memPtr = nil
	}
	b.mem = nil
}

type idleReader struct {
	body     io.ReadCloser
	timer    *time.Timer
	timeout  time.Duration
	timedOut atomic.Bool
}

func newIdleReader(body io.ReadCloser, timeout time.Duration, cancel context.CancelFunc) *idleReader {
	r := &idleReader{body: body, timeout: timeout}
	r.timer = time.AfterFunc(timeout, func() {
		r.timedOut.Store(true)
		cancel()
		_ = body.Close()
	})
	return r
}

func (r *idleReader) Read(p []byte) (int, error) {
	n, err := r.body.Read(p)
	if n > 0 {
		r.timer.Reset(r.timeout)
	}
	return n, err
}

func (r *idleReader) Close() error { r.timer.Stop(); return r.body.Close() }

type streamClientError struct{ err error }

func (e *streamClientError) Error() string { return "client stream write failed" }
func (e *streamClientError) Unwrap() error { return e.err }

// streamOptions tunes per-chunk work. The zero value is the correct default
// for a stripping backend: no reasoning alias, no accumulator.
type streamOptions struct {
	// aliasReasoning copies delta.reasoning onto reasoning_content so clients
	// that only read the DeepSeek field still see thinking. Only needed when
	// the backend does NOT strip reasoning; running it unconditionally cost a
	// full JSON decode per chunk for a field that was about to be discarded.
	aliasReasoning bool
	// acc collects reasoning + tool_call ids for the replay cache. nil when the
	// backend strips reasoning.
	acc *sseReasoningAcc
}

// Byte markers gating per-chunk JSON decoding on the SSE hot path.
var (
	usageMarker             = []byte(`"usage"`)
	sseDataPrefix           = []byte("data:")
	sseDonePayload          = []byte("[DONE]")
	sseErrorMarker          = []byte(`"error"`)
	sseResponsePrefixMarker = []byte(`"response.`)
	sseFinishReasonMarker   = []byte(`"finish_reason"`)
	sseReasoningAliasMarker = []byte(`"reasoning"`)
)

// hasNonNullFinishReason reports whether data contains a "finish_reason" key
// whose JSON value is not null. Normal streaming delta chunks carry
// "finish_reason":null on every token, so skipping null values avoids running
// json.Unmarshal on 99%+ of chunks while catching every terminal finish_reason
// (including multi-choice chunks where a later choice finishes).
func hasNonNullFinishReason(data []byte) bool {
	rem := data
	for {
		idx := bytes.Index(rem, sseFinishReasonMarker)
		if idx < 0 {
			return false
		}
		rem = rem[idx+len(sseFinishReasonMarker):]
		i := skipJSONWS(rem, 0)
		if i < len(rem) && rem[i] == ':' {
			i = skipJSONWS(rem, i+1)
			if i+4 <= len(rem) && rem[i] == 'n' && rem[i+1] == 'u' && rem[i+2] == 'l' && rem[i+3] == 'l' {
				rem = rem[i+4:]
				continue
			}
			return true
		}
	}
}

func needsSSEEventParse(data []byte) bool {
	return bytes.Contains(data, sseErrorMarker) ||
		bytes.Contains(data, sseResponsePrefixMarker) ||
		hasNonNullFinishReason(data)
}

// streamCopyWithUsage reports an interrupted stream unless a protocol terminal
// marker was observed. A 200 header alone is never evidence of completion.
//
// Flushing happens once per SSE event (at the blank-line boundary) rather than
// once per line: a standard `data: {...}\n\n` event is two lines, so per-line
// flushing doubled the write syscalls, the Flush calls and the
// SetWriteDeadline calls for every chunk.
func trimTrailingCR(b []byte) []byte {
	if len(b) > 0 && b[len(b)-1] == '\r' {
		return b[:len(b)-1]
	}
	return b
}

func readSSELine(br *bufio.Reader, scratch []byte, maxLen int) ([]byte, []byte, bool, error) {
	frag, err := br.ReadSlice('\n')
	if err == nil {
		return trimTrailingCR(frag[:len(frag)-1]), scratch, false, nil
	}
	if err == io.EOF {
		if len(frag) == 0 {
			return nil, scratch, true, nil
		}
		return trimTrailingCR(frag), scratch, false, nil
	}
	if err != bufio.ErrBufferFull {
		return nil, scratch, false, err
	}
	scratch = append(scratch[:0], frag...)
	for err == bufio.ErrBufferFull {
		if len(scratch) > maxLen {
			return nil, scratch, false, bufio.ErrTooLong
		}
		frag, err = br.ReadSlice('\n')
		if len(scratch)+len(frag) > maxLen+1 {
			return nil, scratch, false, bufio.ErrTooLong
		}
		scratch = append(scratch, frag...)
	}
	if err == nil {
		line := trimTrailingCR(scratch[:len(scratch)-1])
		if len(line) > maxLen {
			return nil, scratch, false, bufio.ErrTooLong
		}
		return line, scratch, false, nil
	}
	if err == io.EOF {
		line := trimTrailingCR(scratch)
		if len(line) > maxLen {
			return nil, scratch, false, bufio.ErrTooLong
		}
		return line, scratch, false, nil
	}
	return nil, scratch, false, err
}

func streamCopyWithUsage(w http.ResponseWriter, src io.Reader, onUsage func(in, out, cache uint64), onFirst func(), opts streamOptions) error {
	br := sseReaderPool.Get().(*bufio.Reader)
	br.Reset(src)
	defer func() {
		br.Reset(nil)
		sseReaderPool.Put(br)
	}()
	var lineScratch []byte
	var readErr error

	eventBufPtr := sseEventBufPool.Get().(*[]byte)
	eventBuf := (*eventBufPtr)[:0]
	defer func() {
		if cap(eventBuf) <= maxPooledBufCap {
			*eventBufPtr = eventBuf[:0]
			sseEventBufPool.Put(eventBufPtr)
		}
	}()

	terminal, finished, failed := false, false, false
	flushErrWriter, hasFlushErr := w.(interface{ FlushError() error })
	flusher, _ := w.(http.Flusher)
	var ingestScratch sseIngestChunk

	flushEvent := func() error {
		if len(eventBuf) == 0 {
			return nil
		}
		if _, err := w.Write(eventBuf); err != nil {
			return &streamClientError{err}
		}
		eventBuf = eventBuf[:0]
		if hasFlushErr {
			if err := flushErrWriter.FlushError(); err != nil {
				return &streamClientError{err}
			}
		} else if flusher != nil {
			flusher.Flush()
		}
		return nil
	}

	for {
		var line []byte
		var eof bool
		line, lineScratch, eof, readErr = readSSELine(br, lineScratch, maxSSELineBytes)
		if eof || readErr != nil {
			break
		}
		isData := bytes.HasPrefix(line, sseDataPrefix)
		var rewritten []byte
		if isData {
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
						switch event.Type {
						case "response.completed":
							terminal = true
						case "response.failed", "response.incomplete", "error":
							terminal, failed = true, true
						}
						if len(event.Error) > 0 && !bytes.Equal(event.Error, jsonNullBytes) {
							terminal, failed = true, true
						}
						for _, choice := range event.Choices {
							if choice.Finish != nil {
								finished = true
							}
						}
					}
				}
				if onUsage != nil && bytes.Contains(data, usageMarker) {
					if in, out, cache, known := usageOf(data); known {
						onUsage(in, out, cache)
					}
				}
				// Reasoning backends: only decode into a generic map when the
				// alias pass might actually rewrite a "reasoning" field; all
				// other chunks use the lightweight typed ingest path.
				if opts.aliasReasoning || opts.acc != nil {
					if rw, changed, handled := processSSEChunkFast(data, opts.acc, opts.aliasReasoning); handled {
						if changed {
							rewritten = rw
						}
					} else if opts.aliasReasoning && bytes.Contains(data, sseReasoningAliasMarker) {
						if chunk, ok := decodeChunkMap(data); ok {
							if opts.acc != nil {
								opts.acc.ingestMap(chunk)
							}
							if aliasReasoningMap(chunk) {
								if b, err := json.Marshal(chunk); err == nil {
									rewritten = b
								}
							}
						}
					} else if opts.acc != nil {
						opts.acc.ingestBytes(data, &ingestScratch)
					}
				}
			}
		}
		if rewritten != nil {
			eventBuf = append(eventBuf, "data: "...)
			eventBuf = append(eventBuf, rewritten...)
		} else {
			eventBuf = append(eventBuf, line...)
		}
		eventBuf = append(eventBuf, '\n')
		if len(eventBuf) > maxEventBufBytes {
			if err := flushEvent(); err != nil {
				return err
			}
		}
		if onFirst != nil && isData {
			onFirst()
			onFirst = nil
		}
		// An empty line terminates an SSE event: that is the only point where
		// the client needs the bytes, so it is the only point we flush.
		if len(line) == 0 {
			if terminal || br.Buffered() == 0 || len(eventBuf) >= sseCoalesceFlushBytes {
				if err := flushEvent(); err != nil {
					return err
				}
			}
			if terminal {
				if failed {
					return errors.New("upstream stream failed")
				}
				return nil
			}
		}
	}
	// Trailing event without a blank-line terminator (truncated, or a provider
	// that omits it) must still reach the client.
	if err := flushEvent(); err != nil {
		return err
	}
	if readErr != nil {
		return readErr
	}
	if failed {
		return errors.New("upstream stream failed")
	}
	if !terminal && !finished {
		return io.ErrUnexpectedEOF
	}
	return nil
}
