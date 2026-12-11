import { useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, Cpu, Image as ImageIcon, Info, Radio, Repeat2, Server } from 'lucide-react';
import {
  fmtInt,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtTokens,
  fmtUptime,
  ratePerSec,
  type ActiveInference,
  type TabProps,
} from '../api';
import { rollupSeries } from '../window';
import { useWindowAnalytics } from '../useWindowAnalytics';
import { ModelLogo, ProviderLogo } from '../components/EntityLogo';
import { Badge } from '../components/ui/badge';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { TrafficAreaChart } from '../components/charts/TrafficAreaChart';
import { CostSharePie } from '../components/charts/CostSharePie';
import { InlineError, KpiCard, MiniSparkline, PanelCard } from '../components/charts/shared';
import {
  cacheHitRatio,
  costPer1kRequests,
  costPer1MTokens,
  outInRatio,
  PALETTE,
  shortName,
} from '../components/charts/config';

type ActiveInferenceView = ActiveInference & {
  model?: string;
  backend?: string;
  provider?: string;
};

function fmtElapsed(startedAt: number, nowMs: number): string {
  const ms = Math.max(0, nowMs - startedAt);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.floor((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export default function Overview({ state, series, rollup, range, inFlight }: TabProps) {
  const { data: detail, error: detailError, retry: retryDetail } = useWindowAnalytics(range);

  const roll = useMemo(() => rollup ?? rollupSeries(series), [rollup, series]);

  const rps = ratePerSec(state?.delta?.requests ?? 0, state?.delta?.d_ms || 3000);
  const activeInFlight = inFlight?.length ?? 0;
  const errRate = roll.requests > 0 ? (roll.err / roll.requests) * 100 : 0;
  const successRate = roll.requests > 0 ? ((roll.requests - roll.err) / roll.requests) * 100 : null;
  const booting = !state;

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (activeInFlight <= 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, [activeInFlight]);

  const visibleInFlight = useMemo<ActiveInferenceView[]>(() => {
    if (!inFlight || inFlight.length === 0) return [];
    return [...(inFlight as ActiveInferenceView[])]
      .sort((a, b) => a.started_at - b.started_at)
      .slice(0, 6);
  }, [inFlight]);

  const sparklines = useMemo(() => {
    const requests: number[] = [];
    const cost: number[] = [];
    const latency: number[] = [];
    const tokens: number[] = [];
    let hasKnownCost = false;
    for (const p of series) {
      requests.push(p.d_requests || 0);
      const c = p.d_cost || 0;
      if (c > 0) hasKnownCost = true;
      cost.push(c);
      if ((p.lat_p95_ms ?? 0) > 0) {
        latency.push(p.lat_p95_ms ?? 0);
      }
      tokens.push((p.d_tok_in || 0) + (p.d_tok_out || 0));
    }
    return {
      requests,
      cost: hasKnownCost ? cost : [],
      latency,
      tokens,
    };
  }, [series]);

  const totalTokens = roll.tokIn + roll.tokOut;
  const cachePct = cacheHitRatio(roll.tokCache, roll.tokIn);
  const ratioOutIn = outInRatio(roll.tokOut, roll.tokIn);

  const unpricedCostCount = detail?.summary.unknown_cost ?? 0;
  const unpricedUsageCount = detail?.summary.unknown_usage ?? 0;
  const durableReq = detail?.summary.requests ?? 0;
  const pricedReq = Math.max(0, durableReq - unpricedCostCount);
  const pricedCoveragePct = durableReq > 0 ? (pricedReq / durableReq) * 100 : null;

  const effectivePer1k = detail
    ? costPer1kRequests(detail.summary.cost, pricedReq)
    : costPer1kRequests(roll.cost, roll.requests);

  const p50 = detail?.latency.p50 || state?.latency_ms.p50 || 0;
  const p95 = detail?.latency.p95 || state?.latency_ms.p95 || 0;
  const p99 = detail?.latency.p99 || state?.latency_ms.p99 || 0;
  const usingLiveLatency = !detail?.latency.p95 && !!state?.latency_ms.p95;
  const avgTtft = detail?.summary.avg_ttft_ms ?? state?.global?.ttft_avg_ms ?? 0;

  const pieRows = useMemo(
    () =>
      Object.entries(roll.backends)
        .filter(([name]) => Boolean(name))
        .map(([name, m]) => ({
          name,
          cost: m.cost,
          requests: m.requests,
        })),
    [roll],
  );

  const topModels = useMemo(() => {
    const durableById = new Map((detail?.models ?? []).map((m) => [m.id, m]));
    return Object.entries(roll.models)
      .filter(([name]) => Boolean(name) && name !== '(unknown)')
      .map(([name, m]) => {
        const d = durableById.get(name);
        const tokens = m.tokIn + m.tokOut;
        const per1M = costPer1MTokens(m.cost, tokens);
        const cache = cacheHitRatio(m.tokCache, m.tokIn);
        const errPct = d && d.requests > 0 ? (d.errors / d.requests) * 100 : null;
        const latencyMs = d?.avg_latency_ms || state?.models[name]?.lat_avg_ms || 0;
        const unknownCost = d?.unknown_cost ?? 0;
        return {
          name,
          requests: m.requests,
          cost: m.cost,
          tokens,
          per1M,
          cache,
          errPct,
          errors: d?.errors ?? 0,
          latencyMs,
          unknownCost,
        };
      })
      .sort((a, b) => b.requests - a.requests || b.cost - a.cost);
  }, [roll, detail, state]);

  const totalModelRequests = useMemo(
    () => topModels.reduce((sum, m) => sum + m.requests, 0),
    [topModels],
  );

  const activeProvidersCount = pieRows.length;
  const activeModelsCount = topModels.length;
  const totalImages = detail?.summary.images ?? 0;
  const unknownImages = detail?.summary.unknown_images ?? 0;
  const failovers = state?.global?.failover ?? 0;

  return (
    <div className="min-w-0 space-y-5 sm:space-y-6">
      {detailError && (
        <InlineError message={`${detailError}. Retrying automatically.`} onRetry={retryDetail} />
      )}

      {/* Tier 1: Four spacious executive KPI cards with architectural margin frames */}
      <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:gap-6 xl:grid-cols-4">
        {booting ? (
          Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-[118px] min-w-0" />)
        ) : (
          <>
            <KpiCard
              label="Requests"
              value={fmtInt(roll.requests)}
              sparkline={
                sparklines.requests.length >= 2 ? (
                  <MiniSparkline data={sparklines.requests} color={PALETTE.requests} />
                ) : undefined
              }
              badge={
                activeInFlight > 0 ? (
                  <Badge variant="default" className="gap-1.5 font-mono text-[10.5px]">
                    <Radio className="size-3" aria-hidden="true" />
                    {activeInFlight} live
                  </Badge>
                ) : (
                  <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-300 tabular-nums">
                    {rps.toFixed(2)} req/s
                  </span>
                )
              }
              sub={
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-edge-300 tabular-nums">
                    {activeInFlight > 0 ? `${rps.toFixed(2)} req/s live` : `${fmtInt(roll.err)} errors`}
                  </span>
                  <span
                    className={`font-mono tabular-nums ${
                      successRate === null
                        ? 'text-edge-500'
                        : successRate >= 99
                          ? 'text-emerald-400'
                          : successRate >= 95
                            ? 'text-amber-300'
                            : 'text-destructive'
                    }`}
                  >
                    {successRate !== null ? `${fmtPct(successRate, 1)} ok` : '—'}
                  </span>
                </div>
              }
            />

            <KpiCard
              label="Known Spend"
              value={fmtMoney(roll.cost)}
              accent="text-chart-4"
              sparkline={
                sparklines.cost.length >= 2 ? (
                  <MiniSparkline data={sparklines.cost} color={PALETTE.cost} />
                ) : undefined
              }
              badge={
                unpricedCostCount > 0 ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="inline-flex cursor-help items-center gap-1 border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] text-amber-300 tabular-nums" />
                      }
                    >
                      <Info className="size-3 shrink-0" aria-hidden="true" />
                      {fmtInt(unpricedCostCount)} unpriced
                    </TooltipTrigger>
                    <TooltipContent>
                      {fmtInt(unpricedCostCount)} requests lack token counts or model pricing and are excluded from known spend (never counted as $0). Lifetime known spend: {fmtMoney(state?.lifetime?.cost ?? 0)}.
                    </TooltipContent>
                  </Tooltip>
                ) : pricedCoveragePct !== null ? (
                  <span className="border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] text-emerald-400 tabular-nums">
                    {fmtPct(pricedCoveragePct, 0)} priced
                  </span>
                ) : null
              }
              sub={
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-edge-300 tabular-nums">
                    {effectivePer1k !== null ? `${fmtMoney(effectivePer1k)} / 1K req` : '— / 1K req'}
                  </span>
                  <span className="font-mono text-edge-500 tabular-nums">
                    Life {fmtMoney(state?.lifetime?.cost ?? 0)}
                  </span>
                </div>
              }
            />

            <KpiCard
              label="Latency (p95 / p50)"
              value={
                detail || state?.latency_ms.p95 ? (
                  fmtMs(p95)
                ) : (
                  <Skeleton className="h-6 w-20" />
                )
              }
              accent={p95 > 5000 ? 'text-destructive' : 'text-chart-2'}
              sparkline={
                sparklines.latency.length >= 2 ? (
                  <MiniSparkline
                    data={sparklines.latency}
                    color={p95 > 5000 ? PALETTE.errors : PALETTE.latency}
                  />
                ) : undefined
              }
              badge={
                <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-300">
                  {usingLiveLatency ? 'live p95' : 'p95'}
                </span>
              }
              sub={
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono tabular-nums">
                  <span>
                    <span className="text-edge-500">p50</span>{' '}
                    <span className="text-primary">{fmtMs(p50)}</span>
                  </span>
                  <span>
                    <span className="text-edge-500">p99</span>{' '}
                    <span className="text-chart-4">{fmtMs(p99)}</span>
                  </span>
                  <span>
                    <span className="text-edge-500">TTFT</span>{' '}
                    <span className="text-chart-3">{fmtMs(avgTtft)}</span>
                  </span>
                </div>
              }
            />

            <KpiCard
              label="Token Throughput & Cache"
              value={fmtTokens(totalTokens)}
              sparkline={
                sparklines.tokens.length >= 2 ? (
                  <MiniSparkline data={sparklines.tokens} color={PALETTE.tokens} />
                ) : undefined
              }
              badge={
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span
                        className={`inline-flex cursor-help items-center gap-1 border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                          cachePct !== null && cachePct > 0
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                            : 'border-border bg-edge-950 text-edge-400'
                        }`}
                      />
                    }
                  >
                    {cachePct !== null ? `${fmtPct(cachePct, 1)} cache` : '— cache'}
                  </TooltipTrigger>
                  <TooltipContent>
                    Cache hit ratio = cached input tokens ({fmtTokens(roll.tokCache)}) ÷ total input tokens ({fmtTokens(roll.tokIn)}). Cached tokens are a subset of input tokens and are never double-counted.
                  </TooltipContent>
                </Tooltip>
              }
              sub={
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                  <span className="text-edge-300">
                    {fmtTokens(roll.tokIn)} in · {fmtTokens(roll.tokOut)} out
                  </span>
                  <span className="text-edge-500">
                    {unpricedUsageCount > 0
                      ? `${fmtInt(unpricedUsageCount)} unmeter`
                      : ratioOutIn !== null
                        ? `${ratioOutIn.toFixed(2)}× out/in`
                        : '—'}
                  </span>
                </div>
              }
            />
          </>
        )}
      </div>

      {/* Tier 2: Compact operational status bar */}
      {!booting && (
        <div className="frame-fade flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border border-border bg-card px-3.5 py-2.5 text-[12px] sm:gap-x-5 sm:px-4 sm:py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 sm:gap-x-5">
            <div className="flex items-center gap-2">
              <AlertTriangle
                className={`size-3.5 shrink-0 ${errRate > 0 ? 'text-destructive' : 'text-emerald-400'}`}
                aria-hidden="true"
              />
              <span className="text-edge-400">Error rate</span>
              <span
                className={`font-mono font-medium tabular-nums ${
                  errRate > 0 ? 'text-destructive' : 'text-emerald-400'
                }`}
              >
                {roll.requests > 0 ? fmtPct(errRate, 2) : '0.00%'}
              </span>
              <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                ({fmtInt(roll.err)})
              </span>
            </div>

            <span className="hidden h-3.5 w-px bg-border sm:inline-block" aria-hidden="true" />

            <div className="flex items-center gap-2">
              <Repeat2
                className={`size-3.5 shrink-0 ${failovers > 0 ? 'text-amber-300' : 'text-edge-500'}`}
                aria-hidden="true"
              />
              <span className="text-edge-400">Failovers</span>
              <span
                className={`font-mono font-medium tabular-nums ${
                  failovers > 0 ? 'text-amber-300' : 'text-edge-200'
                }`}
              >
                {fmtInt(failovers)}
              </span>
            </div>

            {(totalImages > 0 || unknownImages > 0) && (
              <>
                <span className="hidden h-3.5 w-px bg-border sm:inline-block" aria-hidden="true" />
                <div className="flex items-center gap-2">
                  <ImageIcon className="size-3.5 shrink-0 text-chart-5" aria-hidden="true" />
                  <span className="text-edge-400">Media</span>
                  <span className="font-mono font-medium text-chart-5 tabular-nums">
                    {fmtInt(totalImages)} img
                  </span>
                  {unknownImages > 0 && (
                    <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                      (+{fmtInt(unknownImages)} uncounted)
                    </span>
                  )}
                </div>
              </>
            )}

            <span className="hidden h-3.5 w-px bg-border sm:inline-block" aria-hidden="true" />

            <div className="flex flex-wrap items-center gap-3 text-edge-400">
              <span className="inline-flex items-center gap-1.5">
                <Server className="size-3.5 shrink-0 text-edge-500" aria-hidden="true" />
                <span className="font-mono font-medium text-edge-200 tabular-nums">
                  {activeProvidersCount}
                </span>{' '}
                {activeProvidersCount === 1 ? 'provider' : 'providers'}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="size-3.5 shrink-0 text-edge-500" aria-hidden="true" />
                <span className="font-mono font-medium text-edge-200 tabular-nums">
                  {activeModelsCount}
                </span>{' '}
                {activeModelsCount === 1 ? 'model' : 'models'}
              </span>
            </div>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center border px-2 py-0.5 font-mono text-[10.5px] font-medium uppercase tracking-wider ${
                state?.ready
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                  : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
              }`}
            >
              {state?.ready ? 'READY' : 'DEGRADED'}
            </span>
            <span className="inline-flex items-center gap-1.5 border border-border bg-edge-950 px-2 py-0.5 font-mono text-[11px] text-edge-300 tabular-nums">
              <Activity className="size-3 shrink-0 text-primary" aria-hidden="true" />
              SSE · {fmtUptime(state?.uptime_sec)}
            </span>
          </div>
        </div>
      )}

      {/* Active In-Flight Requests live strip (rendered strictly when active requests exist) */}
      {inFlight && inFlight.length > 0 && (
        <section
          aria-label="Active in-flight requests"
          className="frame-fade min-w-0 border border-primary/35 bg-card px-3.5 py-3 sm:px-4"
        >
          <div className="mb-2.5 flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Radio className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <h2 className="font-heading text-[13px] font-medium tracking-[0.01em] text-foreground">
                Active in-flight requests
              </h2>
              <span className="border border-primary/35 bg-primary/10 px-2 py-0.5 font-mono text-[10.5px] font-medium text-primary tabular-nums">
                {fmtInt(inFlight.length)} live
              </span>
            </div>
            {inFlight.length > visibleInFlight.length && (
              <span className="font-mono text-[11px] text-edge-400 tabular-nums">
                Showing {visibleInFlight.length} oldest · +{fmtInt(inFlight.length - visibleInFlight.length)} more
              </span>
            )}
          </div>

          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {visibleInFlight.map((req) => {
              const providerName = req.backend || req.provider;
              const modelLabel = req.model ? shortName(req.model) : `req #${req.id}`;
              const endpointLabel = req.endpoint || 'inference';
              return (
                <div
                  key={req.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border border-border bg-edge-950 px-2.5 py-2 sm:flex-nowrap sm:gap-2.5 sm:px-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {req.model ? (
                      <ModelLogo id={req.model} backend={providerName} size="xs" />
                    ) : providerName ? (
                      <ProviderLogo name={providerName} size="xs" />
                    ) : null}
                    <span
                      className="min-w-0 truncate font-mono text-[11.5px] font-medium text-edge-100"
                      title={req.model || `Request #${req.id}`}
                    >
                      {modelLabel}
                    </span>
                    <span
                      className="max-w-[110px] shrink-0 truncate border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary sm:max-w-[140px]"
                      title={endpointLabel}
                    >
                      {endpointLabel}
                    </span>
                    {providerName && (
                      <span
                        className="hidden max-w-[110px] shrink-0 truncate border border-border bg-edge-900 px-1.5 py-0.5 font-mono text-[10px] text-edge-300 sm:inline-block"
                        title={providerName}
                      >
                        {providerName}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-medium text-primary tabular-nums">
                    {fmtElapsed(req.started_at, nowMs)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Primary Time-Series Chart */}
      <PanelCard
        title="Traffic, spend & tokens"
        description={`Snapshot telemetry over ${range.label} · switch views to inspect isolated scales`}
        action={
          <Tooltip>
            <TooltipTrigger render={<span className="cursor-help" />}>
              <Badge variant="outline" className="gap-1.5 font-mono text-[10.5px]">
                <Info className="size-3 text-edge-400" aria-hidden="true" />
                {range.label}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>
              Traffic, errors, tokens, and known spend come from gateway snapshots over {range.label}. Latency percentiles and TTFT come from durable request distributions over the same range.
            </TooltipContent>
          </Tooltip>
        }
      >
        <TrafficAreaChart series={series} range={range} loading={booting && !series.length} />
      </PanelCard>

      {/* Provider Allocation */}
      <PanelCard
        title="Provider allocation"
        description="Upstream spend and request distribution across routed providers"
      >
        <CostSharePie rows={pieRows} loading={booting} />
      </PanelCard>

      {/* Top Models Quick Table */}
      <PanelCard
        title="Top models in window"
        description="Unit economics, cache efficiency, latency, and error rates for highest-volume models"
        contentClassName="p-0"
        action={
          topModels.length > 0 ? (
            <span className="font-mono text-[11px] text-edge-400 tabular-nums">
              Showing {Math.min(8, topModels.length)} of {topModels.length}
            </span>
          ) : undefined
        }
      >
        {booting ? (
          <div className="p-4 sm:p-5">
            <Skeleton className="h-[220px] w-full" />
          </div>
        ) : topModels.length === 0 ? (
          <div className="p-4 sm:p-5">
            <Empty className="min-h-40 border border-dashed border-border bg-edge-950">
              <EmptyHeader>
                <EmptyTitle className="text-[13px]">No model activity in {range.label}</EmptyTitle>
                <EmptyDescription className="text-[12px]">
                  Model throughput and efficiency metrics appear here once requests complete.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="min-w-0">
            <Table className="text-[12px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead className="text-right">Requests</TableHead>
                  <TableHead className="text-right">Known Spend</TableHead>
                  <TableHead className="text-right">$/1M Tok</TableHead>
                  <TableHead className="text-right">Cache Hit %</TableHead>
                  <TableHead className="text-right">Avg Latency</TableHead>
                  <TableHead className="text-right">Error %</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {topModels.slice(0, 8).map((m) => {
                  const costUnknown = m.cost <= 0 && m.unknownCost > 0;
                  const reqShare =
                    totalModelRequests > 0 ? (m.requests / totalModelRequests) * 100 : 0;
                  return (
                    <TableRow key={m.name}>
                      <TableCell className="max-w-[170px] sm:max-w-[260px]">
                        <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
                          <ModelLogo id={m.name} size="xs" />
                          <span
                            className="truncate font-mono text-[12px] font-medium text-edge-100"
                            title={m.name}
                          >
                            {shortName(m.name)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-100 tabular-nums">
                        <div className="inline-flex items-center justify-end gap-2 sm:gap-2.5">
                          <span>{fmtInt(m.requests)}</span>
                          <div
                            className="h-1.5 w-10 shrink-0 overflow-hidden bg-edge-800 sm:w-14"
                            title={`${fmtPct(reqShare, 1)} of model requests in window`}
                          >
                            <div
                              className="h-full bg-primary/80"
                              style={{
                                width: `${Math.max(m.requests > 0 ? 3 : 0, Math.min(100, reqShare))}%`,
                              }}
                            />
                          </div>
                        </div>
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono tabular-nums ${
                          costUnknown ? 'text-amber-300' : m.cost > 0 ? 'text-chart-4' : 'text-edge-500'
                        }`}
                      >
                        {costUnknown ? 'Unknown' : m.cost > 0 ? fmtMoney(m.cost) : '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                        {m.per1M !== null ? fmtMoney(m.per1M) : '—'}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono tabular-nums ${
                          m.cache !== null && m.cache > 0 ? 'text-emerald-400' : 'text-edge-400'
                        }`}
                      >
                        {m.cache !== null ? fmtPct(m.cache, 1) : '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                        {m.latencyMs > 0 ? fmtMs(m.latencyMs) : '—'}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono tabular-nums ${
                          m.errPct === null
                            ? 'text-edge-500'
                            : m.errPct > 5
                              ? 'text-destructive'
                              : m.errPct > 0
                                ? 'text-amber-300'
                                : 'text-emerald-400'
                        }`}
                      >
                        {m.errPct !== null ? fmtPct(m.errPct, 1) : '—'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </PanelCard>

      {series.length === 0 && !booting && (
        <Empty className="mt-4">
          <EmptyHeader>
            <EmptyTitle>No snapshots in {range.label}</EmptyTitle>
            <EmptyDescription>Adjust the date range above to inspect gateway traffic.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
}
