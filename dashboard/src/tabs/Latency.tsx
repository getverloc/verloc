import { useMemo } from 'react';
import { fmtInt, fmtMs, type TabProps } from '../api';
import { rollupSeries } from '../window';
import { useWindowAnalytics } from '../useWindowAnalytics';
import { Skeleton } from '../components/ui/skeleton';
import { LatencyAreaChart } from '../components/charts/LatencyAreaChart';
import { ModelRadar, type ModelFootprint } from '../components/charts/ModelRadar';
import {
  InlineError,
  KpiCard,
  LatencyHistogram,
  PanelCard,
  PercentilePills,
} from '../components/charts/shared';

export default function Latency({ state, series, rollup, range }: TabProps) {
  const roll = useMemo(() => rollup ?? rollupSeries(series), [rollup, series]);
  const booting = !state;
  const { data: detail, error, retry } = useWindowAnalytics(range);

  // Top models by window requests. Request, cost, and token fields follow the
  // selected window; error counts, cache, and latency enrich from durable window
  // analytics first, falling back to live process-session counters.
  const footprints: ModelFootprint[] = useMemo(() => {
    const durableById = new Map((detail?.models ?? []).map((m) => [m.id, m]));
    const top = Object.entries(roll.models)
      .filter(([name]) => Boolean(name) && name !== '(unknown)')
      .sort((a, b) => b[1].requests - a[1].requests)
      .slice(0, 10);

    return top.map(([name, w]) => {
      const session = state?.models[name];
      const durableModel = durableById.get(name);
      return {
        name,
        requests: w.requests,
        errors: durableModel?.errors ?? session?.err ?? 0,
        cost: w.cost,
        latencyMs:
          durableModel?.avg_latency_ms ?? session?.lat_avg_ms ?? session?.lat_p95_ms ?? 0,
        tokens: w.tokIn + w.tokOut,
        images: durableModel?.images ?? 0,
        tokIn: w.tokIn,
        tokOut: w.tokOut,
        tokCache: w.tokCache,
        unknownCost: durableModel?.unknown_cost,
      };
    });
  }, [roll, state, detail]);

  const sessionP50 = state?.latency_ms.p50 ?? 0;
  const sessionP95 = state?.latency_ms.p95 ?? 0;
  const sessionP99 = state?.latency_ms.p99 ?? 0;
  const hasDurableHist = Boolean(detail?.latency.buckets?.some((count) => count > 0));

  return (
    <div className="min-w-0 space-y-5 sm:space-y-6">
      {error && <InlineError message={error} onRetry={retry} />}

      <div className="grid min-w-0 grid-cols-2 gap-3 sm:gap-5 md:grid-cols-4">
        {booting ? (
          Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-[104px] min-w-0" />)
        ) : (
          <>
            <KpiCard
              label="Session p50"
              value={fmtMs(sessionP50)}
              accent="text-primary"
              sub="Live process histogram"
            />
            <KpiCard
              label="Session p95"
              value={fmtMs(sessionP95)}
              accent={sessionP95 > 5000 ? 'text-destructive' : 'text-chart-2'}
              sub="Live process histogram"
            />
            <KpiCard
              label="Session p99"
              value={fmtMs(sessionP99)}
              accent="text-chart-4"
              sub={
                sessionP50 > 0 && sessionP99 > 0
                  ? `${(sessionP99 / sessionP50).toFixed(1)}× tail spread`
                  : 'Live process histogram'
              }
            />
            <KpiCard
              label="Window requests"
              value={fmtInt(roll.requests)}
              sub={`${range.label} · ${Object.keys(roll.models).length} active models`}
            />
          </>
        )}
      </div>

      <p className="min-w-0 border border-border border-l-2 border-l-chart-2/70 bg-edge-950 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-edge-400 sm:px-4">
        Snapshot-reported percentile trends are retained as historical context only — never averaged into a window percentile. Exact durable distributions are computed from histogram buckets over the selected window.
      </p>

      <div
        className={
          hasDurableHist
            ? 'grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-5 lg:gap-6 2xl:grid-cols-2'
            : 'min-w-0 space-y-5 sm:space-y-6'
        }
      >
        <PanelCard
          title="Latency percentile trends"
          description={`Snapshot-reported p50 / p95 / p99 + TTFT average · ${range.label}`}
        >
          <LatencyAreaChart series={series} range={range} loading={booting} />
        </PanelCard>

        {hasDurableHist && detail && (
          <PanelCard
            title="Window response-time distribution"
            description={`Durable histogram across all requests in ${range.label}`}
            action={
              <PercentilePills
                p50={detail.latency.p50}
                p95={detail.latency.p95}
                p99={detail.latency.p99}
                ttft={detail.summary.avg_ttft_ms}
              />
            }
          >
            <LatencyHistogram
              buckets={detail.latency.buckets}
              bounds={detail.latency.bounds}
              height={265}
            />
          </PanelCard>
        )}
      </div>

      <PanelCard
        title="Multi-metric model comparison matrix"
        description="Sortable small-multiples comparison across throughput, unit cost, latency, cache efficiency, and error rate"
      >
        {booting ? (
          <Skeleton className="h-[260px] w-full" />
        ) : (
          <div className="min-w-0 space-y-3">
            <ModelRadar models={footprints} loading={!detail && !error} />
            {footprints.length > 0 && (
              <p className="border-t border-border pt-3 text-[11px] leading-relaxed text-edge-500">
                Request, known spend, and token values reflect the selected {range.label} window. Errors and average latency prefer durable window analytics when available, falling back to live process-session counters. Cache Hit % = cached input ÷ input tokens.
              </p>
            )}
          </div>
        )}
      </PanelCard>
    </div>
  );
}
