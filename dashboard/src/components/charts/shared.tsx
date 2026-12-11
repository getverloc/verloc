// Shared analytics chrome and reusable observability visualizations.
// Every visualization renders strictly from real gateway payloads.

import { useMemo, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from 'recharts';
import { cn } from 'cn';
import { fmtInt, fmtMs, fmtPct } from '../../api';
import { Button } from '../ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '../ui/chart';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '../ui/empty';
import { Skeleton } from '../ui/skeleton';
import { CHART_TOOLTIP_CLASS, GRID_STROKE, latencyBucketColor, PALETTE, TICK } from './config';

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

function useIsNarrowViewport(): boolean {
  return useSyncExternalStore(subscribeNarrowViewport, getNarrowViewportSnapshot, () => false);
}

export function MiniSparkline({
  data,
  color = PALETTE.requests,
  height = 24,
  width = 88,
  className,
}: {
  data: number[];
  color?: string;
  height?: number;
  width?: number;
  className?: string;
}) {
  const clean = useMemo(() => data.filter((v) => Number.isFinite(v)), [data]);
  if (clean.length < 2) return null;

  const padY = 2;
  const padX = 1;
  const plotW = Math.max(1, width - padX * 2);
  const plotH = Math.max(1, height - padY * 2);

  let min = clean[0];
  let max = clean[0];
  for (let i = 1; i < clean.length; i += 1) {
    if (clean[i] < min) min = clean[i];
    if (clean[i] > max) max = clean[i];
  }
  const span = max - min;
  const stepX = plotW / (clean.length - 1);

  const coords = clean.map((v, i) => {
    const x = padX + i * stepX;
    const y =
      span > 0
        ? padY + plotH - ((v - min) / span) * plotH
        : max > 0
          ? padY + plotH * 0.45
          : height - padY;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const firstX = padX.toFixed(1);
  const lastX = (padX + plotW).toFixed(1);
  const baseY = height.toFixed(1);
  const linePoints = coords.join(' ');
  const areaPoints = `${firstX},${baseY} ${linePoints} ${lastX},${baseY}`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      preserveAspectRatio="none"
      className={cn(
        'block shrink-0 overflow-visible',
        width === 88 && height === 24 && 'h-5 w-16 sm:h-6 sm:w-[88px]',
        className,
      )}
      aria-hidden="true"
      focusable="false"
    >
      <polygon points={areaPoints} fill={color} fillOpacity={0.08} />
      <polyline
        points={linePoints}
        fill="none"
        stroke={color}
        strokeWidth={1.25}
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

export function KpiCard({
  label,
  value,
  sub,
  accent,
  badge,
  sparkline,
  className,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  accent?: string;
  badge?: ReactNode;
  sparkline?: ReactNode;
  className?: string;
}) {
  return (
    <Card size="sm" className={cn('min-w-0 justify-between gap-2.5 p-4 sm:p-5', className)}>
      <CardHeader className="min-w-0 gap-2 px-0">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <CardDescription className="min-w-0 truncate font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-edge-400">
            {label}
          </CardDescription>
          {badge !== undefined && <div className="shrink-0">{badge}</div>}
        </div>
        <div className="flex min-w-0 items-end justify-between gap-2 sm:gap-3">
          <CardTitle
            className={cn(
              'min-w-0 break-words font-heading text-[22px] font-medium leading-tight tracking-[0.01em] tabular-nums sm:text-[26px]',
              accent || 'text-foreground',
            )}
          >
            {value}
          </CardTitle>
          {sparkline !== undefined && <div className="min-w-0 shrink-0 pb-0.5">{sparkline}</div>}
        </div>
      </CardHeader>
      {sub !== undefined && (
        <CardContent className="min-w-0 px-0 text-[11px] leading-relaxed text-edge-400">
          {sub}
        </CardContent>
      )}
    </Card>
  );
}

export function PanelCard({
  title,
  description,
  action,
  children,
  className,
  contentClassName,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}) {
  return (
    <Card className={cn('min-w-0 gap-0 py-0', className)}>
      <CardHeader className="min-w-0 gap-1 border-b border-border px-4 py-3.5 sm:px-5 sm:py-4">
        <CardTitle className="min-w-0 font-heading text-[14.5px] font-medium tracking-[0.01em] text-foreground sm:text-[15px]">
          {title}
        </CardTitle>
        {description !== undefined && (
          <CardDescription className="min-w-0 max-w-3xl text-[12px] leading-relaxed text-edge-400">
            {description}
          </CardDescription>
        )}
        {action !== undefined && (
          <CardAction className="min-w-0 max-w-full flex-wrap">{action}</CardAction>
        )}
      </CardHeader>
      <CardContent className={cn('min-w-0', contentClassName ?? 'p-4 sm:p-5')}>
        {children}
      </CardContent>
    </Card>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex max-w-full flex-wrap items-center gap-0.5 border border-border bg-edge-950 p-0.5"
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'whitespace-nowrap px-2 py-1 font-mono text-[11px] font-medium transition-colors duration-150 sm:px-2.5',
              active
                ? 'bg-edge-800 text-foreground'
                : 'text-edge-400 hover:bg-edge-900 hover:text-edge-200',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function PercentilePills({
  p50,
  p95,
  p99,
  ttft,
  prefix,
}: {
  p50?: number;
  p95?: number;
  p99?: number;
  ttft?: number;
  prefix?: string;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {prefix && <span className="mr-1 font-mono text-[10.5px] font-medium text-edge-500">{prefix}</span>}
      <span className="inline-flex items-center gap-1.5 border border-border bg-edge-950 px-2 py-0.5 text-[11px]">
        <span className="h-[2px] w-2 shrink-0" style={{ background: PALETTE.p50 }} aria-hidden="true" />
        <span className="font-mono text-edge-400">p50</span>
        <span className="font-mono font-medium text-edge-100 tabular-nums">{fmtMs(p50)}</span>
      </span>
      <span className="inline-flex items-center gap-1.5 border border-border bg-edge-950 px-2 py-0.5 text-[11px]">
        <span className="h-[2px] w-2 shrink-0" style={{ background: PALETTE.p95 }} aria-hidden="true" />
        <span className="font-mono text-edge-400">p95</span>
        <span className="font-mono font-medium text-edge-100 tabular-nums">{fmtMs(p95)}</span>
      </span>
      <span className="inline-flex items-center gap-1.5 border border-border bg-edge-950 px-2 py-0.5 text-[11px]">
        <span className="h-[2px] w-2 shrink-0" style={{ background: PALETTE.p99 }} aria-hidden="true" />
        <span className="font-mono text-edge-400">p99</span>
        <span className="font-mono font-medium text-edge-100 tabular-nums">{fmtMs(p99)}</span>
      </span>
      {ttft !== undefined && ttft > 0 && (
        <span className="inline-flex items-center gap-1.5 border border-border bg-edge-950 px-2 py-0.5 text-[11px]">
          <span className="h-[2px] w-2 shrink-0" style={{ background: PALETTE.ttft }} aria-hidden="true" />
          <span className="font-mono text-edge-400">TTFT</span>
          <span className="font-mono font-medium text-edge-100 tabular-nums">{fmtMs(ttft)}</span>
        </span>
      )}
    </div>
  );
}

interface HistogramRow {
  label: string;
  rangeLabel: string;
  count: number;
  sharePct: number;
  cumPct: number;
  fill: string;
}

export function LatencyHistogram({
  buckets,
  bounds,
  height = 230,
  emptyTitle = 'No recorded latency distribution',
  emptyDescription = 'No histogram buckets cover these filters.',
}: {
  buckets?: number[];
  bounds?: number[];
  height?: number;
  emptyTitle?: string;
  emptyDescription?: string;
}) {
  const isNarrow = useIsNarrowViewport();

  const { rows, total } = useMemo(() => {
    const safeBuckets = buckets || [];
    const safeBounds = bounds || [];
    let total = 0;
    for (const count of safeBuckets) total += count || 0;

    let cumulative = 0;
    const rows: HistogramRow[] = [];
    for (let index = 0; index < safeBuckets.length; index += 1) {
      const val = safeBuckets[index] || 0;
      cumulative += val;
      const hasBound = index < safeBounds.length;
      const boundMs = hasBound ? safeBounds[index] : null;
      const prevMs = index > 0 && index - 1 < safeBounds.length ? safeBounds[index - 1] : 0;
      const label = hasBound
        ? `≤${fmtMs(safeBounds[index])}`
        : safeBounds.length > 0
          ? `>${fmtMs(safeBounds[safeBounds.length - 1])}`
          : `#${index + 1}`;
      const rangeLabel = hasBound
        ? prevMs > 0
          ? `${fmtMs(prevMs)} – ${fmtMs(safeBounds[index])}`
          : `0 – ${fmtMs(safeBounds[index])}`
        : safeBounds.length > 0
          ? `>${fmtMs(safeBounds[safeBounds.length - 1])}`
          : label;
      rows.push({
        label,
        rangeLabel,
        count: val,
        sharePct: total > 0 ? (val / total) * 100 : 0,
        cumPct: total > 0 ? (cumulative / total) * 100 : 0,
        fill: latencyBucketColor(boundMs),
      });
    }
    return { rows, total };
  }, [buckets, bounds]);

  if (total <= 0) {
    return <ChartEmptyState title={emptyTitle} description={emptyDescription} />;
  }

  return (
    <div className="min-w-0">
      <div className="min-w-0 overflow-x-auto">
        <div className="min-w-[360px] sm:min-w-0">
          <ChartContainer
            config={{ count: { label: 'Requests', color: PALETTE.latency } }}
            className="aspect-auto h-[200px] w-full min-w-0 sm:h-(--hist-h)"
            style={{ '--hist-h': `${height}px` } as CSSProperties}
          >
            <BarChart
              data={rows}
              margin={{ top: 8, right: 6, left: 0, bottom: 0 }}
              barCategoryGap="18%"
            >
              <CartesianGrid stroke={GRID_STROKE} strokeDasharray="3 6" vertical={false} />
              <XAxis
                dataKey="label"
                tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
                tickLine={false}
                axisLine={false}
                tickMargin={6}
                interval="preserveStartEnd"
                minTickGap={isNarrow ? 8 : 6}
              />
              <YAxis
                tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
                tickLine={false}
                axisLine={false}
                width={isNarrow ? 34 : 44}
                allowDecimals={false}
              />
              <ChartTooltip
                cursor={{ fill: 'rgba(255, 255, 255, 0.04)' }}
                content={
                  <ChartTooltipContent
                    className={cn(
                      CHART_TOOLTIP_CLASS,
                      'w-auto min-w-[160px] max-w-[calc(100vw-2.5rem)]',
                    )}
                    labelFormatter={(_, payload) => (
                      <span className="font-mono text-[11px] font-medium text-foreground">
                        {String(payload?.[0]?.payload?.rangeLabel ?? '')}
                      </span>
                    )}
                    formatter={(_value, _name, item) => {
                      const row = item?.payload as HistogramRow | undefined;
                      if (!row) return null;
                      return (
                        <div className="grid w-full gap-1.5 pt-0.5 text-[11px]">
                          <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-1.5 text-edge-400">
                              <span className="size-2 shrink-0" style={{ background: row.fill }} />
                              Requests
                            </span>
                            <span className="font-mono font-medium text-foreground tabular-nums">
                              {fmtInt(row.count)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-4">
                            <span className="text-edge-400">Bucket share</span>
                            <span className="font-mono text-edge-200 tabular-nums">
                              {fmtPct(row.sharePct, 1)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-4 border-t border-border pt-1.5">
                            <span className="text-edge-400">Cumulative</span>
                            <span className="font-mono text-primary tabular-nums">
                              {fmtPct(row.cumPct, 1)}
                            </span>
                          </div>
                        </div>
                      );
                    }}
                  />
                }
              />
              <Bar dataKey="count" name="Requests" radius={0} isAnimationActive={false}>
                {rows.map((row) => (
                  <Cell key={row.label} fill={row.fill} fillOpacity={0.85} />
                ))}
              </Bar>
            </BarChart>
          </ChartContainer>
        </div>
      </div>
      <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px] text-edge-400">
        <span>
          <span className="font-mono text-edge-200 tabular-nums">{fmtInt(total)}</span> recorded requests across{' '}
          <span className="font-mono text-edge-200 tabular-nums">{rows.length}</span> latency buckets
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-[2px] w-2 shrink-0" style={{ background: '#2dd4bf' }} />≤500ms
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-[2px] w-2 shrink-0" style={{ background: '#60a5fa' }} />≤2s
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-[2px] w-2 shrink-0" style={{ background: '#fbbf24' }} />≤10s
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-[2px] w-2 shrink-0" style={{ background: '#f46d7e' }} />&gt;10s
          </span>
        </span>
      </div>
    </div>
  );
}

export function ChartSkeleton({ height = 240 }: { height?: number }) {
  return (
    <div className="min-w-0 space-y-3" role="status" aria-label="Loading chart">
      <Skeleton
        className="h-[200px] w-full sm:h-(--skel-h)"
        style={{ '--skel-h': `${height}px` } as CSSProperties}
      />
      <div className="flex gap-3">
        <Skeleton className="h-2.5 flex-1" />
        <Skeleton className="h-2.5 flex-1" />
        <Skeleton className="h-2.5 flex-1" />
      </div>
    </div>
  );
}

export function ChartEmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <Empty className="min-h-48 min-w-0 border border-dashed border-border bg-edge-950 px-4 sm:min-h-52">
      <EmptyHeader>
        <EmptyTitle className="text-[13px] font-medium text-edge-200">{title}</EmptyTitle>
        {description !== undefined && (
          <EmptyDescription className="text-[12px] text-edge-400">{description}</EmptyDescription>
        )}
      </EmptyHeader>
    </Empty>
  );
}

export function InlineError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 border border-destructive/40 bg-destructive/10 px-4 py-3 text-[12px] leading-relaxed text-destructive"
    >
      <span className="min-w-0 break-words">{message}</span>
      {onRetry && (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
