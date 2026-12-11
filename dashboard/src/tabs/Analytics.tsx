import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { AlertTriangle, Download, Info, ShieldCheck } from 'lucide-react';
import {
  fmtDateTime,
  fmtInt,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtTokens,
  getAnalytics,
  type Analytics as AnalyticsData,
  type TabProps,
  type UsageGroup,
} from '../api';
import { rollupSeries } from '../window';
import { HistoryFilters } from '../components/HistoryFilters';
import { useHistoryFilters } from '../useHistoryFilters';
import { ModelLogo, ProviderLogo } from '../components/EntityLogo';
import { Button } from '../components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { ChartContainer, ChartTooltip } from '../components/ui/chart';
import {
  InlineError,
  KpiCard,
  LatencyHistogram,
  PanelCard,
  PercentilePills,
} from '../components/charts/shared';
import {
  cacheHitRatio,
  CHART_TOOLTIP_CLASS,
  costPer1kRequests,
  costPer1MTokens,
  exportCsv,
  GRID_STROKE,
  outInRatio,
  PALETTE,
  TICK,
} from '../components/charts/config';
import Cost from './Cost';
import Latency from './Latency';

function subscribeNarrowViewport(callback: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mq = window.matchMedia('(max-width: 639px)');
  mq.addEventListener('change', callback);
  return () => mq.removeEventListener('change', callback);
}

function getNarrowViewportSnapshot() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(max-width: 639px)').matches;
}

type AnalyticsTab = 'usage' | 'cost' | 'latency';
type UsageGroupKey = 'clients' | 'models' | 'providers' | 'endpoints';

const UNATTRIBUTED_LABELS: Record<UsageGroupKey, string> = {
  clients: 'Anonymous / unkeyed',
  models: 'Unconfigured model',
  providers: 'Unrouted (rejected pre-upstream)',
  endpoints: 'Unknown / legacy endpoint',
};

export default function Analytics(props: TabProps) {
  const { filters, setFilters, params, refreshWindow } = useHistoryFilters(props.range, props.rangeAnchor);
  const [view, setView] = useState<AnalyticsTab>('usage');
  const [result, setResult] = useState<{ requestKey: { scope: string }; data: AnalyticsData | null; error: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [group, setGroup] = useState<UsageGroupKey>('clients');
  const query = params.toString();
  const scope = JSON.stringify([query, refresh]);
  const requestKey = useMemo(() => ({ scope }), [scope]);
  const current = result?.requestKey === requestKey ? result : null;
  const data = current?.data ?? null;
  const error = current?.error ?? '';
  const busy = current === null;

  const roll = useMemo(() => props.rollup ?? rollupSeries(props.series), [props.rollup, props.series]);
  const childProps = useMemo<TabProps>(() => ({ ...props, rollup: roll }), [props, roll]);

  useEffect(() => {
    const ac = new AbortController();
    getAnalytics(new URLSearchParams(query), ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) setResult({ requestKey, data: res, error: '' });
      })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setResult({
            requestKey,
            data: null,
            error: e instanceof Error ? e.message : 'Analytics unavailable',
          });
        }
      });
    return () => ac.abort();
  }, [query, requestKey]);

  const retry = () => {
    refreshWindow();
    setRefresh((v) => v + 1);
  };
  const summary = data?.summary;

  const totalStatusRequests = useMemo(
    () => (data?.status ?? []).reduce((sum, s) => sum + s.requests, 0),
    [data?.status],
  );

  const summaryMetrics = useMemo(() => {
    if (!summary) return null;
    const successPct =
      summary.requests > 0 ? ((summary.requests - summary.errors) / summary.requests) * 100 : null;
    const pricedReq = Math.max(0, summary.requests - summary.unknown_cost);
    const pricedPct = summary.requests > 0 ? (pricedReq / summary.requests) * 100 : null;
    const per1k = costPer1kRequests(summary.cost, pricedReq);
    const totalTokens = summary.tok_in + summary.tok_out;
    const per1m = costPer1MTokens(summary.cost, totalTokens);
    const cachePct = cacheHitRatio(summary.tok_cache, summary.tok_in);
    const ratioOutIn = outInRatio(summary.tok_out, summary.tok_in);
    return {
      successPct,
      pricedPct,
      per1k,
      totalTokens,
      per1m,
      cachePct,
      ratioOutIn,
    };
  }, [summary]);

  const tabP95 = data?.latency.p95 || props.state?.latency_ms.p95 || 0;
  const activeGroupRows = data?.[group] ?? [];

  const handleExportUsageCsv = () => {
    exportCsv(
      `verloc-analytics-${group}.csv`,
      [
        'id',
        'name',
        'requests',
        'errors',
        'success_pct',
        'avg_latency_ms',
        'avg_ttft_ms',
        'tokens_in',
        'tokens_out',
        'tokens_cached',
        'out_in_ratio',
        'cache_hit_pct',
        'known_cost_usd',
        'unknown_cost_requests',
        'cost_per_1k_req_usd',
        'cost_per_1m_tok_usd',
        'images',
        'unknown_images',
      ],
      activeGroupRows.map((row) => {
        const successPct =
          row.requests > 0 ? ((row.requests - row.errors) / row.requests) * 100 : null;
        const pricedReq = Math.max(0, row.requests - row.unknown_cost);
        const totalTok = row.tok_in + row.tok_out;
        const per1k = costPer1kRequests(row.cost, pricedReq);
        const per1m = costPer1MTokens(row.cost, totalTok);
        const cachePct = cacheHitRatio(row.tok_cache, row.tok_in);
        const ratio = outInRatio(row.tok_out, row.tok_in);
        const usageUnknown = row.unknown_usage > 0 && totalTok === 0;
        // Strict Verloc invariant: unknown/unpriced cost is left blank "", never written as 0.
        const knownCost = row.cost > 0 ? row.cost.toFixed(6) : '';
        return [
          row.id || '',
          row.name || row.id || UNATTRIBUTED_LABELS[group],
          row.requests,
          row.errors,
          successPct !== null ? successPct.toFixed(2) : '',
          row.avg_latency_ms > 0 ? Math.round(row.avg_latency_ms) : '',
          row.avg_ttft_ms > 0 ? Math.round(row.avg_ttft_ms) : '',
          usageUnknown ? '' : row.tok_in,
          usageUnknown ? '' : row.tok_out,
          usageUnknown ? '' : row.tok_cache,
          ratio !== null ? ratio.toFixed(3) : '',
          cachePct !== null ? cachePct.toFixed(2) : '',
          knownCost,
          row.unknown_cost,
          per1k !== null ? per1k.toFixed(6) : '',
          per1m !== null ? per1m.toFixed(6) : '',
          row.images,
          row.unknown_images,
        ];
      }),
    );
  };

  const tabs: {
    key: AnalyticsTab;
    index: string;
    label: string;
    metric: string;
    metricTone: string;
  }[] = [
    {
      key: 'usage',
      index: '01',
      label: 'Usage',
      metric: `${fmtInt(summary?.requests ?? roll.requests)} req`,
      metricTone: 'text-primary',
    },
    {
      key: 'cost',
      index: '02',
      label: 'Cost',
      metric: `${fmtMoney(roll.cost)} known`,
      metricTone: 'text-chart-4',
    },
    {
      key: 'latency',
      index: '03',
      label: 'Latency',
      metric: `${fmtMs(tabP95)} p95`,
      metricTone: 'text-chart-2',
    },
  ];

  return (
    <div className="min-w-0 space-y-5 sm:space-y-6">
      {/* Sharp architectural tab selector with compact inline summary metrics */}
      <div
        role="tablist"
        aria-label="Analytics sections"
        className="frame-fade grid min-w-0 grid-cols-1 divide-y divide-border border border-border bg-card sm:grid-cols-3 sm:divide-x sm:divide-y-0"
      >
        {tabs.map((tab) => {
          const active = view === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              id={`analytics-tab-${tab.key}`}
              aria-selected={active}
              aria-controls={`analytics-panel-${tab.key}`}
              onClick={() => setView(tab.key)}
              className={`flex min-w-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b-2 px-3.5 py-2.5 text-left transition-colors duration-150 sm:px-4 sm:py-3 ${
                active
                  ? 'border-b-primary bg-edge-900 text-foreground'
                  : 'border-b-transparent bg-card text-edge-400 hover:bg-edge-950 hover:text-edge-200'
              }`}
            >
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="shrink-0 font-mono text-[10.5px] text-edge-500">{tab.index}</span>
                <span className="truncate font-heading text-[13.5px] font-medium tracking-[0.01em] sm:text-[14px]">
                  {tab.label}
                </span>
              </span>
              <span
                className={`max-w-full shrink-0 truncate border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] tabular-nums sm:text-[11px] ${
                  active ? tab.metricTone : 'text-edge-300'
                }`}
              >
                {tab.metric}
              </span>
            </button>
          );
        })}
      </div>

      {view === 'usage' && (
        <div
          role="tabpanel"
          id="analytics-panel-usage"
          aria-labelledby="analytics-tab-usage"
          className="min-w-0 space-y-5 sm:space-y-6"
        >
          <PanelCard
            title="01 / Explore durable usage"
            description="Dimensional filters apply to attributed totals, distributions, and breakdowns below. Snapshot history is separately labeled."
          >
            <HistoryFilters filters={filters} onChange={setFilters} busy={busy} onRefresh={retry} />
          </PanelCard>

          {error && <InlineError message={error} onRetry={retry} />}

          {busy && !data && (
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3 lg:gap-6 xl:grid-cols-5">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-[112px] min-w-0" />
              ))}
            </div>
          )}

          {!busy && !data && !error && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>Analytics unavailable</EmptyTitle>
                <EmptyDescription>Retry above to reload durable analytics.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}

          {data && summary && summaryMetrics && (
            <>
              <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3 lg:gap-6 xl:grid-cols-5">
                <KpiCard
                  label="Requests"
                  value={fmtInt(summary.requests)}
                  badge={
                    summaryMetrics.successPct !== null ? (
                      <span
                        className={`border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                          summaryMetrics.successPct >= 99
                            ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400'
                            : summaryMetrics.successPct >= 95
                              ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                              : 'border-destructive/30 bg-destructive/10 text-destructive'
                        }`}
                      >
                        {fmtPct(summaryMetrics.successPct, 1)} ok
                      </span>
                    ) : undefined
                  }
                  sub={
                    <span className="font-mono tabular-nums">
                      <span className={summary.errors > 0 ? 'text-destructive' : 'text-edge-300'}>
                        {fmtInt(summary.errors)} errors
                      </span>
                    </span>
                  }
                />

                <KpiCard
                  label="Known cost"
                  value={fmtMoney(summary.cost)}
                  accent="text-chart-4"
                  badge={
                    summary.unknown_cost > 0 ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span className="inline-flex cursor-help items-center gap-1 border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] text-amber-300 tabular-nums" />
                          }
                        >
                          <Info className="size-3 shrink-0" aria-hidden="true" />
                          {fmtInt(summary.unknown_cost)} unpriced
                        </TooltipTrigger>
                        <TooltipContent>
                          {fmtInt(summary.unknown_cost)} requests lack token counts or model pricing and are excluded from known cost (never counted as $0).
                        </TooltipContent>
                      </Tooltip>
                    ) : summaryMetrics.pricedPct !== null ? (
                      <span className="border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] text-emerald-400 tabular-nums">
                        {fmtPct(summaryMetrics.pricedPct, 0)} priced
                      </span>
                    ) : undefined
                  }
                  sub={
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                      <span className="text-edge-300">
                        {summaryMetrics.per1k !== null ? `${fmtMoney(summaryMetrics.per1k)} / 1K` : '— / 1K'}
                      </span>
                      <span className="text-edge-500">
                        {summaryMetrics.per1m !== null ? `${fmtMoney(summaryMetrics.per1m)} / 1M` : '— / 1M'}
                      </span>
                    </div>
                  }
                />

                <KpiCard
                  label="Token volume"
                  value={fmtTokens(summaryMetrics.totalTokens)}
                  badge={
                    summaryMetrics.ratioOutIn !== null ? (
                      <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-300 tabular-nums">
                        {summaryMetrics.ratioOutIn.toFixed(2)}× out/in
                      </span>
                    ) : undefined
                  }
                  sub={
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                      <span className="text-edge-300">
                        {fmtTokens(summary.tok_in)} in · {fmtTokens(summary.tok_out)} out
                      </span>
                      {summary.unknown_usage > 0 && (
                        <span className="text-amber-300">{fmtInt(summary.unknown_usage)} unmeter</span>
                      )}
                    </div>
                  }
                />

                <KpiCard
                  label="Cache hit ratio"
                  value={summaryMetrics.cachePct !== null ? fmtPct(summaryMetrics.cachePct, 1) : '—'}
                  accent={
                    summaryMetrics.cachePct !== null && summaryMetrics.cachePct > 0
                      ? 'text-emerald-400'
                      : 'text-foreground'
                  }
                  sub={
                    <span className="font-mono text-edge-400 tabular-nums">
                      {fmtTokens(summary.tok_cache)} cached of {fmtTokens(summary.tok_in)} in
                    </span>
                  }
                />

                <KpiCard
                  label="Generated images"
                  value={fmtInt(summary.images)}
                  accent="text-chart-5"
                  sub={
                    summary.unknown_images > 0
                      ? `${fmtInt(summary.unknown_images)} without count`
                      : 'Recorded image outputs'
                  }
                />
              </div>

              <PanelCard
                title="02 / Dimensional comparison"
                description="Compare request volume, errors, and unit efficiency across dimensions. Click any identity to narrow the query."
                action={
                  <Select value={group} onValueChange={(v) => setGroup(v as UsageGroupKey)}>
                    <SelectTrigger size="sm" aria-label="Breakdown dimension">
                      <SelectValue>
                        {group === 'clients'
                          ? 'By client'
                          : group === 'models'
                            ? 'By model'
                            : group === 'endpoints'
                              ? 'By endpoint'
                              : 'By provider'}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="clients">By client</SelectItem>
                      <SelectItem value="models">By model</SelectItem>
                      <SelectItem value="providers">By provider</SelectItem>
                      <SelectItem value="endpoints">By endpoint</SelectItem>
                    </SelectContent>
                  </Select>
                }
              >
                <UsageComparison rows={activeGroupRows} dimension={group} />
                <div className="mb-3 mt-5 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
                  <span className="text-[10.5px] font-medium uppercase tracking-[0.12em] text-edge-400">
                    Full {group} ledger · select an identity to filter
                  </span>
                  <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
                    <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                      {fmtInt(activeGroupRows.length)} groups
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={activeGroupRows.length === 0}
                      onClick={handleExportUsageCsv}
                    >
                      <Download aria-hidden="true" />
                      Export CSV
                    </Button>
                  </div>
                </div>
                <div className="min-w-0 overflow-hidden border border-border bg-edge-950">
                  <UsageTable
                    rows={activeGroupRows}
                    dimension={group}
                    onFilter={(id) =>
                      setFilters({
                        ...filters,
                        [group === 'clients'
                          ? 'client_key_id'
                          : group === 'models'
                            ? 'model'
                            : group === 'endpoints'
                              ? 'endpoint'
                              : 'backend']: id,
                      })
                    }
                  />
                </div>
              </PanelCard>

              <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:gap-6 xl:grid-cols-4">
                <KpiCard label="Average latency" value={fmtMs(summary.avg_latency_ms)} />
                <KpiCard
                  label="Latency p50 / p95"
                  value={`${fmtMs(data.latency.p50)} / ${fmtMs(data.latency.p95)}`}
                  accent="text-chart-2"
                  sub={`p99 ${fmtMs(data.latency.p99)} · histogram estimates`}
                />
                <KpiCard label="Average TTFT" value={fmtMs(summary.avg_ttft_ms)} accent="text-chart-3" />
                <KpiCard
                  label="TTFT p50 / p95"
                  value={`${fmtMs(data.ttft.p50)} / ${fmtMs(data.ttft.p95)}`}
                  accent="text-chart-3"
                  sub={`p99 ${fmtMs(data.ttft.p99)} · recorded streams`}
                />
              </div>

              <div className="grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-5 lg:gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(270px,1fr)]">
                <PanelCard
                  title="03 / Response-time distribution"
                  description="Durable latency histogram · selected filters · legacy snapshots without distributions excluded"
                  action={
                    <PercentilePills
                      p50={data.latency.p50}
                      p95={data.latency.p95}
                      p99={data.latency.p99}
                      ttft={summary.avg_ttft_ms}
                    />
                  }
                >
                  <LatencyHistogram
                    buckets={data.latency.buckets}
                    bounds={data.latency.bounds}
                    height={245}
                  />
                </PanelCard>

                <PanelCard title="Response status" description="Select a status code to filter requests">
                  <div className="min-w-0 space-y-2">
                    {data.status?.length ? (
                      data.status.map((s) => {
                        const share =
                          totalStatusRequests > 0 ? (s.requests / totalStatusRequests) * 100 : 0;
                        const isErr = s.status >= 400 || s.status <= 0;
                        return (
                          <Button
                            key={s.status}
                            size="sm"
                            variant="outline"
                            className="relative h-auto w-full min-w-0 flex-col items-stretch gap-1.5 overflow-hidden px-3 py-2.5"
                            onClick={() => setFilters({ ...filters, status: String(s.status) })}
                          >
                            <div className="flex min-w-0 items-center justify-between gap-3">
                              <span
                                className={`truncate font-mono text-[12px] font-medium ${
                                  isErr ? 'text-destructive' : 'text-primary'
                                }`}
                              >
                                {s.status <= 0 ? 'No response' : s.status}
                              </span>
                              <span className="shrink-0 font-mono text-[11.5px] text-edge-200 tabular-nums">
                                {fmtInt(s.requests)}{' '}
                                <span className="text-[10.5px] text-edge-400">
                                  ({fmtPct(share, 1)})
                                </span>
                              </span>
                            </div>
                            <div className="h-1 w-full overflow-hidden bg-edge-800">
                              <div
                                className="h-full"
                                style={{
                                  width: `${Math.max(2, share)}%`,
                                  background: isErr ? PALETTE.errors : PALETTE.requests,
                                }}
                              />
                            </div>
                          </Button>
                        );
                      })
                    ) : (
                      <p className="text-[12px] text-muted-foreground">No response status data.</p>
                    )}
                  </div>
                </PanelCard>
              </div>

              {/* Compact, scannable Coverage and Accuracy panel */}
              <PanelCard
                title="Coverage & methodology"
                description="Data span, billing invariants, and statistical definitions"
                action={
                  <span className="inline-flex max-w-full flex-wrap items-center gap-1.5 border border-border bg-edge-950 px-2.5 py-1 font-mono text-[11px] break-words text-edge-300">
                    <ShieldCheck className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span className="min-w-0 break-words">
                      {data.coverage.oldest_ts
                        ? `${fmtDateTime(data.coverage.oldest_ts)} — ${fmtDateTime(data.coverage.newest_ts)}`
                        : 'No durable coverage'}
                    </span>
                  </span>
                }
              >
                <div className="min-w-0 space-y-3">
                  {(data.coverage.legacy_aggregates_only ||
                    !!data.coverage.legacy_summary?.requests ||
                    !!data.coverage.aggregate_only_requests) && (
                    <div className="min-w-0 space-y-2 border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-amber-200">
                      <div className="flex min-w-0 items-start gap-2">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-300" aria-hidden="true" />
                        <div className="min-w-0 space-y-1">
                          {(data.coverage.legacy_aggregates_only || !!data.coverage.legacy_summary?.requests) && (
                            <p>
                              Legacy aggregate-only history is kept separate from attributed totals and percentile distributions.
                              {!!data.coverage.legacy_summary?.requests && (
                                <span className="ml-1 font-mono text-[11px] text-amber-300">
                                  ({fmtInt(data.coverage.legacy_summary.requests)} req ·{' '}
                                  {fmtInt(data.coverage.legacy_summary.errors)} err ·{' '}
                                  {fmtTokens(
                                    data.coverage.legacy_summary.tok_in +
                                      data.coverage.legacy_summary.tok_out,
                                  )}{' '}
                                  tok · {fmtMoney(data.coverage.legacy_summary.cost)})
                                </span>
                              )}
                            </p>
                          )}
                          {!!data.coverage.aggregate_only_requests && (
                            <p>
                              {fmtInt(data.coverage.aggregate_only_requests)} older requests exist only as hourly aggregates without per-request drilldown.
                              {data.coverage.partial_buckets_excluded
                                ? ' Partial hour boundaries are excluded for accuracy.'
                                : ''}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="grid min-w-0 grid-cols-1 gap-3 text-[11.5px] leading-relaxed text-edge-400 md:grid-cols-3">
                    <div className="min-w-0 border border-border bg-edge-950 px-3.5 py-2.5">
                      <div className="mb-1 text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-300">
                        Known spend invariant
                      </div>
                      Unknown usage and unconfigured pricing are excluded from known totals — never counted as $0.
                    </div>
                    <div className="min-w-0 border border-border bg-edge-950 px-3.5 py-2.5">
                      <div className="mb-1 text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-300">
                        Token &amp; cache accounting
                      </div>
                      Total tokens = input + output. Cached input is a subset of input tokens and is never added twice.
                    </div>
                    <div className="min-w-0 border border-border bg-edge-950 px-3.5 py-2.5">
                      <div className="mb-1 text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-300">
                        Percentile accuracy
                      </div>
                      Percentiles are histogram-bucket estimates over filtered requests, never averages of time-series percentiles.
                    </div>
                  </div>

                  <details className="min-w-0 border border-border bg-edge-950 px-3.5 py-2 text-[11.5px] text-edge-400">
                    <summary className="text-[11px] font-medium text-edge-300">
                      Retention &amp; attribution details
                    </summary>
                    <div className="mt-2 space-y-1.5 border-t border-border pt-2 leading-relaxed">
                      <p>
                        Analytics history is retained indefinitely with no automatic expiry. Client attribution applies only to requests recorded with client identity.
                      </p>
                      {data.coverage.detail_oldest_ts && (
                        <p>
                          Retained request-level detail starts{' '}
                          <span className="font-mono text-edge-200">
                            {fmtDateTime(data.coverage.detail_oldest_ts)}
                          </span>
                          .
                        </p>
                      )}
                    </div>
                  </details>
                </div>
              </PanelCard>
            </>
          )}
        </div>
      )}

      {view === 'cost' && (
        <div
          role="tabpanel"
          id="analytics-panel-cost"
          aria-labelledby="analytics-tab-cost"
          className="min-w-0"
        >
          <Cost {...childProps} />
        </div>
      )}

      {view === 'latency' && (
        <div
          role="tabpanel"
          id="analytics-panel-latency"
          aria-labelledby="analytics-tab-latency"
          className="min-w-0"
        >
          <Latency {...childProps} />
        </div>
      )}
    </div>
  );
}

interface ComparisonRow extends UsageGroup {
  label: string;
}

function UsageComparisonTooltip({
  active,
  payload,
  dimension,
}: {
  active?: boolean;
  payload?: readonly { payload?: ComparisonRow }[];
  dimension: UsageGroupKey;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const errPct = row.requests > 0 ? (row.errors / row.requests) * 100 : 0;
  const pricedReq = Math.max(0, row.requests - row.unknown_cost);
  const per1k = costPer1kRequests(row.cost, pricedReq);

  return (
    <div className={`${CHART_TOOLTIP_CLASS} w-[min(15rem,calc(100vw-2.5rem))]`}>
      <div className="mb-2 flex min-w-0 items-center gap-2 border-b border-border pb-1.5">
        {row.id && dimension === 'models' && <ModelLogo id={row.id} size="xs" />}
        {row.id && dimension === 'providers' && <ProviderLogo name={row.id} size="xs" />}
        <span className="min-w-0 break-all font-mono text-[11px] font-medium text-foreground">
          {row.label}
        </span>
      </div>
      <dl className="grid gap-1.5 text-[11px]">
        <div className="flex justify-between gap-3">
          <dt className="flex items-center gap-1.5 text-edge-400">
            <span className="size-2 shrink-0" style={{ background: PALETTE.requests }} />
            Requests
          </dt>
          <dd className="font-mono font-medium text-foreground tabular-nums">
            {fmtInt(row.requests)}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="flex items-center gap-1.5 text-edge-400">
            <span className="size-2 shrink-0" style={{ background: PALETTE.errors }} />
            Errors
          </dt>
          <dd
            className={`font-mono tabular-nums ${
              row.errors > 0 ? 'text-destructive' : 'text-edge-300'
            }`}
          >
            {fmtInt(row.errors)} ({fmtPct(errPct, 1)})
          </dd>
        </div>
        <div className="flex justify-between gap-3 border-t border-border pt-1.5">
          <dt className="text-edge-400">Known cost</dt>
          <dd className="font-mono text-chart-4 tabular-nums">
            {row.unknown_cost > 0 && !row.cost ? 'Unknown' : fmtMoney(row.cost)}
          </dd>
        </div>
        {per1k !== null && (
          <div className="flex justify-between gap-3">
            <dt className="text-edge-400">Cost / 1K req</dt>
            <dd className="font-mono text-edge-200 tabular-nums">{fmtMoney(per1k)}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function UsageComparison({ rows, dimension }: { rows: UsageGroup[]; dimension: UsageGroupKey }) {
  const isNarrow = useSyncExternalStore(
    subscribeNarrowViewport,
    getNarrowViewportSnapshot,
    () => false,
  );

  const ranked: ComparisonRow[] = useMemo(
    () =>
      [...rows]
        .sort((a, b) => b.requests - a.requests)
        .slice(0, 8)
        .map((row) => ({
          ...row,
          label: row.name || row.id || UNATTRIBUTED_LABELS[dimension],
        })),
    [rows, dimension],
  );

  if (!ranked.length) return null;

  const maxLabelChars = isNarrow ? 14 : 22;

  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-6 lg:grid-cols-[minmax(0,1fr)_200px]">
      <ChartContainer
        config={{
          requests: { label: 'Requests', color: PALETTE.requests },
          errors: { label: 'Errors', color: PALETTE.errors },
        }}
        className="aspect-auto w-full min-w-0"
        style={{ height: Math.max(185, ranked.length * 42 + 30) }}
      >
        <BarChart
          layout="vertical"
          data={ranked}
          margin={{ top: 6, right: isNarrow ? 10 : 16, left: 0, bottom: 0 }}
          barSize={10}
          barGap={3}
        >
          <CartesianGrid stroke={GRID_STROKE} strokeDasharray="3 6" horizontal={false} />
          <YAxis
            type="category"
            dataKey="label"
            width={isNarrow ? 98 : 145}
            tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
            tickFormatter={(value: string) =>
              value.length > maxLabelChars ? `${value.slice(0, maxLabelChars - 2)}…` : value
            }
            tickLine={false}
            axisLine={false}
          />
          <XAxis
            type="number"
            tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
            tickLine={false}
            axisLine={false}
            tickCount={isNarrow ? 4 : undefined}
            allowDecimals={false}
            tickFormatter={(value: number) => fmtInt(value)}
          />
          <ChartTooltip
            cursor={{ fill: 'rgba(255, 255, 255, 0.04)' }}
            content={<UsageComparisonTooltip dimension={dimension} />}
          />
          <Bar
            dataKey="requests"
            name="Requests"
            fill={PALETTE.requests}
            radius={0}
            isAnimationActive={false}
          />
          <Bar
            dataKey="errors"
            name="Errors"
            fill={PALETTE.errors}
            radius={0}
            isAnimationActive={false}
          />
        </BarChart>
      </ChartContainer>

      <div className="min-w-0 space-y-3 border border-border bg-edge-950 p-3.5 text-[11.5px]">
        <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-edge-400">
          Request volume
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:block lg:space-y-2">
          <div className="flex items-center gap-2 text-edge-200">
            <span className="size-2 shrink-0" style={{ background: PALETTE.requests }} />
            All requests
          </div>
          <div className="flex items-center gap-2 text-edge-200">
            <span className="size-2 shrink-0" style={{ background: PALETTE.errors }} />
            Errors (subset)
          </div>
        </div>
        <p className="border-t border-border pt-2.5 text-[11px] leading-relaxed text-edge-400">
          Top <span className="font-mono text-edge-200">{ranked.length}</span> of{' '}
          <span className="font-mono text-edge-200">{rows.length}</span> groups ranked by request
          count. Errors are a subset of requests.
        </p>
      </div>
    </div>
  );
}

function UsageTable({
  rows,
  dimension,
  onFilter,
}: {
  rows: UsageGroup[];
  dimension: UsageGroupKey;
  onFilter: (id: string) => void;
}) {
  const dimLabel =
    dimension === 'clients'
      ? 'Client API key'
      : dimension === 'models'
        ? 'Model'
        : dimension === 'endpoints'
          ? 'Endpoint'
          : 'Provider';

  const hasMedia = rows.some((r) => r.images > 0 || r.unknown_images > 0);

  return (
    <Table className="text-[12px]">
      <TableHeader>
        <TableRow>
          <TableHead>{dimLabel}</TableHead>
          <TableHead className="text-right">Requests</TableHead>
          <TableHead className="text-right">Success %</TableHead>
          <TableHead className="text-right">Latency / TTFT</TableHead>
          <TableHead className="text-right">Tokens (In / Out)</TableHead>
          <TableHead className="text-right">Out/In</TableHead>
          <TableHead className="text-right">Cache Hit %</TableHead>
          <TableHead className="text-right">Known Cost</TableHead>
          <TableHead className="text-right">$/1K Req</TableHead>
          <TableHead className="text-right">$/1M Tok</TableHead>
          {hasMedia && <TableHead className="text-right">Images</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 && (
          <TableRow>
            <TableCell
              colSpan={hasMedia ? 11 : 10}
              className="py-8 text-center text-[12px] text-muted-foreground"
            >
              No usage groups match these filters
            </TableCell>
          </TableRow>
        )}
        {rows.map((row) => {
          const successPct =
            row.requests > 0 ? ((row.requests - row.errors) / row.requests) * 100 : null;
          const pricedReq = Math.max(0, row.requests - row.unknown_cost);
          const totalTok = row.tok_in + row.tok_out;
          const per1k = costPer1kRequests(row.cost, pricedReq);
          const per1m = costPer1MTokens(row.cost, totalTok);
          const cachePct = cacheHitRatio(row.tok_cache, row.tok_in);
          const ratio = outInRatio(row.tok_out, row.tok_in);

          return (
            <TableRow key={row.id || 'unattributed'}>
              <TableCell className="max-w-[170px] sm:max-w-[240px]">
                {row.id ? (
                  <Button
                    type="button"
                    variant="link"
                    onClick={() => onFilter(row.id)}
                    className="h-auto max-w-full items-center justify-start gap-2 p-0 text-left"
                  >
                    {dimension === 'models' && <ModelLogo id={row.id} size="xs" />}
                    {dimension === 'providers' && <ProviderLogo name={row.id} size="xs" />}
                    <span className="flex min-w-0 flex-col items-start gap-0.5">
                      <span className="max-w-full whitespace-normal break-all font-mono text-[12px] text-primary">
                        {row.name || row.id}
                      </span>
                      {row.name && row.name !== row.id && (
                        <span className="max-w-full whitespace-normal break-all font-mono text-[10px] font-normal text-edge-400">
                          {row.id}
                        </span>
                      )}
                    </span>
                  </Button>
                ) : (
                  <span className="text-[12px] text-muted-foreground">
                    {UNATTRIBUTED_LABELS[dimension]}
                  </span>
                )}
              </TableCell>

              <TableCell className="text-right font-mono tabular-nums">
                <span className="text-edge-100">{fmtInt(row.requests)}</span>
                {row.errors > 0 && (
                  <span className="ml-1 text-[10.5px] text-destructive">
                    ({fmtInt(row.errors)} err)
                  </span>
                )}
              </TableCell>

              <TableCell
                className={`text-right font-mono tabular-nums ${
                  successPct === null
                    ? 'text-edge-500'
                    : successPct >= 99
                      ? 'text-emerald-400'
                      : successPct >= 95
                        ? 'text-amber-300'
                        : 'text-destructive'
                }`}
              >
                {successPct !== null ? fmtPct(successPct, 1) : '—'}
              </TableCell>

              <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                {fmtMs(row.avg_latency_ms)}{' '}
                <span className="text-edge-500">/</span> {fmtMs(row.avg_ttft_ms)}
              </TableCell>

              <TableCell className="text-right font-mono tabular-nums">
                {row.unknown_usage > 0 && totalTok === 0 ? (
                  <span className="text-amber-300">Unknown</span>
                ) : (
                  <span className="text-edge-200">
                    {fmtTokens(row.tok_in)} <span className="text-edge-500">/</span>{' '}
                    {fmtTokens(row.tok_out)}
                  </span>
                )}
              </TableCell>

              <TableCell className="text-right font-mono text-edge-400 tabular-nums">
                {ratio !== null ? `${ratio.toFixed(2)}×` : '—'}
              </TableCell>

              <TableCell
                className={`text-right font-mono tabular-nums ${
                  cachePct !== null && cachePct > 0 ? 'text-emerald-400' : 'text-edge-400'
                }`}
              >
                {cachePct !== null ? fmtPct(cachePct, 1) : '—'}
              </TableCell>

              <TableCell className="text-right font-mono text-chart-4 tabular-nums">
                {row.unknown_cost > 0 && !row.cost ? (
                  <span className="text-amber-300">Unknown</span>
                ) : row.cost > 0 ? (
                  fmtMoney(row.cost)
                ) : (
                  <span className="text-edge-500">—</span>
                )}
              </TableCell>

              <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                {per1k !== null ? fmtMoney(per1k) : '—'}
              </TableCell>

              <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                {per1m !== null ? fmtMoney(per1m) : '—'}
              </TableCell>

              {hasMedia && (
                <TableCell className="text-right font-mono text-chart-5 tabular-nums">
                  {fmtInt(row.images)}
                  {row.unknown_images > 0 && (
                    <span className="ml-1 text-[10px] text-amber-300">
                      (+{fmtInt(row.unknown_images)}?)
                    </span>
                  )}
                </TableCell>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
