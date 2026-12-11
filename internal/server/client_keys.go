package server

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// ClientIdentity contains no bearer material and is immutable after publication.
type ClientIdentity struct {
	ID            string
	Name          string
	AllowedModels []string
	TPM           int
	authHash      [32]byte
	indexed       bool
	allowAll      bool
	allowedSet    map[string]struct{}
}

func newClientIdentity(id, name string, allowed []string, tpm int, authHash [32]byte) *ClientIdentity {
	ci := &ClientIdentity{
		ID:            id,
		Name:          name,
		AllowedModels: allowed,
		TPM:           tpm,
		authHash:      authHash,
		indexed:       true,
	}
	for _, m := range allowed {
		if m == "*" {
			ci.allowAll = true
			return ci
		}
	}
	if len(allowed) > 8 {
		set := make(map[string]struct{}, len(allowed))
		for _, m := range allowed {
			set[m] = struct{}{}
		}
		ci.allowedSet = set
	}
	return ci
}

// AllowsModel reports whether the key may use the given model. Access must
// be explicit: "*" allows every model, anything else is an exact-match
// allowlist, and an empty list allows NOTHING. (Empty used to mean "every
// model", which silently made a bare key fully unrestricted; stored keys
// with an empty list are migrated to "*" at load — see loadClientKeys.)
func (c *ClientIdentity) AllowsModel(id string) bool {
	if c == nil {
		return false
	}
	if c.indexed {
		if c.allowAll {
			return true
		}
		if c.allowedSet != nil {
			_, ok := c.allowedSet[id]
			return ok
		}
	}
	for _, allowed := range c.AllowedModels {
		if allowed == "*" || allowed == id {
			return true
		}
	}
	return false
}

type clientIdentityContextKey struct{}

func ClientIdentityFromRequest(r *http.Request) *ClientIdentity {
	identity, _ := r.Context().Value(clientIdentityContextKey{}).(*ClientIdentity)
	return identity
}

type ClientKeyView struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Prefix        string   `json:"prefix"`
	AllowedModels []string `json:"allowed_models"`
	ExpiresAt     int64    `json:"expires_at"`
	RPM           int      `json:"rpm"`
	TPM           int      `json:"tpm"`
	MaxConcurrent int      `json:"max_concurrent"`
	CreatedAt     int64    `json:"created_at"`
	RevokedAt     int64    `json:"revoked_at"`
}

// clientUsage holds per-key sliding-window quota accounting protected by its
// own mutex so concurrent requests from different client keys never contend on
// a global security lock. mu is a pointer so callers/tests that snapshot *usage
// by value after quiescence never copy a sync.Mutex value.
type clientUsage struct {
	mu           *sync.Mutex
	window       time.Time
	requests     uint64 // current 1-minute window requests
	tokens       uint64 // current 1-minute window tokens
	prevRequests uint64 // previous 1-minute window requests (weighted into sliding count)
	prevTokens   uint64 // previous 1-minute window tokens (weighted into sliding count)
	active       uint64
}

func newClientUsage() *clientUsage {
	return &clientUsage{mu: &sync.Mutex{}}
}

// clientKeyRecord is immutable once published in keysSnap (except
// revocationPersisted, which is only accessed under s.mu on admin routes, and
// the usage struct's interior, which is guarded by usage.mu).
type clientKeyRecord struct {
	view                ClientKeyView
	hash                [32]byte
	identity            *ClientIdentity
	usage               *clientUsage
	revocationPersisted bool
}

type clientKeyRequest struct {
	Name          string   `json:"name"`
	AllowedModels []string `json:"allowed_models"`
	ExpiresAt     int64    `json:"expires_at"`
	RPM           int      `json:"rpm"`
	TPM           int      `json:"tpm"`
	MaxConcurrent int      `json:"max_concurrent"`
}

// publishKeysLocked copies s.keys into a fresh immutable map and swaps it into
// s.keysSnap so ClientMiddleware and acquireClient perform lock-free lookups.
// Caller must hold s.mu.
func (s *Security) publishKeysLocked() {
	snap := make(map[[32]byte]*clientKeyRecord, len(s.keys))
	for k, v := range s.keys {
		snap[k] = v
	}
	s.keysSnap.Store(&snap)
}

func (s *Security) loadClientKeys() error {
	var migrated []string
	defer func() {
		for _, id := range migrated {
			_, _ = s.control.db.Exec(`UPDATE client_keys SET allowed_models='["*"]' WHERE id=?`, id)
		}
	}()
	rows, err := s.control.db.Query("SELECT id,name,key_hash,prefix,allowed_models,expires_at,rpm,tpm,max_concurrent,created_at,revoked_at FROM client_keys")
	if err != nil {
		return fmt.Errorf("load client keys: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var view ClientKeyView
		var hash []byte
		var allowed string
		if err := rows.Scan(&view.ID, &view.Name, &hash, &view.Prefix, &allowed, &view.ExpiresAt, &view.RPM, &view.TPM, &view.MaxConcurrent, &view.CreatedAt, &view.RevokedAt); err != nil {
			return fmt.Errorf("load client key metadata: %w", err)
		}
		if len(hash) != sha256.Size || json.Unmarshal([]byte(allowed), &view.AllowedModels) != nil || view.RPM < 0 || view.TPM < 0 || view.MaxConcurrent < 0 {
			return errors.New("invalid stored client key policy")
		}
		if len(view.AllowedModels) == 0 {
			// Migration: an empty stored list meant "every model" when it
			// was written. Preserve exactly that behaviour, explicitly.
			view.AllowedModels = []string{"*"}
			migrated = append(migrated, view.ID)
		}
		record := &clientKeyRecord{view: view, usage: newClientUsage(), revocationPersisted: view.RevokedAt != 0}
		copy(record.hash[:], hash)
		record.identity = newClientIdentity(view.ID, view.Name, view.AllowedModels, view.TPM, record.hash)
		s.clients[view.ID] = record
		if view.RevokedAt == 0 {
			s.keys[record.hash] = record
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	s.publishKeysLocked()
	return nil
}

// clientCredential extracts the presented client key. Anthropic-protocol
// clients (Claude Code, Anthropic SDKs) send x-api-key rather than
// Authorization: Bearer; OpenAI clients send Bearer. Both are vlk_ keys in
// the same pool. A request presenting both headers must agree with itself.
func clientCredential(r *http.Request) (string, bool) {
	bearer := ""
	if values := r.Header.Values("Authorization"); len(values) == 1 {
		scheme, key, separated := strings.Cut(values[0], " ")
		if separated && strings.EqualFold(scheme, "Bearer") {
			bearer = key
		}
	} else if len(values) > 1 {
		return "", false
	}
	xkey := r.Header.Get("X-Api-Key")
	if bearer != "" && xkey != "" && bearer != xkey {
		return "", false
	}
	key := bearer
	if key == "" {
		key = xkey
	}
	if len(key) != 47 || !strings.HasPrefix(key, "vlk_") {
		return "", false
	}
	return key, true
}

func (s *Security) ClientMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key, ok := clientCredential(r)
		if !ok {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeErr(w, http.StatusUnauthorized, "valid client API key required")
			return
		}
		var rawKey [47]byte
		copy(rawKey[:], key)
		hash := sha256.Sum256(rawKey[:])
		var identity *ClientIdentity
		if snap := s.keysSnap.Load(); snap != nil {
			if record := (*snap)[hash]; record != nil && subtle.ConstantTimeCompare(record.hash[:], hash[:]) == 1 && record.view.RevokedAt == 0 && (record.view.ExpiresAt == 0 || record.view.ExpiresAt > time.Now().UnixMilli()) {
				identity = record.identity
			}
		}
		if identity == nil {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeErr(w, http.StatusUnauthorized, "valid client API key required")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), clientIdentityContextKey{}, identity)))
	})
}

func validateClientKeyRequest(req *clientKeyRequest) error {
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || len(req.Name) > 120 {
		return errors.New("name must contain 1 to 120 bytes")
	}
	if req.ExpiresAt < 0 || (req.ExpiresAt != 0 && req.ExpiresAt <= time.Now().UnixMilli()) {
		return errors.New("expires_at must be zero or a future timestamp in milliseconds")
	}
	if req.RPM < 0 || req.TPM < 0 || req.MaxConcurrent < 0 || req.RPM > 1000000000 || req.TPM > 1000000000 || req.MaxConcurrent > 1000000 {
		return errors.New("invalid client policy limits")
	}
	if len(req.AllowedModels) > 256 {
		return errors.New("too many allowed models")
	}
	seen := make(map[string]bool, len(req.AllowedModels))
	models := make([]string, 0, len(req.AllowedModels))
	for _, model := range req.AllowedModels {
		if model == "" || strings.TrimSpace(model) != model || len(model) > 256 {
			return errors.New("invalid allowed model ID")
		}
		if !seen[model] {
			models = append(models, model)
			seen[model] = true
		}
	}
	if len(models) == 0 {
		// No silent unrestricted keys: "all models" must be said out loud.
		return errors.New(`allowed_models must list at least one model ID, or "*" for every model`)
	}
	req.AllowedModels = models
	return nil
}

func (s *Security) handleClientKeysList(w http.ResponseWriter, r *http.Request) {
	if !s.CheckAdmin(w, r) {
		return
	}
	s.mu.Lock()
	keys := make([]ClientKeyView, 0, len(s.clients))
	for _, record := range s.clients {
		keys = append(keys, record.view)
	}
	s.mu.Unlock()
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].CreatedAt == keys[j].CreatedAt {
			return keys[i].ID < keys[j].ID
		}
		return keys[i].CreatedAt > keys[j].CreatedAt
	})
	writeJSON(w, 200, map[string]any{"keys": keys})
}

func newClientSecret() (string, [32]byte, string, error) {
	random, err := randomSecurityToken()
	if err != nil {
		return "", [32]byte{}, "", err
	}
	key := "vlk_" + random
	return key, sha256.Sum256([]byte(key)), key[:12], nil
}

func securityAudit(tx *sql.Tx, action, subject string) error {
	_, err := tx.Exec("INSERT INTO audit_events(ts,action,subject) VALUES(?,?,?)", time.Now().UnixMilli(), action, subject)
	return err
}

func (s *Security) handleClientKeyCreate(w http.ResponseWriter, r *http.Request) {
	if !s.CheckAdmin(w, r) {
		return
	}
	var req clientKeyRequest
	if !decodeSecurityJSON(w, r, &req) {
		return
	}
	if err := validateClientKeyRequest(&req); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	key, hash, prefix, err := newClientSecret()
	if err != nil {
		writeErr(w, 500, "client key creation failed")
		return
	}
	id, err := randomSecurityToken()
	if err != nil {
		writeErr(w, 500, "client key creation failed")
		return
	}
	view := ClientKeyView{ID: "ck_" + id, Name: req.Name, Prefix: prefix, AllowedModels: req.AllowedModels, ExpiresAt: req.ExpiresAt, RPM: req.RPM, TPM: req.TPM, MaxConcurrent: req.MaxConcurrent, CreatedAt: time.Now().UnixMilli()}
	allowed, _ := json.Marshal(view.AllowedModels)
	s.clientWriteMu.Lock()
	defer s.clientWriteMu.Unlock()
	// Durability before exposure: commit the new secret to SQLite first, then take
	// s.mu only to publish it into the in-memory maps. The mutex is never held
	// across I/O, so an owner click cannot stall inference traffic.
	tx, err := s.control.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeErr(w, 500, "client key creation failed")
		return
	}
	defer tx.Rollback()
	_, err = tx.Exec("INSERT INTO client_keys(id,name,key_hash,prefix,allowed_models,expires_at,rpm,tpm,max_concurrent,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,0)", view.ID, view.Name, hash[:], view.Prefix, string(allowed), view.ExpiresAt, view.RPM, view.TPM, view.MaxConcurrent, view.CreatedAt)
	if err == nil {
		err = securityAudit(tx, "client_key.create", view.ID)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		writeErr(w, 500, "client key creation failed")
		return
	}
	record := &clientKeyRecord{view: view, hash: hash, usage: newClientUsage(), identity: newClientIdentity(view.ID, view.Name, view.AllowedModels, view.TPM, hash)}
	s.mu.Lock()
	s.clients[view.ID] = record
	s.keys[hash] = record
	s.publishKeysLocked()
	s.mu.Unlock()
	writeJSON(w, http.StatusCreated, map[string]any{"key": key, "client": view})
}

func (s *Security) handleClientKeyEdit(w http.ResponseWriter, r *http.Request) {
	if !s.CheckAdmin(w, r) {
		return
	}
	var req clientKeyRequest
	if !decodeSecurityJSON(w, r, &req) {
		return
	}
	if err := validateClientKeyRequest(&req); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// Serialize the snapshot, commit and publication without blocking inference
	// on database I/O under s.mu.
	s.clientWriteMu.Lock()
	defer s.clientWriteMu.Unlock()
	id := r.PathValue("id")
	s.mu.Lock()
	old := s.clients[id]
	if old == nil {
		s.mu.Unlock()
		writeErr(w, 404, "client key not found")
		return
	}
	if old.view.RevokedAt != 0 {
		s.mu.Unlock()
		writeErr(w, 409, "client key is revoked")
		return
	}
	view := old.view
	s.mu.Unlock()
	view.Name, view.AllowedModels, view.ExpiresAt = req.Name, req.AllowedModels, req.ExpiresAt
	view.RPM, view.TPM, view.MaxConcurrent = req.RPM, req.TPM, req.MaxConcurrent
	allowed, _ := json.Marshal(view.AllowedModels)
	tx, err := s.control.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeErr(w, 500, "client key update failed")
		return
	}
	defer tx.Rollback()
	_, err = tx.Exec("UPDATE client_keys SET name=?,allowed_models=?,expires_at=?,rpm=?,tpm=?,max_concurrent=? WHERE id=?", view.Name, string(allowed), view.ExpiresAt, view.RPM, view.TPM, view.MaxConcurrent, view.ID)
	if err == nil {
		err = securityAudit(tx, "client_key.update", view.ID)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		writeErr(w, 500, "client key update failed")
		return
	}
	s.mu.Lock()
	record := &clientKeyRecord{view: view, hash: old.hash, usage: old.usage, identity: newClientIdentity(view.ID, view.Name, view.AllowedModels, view.TPM, old.hash)}
	s.clients[view.ID], s.keys[record.hash] = record, record
	s.publishKeysLocked()
	s.mu.Unlock()
	writeJSON(w, 200, map[string]any{"client": view})
}

func (s *Security) handleClientKeyRotate(w http.ResponseWriter, r *http.Request) {
	if !s.CheckAdmin(w, r) {
		return
	}
	key, hash, prefix, err := newClientSecret()
	if err != nil {
		writeErr(w, 500, "client key rotation failed")
		return
	}
	s.clientWriteMu.Lock()
	defer s.clientWriteMu.Unlock()
	id := r.PathValue("id")
	s.mu.Lock()
	old := s.clients[id]
	if old == nil {
		s.mu.Unlock()
		writeErr(w, 404, "client key not found")
		return
	}
	if old.view.RevokedAt != 0 {
		s.mu.Unlock()
		writeErr(w, 409, "client key is revoked")
		return
	}
	view := old.view
	s.mu.Unlock()
	view.Prefix = prefix
	tx, err := s.control.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeErr(w, 500, "client key rotation failed")
		return
	}
	defer tx.Rollback()
	_, err = tx.Exec("UPDATE client_keys SET key_hash=?,prefix=? WHERE id=?", hash[:], prefix, view.ID)
	if err == nil {
		err = securityAudit(tx, "client_key.rotate", view.ID)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		writeErr(w, 500, "client key rotation failed")
		return
	}
	s.mu.Lock()
	record := &clientKeyRecord{view: view, hash: hash, usage: old.usage, identity: newClientIdentity(view.ID, view.Name, view.AllowedModels, view.TPM, hash)}
	delete(s.keys, old.hash)
	s.keys[hash], s.clients[view.ID] = record, record
	s.publishKeysLocked()
	s.mu.Unlock()
	writeJSON(w, 200, map[string]any{"key": key, "client": view})
}

func (s *Security) handleClientKeyRevoke(w http.ResponseWriter, r *http.Request) {
	if !s.CheckAdmin(w, r) {
		return
	}
	s.clientWriteMu.Lock()
	defer s.clientWriteMu.Unlock()
	// Revocation must take effect immediately: publish the in-memory revocation
	// (drop the hash from s.keys / keysSnap, stamp RevokedAt on a cloned record)
	// BEFORE the DB write, so inference traffic is denied the moment the owner
	// clicks. Published records in prior snapshots are never mutated in place.
	// If the DB write fails the in-memory revocation stands (fail-closed) and
	// can be retried — a failed write must never silently re-enable a revoked key.
	id := r.PathValue("id")
	s.mu.Lock()
	record := s.clients[id]
	if record == nil {
		s.mu.Unlock()
		writeErr(w, 404, "client key not found")
		return
	}
	if record.revocationPersisted {
		s.mu.Unlock()
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	revoked := record.view.RevokedAt
	if revoked == 0 {
		revoked = time.Now().UnixMilli()
		cloned := *record
		cloned.view.RevokedAt = revoked
		s.clients[id] = &cloned
		record = &cloned
	}
	delete(s.keys, record.hash)
	s.publishKeysLocked()
	s.mu.Unlock()
	tx, err := s.control.db.BeginTx(r.Context(), nil)
	if err != nil {
		writeErr(w, 500, "client key revocation failed")
		return
	}
	defer tx.Rollback()
	_, err = tx.Exec("UPDATE client_keys SET revoked_at=? WHERE id=?", revoked, record.view.ID)
	if err == nil {
		err = securityAudit(tx, "client_key.revoke", record.view.ID)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		writeErr(w, 500, "client key revocation failed")
		return
	}
	s.mu.Lock()
	record.revocationPersisted = true
	s.mu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type PolicyError struct {
	Status     int
	Message    string
	RetryAfter int
}

// PolicyError remains an error for callers that need standard error handling.
func (e *PolicyError) Error() string { return e.Message }

var _ error = (*PolicyError)(nil)

type ClientLease struct {
	Identity *ClientIdentity
	once     sync.Once
	usage    *clientUsage
	window   time.Time
	reserved uint64
}

// AcquireClient performs the policy check and all quota reservations under the
// key's own usage lock after a lock-free snapshot lookup. Usage belongs to the
// stable database ID, not the rotatable secret or policy snapshot; editing a
// policy cannot refill its current window.
func (s *Security) AcquireClient(r *http.Request, model string, tokenReservation uint64) (*ClientLease, *PolicyError) {
	return s.acquireClient(r, model, tokenReservation, true)
}

// AcquireClientPreBody reserves one request and concurrency slot using current
// authentication and policy, without checking a model or consuming token quota.
// Callers check lease.Identity.AllowsModel after parsing and defer Finish(0, true).
func (s *Security) AcquireClientPreBody(r *http.Request) (*ClientLease, *PolicyError) {
	return s.acquireClient(r, "", 0, false)
}

func (s *Security) acquireClient(r *http.Request, model string, tokenReservation uint64, inference bool) (*ClientLease, *PolicyError) {
	return s.acquireClientAt(r, model, tokenReservation, inference, time.Now())
}

// acquireClientAt implements smooth sliding-window rate limiting: the previous
// minute's request and token counts decay linearly across the current minute,
// eliminating the classic 2x boundary burst of fixed-window counters while
// preserving exact first-window accounting.
func (s *Security) acquireClientAt(r *http.Request, model string, tokenReservation uint64, inference bool, now time.Time) (*ClientLease, *PolicyError) {
	identity := ClientIdentityFromRequest(r)
	if identity == nil {
		return nil, &PolicyError{Status: 401, Message: "valid client API key required"}
	}
	var record *clientKeyRecord
	if snap := s.keysSnap.Load(); snap != nil {
		record = (*snap)[identity.authHash]
	}
	if record == nil || record.view.ID != identity.ID || record.view.RevokedAt != 0 || (record.view.ExpiresAt != 0 && record.view.ExpiresAt <= now.UnixMilli()) {
		return nil, &PolicyError{Status: 401, Message: "valid client API key required"}
	}
	if inference && !record.identity.AllowsModel(model) {
		return nil, &PolicyError{Status: 403, Message: "model is not allowed for this client key"}
	}
	// The proxy prepares conservative input/output bounds from the authenticated
	// policy snapshot. Enabling/changing TPM mid-request requires fresh preparation.
	if inference && record.view.TPM > 0 && identity.TPM != record.view.TPM {
		return nil, &PolicyError{Status: http.StatusConflict, Message: "client token policy changed; retry the request"}
	}
	usage := record.usage
	usage.mu.Lock()
	defer usage.mu.Unlock()
	if usage.window.IsZero() {
		usage.window = now
		usage.requests, usage.tokens = 0, 0
		usage.prevRequests, usage.prevTokens = 0, 0
	} else {
		elapsed := now.Sub(usage.window)
		switch {
		case elapsed >= 2*time.Minute:
			usage.window = now
			usage.requests, usage.tokens = 0, 0
			usage.prevRequests, usage.prevTokens = 0, 0
		case elapsed >= time.Minute:
			usage.window = usage.window.Add(time.Minute)
			usage.prevRequests, usage.prevTokens = usage.requests, usage.tokens
			usage.requests, usage.tokens = 0, 0
		}
	}
	if record.view.MaxConcurrent > 0 && usage.active >= uint64(record.view.MaxConcurrent) {
		return nil, &PolicyError{Status: 429, Message: "client concurrency limit reached", RetryAfter: 1}
	}
	if record.view.RPM > 0 || (inference && record.view.TPM > 0) {
		inWindow := max(0, now.Sub(usage.window))
		effectiveRequests := usage.requests
		effectiveTokens := usage.tokens
		if usage.prevRequests > 0 || usage.prevTokens > 0 {
			prevWeight := float64(time.Minute-inWindow) / float64(time.Minute)
			if prevWeight > 0 {
				if usage.prevRequests > 0 {
					effectiveRequests = saturatingTokenAdd(usage.requests, uint64(math.Ceil(float64(usage.prevRequests)*prevWeight)))
				}
				if usage.prevTokens > 0 {
					effectiveTokens = saturatingTokenAdd(usage.tokens, uint64(math.Ceil(float64(usage.prevTokens)*prevWeight)))
				}
			}
		}
		if record.view.RPM > 0 && effectiveRequests >= uint64(record.view.RPM) {
			retryAfter := max(1, int(usage.window.Add(time.Minute).Sub(now).Seconds())+1)
			ra := slidingRetryAfter(usage.requests, usage.prevRequests, uint64(record.view.RPM), 1, inWindow, retryAfter)
			return nil, &PolicyError{Status: 429, Message: "client request rate limit reached", RetryAfter: ra}
		}
		if inference && record.view.TPM > 0 && (tokenReservation > uint64(record.view.TPM) || effectiveTokens > uint64(record.view.TPM)-tokenReservation) {
			retryAfter := max(1, int(usage.window.Add(time.Minute).Sub(now).Seconds())+1)
			ra := slidingRetryAfter(usage.tokens, usage.prevTokens, uint64(record.view.TPM), tokenReservation, inWindow, retryAfter)
			return nil, &PolicyError{Status: 429, Message: "client token rate limit reached", RetryAfter: ra}
		}
	}
	usage.requests = saturatingTokenAdd(usage.requests, 1)
	usage.tokens = saturatingTokenAdd(usage.tokens, tokenReservation)
	usage.active++
	return &ClientLease{Identity: record.identity, usage: usage, window: usage.window, reserved: tokenReservation}, nil
}

// slidingRetryAfter estimates how many seconds until previous-window decay
// frees enough capacity for need (clamped to [1, fallback]).
func slidingRetryAfter(cur, prev, limit, need uint64, inWindow time.Duration, fallback int) int {
	if prev == 0 || cur+need > limit {
		return fallback
	}
	// Need prev * (1 - t/60) <= limit - cur - need
	allowedPrev := float64(limit - cur - need)
	targetWeight := allowedPrev / float64(prev)
	if targetWeight <= 0 {
		return fallback
	}
	targetElapsed := time.Duration((1.0 - targetWeight) * float64(time.Minute))
	wait := targetElapsed - inWindow
	if wait <= 0 {
		return 1
	}
	sec := int(math.Ceil(wait.Seconds()))
	return max(1, min(sec, fallback))
}

func saturatingTokenAdd(a, b uint64) uint64 {
	if b > math.MaxUint64-a {
		return math.MaxUint64
	}
	return a + b
}

// Finish always releases concurrency, exactly once. Unknown usage retains its
// conservative reservation. A late completion reconciles either the current
// window or the just-slid previous window, and cannot refund older windows.
func (lease *ClientLease) Finish(actualTokens uint64, usageKnown bool) {
	if lease == nil {
		return
	}
	lease.once.Do(func() {
		lease.usage.mu.Lock()
		defer lease.usage.mu.Unlock()
		if lease.usage.active > 0 {
			lease.usage.active--
		}
		if !usageKnown {
			return
		}
		var target *uint64
		switch {
		case lease.window.Equal(lease.usage.window):
			target = &lease.usage.tokens
		case lease.window.Add(time.Minute).Equal(lease.usage.window):
			target = &lease.usage.prevTokens
		default:
			return
		}
		if actualTokens >= lease.reserved {
			*target = saturatingTokenAdd(*target, actualTokens-lease.reserved)
		} else {
			refund := lease.reserved - actualTokens
			if refund > *target {
				*target = 0
			} else {
				*target -= refund
			}
		}
	})
}
