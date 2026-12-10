package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDashboardTracksInferenceForHandlerLifetime(t *testing.T) {
	hub := NewHub()
	server := &Server{hub: hub}
	events := hub.Subscribe()
	defer hub.Unsubscribe(events)
	handler := server.trackInference("responses", func(w http.ResponseWriter, _ *http.Request) {
		snapshot := hub.startSnapshot()
		if len(snapshot.Active) != 1 || snapshot.Active[0].Endpoint != "responses" || snapshot.Active[0].StartedAt == 0 {
			t.Fatalf("during handler: %+v", snapshot)
		}
		event := <-events
		if event["type"] != "request_start" || event["revision"] != snapshot.Revision {
			t.Fatalf("start event: %+v", event)
		}
		w.WriteHeader(http.StatusTooManyRequests)
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/v1/responses", nil))
	done := <-events
	snapshot := hub.startSnapshot()
	if recorder.Code != http.StatusTooManyRequests || len(snapshot.Active) != 0 ||
		done["type"] != "request_complete" || done["revision"] != snapshot.Revision {
		t.Fatalf("after handler: code=%d snapshot=%+v event=%+v", recorder.Code, snapshot, done)
	}
}

type inFlightStreamWriter struct {
	headers http.Header
	frames  chan string
}

func (w *inFlightStreamWriter) Header() http.Header { return w.headers }
func (*inFlightStreamWriter) WriteHeader(int)       {}
func (*inFlightStreamWriter) Flush()                {}
func (w *inFlightStreamWriter) Write(p []byte) (int, error) {
	w.frames <- string(p)
	return len(p), nil
}

func TestDashboardLiveIncludesInFlightSnapshotAndEvents(t *testing.T) {
	hub := NewHub()
	initialID := hub.beginInference("responses")
	ctx, cancel := context.WithCancel(context.Background())
	writer := &inFlightStreamWriter{http.Header{}, make(chan string, 8)}
	done := make(chan struct{})
	go func() {
		defer close(done)
		hub.ServeSSE(writer, httptest.NewRequestWithContext(ctx, http.MethodGet, "/dash/api/live", nil),
			func() map[string]any { return map[string]any{"type": "init"} })
	}()
	defer func() { cancel(); <-done }()
	checkFrame := func(parts ...string) {
		t.Helper()
		select {
		case frame := <-writer.frames:
			for _, part := range parts {
				if !strings.Contains(frame, part) {
					t.Fatalf("frame %q does not contain %q", frame, part)
				}
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for live frame")
		}
	}
	checkFrame("event: init", `"in_flight":`, `"endpoint":"responses"`, `"revision":1`)
	hub.finishInference(initialID)
	checkFrame("event: request_complete", `"revision":2`, `"id":1`)
	next := hub.beginInference("embeddings")
	checkFrame("event: request_start", `"revision":3`, `"endpoint":"embeddings"`)
	hub.finishInference(next)
	checkFrame("event: request_complete", `"revision":4`)
}
