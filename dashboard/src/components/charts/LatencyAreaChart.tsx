// Snapshot-reported latency trends (Latency tab).
// Real series percentiles + TTFT. Historical snapshot context only — never
// averaged into a window percentile.

import { useMemo } from 'react';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { fmtMs, type RangePreset, type SeriesPoint } from '../../api';
import { fmtAxis } from '../../window';
import { ChartContainer, ChartTooltip } from '../ui/chart';
import { ChartEmptyState, ChartSkeleton, PercentilePills } from './shared';
import { CHART_TOOLTIP_CLASS, GRID_STROKE, PALETTE, TICK } from './config';

interface LatencyDatum {
  t: string;
  p50: number;
  p95: number;
  p99: number;
  ttft: number;
}

function LatencyTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: readonly { payload?: LatencyDatum }[];
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  const spread = row.p50 > 0 && row.p99 > 0 ? row.p99 / row.p50 : null;

  return (
    <div className={`${CHART_TOOLTIP_CLASS} w-auto min-w-[160px] max-w-[calc(100vw-2.5rem)]`}>
      <div className="mb-2 border-b border-border pb-1.5 font-mono text-[10.5px] font-medium text-edge-200">
        {row.t}
      </div>
      <dl className="grid gap-1.5 text-[11px]">
        <div className="flex items-center justify-between gap-3 sm:gap-4">
          <dt className="flex items-center gap-1.5 text-edge-400">
            <span className="size-2 shrink-0" style={{ background: PALETTE.p99 }} />
            p99
          </dt>
          <dd className="font-mono font-medium text-chart-4 tabular-nums">{fmtMs(row.p99)}</dd>
        </div>
        <div className="flex items-center justify-between gap-3 sm:gap-4">
          <dt className="flex items-center gap-1.5 text-edge-400">
            <span className="size-2 shrink-0" style={{ background: PALETTE.p95 }} />
            p95
          </dt>
          <dd className="font-mono font-medium text-chart-2 tabular-nums">{fmtMs(row.p95)}</dd>
        </div>
        <div className="flex items-center justify-between gap-3 sm:gap-4">
          <dt className="flex items-center gap-1.5 text-edge-400">
            <span className="size-2 shrink-0" style={{ background: PALETTE.p50 }} />
            p50
          </dt>
          <dd className="font-mono font-medium text-primary tabular-nums">{fmtMs(row.p50)}</dd>
        </div>
        {row.ttft > 0 && (
          <div className="flex items-center justify-between gap-3 sm:gap-4">
            <dt className="flex items-center gap-1.5 text-edge-400">
              <span className="size-2 shrink-0" style={{ background: PALETTE.ttft }} />
              TTFT avg
            </dt>
            <dd className="font-mono text-chart-3 tabular-nums">{fmtMs(row.ttft)}</dd>
          </div>
        )}
        {spread !== null && (
          <div className="flex items-center justify-between gap-3 border-t border-border pt-1.5 sm:gap-4">
            <dt className="text-edge-400">Tail spread (p99/p50)</dt>
            <dd className="font-mono text-edge-200 tabular-nums">{spread.toFixed(1)}×</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function LatencyAreaChart({
  series,
  range,
  loading,
}: {
  series: SeriesPoint[];
  range: RangePreset;
  loading?: boolean;
}) {
  const { data, latest, peakP95, hasTtft } = useMemo(() => {
    const out: LatencyDatum[] = [];
    let peakP95 = 0;
    let hasTtft = false;
    for (const p of series) {
      if (!p.lat_p95_ms && !p.lat_p50_ms && !p.lat_p99_ms) continue;
      const p50 = p.lat_p50_ms ?? 0;
      const p95 = p.lat_p95_ms ?? 0;
      const p99 = p.lat_p99_ms ?? 0;
      const ttft = p.ttft_avg_ms ?? 0;
      if (p95 > peakP95) peakP95 = p95;
      if (ttft > 0) hasTtft = true;
      out.push({
        t: fmtAxis(p.ts, range),
        p50,
        p95,
        p99,
        ttft,
      });
    }
    return {
      data: out,
      latest: out.length > 0 ? out[out.length - 1] : null,
      peakP95,
      hasTtft,
    };
  }, [series, range]);

  if (loading) return <ChartSkeleton height={260} />;
  if (!data.length) {
    return (
      <ChartEmptyState
        title="No latency data in this window"
        description="Snapshot-reported percentiles will appear here once samples cover the range."
      />
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 sm:gap-3">
        {latest && (
          <PercentilePills
            prefix="Latest snapshot"
            p50={latest.p50}
            p95={latest.p95}
            p99={latest.p99}
            ttft={hasTtft ? latest.ttft : undefined}
          />
        )}
        <span className="text-[11px] text-edge-400">
          Peak p95{' '}
          <span className="font-mono font-medium text-edge-200 tabular-nums">{fmtMs(peakP95)}</span>
        </span>
      </div>

      <ChartContainer
        config={{
          p50: { label: 'p50', color: PALETTE.p50 },
          p95: { label: 'p95', color: PALETTE.p95 },
          p99: { label: 'p99', color: PALETTE.p99 },
          ttft: { label: 'TTFT avg', color: PALETTE.ttft },
        }}
        className="aspect-auto h-[215px] w-full min-w-0 sm:h-[265px] lg:h-[300px]"
      >
        <AreaChart data={data} margin={{ top: 10, right: 6, left: 0, bottom: 4 }}>
          <defs>
            <linearGradient id="verloc-lat-p99" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={PALETTE.p99} stopOpacity={0.12} />
              <stop offset="100%" stopColor={PALETTE.p99} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="verloc-lat-p95" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={PALETTE.p95} stopOpacity={0.16} />
              <stop offset="100%" stopColor={PALETTE.p95} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="verloc-lat-p50" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={PALETTE.p50} stopOpacity={0.2} />
              <stop offset="100%" stopColor={PALETTE.p50} stopOpacity={0.01} />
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
            width={48}
            tickFormatter={(v: number) => fmtMs(Number(v))}
          />
          <ChartTooltip
            cursor={{ stroke: '#2a3544', strokeWidth: 1 }}
            content={<LatencyTooltip />}
          />
          <Area
            type="monotone"
            dataKey="p99"
            name="p99"
            stroke={PALETTE.p99}
            fill="url(#verloc-lat-p99)"
            dot={false}
            strokeWidth={1.5}
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="p95"
            name="p95"
            stroke={PALETTE.p95}
            fill="url(#verloc-lat-p95)"
            dot={false}
            strokeWidth={2}
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="p50"
            name="p50"
            stroke={PALETTE.p50}
            fill="url(#verloc-lat-p50)"
            dot={false}
            strokeWidth={1.75}
            isAnimationActive={false}
          />
          {hasTtft && (
            <Area
              type="monotone"
              dataKey="ttft"
              name="ttft"
              stroke={PALETTE.ttft}
              fill="transparent"
              dot={false}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              isAnimationActive={false}
            />
          )}
        </AreaChart>
      </ChartContainer>
    </div>
  );
}
