package server

import (
	"bytes"
	"context"
	"io"
	"log"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	logoPositiveTTL = 24 * time.Hour
	logoNegativeTTL = 30 * time.Minute
	logoMaxBytes    = 256 << 10
	logoMaxEntries  = 512
)

// modelsDevLogoBaseURL is overridden only in unit tests.
var modelsDevLogoBaseURL = "https://models.dev/logos"

var logoSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

type modelsDevProvider struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	API        string   `json:"api,omitempty"`
	Doc        string   `json:"doc,omitempty"`
	Env        []string `json:"env,omitempty"`
	ModelCount int      `json:"model_count"`
}

// modelsDevProviders returns the cached provider directory from models.dev.
// On a cold cache it fetches synchronously (bounded by 12s or ctx); on a stale
// warm cache it serves the previous list immediately and refreshes asynchronously.
func (h *hintResolver) modelsDevProviders(ctx context.Context) []modelsDevProvider {
	h.mu.Lock()
	cur := h.md
	mdURL := h.modelsDevURL
	fresh := h.fresh(cur, catalogHintTTL) && len(cur.idx.providers) > 0
	if fresh {
		out := slices.Clone(cur.idx.providers)
		h.mu.Unlock()
		return out
	}
	if h.fetching == nil {
		h.fetching = map[string]bool{}
	}
	haveWarm := len(cur.idx.providers) > 0
	var waitCh chan struct{}
	if !h.fetching["models.dev"] {
		h.fetching["models.dev"] = true
		waitCh = make(chan struct{})
		h.mdWait = waitCh
		go func() {
			defer func() {
				h.mu.Lock()
				delete(h.fetching, "models.dev")
				if h.mdWait == waitCh {
					h.mdWait = nil
				}
				close(waitCh)
				h.mu.Unlock()
			}()
			idx, err := fetchModelsDevIndex(context.WithoutCancel(ctx), mdURL)
			if err != nil {
				log.Printf("[admin] models.dev catalog fetch failed: %v", err)
				return
			}
			if len(idx.byID) == 0 && len(idx.providers) == 0 {
				return
			}
			h.mu.Lock()
			h.md = cachedIndex{at: time.Now(), idx: idx}
			h.mu.Unlock()
		}()
	} else {
		waitCh = h.mdWait
	}
	if haveWarm {
		out := slices.Clone(cur.idx.providers)
		h.mu.Unlock()
		return out
	}
	h.mu.Unlock()

	if waitCh != nil {
		timer := time.NewTimer(12 * time.Second)
		defer timer.Stop()
		select {
		case <-waitCh:
		case <-ctx.Done():
		case <-timer.C:
		}
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.md.idx.providers) == 0 {
		return []modelsDevProvider{}
	}
	return slices.Clone(h.md.idx.providers)
}

func (s *Server) handleAdminCatalogProviders(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	providers := s.hints.modelsDevProviders(r.Context())
	if providers == nil {
		providers = []modelsDevProvider{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"providers": providers,
		"count":     len(providers),
	})
}

type cachedLogo struct {
	svg       []byte
	found     bool
	expiresAt time.Time
}

type logoCache struct {
	mu      sync.Mutex
	entries map[string]cachedLogo
}

func newLogoCache() *logoCache {
	return &logoCache{entries: make(map[string]cachedLogo, 64)}
}

var defaultLogoCache = newLogoCache()

func (c *logoCache) get(key string) (cachedLogo, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok {
		return cachedLogo{}, false
	}
	if time.Now().After(e.expiresAt) {
		delete(c.entries, key)
		return cachedLogo{}, false
	}
	return e, true
}

func (c *logoCache) set(key string, e cachedLogo) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) >= logoMaxEntries {
		now := time.Now()
		for k, v := range c.entries {
			if now.After(v.expiresAt) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= logoMaxEntries {
			// Evict oldest arbitrary slice of entries to keep bounded memory.
			removed := 0
			for k := range c.entries {
				delete(c.entries, k)
				removed++
				if removed >= logoMaxEntries/4 {
					break
				}
			}
		}
	}
	c.entries[key] = e
}

func validLogoSlug(id string) bool {
	return logoSlugRe.MatchString(id) && !strings.Contains(id, "..")
}

// models.dev responds 200 OK with a generic 3-star sparkle SVG for unknown logo slugs.
// Reject it so callers treat unknown slugs as 404 and fall back cleanly to the next
// candidate or a monochrome monogram instead of displaying a generic star icon.
var modelsDevDefaultPlaceholderSig = []byte("M9.8132 15.9038L9 18.75L8.1868 15.9038")

func isModelsDevDefaultPlaceholder(body []byte) bool {
	return bytes.Contains(body, modelsDevDefaultPlaceholderSig)
}

func isValidSVGPayload(body []byte) bool {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return false
	}
	lower := bytes.ToLower(trimmed)
	if !bytes.HasPrefix(lower, []byte("<svg")) && !bytes.HasPrefix(lower, []byte("<?xml")) {
		return false
	}
	if !bytes.Contains(lower, []byte("<svg")) {
		return false
	}
	if isModelsDevDefaultPlaceholder(trimmed) {
		return false
	}
	return true
}

func (s *Server) handleAdminLogo(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	kind := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("kind")))
	id := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("id")))
	if (kind != "provider" && kind != "lab") || !validLogoSlug(id) {
		http.NotFound(w, r)
		return
	}
	cache := s.logos
	if cache == nil {
		cache = defaultLogoCache
	}
	cacheKey := kind + ":" + id
	if cached, ok := cache.get(cacheKey); ok {
		if !cached.found {
			http.NotFound(w, r)
			return
		}
		writeSVGLogo(w, cached.svg)
		return
	}

	base := strings.TrimRight(modelsDevLogoBaseURL, "/")
	upstreamURL := base + "/" + id + ".svg"
	if kind == "lab" {
		upstreamURL = base + "/labs/" + id + ".svg"
	}

	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, upstreamURL, nil)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	req.Header.Set("Accept", "image/svg+xml,*/*;q=0.8")
	client := hintHTTPClient(8*time.Second, false)
	defer client.CloseIdleConnections()

	resp, err := client.Do(req)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
			cache.set(cacheKey, cachedLogo{found: false, expiresAt: time.Now().Add(logoNegativeTTL)})
		}
		http.NotFound(w, r)
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, logoMaxBytes+1))
	if err != nil || len(body) > logoMaxBytes || !isValidSVGPayload(body) {
		cache.set(cacheKey, cachedLogo{found: false, expiresAt: time.Now().Add(logoNegativeTTL)})
		http.NotFound(w, r)
		return
	}
	cache.set(cacheKey, cachedLogo{svg: body, found: true, expiresAt: time.Now().Add(logoPositiveTTL)})
	writeSVGLogo(w, body)
}

func writeSVGLogo(w http.ResponseWriter, svg []byte) {
	w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "sandbox")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(svg)
}
