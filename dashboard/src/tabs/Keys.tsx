import { useMemo, useState } from 'react';
import { Activity, ArrowUpRight, KeyRound, Search, X } from 'lucide-react';
import { fmtDateTime, fmtInt, fmtMoney, fmtPct, fmtTokens, type KeyStat, type TabProps } from '../api';
import { ProviderLogo } from '../components/EntityLogo';
import { KpiCard } from '../components/charts/shared';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import { Checkbox } from '../components/ui/checkbox';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../components/ui/empty';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';

function SuccessBar({ pct }: { pct: number }) {
  const fill = pct < 80 ? 'bg-rose-400' : pct < 98 ? 'bg-amber-400' : 'bg-emerald-400';
  return (
    <div className="h-1.5 w-full overflow-hidden bg-edge-800">
      <div className={`h-full ${fill}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </div>
  );
}

function HealthBadge({ credential }: { credential: KeyStat }) {
  return (
    <Tooltip>
      <TooltipTrigger className="text-left">
        <Badge
          variant="outline"
          className={
            credential.healthy
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }
        >
          {credential.healthy ? 'Available' : 'Cooldown'}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        {credential.healthy
          ? 'Available in the upstream key pool'
          : `Cooling down · ${credential.cooldown_sec}s remaining · ${credential.fail_count} recent failures`}
      </TooltipContent>
    </Tooltip>
  );
}

function eventBadgeClass(ev: string): string {
  const lower = ev.toLowerCase();
  if (lower.includes('recover') || lower.includes('healthy')) {
    return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400';
  }
  if (lower.includes('cooldown') || lower.includes('retry') || lower.includes('rate')) {
    return 'border-amber-500/30 bg-amber-500/10 text-amber-300';
  }
  return 'border-rose-500/30 bg-rose-500/10 text-rose-400';
}

export default function Keys({ state, liveKeyEvents }: TabProps) {
  const [q, setQ] = useState('');
  const [onlyDown, setOnlyDown] = useState(false);
  const [selected, setSelected] = useState<{ backend: string; key: string } | null>(null);

  const providerDistribution = useMemo(() => {
    if (!state) return [];
    return Object.entries(state.keys)
      .filter(([, keys]) => keys.length > 0)
      .map(([backend, keys]) => {
        const total = keys.length;
        const cooldown = keys.filter((k) => !k.healthy).length;
        const healthy = total - cooldown;
        return {
          backend,
          total,
          healthy,
          cooldown,
          healthyPct: (healthy / total) * 100,
        };
      })
      .sort((a, b) => b.cooldown - a.cooldown || b.total - a.total || a.backend.localeCompare(b.backend));
  }, [state]);

  const rows = useMemo(() => {
    if (!state) return [];
    const out: { backend: string; k: KeyStat }[] = [];
    for (const [backend, keys] of Object.entries(state.keys)) {
      for (const k of keys) out.push({ backend, k });
    }
    const needle = q.trim().toLowerCase();
    return out
      .filter(({ backend, k }) => {
        if (onlyDown && k.healthy) return false;
        if (!needle) return true;
        return `${backend} ${k.key} ${k.healthy ? 'up available healthy' : 'down cooldown'}`.toLowerCase().includes(needle);
      })
      .sort((a, b) => Number(a.k.healthy) - Number(b.k.healthy) || b.k.cost - a.k.cost);
  }, [state, q, onlyDown]);

  const totalCost = useMemo(() => rows.reduce((sum, row) => sum + row.k.cost, 0), [rows]);
  const downCount = useMemo(() => rows.filter((row) => !row.k.healthy).length, [rows]);
  const selectedKey = selected ? state?.keys[selected.backend]?.find((key) => key.key === selected.key) : undefined;
  const selectedEvents = selected
    ? liveKeyEvents.filter((event) => event.backend === selected.backend && event.key === selected.key)
    : [];

  if (!state) {
    return (
      <div className="min-w-0 space-y-6">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
          {[0, 1, 2, 3].map((index) => <Skeleton key={index} className="h-[112px] w-full" />)}
        </div>
        <Card className="min-w-0">
          <CardHeader className="border-b border-border">
            <CardTitle>Upstream key pool</CardTitle>
            <CardDescription>Loading upstream credential health…</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {[0, 1, 2, 3].map((index) => <Skeleton key={index} className="h-12 w-full" />)}
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-6">
      {/* KPI summary */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
        <KpiCard
          label="Matched Credentials"
          value={fmtInt(rows.length)}
          sub="Upstream pool keys"
        />
        <KpiCard
          label="In Cooldown"
          value={fmtInt(downCount)}
          accent={downCount > 0 ? 'text-amber-300' : 'text-emerald-400'}
          sub={downCount > 0 ? 'Rotating to healthy keys' : 'All matched keys available'}
        />
        <KpiCard
          label="Session Key Spend"
          value={fmtMoney(totalCost)}
          accent="text-amber-300"
          sub="Since process start"
        />
        <KpiCard
          label="Recent Pool Events"
          value={fmtInt(liveKeyEvents.length)}
          accent="text-cyber-blue"
          sub="Live SSE buffer"
        />
      </div>

      {/* Key pool health distribution per provider */}
      {providerDistribution.length > 0 && (
        <Card className="min-w-0 gap-0 py-0">
          <CardHeader className="border-b border-border py-4">
            <CardTitle className="flex items-center gap-2">
              <Activity className="size-4 shrink-0 text-cyber-blue" aria-hidden="true" />
              Pool health distribution by provider
            </CardTitle>
            <CardDescription>
              Healthy vs cooldown upstream key capacity per provider. Select a provider to filter the credential table.
            </CardDescription>
            <CardAction className="@md/card-header:self-center">
              <Badge variant="outline" className="font-mono tabular-nums">
                {fmtInt(providerDistribution.length)} {providerDistribution.length === 1 ? 'provider' : 'providers'}
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="grid min-w-0 grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-5 lg:grid-cols-3">
            {providerDistribution.map((item) => {
              const active = q.trim().toLowerCase() === item.backend.toLowerCase();
              return (
                <button
                  key={item.backend}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setQ(active ? '' : item.backend)}
                  className={`min-w-0 space-y-3 border p-4 text-left transition-colors ${
                    active
                      ? 'border-edge-600 bg-edge-800'
                      : 'border-border bg-edge-950 hover:border-edge-600 hover:bg-edge-900'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderLogo name={item.backend} size="sm" />
                      <span className="truncate font-heading text-[14px] font-medium tracking-[0.01em] text-foreground">
                        {item.backend}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                        item.cooldown === 0
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                          : item.healthy === 0
                            ? 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                            : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {fmtPct(item.healthyPct, 0)} ready
                    </span>
                  </div>

                  <div className="flex h-2 w-full overflow-hidden bg-edge-800">
                    {item.healthy > 0 && (
                      <div
                        className="h-full bg-emerald-400 transition-all"
                        style={{ width: `${item.healthyPct}%` }}
                        title={`${item.healthy} healthy`}
                      />
                    )}
                    {item.cooldown > 0 && (
                      <div
                        className="h-full bg-amber-400 transition-all"
                        style={{ width: `${100 - item.healthyPct}%` }}
                        title={`${item.cooldown} in cooldown`}
                      />
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                    <span className="text-edge-400">
                      <span className="text-emerald-400">{item.healthy}</span>
                      <span className="text-edge-600"> / </span>
                      <span className="text-edge-200">{item.total}</span> healthy
                    </span>
                    <span className={item.cooldown > 0 ? 'text-amber-300' : 'text-edge-500'}>
                      {item.cooldown > 0 ? `${item.cooldown} cooling` : '0 cooling'}
                    </span>
                  </div>
                </button>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Credential pool table */}
      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="border-b border-border py-4">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="size-4 shrink-0 text-primary" aria-hidden="true" />
            Upstream credential pool
          </CardTitle>
          <CardDescription>
            Process-session counters per masked upstream API key. Select a row to inspect detailed counters and events.
          </CardDescription>
          <CardAction className="w-full justify-self-stretch @md/card-header:w-auto @md/card-header:self-center @md/card-header:justify-self-end">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
              <Label className="flex cursor-pointer items-center gap-2 text-xs font-normal text-edge-300">
                <Checkbox checked={onlyDown} onCheckedChange={(value) => setOnlyDown(value === true)} />
                Cooldown only
              </Label>
              <div className="relative w-full sm:w-52">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-edge-400" aria-hidden="true" />
                <Input
                  aria-label="Filter upstream credentials"
                  value={q}
                  onChange={(event) => setQ(event.target.value)}
                  placeholder="Provider or key…"
                  className="w-full border-border bg-edge-950 pr-8 pl-9"
                />
                {q && (
                  <button
                    type="button"
                    aria-label="Clear filter"
                    onClick={() => setQ('')}
                    className="absolute top-1/2 right-2.5 -translate-y-1/2 text-edge-400 hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </CardAction>
        </CardHeader>

        <CardContent className="min-w-0 overflow-x-auto px-0">
          <Table className="min-w-[1080px]">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">Provider / masked key</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">OK</TableHead>
                <TableHead className="text-right">Errors</TableHead>
                <TableHead className="text-right">Failover</TableHead>
                <TableHead>Success rate</TableHead>
                <TableHead className="text-right">In / Out</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="pr-5 text-right">Cooldown</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={10}>
                    <Empty className="border-0 py-12">
                      <EmptyHeader>
                        <EmptyMedia variant="icon"><KeyRound /></EmptyMedia>
                        <EmptyTitle>No credentials match</EmptyTitle>
                        <EmptyDescription>Adjust the filter or clear “Cooldown only” to view all upstream keys.</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  </TableCell>
                </TableRow>
              )}
              {rows.map(({ backend, k }) => {
                const success = k.requests > 0 ? (k.ok / k.requests) * 100 : null;
                return (
                  <TableRow
                    key={`${backend}:${k.key}`}
                    className="cursor-pointer hover:bg-edge-900/75"
                    onClick={() => setSelected({ backend, key: k.key })}
                  >
                    <TableCell className="py-3 pl-5">
                      <Button
                        variant="ghost"
                        className="h-auto max-w-64 justify-start gap-2.5 px-0 text-left hover:bg-transparent"
                        onClick={(e) => { e.stopPropagation(); setSelected({ backend, key: k.key }); }}
                      >
                        <ProviderLogo name={backend} size="sm" />
                        <span className="min-w-0">
                          <span className="block text-[11px] font-medium text-cyber-blue">{backend}</span>
                          <code className="mt-0.5 block truncate font-mono text-xs text-foreground">{k.key}</code>
                        </span>
                        <ArrowUpRight className="size-3.5 shrink-0 text-edge-500" aria-hidden="true" />
                      </Button>
                    </TableCell>
                    <TableCell><HealthBadge credential={k} /></TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{fmtInt(k.requests)}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums text-emerald-400">{fmtInt(k.ok)}</TableCell>
                    <TableCell className={`text-right font-mono tabular-nums ${k.err > 0 ? 'text-rose-400' : 'text-edge-500'}`}>
                      {fmtInt(k.err)}
                    </TableCell>
                    <TableCell className={`text-right font-mono tabular-nums ${k.failover > 0 ? 'text-amber-300' : 'text-edge-500'}`}>
                      {fmtInt(k.failover)}
                    </TableCell>
                    <TableCell className="min-w-32">
                      {success === null ? (
                        <span className="text-[11px] text-edge-500">Idle</span>
                      ) : (
                        <div className="space-y-1">
                          <span className="font-mono text-[11px] tabular-nums text-edge-200">{fmtPct(success, 0)}</span>
                          <SuccessBar pct={success} />
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-edge-300">
                      {fmtTokens(k.tok_in)} <span className="text-edge-600">/</span> {fmtTokens(k.tok_out)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums text-amber-300">{fmtMoney(k.cost)}</TableCell>
                    <TableCell className="pr-5 text-right font-mono tabular-nums text-amber-300">
                      {k.healthy ? <span className="text-edge-500">—</span> : `${k.cooldown_sec}s`}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>

        <CardFooter className="px-4 py-3 text-[11px] text-edge-400 sm:px-5">
          Cooldown is temporary and clears automatically once the backoff window elapses. Upstream keys are separate from application API keys.
        </CardFooter>
      </Card>

      {/* Recent key event timeline */}
      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="border-b border-border py-4">
          <CardTitle>Recent key pool events</CardTitle>
          <CardDescription>Live cooldown, recovery, and upstream error transitions this session (up to 60 recent events).</CardDescription>
          <CardAction className="@md/card-header:self-center">
            <Badge variant="outline" className="font-mono tabular-nums">{liveKeyEvents.length} events</Badge>
          </CardAction>
        </CardHeader>
        <CardContent className="min-w-0 px-0">
          <div className="max-h-96 overflow-y-auto">
            {liveKeyEvents.length === 0 ? (
              <Empty className="border-0 py-12">
                <EmptyHeader>
                  <EmptyTitle>No key pool events yet</EmptyTitle>
                  <EmptyDescription>Cooldown triggers, recoveries, and upstream credential errors stream here in real time.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y divide-border">
                {liveKeyEvents.slice(0, 60).map((event, index) => (
                  <div
                    key={`${event.ts}-${event.backend}-${event.key}-${index}`}
                    className="grid min-w-0 gap-2.5 px-4 py-3.5 text-xs transition-colors hover:bg-edge-900/60 sm:px-5 md:grid-cols-[170px_132px_minmax(0,1fr)] md:items-start md:gap-3"
                  >
                    <time className="min-w-0 font-mono text-[11px] tabular-nums text-edge-400">
                      {fmtDateTime(event.ts)}
                    </time>
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className={eventBadgeClass(event.event)}>
                        {event.event}
                      </Badge>
                      {event.status > 0 && (
                        <span className="border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-edge-300">
                          {event.status}
                        </span>
                      )}
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <ProviderLogo name={event.backend} size="xs" />
                        <span className="font-medium break-all text-cyber-blue">{event.backend}</span>
                        <code className="max-w-full border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[11px] break-all text-edge-300">
                          {event.key}
                        </code>
                      </div>
                      {event.msg && (
                        <p className="text-[11.5px] leading-relaxed break-words text-edge-400">{event.msg}</p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Credential detail sheet */}
      <Sheet open={selected !== null} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent className="w-full max-w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader className="px-4! py-4! pr-12! sm:px-6! sm:py-5! sm:pr-12!">
            <span className="console-kicker inline-flex flex-wrap items-center gap-2 text-primary">
              {selected?.backend && <ProviderLogo name={selected.backend} size="xs" />}
              <span className="break-all">Upstream credential · {selected?.backend}</span>
            </span>
            <SheetTitle className="pr-0! font-mono text-sm break-all">{selected?.key}</SheetTitle>
            <SheetDescription>Current pool status and process-session counters. Raw secret material is never exposed.</SheetDescription>
          </SheetHeader>
          <div className="min-w-0 space-y-6 px-4 py-4 sm:px-6 sm:py-5">
            {selectedKey ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                  <HealthBadge credential={selectedKey} />
                  <span className="font-mono text-xs tabular-nums text-edge-400">
                    {fmtInt(selectedKey.fail_count)} recent failures
                  </span>
                </div>

                <dl className="grid grid-cols-2 gap-2.5">
                  {[
                    ['Requests', fmtInt(selectedKey.requests), 'text-foreground'],
                    ['Successful', fmtInt(selectedKey.ok), 'text-emerald-400'],
                    ['Errors', fmtInt(selectedKey.err), selectedKey.err > 0 ? 'text-rose-400' : 'text-edge-300'],
                    ['Failovers', fmtInt(selectedKey.failover), selectedKey.failover > 0 ? 'text-amber-300' : 'text-edge-300'],
                    ['Input tokens', fmtTokens(selectedKey.tok_in), 'text-foreground'],
                    ['Output tokens', fmtTokens(selectedKey.tok_out), 'text-foreground'],
                    ['Cached tokens', fmtTokens(selectedKey.tok_cache), 'text-primary'],
                    ['Session cost', fmtMoney(selectedKey.cost), 'text-amber-300'],
                    ['Cooldown', selectedKey.healthy ? 'None' : `${selectedKey.cooldown_sec}s`, selectedKey.healthy ? 'text-edge-400' : 'text-amber-300'],
                    ['Success rate', selectedKey.requests > 0 ? fmtPct((selectedKey.ok / selectedKey.requests) * 100) : 'Idle', 'text-foreground'],
                  ].map(([label, value, tone]) => (
                    <div key={label} className="min-w-0 border border-border bg-edge-950 p-3">
                      <dt className="text-[11px] text-edge-400">{label}</dt>
                      <dd className={`mt-1 truncate font-mono text-base font-medium tabular-nums ${tone}`}>{value}</dd>
                    </div>
                  ))}
                </dl>

                <section className="min-w-0 space-y-3 border-t border-border pt-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Recent events</h3>
                    <span className="font-mono text-xs tabular-nums text-edge-400">{selectedEvents.length}</span>
                  </div>
                  {selectedEvents.length === 0 ? (
                    <p className="border border-border bg-edge-950 p-4 text-xs text-edge-400">
                      No recent pool events recorded for this credential.
                    </p>
                  ) : (
                    <div className="divide-y divide-border overflow-hidden border border-border bg-edge-950">
                      {selectedEvents.slice(0, 30).map((event, index) => (
                        <div key={index} className="min-w-0 space-y-1.5 p-3.5 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="outline" className={eventBadgeClass(event.event)}>
                                {event.event}
                              </Badge>
                              {event.status > 0 && (
                                <span className="font-mono text-[11px] text-edge-400">HTTP {event.status}</span>
                              )}
                            </div>
                            <time className="font-mono text-[11px] tabular-nums text-edge-400">
                              {fmtDateTime(event.ts)}
                            </time>
                          </div>
                          {event.msg && <p className="leading-relaxed break-words text-edge-300">{event.msg}</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            ) : (
              <Empty className="border-0 py-10">
                <EmptyHeader>
                  <EmptyTitle>Credential no longer in pool</EmptyTitle>
                  <EmptyDescription>The latest gateway snapshot no longer includes this upstream credential.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
