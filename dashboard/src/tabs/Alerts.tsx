import { useMemo, useState } from 'react';
import { ArrowUpRight, Bell, Radio, Search, ShieldCheck, X } from 'lucide-react';
import { fmtDateTime, fmtInt, SEVERITY_COLOR, type TabProps } from '../api';
import { rangeSince, rangeUntil } from '../window';
import { KpiCard } from '../components/charts/shared';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../components/ui/empty';
import { Input } from '../components/ui/input';
import { Skeleton } from '../components/ui/skeleton';

const METRIC_HELP: Record<string, string> = {
  error_rate: 'Share of requests that failed (%) over the evaluation window',
  failover_rate: 'Share of requests that required an upstream retry (%)',
  cost_per_hour: 'Estimated spend rate ($/h) — notification only',
  rps: 'Requests per second',
  tokens_per_hour: 'Token throughput (tok/h)',
  latency_p95: 'p95 request latency over the window (ms)',
  ttft_avg: 'Average time-to-first-token (ms)',
  ttft_p95: 'p95 time-to-first-token of recorded streams (ms)',
  keys_in_cooldown: 'Count of upstream keys currently in cooldown',
  telemetry_errors: 'Cumulative telemetry write errors and dropped records this process',
  telemetry_queued: 'Telemetry records queued for persistence',
};

type SeverityFilter = 'all' | 'critical' | 'warning' | 'info';

export default function Alerts({ state, liveAlerts, range }: TabProps) {
  const [sevFilter, setSevFilter] = useState<SeverityFilter>('all');
  const [eventQuery, setEventQuery] = useState('');
  const rules = state?.alert_rules || [];

  const events = useMemo(() => {
    const since = rangeSince(range);
    const until = rangeUntil(range);
    return [...liveAlerts]
      .filter((a) => a.ts >= since && (until === null || a.ts <= until))
      .sort((a, b) => b.ts - a.ts);
  }, [liveAlerts, range]);

  const filteredEvents = useMemo(() => {
    const needle = eventQuery.trim().toLowerCase();
    return events.filter((e) => {
      if (sevFilter !== 'all' && e.severity !== sevFilter) return false;
      if (!needle) return true;
      const hay = `${e.rule_id} ${e.name || ''} ${e.message} ${e.scope || 'global'} ${e.metric} ${e.severity}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [events, sevFilter, eventQuery]);

  const lastByRule = useMemo(() => {
    const latest: Record<string, { ts: number; value: number }> = {};
    for (const event of events) {
      if (!latest[event.rule_id] || event.ts > latest[event.rule_id].ts) {
        latest[event.rule_id] = { ts: event.ts, value: event.value };
      }
    }
    return latest;
  }, [events]);

  const criticalCount = useMemo(() => events.filter((e) => e.severity === 'critical').length, [events]);
  const warningCount = useMemo(() => events.filter((e) => e.severity === 'warning').length, [events]);
  const infoCount = useMemo(() => events.filter((e) => e.severity === 'info').length, [events]);
  const hasActiveFilter = sevFilter !== 'all' || eventQuery.trim().length > 0;

  return (
    <div className="min-w-0 space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
        <KpiCard
          label="Active Alert Rules"
          value={state === null ? '—' : fmtInt(rules.length)}
          accent="text-primary"
          sub="Persisted gateway monitors"
        />
        <KpiCard
          label="Triggers in Window"
          value={fmtInt(events.length)}
          sub={range.label}
        />
        <KpiCard
          label="Critical Triggers"
          value={fmtInt(criticalCount)}
          accent={criticalCount > 0 ? 'text-rose-400' : 'text-edge-300'}
          sub="In selected window"
        />
        <KpiCard
          label="Warning Triggers"
          value={fmtInt(warningCount)}
          accent={warningCount > 0 ? 'text-amber-300' : 'text-edge-300'}
          sub="In selected window"
        />
      </div>

      <div className="grid grid-cols-1 items-start gap-5 lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        {/* Active Alert Rules */}
        <Card className="min-w-0 gap-0 py-0">
          <CardHeader className="border-b border-border py-4">
            <CardTitle className="flex items-center gap-2">
              <Bell className="size-4 shrink-0 text-primary" aria-hidden="true" />
              Active alert rules
            </CardTitle>
            <CardDescription>Configured metric thresholds and evaluation windows.</CardDescription>
            <CardAction className="@md/card-header:self-center">
              <Button variant="outline" size="sm" nativeButton={false} render={<a href="?tab=settings#alert-rules" />}>
                Configure
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Button>
            </CardAction>
          </CardHeader>

          <CardContent className="min-w-0 px-0">
            {state === null ? (
              <div className="space-y-3 p-4 sm:p-5">
                <Skeleton className="h-28 w-full" />
                <Skeleton className="h-28 w-full" />
                <Skeleton className="h-28 w-full" />
              </div>
            ) : rules.length === 0 ? (
              <Empty className="border-0 py-14">
                <EmptyHeader>
                  <EmptyMedia variant="icon"><Bell /></EmptyMedia>
                  <EmptyTitle>No alert rules configured</EmptyTitle>
                  <EmptyDescription>
                    Add threshold rules in Settings to monitor error rates, latency spikes, key cooldowns, and hourly spend.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y divide-border">
                {rules.map((rule) => {
                  const last = lastByRule[rule.id];
                  const sev = rule.severity || 'warning';
                  return (
                    <article key={rule.id} className="min-w-0 space-y-3.5 p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-2.5">
                        <div className="min-w-0 flex-1">
                          <p className="font-mono text-xs font-medium break-all text-foreground">{rule.id}</p>
                          <p className="mt-1 text-xs leading-relaxed text-edge-400">
                            {METRIC_HELP[rule.metric] || rule.metric}
                          </p>
                        </div>
                        <Badge variant="outline" className={`shrink-0 ${SEVERITY_COLOR[sev] || SEVERITY_COLOR.warning}`}>
                          {sev}
                        </Badge>
                      </div>

                      <dl className="grid grid-cols-2 gap-px border border-border bg-border text-xs sm:grid-cols-3">
                        <div className="min-w-0 bg-edge-950 p-2.5 sm:p-3">
                          <dt className="text-[10.5px] text-edge-400">Threshold</dt>
                          <dd className="mt-1 font-mono tabular-nums text-cyber-blue">≥ {rule.threshold}</dd>
                        </div>
                        <div className="min-w-0 bg-edge-950 p-2.5 sm:p-3">
                          <dt className="text-[10.5px] text-edge-400">Window</dt>
                          <dd className="mt-1 font-mono tabular-nums text-edge-100">
                            {rule.window_sec ? `${rule.window_sec}s` : 'Latest tick'}
                          </dd>
                        </div>
                        <div className="col-span-2 min-w-0 bg-edge-950 p-2.5 sm:col-span-1 sm:p-3">
                          <dt className="text-[10.5px] text-edge-400">Cooldown</dt>
                          <dd className="mt-1 font-mono tabular-nums text-edge-100">
                            {rule.cooldown_sec > 0 ? `${rule.cooldown_sec}s` : 'Default'}
                          </dd>
                        </div>
                      </dl>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="font-mono text-[10.5px]">
                            {rule.metric}
                          </Badge>
                          <Badge variant="secondary" className="max-w-full font-mono text-[10.5px] break-all whitespace-normal">
                            {rule.scope || 'global'}
                          </Badge>
                        </div>
                        {last ? (
                          <span className="font-mono tabular-nums text-amber-300">
                            Fired {fmtDateTime(last.ts)} · {(last.value ?? 0).toFixed(2)}
                          </span>
                        ) : (
                          <span className="text-emerald-400/90">Quiet in {range.label}</span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Recent Alert Events */}
        <Card className="min-w-0 gap-0 py-0">
          <CardHeader className="border-b border-border py-4">
            <CardTitle className="flex items-center gap-2">
              <Radio className="size-4 shrink-0 text-cyber-blue" aria-hidden="true" />
              Recent alert events
            </CardTitle>
            <CardDescription>Retained history merged with live SSE alert triggers · {range.label}</CardDescription>
            <CardAction className="@md/card-header:self-center">
              <Badge variant="outline" className="font-mono tabular-nums">
                {fmtInt(filteredEvents.length)} / {fmtInt(events.length)}
              </Badge>
            </CardAction>
          </CardHeader>

          {/* Search + Severity Filter Toolbar */}
          <div className="flex flex-col gap-3 border-b border-border bg-edge-950/70 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5">
            <div className="flex flex-wrap border border-border bg-edge-950 p-0.5 sm:inline-flex" role="group" aria-label="Filter by severity">
              {([
                ['all', `All (${events.length})`],
                ['critical', `Crit (${criticalCount})`],
                ['warning', `Warn (${warningCount})`],
                ['info', `Info (${infoCount})`],
              ] as [SeverityFilter, string][]).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={sevFilter === key}
                  onClick={() => setSevFilter(key)}
                  className={`px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                    sevFilter === key
                      ? 'bg-edge-800 text-foreground'
                      : 'text-edge-400 hover:bg-edge-900 hover:text-edge-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-56">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-edge-400" aria-hidden="true" />
              <Input
                aria-label="Filter alert events"
                value={eventQuery}
                onChange={(e) => setEventQuery(e.target.value)}
                placeholder="Rule, message, backend…"
                className="w-full border-border bg-edge-900 pr-8 pl-9 text-xs"
              />
              {eventQuery && (
                <button
                  type="button"
                  aria-label="Clear alert search"
                  onClick={() => setEventQuery('')}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-edge-400 hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <CardContent className="min-w-0 px-0">
            <div className="max-h-[760px] overflow-y-auto">
              {filteredEvents.length === 0 ? (
                <Empty className="border-0 py-16">
                  <EmptyHeader>
                    <EmptyMedia variant="icon"><ShieldCheck className="text-emerald-400" /></EmptyMedia>
                    <EmptyTitle>
                      {events.length === 0
                        ? 'No alert triggers in this window'
                        : 'No alert events match'}
                    </EmptyTitle>
                    <EmptyDescription>
                      {events.length === 0
                        ? `All monitored thresholds stayed clear across ${range.label}. This stream holds a bounded history of up to 200 recent events.`
                        : 'Adjust the severity filter or search query above to inspect other alert events.'}
                    </EmptyDescription>
                  </EmptyHeader>
                  {hasActiveFilter && events.length > 0 && (
                    <EmptyContent>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => { setSevFilter('all'); setEventQuery(''); }}
                      >
                        Reset filters
                      </Button>
                    </EmptyContent>
                  )}
                </Empty>
              ) : (
                <div className="divide-y divide-border">
                  {filteredEvents.map((event, index) => (
                    <article
                      key={`${event.ts}-${event.rule_id}-${index}`}
                      className="min-w-0 space-y-2.5 p-4 transition-colors hover:bg-edge-900/50 sm:p-5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <Badge variant="outline" className={`shrink-0 ${SEVERITY_COLOR[event.severity] || SEVERITY_COLOR.warning}`}>
                            {event.severity}
                          </Badge>
                          <span className="min-w-0 font-mono text-xs break-all text-edge-200">{event.rule_id}</span>
                        </div>
                        <time className="shrink-0 font-mono text-[11px] tabular-nums text-edge-400">
                          {fmtDateTime(event.ts)}
                        </time>
                      </div>

                      <p className="text-xs leading-relaxed break-words text-foreground">{event.message}</p>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-edge-400">
                          <span className="font-mono break-all">{event.metric}</span>
                          <span>·</span>
                          <span className="font-mono break-all">{event.scope || 'global'}</span>
                        </div>
                        <span className="shrink-0 border border-border bg-edge-950 px-2 py-0.5 font-mono text-[11px] tabular-nums text-cyber-blue">
                          {(event.value ?? 0).toFixed(2)} ≥ {event.threshold ?? 0}
                        </span>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </CardContent>

          <CardFooter className="px-4 py-3 text-[11px] text-edge-400 sm:px-5">
            History retains up to 200 recent events and is not an exhaustive audit log. Spend thresholds notify only and do not block traffic.
          </CardFooter>
        </Card>
      </div>
    </div>
  );
}
