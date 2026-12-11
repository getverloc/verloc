import { useMemo, useState } from 'react';
import { ArrowUpRight, Search, Server } from 'lucide-react';
import {
  fmtInt,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtTokens,
  HIST_LABELS,
  type KeyStat,
  type MetricSet,
  type RangePreset,
  type TabProps,
} from '../api';
import { ModelLogo, ProviderLogo } from '../components/EntityLogo';
import { KpiCard } from '../components/charts/shared';
import { Badge } from '../components/ui/badge';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../components/ui/empty';
import { Input } from '../components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { rollupSeries, type DimRollup } from '../window';
import { useWindowAnalytics } from '../useWindowAnalytics';

function ProgressBar({ pct, tone }: { pct: number; tone: 'emerald' | 'amber' | 'rose' | 'muted' }) {
  const fill =
    tone === 'emerald'
      ? 'bg-emerald-400'
      : tone === 'amber'
        ? 'bg-amber-400'
        : tone === 'rose'
          ? 'bg-rose-400'
          : 'bg-edge-600';
  return (
    <div className="h-1.5 w-full overflow-hidden bg-edge-800">
      <div
        className={`h-full transition-all ${fill}`}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
      />
    </div>
  );
}

export default function Backends({ state, series, rollup, range }: TabProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const roll = useMemo(() => rollup ?? rollupSeries(series), [rollup, series]);
  const { data: detail, error: detailError } = useWindowAnalytics(range);

  const backends = useMemo(() => {
    if (!state) return [];
    const names = new Set([...Object.keys(state.backends), ...Object.keys(roll.backends)].filter(Boolean));
    return [...names]
      .filter((name) => name.toLowerCase().includes(q.trim().toLowerCase()))
      .map((name) => {
        const w = roll.backends[name] || { requests: 0, tokIn: 0, tokOut: 0, tokCache: 0, cost: 0, err: 0 };
        const b = state.backends[name];
        const keys = state.keys[name] || [];
        const down = keys.filter((k) => !k.healthy).length;
        const errRate = w.requests > 0 ? Math.min(100, (w.err / w.requests) * 100) : null;
        const successRate = w.requests > 0 ? Math.max(0, ((w.requests - w.err) / w.requests) * 100) : null;
        return { name, w, b, keys, down, errRate, successRate };
      })
      .sort((a, b) => b.w.cost - a.w.cost || b.w.requests - a.w.requests);
  }, [state, roll, q]);

  const totalRequests = useMemo(() => backends.reduce((sum, item) => sum + item.w.requests, 0), [backends]);
  const totalSpend = useMemo(() => backends.reduce((sum, item) => sum + item.w.cost, 0), [backends]);
  const totalCooldown = useMemo(() => backends.reduce((sum, item) => sum + item.down, 0), [backends]);
  const totalFailovers = useMemo(
    () => backends.reduce((sum, item) => sum + (item.b?.failover ?? 0), 0),
    [backends],
  );

  if (!state) {
    return (
      <div className="min-w-0 space-y-6">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[112px] w-full" />)}
        </div>
        <Card className="min-w-0">
          <CardHeader className="border-b border-border">
            <CardTitle>Provider health</CardTitle>
            <CardDescription>Loading upstream health and selected-window counters…</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="space-y-3 border border-border bg-edge-950 p-4">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
        <KpiCard
          label="Active Providers"
          value={fmtInt(backends.length)}
          sub="Matched in view"
        />
        <KpiCard
          label="Window Requests"
          value={fmtInt(totalRequests)}
          accent="text-primary"
          sub={range.label}
        />
        <KpiCard
          label="Window Spend"
          value={fmtMoney(totalSpend)}
          accent="text-amber-300"
          sub={`${fmtInt(totalFailovers)} session failovers`}
        />
        <KpiCard
          label="Keys in Cooldown"
          value={fmtInt(totalCooldown)}
          accent={totalCooldown > 0 ? 'text-amber-300' : 'text-emerald-400'}
          sub={totalCooldown > 0 ? 'Temporary failover active' : 'All upstream keys healthy'}
        />
      </div>

      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="border-b border-border py-4">
          <CardTitle className="flex items-center gap-2">
            <Server className="size-4 shrink-0 text-primary" aria-hidden="true" />
            Provider health &amp; latency
          </CardTitle>
          <CardDescription>
            {range.label} traffic and spend. Pool availability is live; latency percentiles and failover counts are process-session scoped.
          </CardDescription>
          <CardAction className="w-full justify-self-stretch @md/card-header:w-auto @md/card-header:self-center @md/card-header:justify-self-end">
            <div className="relative w-full sm:w-56">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-edge-400" aria-hidden="true" />
              <Input
                aria-label="Filter providers"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Filter providers…"
                className="w-full border-border bg-edge-950 pl-9"
              />
            </div>
          </CardAction>
        </CardHeader>

        <CardContent className="min-w-0 p-4 sm:p-5">
          {detailError && (
            <p role="alert" className="mb-4 border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs break-words text-amber-300">
              Durable image and cost coverage unavailable: {detailError}
            </p>
          )}

          {backends.length === 0 ? (
            <Empty className="border-0 py-12">
              <EmptyHeader>
                <EmptyMedia variant="icon"><Server /></EmptyMedia>
                <EmptyTitle>{q ? 'No providers match' : 'No provider traffic yet'}</EmptyTitle>
                <EmptyDescription>
                  {q ? 'Try a different filter term.' : 'Providers appear here once configured backends handle traffic in this window.'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-4 sm:gap-5 md:grid-cols-2 2xl:grid-cols-3">
              {backends.map(({ name, w, b, down, errRate, successRate, keys }) => {
                const successTone =
                  successRate === null
                    ? 'muted'
                    : successRate >= 99
                      ? 'emerald'
                      : successRate >= 95
                        ? 'amber'
                        : 'rose';
                const errTone =
                  errRate === null
                    ? 'text-edge-500'
                    : errRate >= 5
                      ? 'text-rose-400'
                      : errRate > 0
                        ? 'text-amber-300'
                        : 'text-emerald-400';
                const keyHealthPct = keys.length > 0 ? ((keys.length - down) / keys.length) * 100 : 0;
                const providerImages = detail ? (detail.providers.find((p) => p.id === name)?.images ?? 0) : null;
                const failCount = b?.failover ?? 0;

                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setSelected(name)}
                    className="group flex min-w-0 flex-col border border-border bg-edge-950 p-4 text-left transition-colors outline-none hover:border-edge-600 hover:bg-edge-900 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/30"
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ProviderLogo name={name} size="sm" />
                        <span className="truncate font-heading text-[15px] font-medium tracking-[0.01em] text-foreground">
                          {name}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-xs font-medium tabular-nums text-amber-300">
                          {fmtMoney(w.cost)}
                        </span>
                        <ArrowUpRight className="size-4 text-edge-500 transition-colors group-hover:text-primary" aria-hidden="true" />
                      </div>
                    </div>

                    {/* Architectural 4-cell metric grid: REQ / ERR % / P95 / FAIL */}
                    <dl className="mb-3.5 grid grid-cols-2 gap-px border border-border bg-border sm:grid-cols-4">
                      <div className="min-w-0 bg-edge-950 px-2.5 py-2 group-hover:bg-edge-900/90">
                        <dt className="font-mono text-[9.5px] font-medium uppercase tracking-[0.08em] text-edge-500">REQ</dt>
                        <dd className="mt-1 truncate font-mono text-[13px] font-medium tabular-nums text-foreground">
                          {fmtInt(w.requests)}
                        </dd>
                      </div>
                      <div className="min-w-0 bg-edge-950 px-2.5 py-2 group-hover:bg-edge-900/90">
                        <dt className="font-mono text-[9.5px] font-medium uppercase tracking-[0.08em] text-edge-500">ERR %</dt>
                        <dd className={`mt-1 truncate font-mono text-[13px] font-medium tabular-nums ${errTone}`}>
                          {errRate !== null ? fmtPct(errRate, 1) : '—'}
                        </dd>
                      </div>
                      <div className="min-w-0 bg-edge-950 px-2.5 py-2 group-hover:bg-edge-900/90">
                        <dt className="font-mono text-[9.5px] font-medium uppercase tracking-[0.08em] text-edge-500">P95</dt>
                        <dd className="mt-1 truncate font-mono text-[13px] font-medium tabular-nums text-cyber-blue">
                          {fmtMs(b?.lat_p95_ms)}
                        </dd>
                      </div>
                      <div className="min-w-0 bg-edge-950 px-2.5 py-2 group-hover:bg-edge-900/90">
                        <dt className="font-mono text-[9.5px] font-medium uppercase tracking-[0.08em] text-edge-500">FAIL</dt>
                        <dd className={`mt-1 truncate font-mono text-[13px] font-medium tabular-nums ${failCount > 0 ? 'text-amber-300' : 'text-edge-300'}`}>
                          {fmtInt(failCount)}
                        </dd>
                      </div>
                    </dl>

                    {/* Success rate visual progress bar */}
                    <div className="mb-3.5 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px]">
                        <span className="text-edge-400">Success rate · avg {fmtMs(b?.lat_avg_ms)}</span>
                        <span className="font-mono tabular-nums">
                          {successRate === null ? (
                            <span className="text-edge-500">No traffic</span>
                          ) : (
                            <>
                              <span
                                className={
                                  successTone === 'emerald'
                                    ? 'text-emerald-400'
                                    : successTone === 'amber'
                                      ? 'text-amber-300'
                                      : 'text-rose-400'
                                }
                              >
                                {fmtPct(successRate, 1)}
                              </span>
                              {w.err > 0 && (
                                <span className="ml-1.5 text-rose-400/90">({fmtInt(w.err)} err)</span>
                              )}
                            </>
                          )}
                        </span>
                      </div>
                      <ProgressBar pct={successRate ?? 0} tone={successTone} />
                    </div>

                    {/* Token / cache / image counters */}
                    <dl className="grid grid-cols-3 gap-2 border-y border-border py-3 text-xs">
                      <div className="min-w-0">
                        <dt className="text-[10.5px] text-edge-400">Tokens</dt>
                        <dd className="mt-0.5 truncate font-mono tabular-nums text-edge-100">{fmtTokens(w.tokIn + w.tokOut)}</dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[10.5px] text-edge-400">Cached</dt>
                        <dd className="mt-0.5 truncate font-mono tabular-nums text-primary">{fmtTokens(w.tokCache)}</dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[10.5px] text-edge-400">Images</dt>
                        <dd className="mt-0.5 truncate font-mono tabular-nums text-rose-300">
                          {providerImages !== null ? fmtInt(providerImages) : '—'}
                        </dd>
                      </div>
                    </dl>

                    {/* Key pool status */}
                    <div className="mt-3 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="font-mono tabular-nums text-edge-400">
                          {keys.length > 0 ? `${keys.length - down}/${keys.length} keys healthy` : 'No session keys'}
                        </span>
                        <span
                          className={
                            keys.length === 0
                              ? 'text-edge-500'
                              : down > 0
                                ? 'font-mono text-amber-300'
                                : 'text-emerald-400'
                          }
                        >
                          {keys.length === 0 ? 'Idle' : down > 0 ? `${down} cooling` : 'Healthy'}
                        </span>
                      </div>
                      <ProgressBar
                        pct={keyHealthPct}
                        tone={keys.length === 0 ? 'muted' : down === keys.length ? 'rose' : down > 0 ? 'amber' : 'emerald'}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Sheet open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent className="w-full max-w-full overflow-y-auto sm:max-w-2xl">
          <SheetHeader className="px-4! py-4! pr-12! sm:px-6! sm:py-5! sm:pr-12!">
            <span className="console-kicker text-primary">Provider telemetry</span>
            <SheetTitle className="flex items-center gap-2.5 pr-0! font-heading text-lg font-medium tracking-[0.01em]">
              {selected && <ProviderLogo name={selected} size="sm" />}
              <span className="min-w-0 break-all">{selected}</span>
            </SheetTitle>
            <SheetDescription>Current key pool health, session latency distribution, and selected-window model attribution.</SheetDescription>
          </SheetHeader>
          <div className="min-w-0 px-4 py-4 sm:px-6 sm:py-5">
            {selected && (
              <BackendDetail
                name={selected}
                win={roll.backends[selected]}
                b={state.backends[selected]}
                keys={state.keys[selected] || []}
                rangeLabel={range.label}
                range={range}
              />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function BackendDetail({
  name,
  win,
  b,
  keys,
  rangeLabel,
  range,
}: {
  name: string;
  win?: DimRollup;
  b?: MetricSet;
  keys: KeyStat[];
  rangeLabel: string;
  range: RangePreset;
}) {
  const { data, error } = useWindowAnalytics(range, name);
  const modelRows = data?.models || [];
  const hist = b?.lat_hist || [];
  const histTotal = hist.reduce((s, x) => s + x, 0);
  const histMax = histTotal > 0 ? Math.max(...hist) : 0;
  const w = win || { requests: 0, tokIn: 0, tokOut: 0, tokCache: 0, cost: 0, err: 0 };

  return (
    <div className="min-w-0 space-y-6">
      <section className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">{rangeLabel} window totals</h3>
          <Badge variant="outline">{rangeLabel}</Badge>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <Mini label="Requests" value={fmtInt(w.requests)} />
          <Mini label="Known spend" value={fmtMoney(w.cost)} tone="text-amber-300" />
          <Mini label="Tokens (in / out)" value={`${fmtTokens(w.tokIn)} / ${fmtTokens(w.tokOut)}`} />
          <Mini label="Errors" value={fmtInt(w.err)} tone={w.err > 0 ? 'text-rose-400' : undefined} />
        </div>
      </section>

      {b && (
        <section className="min-w-0 space-y-3 border-t border-border pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Session latency &amp; failovers</h3>
            <Badge variant="outline">Since process start</Badge>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <Mini label="Session p95" value={fmtMs(b.lat_p95_ms)} tone="text-cyber-blue" />
            <Mini label="Session p99" value={fmtMs(b.lat_p99_ms)} tone="text-cyber-purple" />
            <Mini label="Session avg" value={fmtMs(b.lat_avg_ms)} />
            <Mini label="Failovers" value={fmtInt(b.failover)} tone={b.failover > 0 ? 'text-amber-300' : undefined} />
          </div>
        </section>
      )}

      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Key pool</h3>
          <span className="font-mono text-xs tabular-nums text-edge-400">{keys.length} credentials</span>
        </div>
        <div className="min-w-0 overflow-x-auto border border-border bg-edge-950">
          <Table className="min-w-[520px]">
            <TableHeader>
              <TableRow>
                <TableHead>Key</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="text-right">Req</TableHead>
                <TableHead className="text-right">Err</TableHead>
                <TableHead className="text-right">Failover</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Cooldown</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-xs text-edge-400">
                    No upstream credentials recorded for this provider this session.
                  </TableCell>
                </TableRow>
              )}
              {keys.map((k) => (
                <TableRow key={k.key}>
                  <TableCell className="font-mono text-xs text-edge-200">{k.key}</TableCell>
                  <TableCell>
                    <Tooltip>
                      <TooltipTrigger>
                        <Badge
                          variant="outline"
                          className={
                            k.healthy
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                          }
                        >
                          {k.healthy ? 'Available' : 'Cooldown'}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent>{k.healthy ? 'Healthy in pool' : `Cooling down · ${k.cooldown_sec}s`}</TooltipContent>
                    </Tooltip>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{fmtInt(k.requests)}</TableCell>
                  <TableCell className={`text-right font-mono tabular-nums ${k.err > 0 ? 'text-rose-400' : 'text-edge-400'}`}>
                    {fmtInt(k.err)}
                  </TableCell>
                  <TableCell className={`text-right font-mono tabular-nums ${k.failover > 0 ? 'text-amber-300' : 'text-edge-400'}`}>
                    {fmtInt(k.failover)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-amber-300">{fmtMoney(k.cost)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-amber-300">
                    {k.healthy ? <span className="text-edge-500">—</span> : `${k.cooldown_sec}s`}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Session latency distribution</h3>
          <span className="font-mono text-xs tabular-nums text-edge-400">{fmtInt(histTotal)} samples</span>
        </div>
        {histTotal > 0 ? (
          <div className="min-w-0 overflow-x-auto border border-border bg-edge-950 p-3 sm:p-3.5">
            <div className="min-w-[330px] sm:min-w-0">
              <div className="flex h-28 items-end gap-1 border-b border-border pb-2 sm:gap-1.5">
                {hist.map((n, i) => (
                  <div
                    key={i}
                    title={`${HIST_LABELS[i]} ms: ${fmtInt(n)}`}
                    className="flex-1 bg-cyber-blue/75 transition-colors hover:bg-cyber-blue"
                    style={{ height: `${histMax > 0 ? Math.max(n > 0 ? 4 : 0, (n / histMax) * 100) : 0}%` }}
                  />
                ))}
              </div>
              <div className="mt-2 flex gap-1 font-mono text-[8.5px] leading-tight tabular-nums text-edge-400 sm:gap-1.5 sm:text-[9px]">
                {HIST_LABELS.map((l, i) => (
                  <div key={i} className="min-w-0 flex-1 text-center whitespace-nowrap">
                    {l}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="border border-border bg-edge-950 p-4 text-xs text-edge-400">
            No latency samples recorded for this process session.
          </p>
        )}
      </section>

      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Models served ({rangeLabel})</h3>
        {error && <p role="alert" className="text-xs break-words text-amber-300">{error}</p>}
        <div className="min-w-0 overflow-x-auto border border-border bg-edge-950">
          <Table className="min-w-[440px]">
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">Known cost</TableHead>
                <TableHead className="text-right">Images</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!modelRows.length && (
                <TableRow>
                  <TableCell colSpan={4} className="py-6 text-center text-xs text-edge-400">
                    {data ? 'No durable model activity in this window.' : 'Loading durable model attribution…'}
                  </TableCell>
                </TableRow>
              )}
              {modelRows.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className="max-w-[220px] font-mono text-xs break-all whitespace-normal text-edge-100">
                    <div className="flex items-center gap-2">
                      <ModelLogo id={m.id} backend={name} size="xs" />
                      <span className="min-w-0 break-all">{m.id}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{fmtInt(m.requests)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-amber-300">
                    {m.unknown_cost && !m.cost ? 'Unknown' : fmtMoney(m.cost)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums text-rose-300">
                    {fmtInt(m.images)}
                    {m.unknown_images > 0 && <span className="text-edge-400"> / {fmtInt(m.unknown_images)}?</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <p className="text-[11px] text-edge-400">
          Attributed to the upstream provider that actually served the request, including failover routes.
        </p>
      </section>
    </div>
  );
}

function Mini({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="min-w-0 border border-border bg-edge-950 p-3">
      <div className="text-[11px] text-edge-400">{label}</div>
      <div className={`mt-1 font-mono text-base font-medium break-words tabular-nums ${tone || 'text-foreground'}`}>
        {value}
      </div>
    </div>
  );
}
