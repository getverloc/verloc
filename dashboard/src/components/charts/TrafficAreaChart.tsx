// Traffic, errors, known spend, and token throughput over the selected window.
// Segmented single-scale modes eliminate dual-axis clutter while preserving full
// hover context (including error rate %, $/1K req, and cache-hit subset %).

import { useMemo, useState } from 'react';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { fmtInt, fmtMoney, fmtPct, fmtTokens, type RangePreset, type SeriesPoint } from '../../api';
import { fmtAxis } from '../../window';
import { ChartContainer, ChartTooltip } from '../ui/chart';
import { ChartEmptyState, ChartSkeleton, SegmentedControl } from './shared';
import {
  cacheHitRatio,
  CHART_TOOLTIP_CLASS,
  costPer1kRequests,
  GRID_STROKE,
  PALETTE,
  TICK,
} from './config';

type TrafficMode = 'traffic' | 'spend' | 'tokens';

const MODE_OPTIONS: readonly { value: TrafficMode; label: string }[] = [
  { value: 'traffic', label: 'Traffic & Errors' },
  { value: 'spend', label: 'Known Spend' },
  { value: 'tokens', label: 'Tokens' },
];

interface TrafficDatum {
  t: string;
  requests: number;
  errors: number;
  cost: number;
  tokIn: number;
  tokOut: number;
  tokCache: number;
}

function TrafficTooltip({
  active,
  payload,
  mode,
}: {
  active?: boolean;
  payload?: readonly { payload?: TrafficDatum }[];
  mode: TrafficMode;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  const errPct = row.requests > 0 ? (row.errors / row.requests) * 100 : 0;
  const per1k = costPer1kRequests(row.cost, row.requests);
  const cachePct = cacheHitRatio(row.tokCache, row.tokIn);
  const totalTok = row.tokIn + row.tokOut;

  return (
    <div className={`${CHART_TOOLTIP_CLASS} w-auto min-w-[160px] max-w-[calc(100vw-2.5rem)]`}>
      <div className="mb-2 border-b border-border pb-1.5 font-mono text-[10.5px] font-medium text-edge-200">
        {row.t}
      </div>
      {mode === 'traffic' && (
        <dl className="grid gap-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.requests }} />
              Requests
            </dt>
            <dd className="font-mono font-medium text-foreground tabular-nums">{fmtInt(row.requests)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.errors }} />
              Errors
            </dt>
            <dd
              className={`font-mono font-medium tabular-nums ${
                row.errors > 0 ? 'text-destructive' : 'text-edge-300'
              }`}
            >
              {fmtInt(row.errors)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border pt-1.5 sm:gap-4">
            <dt className="text-edge-400">Error rate</dt>
            <dd
              className={`font-mono tabular-nums ${
                errPct > 0 ? 'text-destructive' : 'text-emerald-400'
              }`}
            >
              {row.requests > 0 ? fmtPct(errPct, 2) : '—'}
            </dd>
          </div>
          {row.cost > 0 && (
            <div className="flex items-center justify-between gap-3 sm:gap-4">
              <dt className="text-edge-400">Known spend</dt>
              <dd className="font-mono text-chart-4 tabular-nums">{fmtMoney(row.cost)}</dd>
            </div>
          )}
        </dl>
      )}
      {mode === 'spend' && (
        <dl className="grid gap-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.cost }} />
              Known spend
            </dt>
            <dd className="font-mono font-medium text-chart-4 tabular-nums">{fmtMoney(row.cost)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="text-edge-400">Requests</dt>
            <dd className="font-mono text-edge-200 tabular-nums">{fmtInt(row.requests)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border pt-1.5 sm:gap-4">
            <dt className="text-edge-400">Effective / 1K req</dt>
            <dd className="font-mono text-edge-200 tabular-nums">
              {per1k !== null ? fmtMoney(per1k) : '—'}
            </dd>
          </div>
        </dl>
      )}
      {mode === 'tokens' && (
        <dl className="grid gap-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.tokensIn }} />
              Input
            </dt>
            <dd className="font-mono font-medium text-foreground tabular-nums">{fmtTokens(row.tokIn)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.tokensOut }} />
              Output
            </dt>
            <dd className="font-mono font-medium text-foreground tabular-nums">{fmtTokens(row.tokOut)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.cache }} />
              Cached (subset)
            </dt>
            <dd className="font-mono text-emerald-400 tabular-nums">
              {fmtTokens(row.tokCache)}
              {cachePct !== null ? ` (${fmtPct(cachePct, 1)})` : ''}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border pt-1.5 sm:gap-4">
            <dt className="text-edge-400">Total (in + out)</dt>
            <dd className="font-mono font-medium text-edge-100 tabular-nums">{fmtTokens(totalTok)}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

export function TrafficAreaChart({
  series,
  range,
  loading,
}: {
  series: SeriesPoint[];
  range: RangePreset;
  loading?: boolean;
}) {
  const [mode, setMode] = useState<TrafficMode>('traffic');

  const { data, totals, hasCache } = useMemo(() => {
    let requests = 0;
    let errors = 0;
    let cost = 0;
    let tokIn = 0;
    let tokOut = 0;
    let tokCache = 0;
    const data: TrafficDatum[] = [];
    for (const p of series) {
      const req = p.d_requests || 0;
      const err = p.d_err || 0;
      const c = p.d_cost || 0;
      const tin = p.d_tok_in || 0;
      const tout = p.d_tok_out || 0;
      const tcache = p.d_tok_cache || 0;
      requests += req;
      errors += err;
      cost += c;
      tokIn += tin;
      tokOut += tout;
      tokCache += tcache;
      data.push({
        t: fmtAxis(p.ts, range),
        requests: req,
        errors: err,
        cost: c,
        tokIn: tin,
        tokOut: tout,
        tokCache: tcache,
      });
    }
    return {
      data,
      totals: { requests, errors, cost, tokIn, tokOut, tokCache },
      hasCache: tokCache > 0,
    };
  }, [series, range]);

  if (loading) return <ChartSkeleton height={300} />;
  if (!data.length) {
    return (
      <ChartEmptyState
        title="No traffic in this window"
        description="No gateway snapshots cover the selected chart range."
      />
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 sm:gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1.5 text-[11.5px] text-edge-400 sm:gap-x-4">
          {mode === 'traffic' && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0" style={{ background: PALETTE.requests }} />
                Requests
                <span className="font-mono font-medium text-edge-100 tabular-nums">
                  {fmtInt(totals.requests)}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0" style={{ background: PALETTE.errors }} />
                Errors
                <span
                  className={`font-mono font-medium tabular-nums ${
                    totals.errors > 0 ? 'text-destructive' : 'text-edge-200'
                  }`}
                >
                  {fmtInt(totals.errors)}
                </span>
              </span>
            </>
          )}
          {mode === 'spend' && (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 shrink-0" style={{ background: PALETTE.cost }} />
              Window known spend
              <span className="font-mono font-medium text-chart-4 tabular-nums">
                {fmtMoney(totals.cost)}
              </span>
            </span>
          )}
          {mode === 'tokens' && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0" style={{ background: PALETTE.tokensIn }} />
                Input
                <span className="font-mono font-medium text-edge-100 tabular-nums">
                  {fmtTokens(totals.tokIn)}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 shrink-0" style={{ background: PALETTE.tokensOut }} />
                Output
                <span className="font-mono font-medium text-edge-100 tabular-nums">
                  {fmtTokens(totals.tokOut)}
                </span>
              </span>
              {hasCache && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 shrink-0" style={{ background: PALETTE.cache }} />
                  Cached
                  <span className="font-mono font-medium text-emerald-400 tabular-nums">
                    {fmtTokens(totals.tokCache)}
                  </span>
                </span>
              )}
            </>
          )}
        </div>

        <SegmentedControl
          value={mode}
          options={MODE_OPTIONS}
          onChange={setMode}
          ariaLabel="Traffic chart metric"
        />
      </div>

      {mode === 'spend' && totals.cost <= 0 ? (
        <ChartEmptyState
          title="No known spend in these snapshots"
          description="Requests without token counts or model pricing are excluded rather than plotted as $0."
        />
      ) : (
        <ChartContainer
          config={{
            requests: { label: 'Requests', color: PALETTE.requests },
            errors: { label: 'Errors', color: PALETTE.errors },
            cost: { label: 'Known spend', color: PALETTE.cost },
            tokIn: { label: 'Input tokens', color: PALETTE.tokensIn },
            tokOut: { label: 'Output tokens', color: PALETTE.tokensOut },
            tokCache: { label: 'Cached input', color: PALETTE.cache },
          }}
          className="aspect-auto h-[215px] w-full min-w-0 sm:h-[270px] lg:h-[305px]"
        >
          <AreaChart data={data} margin={{ top: 10, right: 6, left: 0, bottom: 4 }}>
            <defs>
              <linearGradient id="verloc-traffic-req" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={PALETTE.requests} stopOpacity={0.22} />
                <stop offset="100%" stopColor={PALETTE.requests} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id="verloc-traffic-err" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={PALETTE.errors} stopOpacity={0.25} />
                <stop offset="100%" stopColor={PALETTE.errors} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id="verloc-traffic-cost" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={PALETTE.cost} stopOpacity={0.24} />
                <stop offset="100%" stopColor={PALETTE.cost} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id="verloc-traffic-in" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={PALETTE.tokensIn} stopOpacity={0.22} />
                <stop offset="100%" stopColor={PALETTE.tokensIn} stopOpacity={0.01} />
              </linearGradient>
              <linearGradient id="verloc-traffic-out" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={PALETTE.tokensOut} stopOpacity={0.22} />
                <stop offset="100%" stopColor={PALETTE.tokensOut} stopOpacity={0.01} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke={GRID_STROKE} strokeDasharray="3 6" vertical={false} />
            <XAxis
              dataKey="t"
              tick={TICK}
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={36}
            />
            <YAxis
              tick={TICK}
              tickLine={false}
              axisLine={false}
              width={mode === 'spend' ? 54 : 42}
              allowDecimals={mode === 'spend'}
              tickFormatter={(v: number) =>
                mode === 'spend'
                  ? fmtMoney(Number(v))
                  : mode === 'tokens'
                    ? fmtTokens(Number(v))
                    : fmtInt(Number(v))
              }
            />
            <ChartTooltip
              cursor={{ stroke: '#2a3544', strokeWidth: 1 }}
              content={<TrafficTooltip mode={mode} />}
            />
            {mode === 'traffic' && (
              <>
                <Area
                  type="monotone"
                  dataKey="requests"
                  name="requests"
                  stroke={PALETTE.requests}
                  fill="url(#verloc-traffic-req)"
                  dot={false}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="errors"
                  name="errors"
                  stroke={PALETTE.errors}
                  fill="url(#verloc-traffic-err)"
                  dot={false}
                  strokeWidth={1.75}
                  isAnimationActive={false}
                />
              </>
            )}
            {mode === 'spend' && (
              <Area
                type="monotone"
                dataKey="cost"
                name="cost"
                stroke={PALETTE.cost}
                fill="url(#verloc-traffic-cost)"
                dot={false}
                strokeWidth={2}
                isAnimationActive={false}
              />
            )}
            {mode === 'tokens' && (
              <>
                <Area
                  type="monotone"
                  dataKey="tokIn"
                  name="tokIn"
                  stroke={PALETTE.tokensIn}
                  fill="url(#verloc-traffic-in)"
                  dot={false}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="tokOut"
                  name="tokOut"
                  stroke={PALETTE.tokensOut}
                  fill="url(#verloc-traffic-out)"
                  dot={false}
                  strokeWidth={1.75}
                  isAnimationActive={false}
                />
                {hasCache && (
                  <Area
                    type="monotone"
                    dataKey="tokCache"
                    name="tokCache"
                    stroke={PALETTE.cache}
                    fill="transparent"
                    dot={false}
                    strokeWidth={1.5}
                    strokeDasharray="4 3"
                    isAnimationActive={false}
                  />
                )}
              </>
            )}
          </AreaChart>
        </ChartContainer>
      )}
    </div>
  );
}
