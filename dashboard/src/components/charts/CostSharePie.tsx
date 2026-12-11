// Provider allocation donut + ranked horizontal allocation bars.
// Synchronizes hover between donut slices and provider rows, with a clean
// By Spend | By Requests sort and metric toggle.

import { useMemo, useState } from 'react';
import { Cell, Pie, PieChart } from 'recharts';
import { fmtInt, fmtMoney, fmtPct } from '../../api';
import { ProviderLogo } from '../EntityLogo';
import { ChartContainer, ChartTooltip } from '../ui/chart';
import { ChartEmptyState, ChartSkeleton, SegmentedControl } from './shared';
import { CHART_TOOLTIP_CLASS, costPer1kRequests, PALETTE } from './config';

export interface ProviderShareRow {
  name: string;
  cost: number;
  requests: number;
}

type ShareMetric = 'cost' | 'requests';

const SORT_OPTIONS: readonly { value: ShareMetric; label: string }[] = [
  { value: 'cost', label: 'By Spend' },
  { value: 'requests', label: 'By Requests' },
];

const MAX_SLICES = 6;
const OTHER_KEY = '__other__';

interface SliceDatum {
  key: string;
  name: string;
  cost: number;
  requests: number;
  metricValue: number;
  renderValue: number;
  color: string;
}

function ShareTooltip({
  active,
  payload,
  totalMetric,
  metric,
}: {
  active?: boolean;
  payload?: readonly { payload?: SliceDatum }[];
  totalMetric: number;
  metric: ShareMetric;
}) {
  const slice = payload?.[0]?.payload;
  if (!active || !slice) return null;
  const share = totalMetric > 0 ? (slice.metricValue / totalMetric) * 100 : 0;
  const per1k = costPer1kRequests(slice.cost, slice.requests);

  return (
    <div className={`${CHART_TOOLTIP_CLASS} w-[min(14rem,calc(100vw-2.5rem))]`}>
      <div className="mb-2 flex min-w-0 items-center gap-2 border-b border-border pb-1.5">
        {slice.key !== OTHER_KEY && <ProviderLogo name={slice.name} size="xs" />}
        <span className="min-w-0 break-all font-mono text-[11px] font-medium text-foreground">
          {slice.name}
        </span>
      </div>
      <dl className="grid gap-1.5 text-[11px]">
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Known spend</dt>
          <dd className="font-mono text-chart-4 tabular-nums">{fmtMoney(slice.cost)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Requests</dt>
          <dd className="font-mono text-edge-100 tabular-nums">{fmtInt(slice.requests)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">{metric === 'cost' ? 'Spend share' : 'Request share'}</dt>
          <dd className="font-mono font-medium text-primary tabular-nums">{fmtPct(share, 1)}</dd>
        </div>
        {per1k !== null && (
          <div className="flex justify-between gap-3 border-t border-border pt-1.5">
            <dt className="text-edge-400">Effective / 1K req</dt>
            <dd className="font-mono text-edge-200 tabular-nums">{fmtMoney(per1k)}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function CostSharePie({
  rows,
  loading,
}: {
  rows: ProviderShareRow[];
  loading?: boolean;
}) {
  const [metric, setMetric] = useState<ShareMetric>('cost');
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [hoverSource, setHoverSource] = useState<'pie' | 'list' | null>(null);

  const { providers, slices, totalMetric, groupedCount, sliceKeyByProvider, colorByProvider } =
    useMemo(() => {
      const valOf = (r: ProviderShareRow) => (metric === 'cost' ? r.cost : r.requests);
      const providers = rows
        .filter((r) => Boolean(r.name) && (r.cost > 0 || r.requests > 0))
        .sort((a, b) =>
          metric === 'cost'
            ? b.cost - a.cost || b.requests - a.requests
            : b.requests - a.requests || b.cost - a.cost,
        );

      const nonZero = providers.filter((r) => valOf(r) > 0);
      const totalMetric = nonZero.reduce((s, r) => s + valOf(r), 0);

      const sliceKeyByProvider = new Map<string, string>();
      const colorByProvider = new Map<string, string>();

      let rawSlices: { key: string; name: string; cost: number; requests: number; metricValue: number }[] = [];
      let groupedCount = 0;

      if (nonZero.length <= MAX_SLICES) {
        rawSlices = nonZero.map((r) => ({
          key: r.name,
          name: r.name,
          cost: r.cost,
          requests: r.requests,
          metricValue: valOf(r),
        }));
      } else {
        const head = nonZero.slice(0, MAX_SLICES - 1);
        const tail = nonZero.slice(MAX_SLICES - 1);
        groupedCount = tail.length;
        rawSlices = [
          ...head.map((r) => ({
            key: r.name,
            name: r.name,
            cost: r.cost,
            requests: r.requests,
            metricValue: valOf(r),
          })),
          {
            key: OTHER_KEY,
            name: `${tail.length} additional providers`,
            cost: tail.reduce((s, r) => s + r.cost, 0),
            requests: tail.reduce((s, r) => s + r.requests, 0),
            metricValue: tail.reduce((s, r) => s + valOf(r), 0),
          },
        ];
        for (const t of tail) {
          sliceKeyByProvider.set(t.name, OTHER_KEY);
        }
      }

      const floor = totalMetric * 0.02;
      const slices: SliceDatum[] = rawSlices.map((s, idx) => {
        const color = PALETTE.providers[idx % PALETTE.providers.length];
        if (s.key !== OTHER_KEY) {
          sliceKeyByProvider.set(s.name, s.key);
          colorByProvider.set(s.name, color);
        }
        return {
          ...s,
          renderValue: Math.max(s.metricValue, floor),
          color,
        };
      });

      if (groupedCount > 0) {
        const tailColor = PALETTE.providers[(MAX_SLICES - 1) % PALETTE.providers.length];
        for (const [prov, key] of sliceKeyByProvider.entries()) {
          if (key === OTHER_KEY) colorByProvider.set(prov, tailColor);
        }
      }

      return { providers, slices, totalMetric, groupedCount, sliceKeyByProvider, colorByProvider };
    }, [rows, metric]);

  if (loading) return <ChartSkeleton height={240} />;
  if (!providers.length) {
    return (
      <ChartEmptyState
        title="No routed provider traffic"
        description="Upstream providers will appear here once requests are routed."
      />
    );
  }

  const activeProvider =
    hoverSource === 'list' && hoveredKey
      ? providers.find((p) => p.name === hoveredKey) ?? null
      : null;

  const activeSliceKey =
    hoverSource === 'list' && hoveredKey
      ? sliceKeyByProvider.get(hoveredKey) ?? null
      : hoveredKey;

  const activeCenterValue = activeProvider
    ? metric === 'cost'
      ? fmtMoney(activeProvider.cost)
      : fmtInt(activeProvider.requests)
    : metric === 'cost'
      ? fmtMoney(totalMetric)
      : fmtInt(totalMetric);

  const activeCenterSub = activeProvider
    ? totalMetric > 0
      ? `${fmtPct(((metric === 'cost' ? activeProvider.cost : activeProvider.requests) / totalMetric) * 100, 1)} · ${activeProvider.name}`
      : activeProvider.name
    : metric === 'cost'
      ? 'Known spend'
      : 'Routed req';

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="text-[11.5px] text-edge-400">
          <span className="font-mono text-edge-200 tabular-nums">{providers.length}</span> active{' '}
          {providers.length === 1 ? 'provider' : 'providers'}
        </span>
        <SegmentedControl
          value={metric}
          options={SORT_OPTIONS}
          onChange={(next) => {
            setMetric(next);
            setHoveredKey(null);
            setHoverSource(null);
          }}
          ariaLabel="Sort provider allocation"
        />
      </div>

      <div className="grid min-w-0 grid-cols-1 items-start gap-5 sm:gap-6 lg:grid-cols-[230px_minmax(0,1fr)]">
        <div className="min-w-0">
          {slices.length > 0 ? (
            <div className="relative">
              <ChartContainer
                config={{
                  value: {
                    label: metric === 'cost' ? 'Known spend' : 'Requests',
                    color: metric === 'cost' ? PALETTE.cost : PALETTE.requests,
                  },
                }}
                className="mx-auto aspect-auto h-[204px] w-full max-w-[240px] sm:h-[224px] sm:max-w-[260px]"
              >
                <PieChart>
                  <ChartTooltip
                    content={<ShareTooltip totalMetric={totalMetric} metric={metric} />}
                  />
                  <Pie
                    data={slices}
                    dataKey="renderValue"
                    nameKey="name"
                    innerRadius={62}
                    outerRadius={88}
                    paddingAngle={slices.length > 1 ? 2.5 : 0}
                    stroke="var(--card)"
                    strokeWidth={2}
                    isAnimationActive={false}
                    onMouseEnter={(_, index) => {
                      setHoveredKey(slices[index]?.key ?? null);
                      setHoverSource('pie');
                    }}
                    onMouseLeave={() => {
                      setHoveredKey(null);
                      setHoverSource(null);
                    }}
                  >
                    {slices.map((slice) => {
                      const dimmed = activeSliceKey !== null && activeSliceKey !== slice.key;
                      return (
                        <Cell
                          key={slice.key}
                          fill={slice.color}
                          fillOpacity={dimmed ? 0.32 : 1}
                          className="transition-opacity duration-150"
                        />
                      );
                    })}
                  </Pie>
                </PieChart>
              </ChartContainer>
              <div
                className={`pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-0.5 px-6 text-center transition-opacity duration-150 ${
                  hoverSource === 'pie' ? 'opacity-15' : 'opacity-100'
                }`}
              >
                <span className="font-heading text-[18px] font-medium tracking-[0.01em] text-foreground tabular-nums sm:text-[20px]">
                  {activeCenterValue}
                </span>
                <span className="max-w-[110px] truncate font-mono text-[10px] text-edge-400">
                  {activeCenterSub}
                </span>
              </div>
            </div>
          ) : (
            <ChartEmptyState
              title="No known spend"
              description="Switch to By Requests to visualize request distribution."
            />
          )}
          {groupedCount > 0 && (
            <p className="mt-2 text-[10.5px] leading-relaxed text-edge-500">
              Donut groups {groupedCount} smaller providers into one slice; all providers are ranked alongside.
            </p>
          )}
        </div>

        <ul aria-label="Provider allocation details" className="min-w-0 space-y-1.5">
          {providers.map((provider) => {
            const val = metric === 'cost' ? provider.cost : provider.requests;
            const share = totalMetric > 0 ? (val / totalMetric) * 100 : 0;
            const barWidth = Math.max(val > 0 ? 1.5 : 0, Math.min(100, share));
            const color = colorByProvider.get(provider.name) ?? 'var(--color-edge-600)';
            const sliceKey = sliceKeyByProvider.get(provider.name);
            const isHighlighted =
              hoveredKey === provider.name ||
              (hoverSource === 'pie' && hoveredKey !== null && sliceKey === hoveredKey);
            const per1k = costPer1kRequests(provider.cost, provider.requests);

            return (
              <li
                key={provider.name}
                onMouseEnter={() => {
                  setHoveredKey(provider.name);
                  setHoverSource('list');
                }}
                onMouseLeave={() => {
                  setHoveredKey(null);
                  setHoverSource(null);
                }}
                className={`min-w-0 border px-2.5 py-2 transition-colors duration-150 sm:px-3 sm:py-2.5 ${
                  isHighlighted
                    ? 'border-edge-500 bg-edge-800'
                    : 'border-border bg-edge-950 hover:border-edge-600 hover:bg-edge-900'
                }`}
              >
                <div className="flex min-w-0 items-center justify-between gap-2 sm:gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <ProviderLogo name={provider.name} size="xs" />
                    <span
                      className="min-w-0 truncate font-mono text-[11.5px] font-medium text-edge-100 sm:text-[12px]"
                      title={provider.name}
                    >
                      {provider.name}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums sm:gap-2.5">
                    <span
                      className={
                        metric === 'cost'
                          ? 'text-[11.5px] font-medium text-chart-4 sm:text-[12px]'
                          : 'text-[11.5px] font-medium text-primary sm:text-[12px]'
                      }
                    >
                      {metric === 'cost' ? fmtMoney(provider.cost) : `${fmtInt(provider.requests)} req`}
                    </span>
                    <span className="min-w-[2.5rem] text-right text-[10.5px] text-edge-300 sm:w-11 sm:text-[11px]">
                      {totalMetric > 0 ? fmtPct(share, 1) : '—'}
                    </span>
                  </div>
                </div>

                <div className="mt-2 h-1.5 w-full overflow-hidden bg-edge-800">
                  <div
                    className="h-full transition-all duration-150"
                    style={{
                      width: `${barWidth}%`,
                      background: val > 0 ? color : 'transparent',
                    }}
                  />
                </div>

                <div className="mt-1.5 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10.5px] text-edge-400">
                  <span className="font-mono tabular-nums">
                    {metric === 'cost'
                      ? `${fmtInt(provider.requests)} req`
                      : `Known spend ${fmtMoney(provider.cost)}`}
                  </span>
                  <span className="font-mono text-edge-500 tabular-nums">
                    {per1k !== null ? `${fmtMoney(per1k)} / 1K req` : 'Unpriced'}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
