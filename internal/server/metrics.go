package server

import (
	"math"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// latBuckets are the histogram bucket edges in ms (last bucket is >60000).
var latBuckets = [...]float64{50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000}

// hotStatusCodes are tracked with lock-free atomic counters on metricSet so
// concurrent completions do not serialize on a per-set mutex. Uncommon status
// codes fall back to the metricSet.status map.
var hotStatusCodes = [...]int{200, 400, 401, 403, 404, 413, 429, 499, 500, 502, 503, 504}
var hotStatusLabels = [...]string{"200", "400", "401", "403", "404", "413", "429", "499", "500", "502", "503", "504"}

func hotStatusIndex(code int) int {
	switch code {
	case 200:
		return 0
	case 400:
		return 1
	case 401:
		return 2
	case 403:
		return 3
	case 404:
		return 4
	case 413:
		return 5
	case 429:
		return 6
	case 499:
		return 7
	case 500:
		return 8
	case 502:
		return 9
	case 503:
		return 10
	case 504:
		return 11
	default:
		return -1
	}
}

// metricSet holds cumulative counters for a single dimension (model or backend).
type metricSet struct {
	requests  atomic.Uint64
	ok        atomic.Uint64
	err       atomic.Uint64
	stream    atomic.Uint64
	tokIn     atomic.Uint64
	tokOut    atomic.Uint64
	tokCache  atomic.Uint64
	latSumNs  atomic.Uint64
	failover  atomic.Uint64
	ttftSum   atomic.Uint64 // stream: time-to-first-token, ns
	ttftN     atomic.Uint64
	costBits  atomic.Uint64 // float64 bits, USD (session scope)
	hist      [len(latBuckets) + 1]atomic.Uint64
	hotStatus [len(hotStatusCodes)]atomic.Uint64
	hasRareStatus atomic.Bool
	dirty         atomic.Bool
	mu            sync.Mutex
	status        map[int]uint64
	// Delta counters, drained by DrainDelta for the 3s ticker. The ticker
	// diffs cumulative counters today, which forces a full Snapshot (with its
	// map-of-any allocations) twice per tick just to subtract numbers.
	dReq      atomic.Uint64
	dErr      atomic.Uint64
	dFailover atomic.Uint64
	dTokIn    atomic.Uint64
	dTokOut   atomic.Uint64
	dTokCache atomic.Uint64
	dCostBits atomic.Uint64
}

func newMetricSet() *metricSet { return &metricSet{} }

func (m *metricSet) addCost(c float64) {
	if c <= 0 {
		return
	}
	for {
		old := m.costBits.Load()
		if m.costBits.CompareAndSwap(old, math.Float64bits(math.Float64frombits(old)+c)) {
			return
		}
	}
}

func (m *metricSet) cost() float64 { return math.Float64frombits(m.costBits.Load()) }

func (m *metricSet) addDeltaCost(c float64) {
	if c <= 0 {
		return
	}
	for {
		old := m.dCostBits.Load()
		if m.dCostBits.CompareAndSwap(old, math.Float64bits(math.Float64frombits(old)+c)) {
			if !m.dirty.Load() {
				m.dirty.Store(true)
			}
			return
		}
	}
}

// drainDelta reads and resets the per-tick counters. Reset is not atomic with
// the read, so a concurrent Add may land either side of the boundary; that is
// acceptable for a 3s tick (the value appears in one tick or the next, never
// lost) and avoids serializing the request path behind a mutex.
func (m *metricSet) drainDelta() setDelta {
	if !m.dirty.Load() || !m.dirty.Swap(false) {
		return setDelta{}
	}
	var d setDelta
	if m.dReq.Load() != 0 {
		d.Req = m.dReq.Swap(0)
	}
	if m.dErr.Load() != 0 {
		d.Err = m.dErr.Swap(0)
	}
	if m.dFailover.Load() != 0 {
		d.Failover = m.dFailover.Swap(0)
	}
	if m.dTokIn.Load() != 0 {
		d.TokIn = m.dTokIn.Swap(0)
	}
	if m.dTokOut.Load() != 0 {
		d.TokOut = m.dTokOut.Swap(0)
	}
	if m.dTokCache.Load() != 0 {
		d.TokCache = m.dTokCache.Swap(0)
	}
	if m.dCostBits.Load() != 0 {
		d.Cost = math.Float64frombits(m.dCostBits.Swap(0))
	}
	return d
}

// setDelta is one tick of activity for a model or backend. Typed on purpose:
// the ticker path must not build map[string]any trees per tick.
type setDelta struct {
	Req, Err, Failover, TokIn, TokOut, TokCache uint64
	Cost                                        float64
}

// TickDelta is the drained activity for the whole gateway since the last
// drain, split by model and backend.
type TickDelta struct {
	Total    setDelta
	Models   map[string]setDelta
	Backends map[string]setDelta
}

// DrainDelta returns activity accumulated since the previous call. It replaces
// (Snapshot, Snapshot, computeDelta) on the ticker path: no map-of-any, no
// per-set status/histogram copies, no JSON-typed intermediate.
func (mt *Metrics) DrainDelta() TickDelta {
	mt.mu.RLock()
	var models, backends map[string]setDelta
	for k, v := range mt.models {
		d := v.drainDelta()
		if d.Req > 0 || d.TokIn > 0 || d.TokOut > 0 || d.Err > 0 || d.Cost > 0 || d.Failover > 0 {
			if models == nil {
				models = make(map[string]setDelta, len(mt.models))
			}
			models[k] = d
		}
	}
	for k, v := range mt.backends {
		d := v.drainDelta()
		if d.Req > 0 || d.TokIn > 0 || d.TokOut > 0 || d.Err > 0 || d.Cost > 0 || d.Failover > 0 {
			if backends == nil {
				backends = make(map[string]setDelta, len(mt.backends))
			}
			backends[k] = d
		}
	}
	mt.mu.RUnlock()

	out := TickDelta{Models: models, Backends: backends}
	for _, d := range models {
		out.Total.Req += d.Req
		out.Total.Err += d.Err
		out.Total.Failover += d.Failover
		out.Total.TokIn += d.TokIn
		out.Total.TokOut += d.TokOut
		out.Total.TokCache += d.TokCache
		out.Total.Cost += d.Cost
	}
	return out
}

func (m *metricSet) add(reqs, okc, errc uint64, stream bool, tin, tout, tcache, latNs, ttftNs uint64, failover bool, status int) {
	if reqs > 0 {
		m.requests.Add(reqs)
		m.dReq.Add(reqs)
	}
	if okc > 0 {
		m.ok.Add(okc)
	}
	if errc > 0 {
		m.err.Add(errc)
		m.dErr.Add(errc)
	}
	if stream {
		m.stream.Add(1)
	}
	if tin > 0 {
		m.tokIn.Add(tin)
		m.dTokIn.Add(tin)
	}
	if tout > 0 {
		m.tokOut.Add(tout)
		m.dTokOut.Add(tout)
	}
	if tcache > 0 {
		m.tokCache.Add(tcache)
		m.dTokCache.Add(tcache)
	}
	if latNs > 0 {
		m.latSumNs.Add(latNs)
		m.hist[bucketOf(float64(latNs)/1e6)].Add(1)
	}
	if ttftNs > 0 {
		m.ttftSum.Add(ttftNs)
		m.ttftN.Add(1)
	}
	if failover {
		m.failover.Add(1)
		m.dFailover.Add(1)
	}
	if status > 0 {
		if idx := hotStatusIndex(status); idx >= 0 {
			m.hotStatus[idx].Add(1)
		} else {
			m.mu.Lock()
			if m.status == nil {
				m.status = make(map[int]uint64, 2)
			}
			m.status[status]++
			m.mu.Unlock()
			if !m.hasRareStatus.Load() {
				m.hasRareStatus.Store(true)
			}
		}
	}
	if (reqs|errc|tin|tout|tcache) != 0 || failover {
		if !m.dirty.Load() {
			m.dirty.Store(true)
		}
	}
}

func bucketOf(ms float64) int {
	for i, e := range latBuckets {
		if ms <= e {
			return i
		}
	}
	return len(latBuckets)
}

// histPercentile estimates a percentile from the latency histogram.
func (m *metricSet) histPercentile(p int) float64 {
	var counts [len(latBuckets) + 1]uint64
	for i := range m.hist {
		counts[i] = m.hist[i].Load()
	}
	return histogramPercentile(counts, p)
}

func (m *metricSet) snap() map[string]any {
	var hot [len(hotStatusCodes)]uint64
	hotNonZero := 0
	for i := range m.hotStatus {
		if v := m.hotStatus[i].Load(); v > 0 {
			hot[i] = v
			hotNonZero++
		}
	}
	var st map[string]uint64
	if m.hasRareStatus.Load() {
		m.mu.Lock()
		st = make(map[string]uint64, len(m.status)+hotNonZero)
		for k, v := range m.status {
			st[strconv.Itoa(k)] = v
		}
		m.mu.Unlock()
	} else {
		st = make(map[string]uint64, hotNonZero)
	}
	if hotNonZero > 0 {
		for i, v := range hot {
			if v > 0 {
				st[hotStatusLabels[i]] += v
			}
		}
	}
	okc, errc := m.ok.Load(), m.err.Load()
	n := okc + errc
	var avg float64
	if n > 0 {
		avg = float64(m.latSumNs.Load()) / float64(n) / 1e6
	}
	var ttftAvg float64
	if tn := m.ttftN.Load(); tn > 0 {
		ttftAvg = float64(m.ttftSum.Load()) / float64(tn) / 1e6
	}
	var counts [len(latBuckets) + 1]uint64
	for i := range m.hist {
		counts[i] = m.hist[i].Load()
	}
	hist := counts[:]
	return map[string]any{
		"requests":    m.requests.Load(),
		"ok":          okc,
		"err":         errc,
		"stream":      m.stream.Load(),
		"tok_in":      m.tokIn.Load(),
		"tok_out":     m.tokOut.Load(),
		"tok_cache":   m.tokCache.Load(),
		"lat_avg_ms":  avg,
		"lat_p50_ms":  histogramPercentile(counts, 50),
		"lat_p95_ms":  histogramPercentile(counts, 95),
		"lat_p99_ms":  histogramPercentile(counts, 99),
		"ttft_avg_ms": ttftAvg,
		"cost":        m.cost(),
		"failover":    m.failover.Load(),
		"status":      st,
		"lat_hist":    hist,
	}
}

// Metrics is the global, thread-safe metrics registry.
type Metrics struct {
	start    time.Time
	mu       sync.RWMutex
	models   map[string]*metricSet
	backends map[string]*metricSet
	rMu      sync.Mutex
	recent   []float64
	rIdx     int
	filled   int
	// Fixed-size tick histograms avoid per-request sample allocation.
	tMu  sync.Mutex
	tick tickAgg
}

func NewMetrics() *Metrics {
	return &Metrics{
		start:    time.Now(),
		models:   map[string]*metricSet{},
		backends: map[string]*metricSet{},
		recent:   make([]float64, 2000),
	}
}

func (mt *Metrics) model(name string) *metricSet {
	mt.mu.RLock()
	s, ok := mt.models[name]
	mt.mu.RUnlock()
	if ok {
		return s
	}
	mt.mu.Lock()
	s, ok = mt.models[name]
	if !ok {
		s = newMetricSet()
		mt.models[name] = s
	}
	mt.mu.Unlock()
	return s
}

func (mt *Metrics) backend(name string) *metricSet {
	mt.mu.RLock()
	s, ok := mt.backends[name]
	mt.mu.RUnlock()
	if ok {
		return s
	}
	mt.mu.Lock()
	s, ok = mt.backends[name]
	if !ok {
		s = newMetricSet()
		mt.backends[name] = s
	}
	mt.mu.Unlock()
	return s
}

// RecordRequest meters the immutable route-pricing decision made for this
// logical request. It never consults a subsequently edited runtime catalog.
func (mt *Metrics) RecordRequest(rec ReqRecord) {
	tin, tout, cache := rec.TokIn, rec.TokOut, rec.TokCache
	if !rec.UsageKnown {
		tin, tout, cache = 0, 0, 0
	}
	var cost float64
	if rec.CostKnown {
		cost = rec.Cost
	}
	mt.record(rec.Model, rec.Backend, rec.Stream, rec.Status, tin, tout, cache, uint64(rec.LatMs*1e6), uint64(rec.TTFTMs*1e6), rec.OK, cost)
}

func (mt *Metrics) record(model, backend string, stream bool, status int, tin, tout, tcache, latNs, ttftNs uint64, ok bool, cost float64) {
	var okc, errc uint64
	if ok {
		okc = 1
	} else {
		errc = 1
	}
	m, b := mt.model(model), mt.backend(backend)
	m.add(1, okc, errc, stream, tin, tout, tcache, latNs, ttftNs, false, status)
	b.add(1, okc, errc, stream, tin, tout, tcache, latNs, ttftNs, false, status)
	if cost > 0 && !math.IsInf(cost, 0) {
		m.addCost(cost)
		b.addCost(cost)
		m.addDeltaCost(cost)
		b.addDeltaCost(cost)
	}
	latMs := float64(latNs) / 1e6
	mt.pushRecent(latMs)
	mt.pushTick(latMs, float64(ttftNs)/1e6)
}

func (mt *Metrics) RecordFailover(model, backend string) {
	mt.model(model).add(0, 0, 0, false, 0, 0, 0, 0, 0, true, 0)
	mt.backend(backend).add(0, 0, 0, false, 0, 0, 0, 0, 0, true, 0)
}

func (mt *Metrics) pushRecent(ms float64) {
	mt.rMu.Lock()
	cap := len(mt.recent)
	if mt.filled < cap {
		mt.recent[mt.filled] = ms
		mt.filled++
	} else {
		mt.recent[mt.rIdx] = ms
		mt.rIdx = (mt.rIdx + 1) % cap
	}
	mt.rMu.Unlock()
}

func (mt *Metrics) pushTick(latMs, ttftMs float64) {
	mt.tMu.Lock()
	mt.tick.LatSumMs += latMs
	mt.tick.LatN++
	mt.tick.LatHist[bucketOf(latMs)]++
	if ttftMs > 0 {
		mt.tick.TTFTSumMs += ttftMs
		mt.tick.TTFTN++
		mt.tick.TTFTHist[bucketOf(ttftMs)]++
	}
	mt.tMu.Unlock()
}

// DrainTick atomically drains bounded aggregatable latency/TTFT measurements.
func (mt *Metrics) DrainTick() tickAgg {
	mt.tMu.Lock()
	t := mt.tick
	mt.tick = tickAgg{}
	mt.tMu.Unlock()
	return t
}

var recentScratchPool = sync.Pool{
	New: func() any {
		s := make([]float64, 0, 2000)
		return &s
	},
}

func (mt *Metrics) percentiles() (p50, p95, p99 float64) {
	ptr := recentScratchPool.Get().(*[]float64)
	mt.rMu.Lock()
	n := min(mt.filled, len(mt.recent))
	buf := *ptr
	if cap(buf) < n {
		buf = make([]float64, n)
	} else {
		buf = buf[:n]
	}
	copy(buf, mt.recent[:n])
	mt.rMu.Unlock()
	if n == 0 {
		*ptr = buf[:0]
		recentScratchPool.Put(ptr)
		return 0, 0, 0
	}
	slices.Sort(buf)
	p50 = buf[pct(n, 50)]
	p95 = buf[pct(n, 95)]
	p99 = buf[pct(n, 99)]
	if cap(buf) <= 8192 {
		*ptr = buf[:0]
		recentScratchPool.Put(ptr)
	}
	return
}

func pct(n, p int) int {
	i := (n*p+99)/100 - 1
	if i >= n {
		i = n - 1
	}
	return i
}

func sumSnaps(in map[string]any) map[string]any {
	var reqs, okc, errc, stream, tokIn, tokOut, tokCache, failover, n uint64
	var latSum float64
	agg := map[string]uint64{}
	for _, v := range in {
		s, _ := v.(map[string]any)
		if s == nil {
			continue
		}
		sOK := toU64(s["ok"])
		sErr := toU64(s["err"])
		reqs += toU64(s["requests"])
		okc += sOK
		errc += sErr
		stream += toU64(s["stream"])
		tokIn += toU64(s["tok_in"])
		tokOut += toU64(s["tok_out"])
		tokCache += toU64(s["tok_cache"])
		failover += toU64(s["failover"])
		sn := sOK + sErr
		latSum += toF64(s["lat_avg_ms"]) * float64(sn)
		n += sn
		if st, ok := s["status"].(map[string]uint64); ok {
			for k, cnt := range st {
				agg[k] += cnt
			}
		}
	}
	var latAvg float64
	if n > 0 {
		latAvg = latSum / float64(n)
	}
	return map[string]any{
		"requests": reqs, "ok": okc, "err": errc,
		"stream": stream, "tok_in": tokIn, "tok_out": tokOut,
		"tok_cache": tokCache, "lat_avg_ms": latAvg, "failover": failover,
		"status": agg,
	}
}

func toU64(v any) uint64 {
	switch x := v.(type) {
	case uint64:
		return x
	case int64:
		return uint64(x)
	case float64:
		return uint64(x)
	case int:
		return uint64(x)
	}
	return 0
}

func toF64(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case uint64:
		return float64(x)
	case int:
		return float64(x)
	}
	return 0
}

// Snapshot returns a JSON-serializable view of all metrics.
func (mt *Metrics) Snapshot(backends map[string]*backend) map[string]any {
	mt.mu.RLock()
	models := make(map[string]any, len(mt.models))
	for k, v := range mt.models {
		models[k] = v.snap()
	}
	bs := make(map[string]any, len(mt.backends))
	for k, v := range mt.backends {
		bs[k] = v.snap()
	}
	mt.mu.RUnlock()

	p50, p95, p99 := mt.percentiles()

	keys := make(map[string]any, len(backends))
	for name, b := range backends {
		keys[name] = b.pool.Stats()
	}

	return map[string]any{
		"uptime_sec":  int64(time.Since(mt.start).Seconds()),
		"started_at":  mt.start.Unix(),
		"global":      sumSnaps(models),
		"per_model":   models,
		"per_backend": bs,
		"latency_ms":  map[string]float64{"p50": p50, "p95": p95, "p99": p99},
		"key_stats":   keys,
	}
}
