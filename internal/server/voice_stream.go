package server

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"sync"
	"time"
)

// binaryStreamResult reports how a binary audio response ended.
type binaryStreamResult struct {
	bytes int64
	// clientErr is true when the client went away mid-stream; the upstream may
	// still have completed, so the route/key must not be penalized.
	clientErr bool
	// upstreamErr is true when the upstream body failed or was truncated; the
	// provider may have billed the request.
	upstreamErr bool
}

var binaryChunkPool = sync.Pool{New: func() any { b := make([]byte, 32<<10); return &b }}

// streamBinaryAudio forwards an audio body after the upstream status is
// known. It never commits a 200 before validating the content type and reading
// the first non-empty audio chunk, so an empty or textual 200 is reported as a
// 502 rather than corrupting the client's audio stream. Because the provider
// may already have started billing on 200, callers do not retry or fail over.
func streamBinaryAudio(w http.ResponseWriter, rc *http.ResponseController, resp *http.Response, requestID string, idleTimeout time.Duration, cancel context.CancelFunc) binaryStreamResult {
	var res binaryStreamResult
	if cancel == nil {
		cancel = func() {}
	}
	idle := newIdleReader(resp.Body, idleTimeout, cancel)
	defer idle.Close()
	if ct := resp.Header.Get("Content-Type"); isTextualContentType(ct) {
		res.upstreamErr = true
		return res
	}
	chunkPtr := binaryChunkPool.Get().(*[]byte)
	defer binaryChunkPool.Put(chunkPtr)
	chunk := *chunkPtr

	// Read ahead until the first non-empty chunk. A 200 with an empty body,
	// first-read error, or Content-Length truncation is an upstream failure,
	// not audio.
	var first []byte
	firstEOF := false
	for {
		n, err := idle.Read(chunk)
		if n > 0 {
			first = chunk[:n]
			if err == io.EOF {
				if resp.ContentLength > 0 && int64(len(first)) < resp.ContentLength {
					res.upstreamErr = true
					return res
				}
				firstEOF = true
				break
			}
			if err != nil {
				res.upstreamErr = true
				return res
			}
			break
		}
		if err != nil {
			res.upstreamErr = true
			return res
		}
	}
	copyResponseHeaders(w, resp, true)
	w.Header().Del("Content-Length")
	w.Header().Set("X-Request-ID", requestID)
	w.WriteHeader(http.StatusOK)
	cw := binaryChunkWriter{w: w, rc: rc, idle: idleTimeout}
	if err := cw.write(first); err != nil {
		res.clientErr = true
		return res
	}
	res.bytes += int64(len(first))
	if firstEOF {
		return res
	}
	for {
		n, err := idle.Read(chunk)
		if n > 0 {
			if werr := cw.write(chunk[:n]); werr != nil {
				res.clientErr = true
				return res
			}
			res.bytes += int64(n)
		}
		if err == io.EOF {
			if resp.ContentLength > 0 && res.bytes < resp.ContentLength {
				res.upstreamErr = true
			}
			return res
		}
		if err != nil {
			// A client that stopped reading surfaces as a write error above;
			// a read error here is the upstream (or the idle timer closing it).
			res.upstreamErr = true
			return res
		}
	}
}

type binaryChunkWriter struct {
	w            http.ResponseWriter
	rc           *http.ResponseController
	idle         time.Duration
	lastDeadline time.Time
	noDeadline   bool
	noFlush      bool
}

func (c *binaryChunkWriter) write(p []byte) error {
	if !c.noDeadline && c.idle > 0 {
		now := time.Now()
		step := min(c.idle/4, time.Second)
		if c.lastDeadline.IsZero() || now.Sub(c.lastDeadline) >= step {
			if err := c.rc.SetWriteDeadline(now.Add(c.idle)); errors.Is(err, http.ErrNotSupported) {
				c.noDeadline = true
			} else {
				c.lastDeadline = now
			}
		}
	}
	if _, err := c.w.Write(p); err != nil {
		return err
	}
	if !c.noFlush {
		if ferr := c.rc.Flush(); ferr != nil {
			if errors.Is(ferr, http.ErrNotSupported) {
				c.noFlush = true
			} else {
				return ferr
			}
		}
	}
	return nil
}

// isTextualContentType reports whether an audio endpoint's 200 body is really
// an error document (JSON/HTML/text/XML) rather than audio.
func isTextualContentType(ct string) bool {
	ct = strings.TrimSpace(ct)
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		if semi := strings.IndexByte(ct, ';'); semi >= 0 {
			ct = ct[:semi]
		}
		mediaType = strings.ToLower(strings.TrimSpace(ct))
	}
	return mediaType == "application/json" ||
		mediaType == "application/xml" ||
		strings.HasPrefix(mediaType, "text/") ||
		strings.HasSuffix(mediaType, "+json") ||
		strings.HasSuffix(mediaType, "+xml")
}
