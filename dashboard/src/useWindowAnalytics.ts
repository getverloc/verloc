import { useEffect, useState } from 'react';
import { getAnalytics, type Analytics, type RangePreset } from './api';

interface CacheEntry {
  data: Analytics;
  fetchedAt: number;
}

const CACHE_TTL_MS = 8_000;
const analyticsCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<Analytics>>();

function fetchAnalyticsShared(queryKey: string, query: URLSearchParams, force = false): Promise<Analytics> {
  if (!force) {
    const cached = analyticsCache.get(queryKey);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return Promise.resolve(cached.data);
    }
    const existing = inFlightRequests.get(queryKey);
    if (existing) return existing;
  }
  const req = getAnalytics(query)
    .then((data) => {
      analyticsCache.set(queryKey, { data, fetchedAt: Date.now() });
      return data;
    })
    .finally(() => {
      if (inFlightRequests.get(queryKey) === req) {
        inFlightRequests.delete(queryKey);
      }
    });
  inFlightRequests.set(queryKey, req);
  return req;
}

// Media counts and coverage come from the durable ledger, not legacy snapshots.
// Concurrent subscribers for the same window/backend share one network request
// and pause background polling while the browser tab is hidden.
export function useWindowAnalytics(range: RangePreset, backend?: string) {
  const [round, setRound] = useState(0);
  const queryKey = `${range.from}:${range.to ?? 'now'}:${backend || ''}`;
  const scope = `${queryKey}:${round}`;
  const [result, setResult] = useState<{ scope: string; data: Analytics | null; error: string }>(() => {
    const cached = analyticsCache.get(queryKey);
    return { scope: cached ? scope : '', data: cached?.data ?? null, error: '' };
  });

  useEffect(() => {
    let stopped = false;
    const load = async (force = false) => {
      if (stopped) return;
      const query = new URLSearchParams();
      if (range.from > 0) query.set('since', String(range.from));
      if (range.to !== null) query.set('until', String(range.to));
      if (backend) query.set('backend', backend);
      try {
        const response = await fetchAnalyticsShared(queryKey, query, force);
        if (!stopped) setResult({ scope, data: response, error: '' });
      } catch (e) {
        if (!stopped) {
          setResult((current) => ({
            scope,
            data: current.scope === scope ? current.data : null,
            error: e instanceof Error ? e.message : 'Durable usage unavailable',
          }));
        }
      }
    };

    void load(round > 0);
    if (range.to !== null) {
      return () => { stopped = true; };
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void load(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 15_000);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timer);
    };
  }, [range.from, range.to, backend, queryKey, scope, round]);

  const cachedNow = analyticsCache.get(queryKey)?.data ?? null;
  const activeData = result.scope === scope ? result.data : cachedNow;
  return {
    data: activeData,
    error: result.scope === scope ? result.error : '',
    retry: () => setRound((v) => v + 1),
  };
}
