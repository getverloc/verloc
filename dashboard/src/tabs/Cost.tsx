import { useMemo, useState } from 'react';
import { Download, Info } from 'lucide-react';
import { fmtInt, fmtMoney, fmtPct, fmtTokens, type TabProps } from '../api';
import { fmtSpan, rollupSeries } from '../window';
import { useWindowAnalytics } from '../useWindowAnalytics';
import { ProviderLogo } from '../components/EntityLogo';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { ModelCostBar, type CostBarMetric } from '../components/charts/ModelCostBar';
import { InlineError, KpiCard, PanelCard, SegmentedControl } from '../components/charts/shared';
import {
  cacheHitRatio,
  costPer1kRequests,
  costPer1MTokens,
  exportCsv,
  outInRatio,
} from '../components/charts/config';

const BAR_METRIC_OPTIONS: readonly { value: CostBarMetric; label: string }[] = [
  { value: 'cost', label: 'Known Spend' },
  { value: 'requests', label: 'Requests' },
];

export default function Cost({ state, series, rollup, range }: TabProps) {
  const [metric, setMetric] = useState<CostBarMetric>('cost');
  const roll = useMemo(() => rollup ?? rollupSeries(series), [rollup, series]);
  const booting = !state;
  const { data: detail, error, retry } = useWindowAnalytics(range);

  const modelRows = useMemo(
    () =>
      Object.entries(roll.models)
        .filter(([name]) => Boolean(name) && name !== '(unknown)')
        .map(([name, m]) => ({
          name,
          cost: m.cost,
          requests: m.requests,
          tokens: m.tokIn + m.tokOut,
        })),
    [roll],
  );

  const providerRows = useMemo(
    () =>
      Object.entries(roll.backends)
        .filter(([name]) => Boolean(name))
        .map(([name, m]) => {
          const totalTok = m.tokIn + m.tokOut;
          return {
            name,
            cost: m.cost,
            req: m.requests,
            tokIn: m.tokIn,
            tokOut: m.tokOut,
            tokCache: m.tokCache,
            err: m.err,
            per1k: costPer1kRequests(m.cost, m.requests),
            per1m: costPer1MTokens(m.cost, totalTok),
            cachePct: cacheHitRatio(m.tokCache, m.tokIn),
            ratioOutIn: outInRatio(m.tokOut, m.tokIn),
            errPct: m.requests > 0 ? (m.err / m.requests) * 100 : null,
          };
        })
        .sort((a, b) => b.cost - a.cost || b.req - a.req),
    [roll],
  );

  const sessionCost = useMemo(() => {
    if (!state) return 0;
    return Object.values(state.models).reduce((s, m) => s + (m.cost || 0), 0);
  }, [state]);

  const totalTokens = roll.tokIn + roll.tokOut;
  const durableReq = detail?.summary.requests ?? 0;
  const unpricedCost = detail?.summary.unknown_cost ?? 0;
  const pricedReq = Math.max(0, durableReq - unpricedCost);
  const pricedCoveragePct = durableReq > 0 ? (pricedReq / durableReq) * 100 : null;
  const windowPer1k = detail
    ? costPer1kRequests(detail.summary.cost, pricedReq)
    : costPer1kRequests(roll.cost, roll.requests);
  const windowPer1m = costPer1MTokens(roll.cost, totalTokens);
  const windowCachePct = cacheHitRatio(roll.tokCache, roll.tokIn);
  const windowOutIn = outInRatio(roll.tokOut, roll.tokIn);
  const windowErrPct = roll.requests > 0 ? (roll.err / roll.requests) * 100 : null;

  const handleExportProvidersCsv = () => {
    exportCsv(
      'verloc-provider-cost.csv',
      [
        'provider',
        'known_cost_usd',
        'cost_share_pct',
        'requests',
        'errors',
        'error_rate_pct',
        'cost_per_1k_req_usd',
        'cost_per_1m_tok_usd',
        'tokens_in',
        'tokens_out',
        'tokens_cached',
        'out_in_ratio',
        'cache_hit_pct',
      ],
      providerRows.map((r) => {
        // Strict Verloc invariant: unknown/unpriced cost is left blank "", never written as 0.
        const knownCost = r.cost > 0 ? r.cost.toFixed(6) : '';
        const share = roll.cost > 0 && r.cost > 0 ? ((r.cost / roll.cost) * 100).toFixed(2) : '';
        return [
          r.name,
          knownCost,
          share,
          r.req,
          r.err,
          r.errPct !== null ? r.errPct.toFixed(2) : '',
          r.per1k !== null ? r.per1k.toFixed(6) : '',
          r.per1m !== null ? r.per1m.toFixed(6) : '',
          r.tokIn,
          r.tokOut,
          r.tokCache,
          r.ratioOutIn !== null ? r.ratioOutIn.toFixed(3) : '',
          r.cachePct !== null ? r.cachePct.toFixed(2) : '',
        ];
      }),
    );
  };

  return (
    <div className="min-w-0 space-y-5 sm:space-y-6">
      {error && <InlineError message={error} onRetry={retry} />}

      <p className="min-w-0 border border-border border-l-2 border-l-chart-4/70 bg-edge-950 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-edge-400 sm:px-4">
        Snapshots retain reported tokens and known spend across all endpoints for {range.label}. Image quantities and unpriced request counts come from durable request history, never reconstructed snapshots.
      </p>

      <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:gap-6 xl:grid-cols-4">
        {booting ? (
          Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-[112px] min-w-0" />)
        ) : (
          <>
            <KpiCard
              label="Window known spend"
              value={fmtMoney(roll.cost)}
              accent="text-chart-4"
              badge={
                pricedCoveragePct !== null ? (
                  <span
                    className={`border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                      unpricedCost > 0
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400'
                    }`}
                  >
                    {fmtPct(pricedCoveragePct, 0)} priced
                  </span>
                ) : undefined
              }
              sub={
                <span className="font-mono text-edge-400 tabular-nums">
                  {range.label} · {fmtSpan(roll.from, roll.to)}
                </span>
              }
            />

            <KpiCard
              label="Unit economics"
              value={windowPer1m !== null ? `${fmtMoney(windowPer1m)}` : '—'}
              badge={
                <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-400">
                  $/1M tok
                </span>
              }
              sub={
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                  <span className="text-edge-300">
                    {windowPer1k !== null ? `${fmtMoney(windowPer1k)} / 1K req` : '— / 1K req'}
                  </span>
                  <span className={windowCachePct ? 'text-emerald-400' : 'text-edge-500'}>
                    {windowCachePct !== null ? `${fmtPct(windowCachePct, 1)} cache` : '— cache'}
                  </span>
                </div>
              }
            />

            <KpiCard
              label="Unpriced & media"
              value={detail ? fmtInt(unpricedCost) : '—'}
              accent={unpricedCost > 0 ? 'text-amber-300' : 'text-foreground'}
              badge={
                <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-400">
                  unpriced req
                </span>
              }
              sub={
                detail ? (
                  <span className="font-mono text-edge-400 tabular-nums">
                    {fmtInt(detail.summary.images)} img
                    {detail.summary.unknown_images > 0
                      ? ` · ${fmtInt(detail.summary.unknown_images)} uncounted`
                      : ' · excluded from $0'}
                  </span>
                ) : (
                  'Loading durable quantities…'
                )
              }
            />

            <KpiCard
              label="Lifetime spend"
              value={fmtMoney(state?.lifetime?.cost ?? 0)}
              sub={
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                  <span className="text-edge-300">Session {fmtMoney(sessionCost)}</span>
                  <span className="text-edge-500">SQLite</span>
                </div>
              }
            />
          </>
        )}
      </div>

      <div className="grid min-w-0 grid-cols-1 items-start gap-4 sm:gap-5 lg:gap-6 2xl:grid-cols-2">
        <PanelCard
          title="Known spend by model"
          description="Priced usage only — requests with unknown cost are excluded, never counted as $0"
          className="h-full"
          action={
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="cursor-help">
                      <Badge variant="outline" className="gap-1 border-chart-4/35 text-chart-4">
                        <Info className="size-3" aria-hidden="true" />
                        Known only
                      </Badge>
                    </span>
                  }
                />
                <TooltipContent>
                  Known spend comes from image counts, reported tokens, or opted-in provider USD cost. Unknown cost is never treated as free usage.
                </TooltipContent>
              </Tooltip>
              <SegmentedControl
                value={metric}
                options={BAR_METRIC_OPTIONS}
                onChange={setMetric}
                ariaLabel="Model cost bar metric"
              />
            </div>
          }
        >
          <ModelCostBar rows={modelRows} metric={metric} loading={booting} />
        </PanelCard>

        <PanelCard
          title="Provider cost & unit efficiency"
          description={`${providerRows.length} providers · ${range.label} · rows sum to the window totals below`}
          contentClassName="p-0"
          action={
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={providerRows.length === 0}
              onClick={handleExportProvidersCsv}
            >
              <Download aria-hidden="true" />
              Export CSV
            </Button>
          }
        >
          {booting ? (
            <div className="p-4 sm:p-5">
              <Skeleton className="h-[260px] w-full" />
            </div>
          ) : (
            <div className="min-w-0">
              <Table className="text-[12px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead className="text-right">Known Cost</TableHead>
                    <TableHead className="text-right">Share</TableHead>
                    <TableHead className="text-right">Requests</TableHead>
                    <TableHead className="text-right">$/1K Req</TableHead>
                    <TableHead className="text-right">In / Out</TableHead>
                    <TableHead className="text-right">Out/In</TableHead>
                    <TableHead className="text-right">Cache %</TableHead>
                    <TableHead className="text-right">Error %</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {providerRows.length === 0 && (
                    <TableRow>
                      <TableCell
                        colSpan={9}
                        className="py-8 text-center text-[12px] text-muted-foreground"
                      >
                        No traffic in the {range.label} window
                      </TableCell>
                    </TableRow>
                  )}
                  {providerRows.map((r) => {
                    const share = roll.cost > 0 ? (r.cost / roll.cost) * 100 : null;
                    return (
                      <TableRow key={r.name}>
                        <TableCell className="max-w-[150px] sm:max-w-[190px]" title={r.name}>
                          <div className="flex min-w-0 items-center gap-2">
                            <ProviderLogo name={r.name} size="xs" />
                            <span className="truncate font-mono text-[12px] font-medium text-edge-100">
                              {r.name}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-chart-4 tabular-nums">
                          {r.cost > 0 ? fmtMoney(r.cost) : '—'}
                        </TableCell>
                        <TableCell className="text-right font-mono text-edge-300 tabular-nums">
                          {share !== null ? fmtPct(share, 1) : '—'}
                        </TableCell>
                        <TableCell className="text-right font-mono text-edge-100 tabular-nums">
                          {fmtInt(r.req)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                          {r.per1k !== null ? fmtMoney(r.per1k) : '—'}
                        </TableCell>
                        <TableCell className="text-right font-mono text-edge-300 tabular-nums">
                          {fmtTokens(r.tokIn)} / {fmtTokens(r.tokOut)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-edge-400 tabular-nums">
                          {r.ratioOutIn !== null ? `${r.ratioOutIn.toFixed(2)}×` : '—'}
                        </TableCell>
                        <TableCell
                          className={`text-right font-mono tabular-nums ${
                            r.cachePct !== null && r.cachePct > 0
                              ? 'text-emerald-400'
                              : 'text-edge-400'
                          }`}
                        >
                          {r.cachePct !== null ? fmtPct(r.cachePct, 1) : '—'}
                        </TableCell>
                        <TableCell
                          className={`text-right font-mono tabular-nums ${
                            r.errPct === null
                              ? 'text-edge-500'
                              : r.errPct > 5
                                ? 'text-destructive'
                                : r.errPct > 0
                                  ? 'text-amber-300'
                                  : 'text-emerald-400'
                          }`}
                        >
                          {r.errPct !== null ? fmtPct(r.errPct, 1) : '—'}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {providerRows.length > 0 && (
                    <TableRow className="border-t border-edge-600 bg-edge-950 font-medium">
                      <TableCell className="text-[11px] font-medium tracking-[0.05em] uppercase text-edge-300">
                        Window total
                      </TableCell>
                      <TableCell className="text-right font-mono text-chart-4 tabular-nums">
                        {fmtMoney(roll.cost)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-300 tabular-nums">
                        {roll.cost > 0 ? '100.0%' : '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono text-foreground tabular-nums">
                        {fmtInt(roll.requests)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                        {windowPer1k !== null ? fmtMoney(windowPer1k) : '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-200 tabular-nums">
                        {fmtTokens(roll.tokIn)} / {fmtTokens(roll.tokOut)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-edge-300 tabular-nums">
                        {windowOutIn !== null ? `${windowOutIn.toFixed(2)}×` : '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono text-emerald-400 tabular-nums">
                        {windowCachePct !== null ? fmtPct(windowCachePct, 1) : '—'}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono tabular-nums ${
                          windowErrPct !== null && windowErrPct > 0
                            ? 'text-destructive'
                            : 'text-emerald-400'
                        }`}
                      >
                        {windowErrPct !== null ? fmtPct(windowErrPct, 1) : '—'}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </PanelCard>
      </div>
    </div>
  );
}
