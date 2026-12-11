// Per-model known spend or request ranking (Cost tab).
// Real window rollup: bars reflect priced usage only; unknown cost never renders as $0.

import { useMemo, useSyncExternalStore } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from 'recharts';
import { fmtInt, fmtMoney, fmtPct, fmtTokens } from '../../api';
import { ModelLogo } from '../EntityLogo';
import { ChartContainer, ChartTooltip } from '../ui/chart';
import { ChartEmptyState, ChartSkeleton } from './shared';
import {
  CHART_TOOLTIP_CLASS,
  costPer1kRequests,
  costPer1MTokens,
  GRID_STROKE,
  PALETTE,
  shortName,
  TICK,
} from './config';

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

export type CostBarMetric = 'cost' | 'requests';

export interface ModelCostRow {
  name: string;
  cost: number;
  requests: number;
  tokens: number;
}

interface BarDatum {
  name: string;
  full: string;
  value: number;
  cost: number;
  requests: number;
  tokens: number;
  sharePct: number;
}

const MAX_BARS = 10;

function ModelCostTooltip({
  active,
  payload,
  metric,
}: {
  active?: boolean;
  payload?: readonly { payload?: BarDatum }[];
  metric: CostBarMetric;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  const per1k = costPer1kRequests(row.cost, row.requests);
  const per1m = costPer1MTokens(row.cost, row.tokens);

  return (
    <div className={`${CHART_TOOLTIP_CLASS} w-[min(15rem,calc(100vw-2.5rem))]`}>
      <div className="mb-2 flex min-w-0 items-center gap-2 border-b border-border pb-1.5">
        <ModelLogo id={row.full} size="xs" />
        <span className="min-w-0 break-all font-mono text-[11px] font-medium text-foreground">
          {row.full}
        </span>
      </div>
      <dl className="grid gap-1.5 text-[11px]">
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Known spend</dt>
          <dd className="font-mono font-medium text-chart-4 tabular-nums">{fmtMoney(row.cost)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Requests</dt>
          <dd className="font-mono text-edge-100 tabular-nums">{fmtInt(row.requests)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Tokens (in + out)</dt>
          <dd className="font-mono text-edge-200 tabular-nums">{fmtTokens(row.tokens)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">{metric === 'cost' ? 'Spend share' : 'Request share'}</dt>
          <dd className="font-mono text-primary tabular-nums">{fmtPct(row.sharePct, 1)}</dd>
        </div>
        <div className="flex justify-between gap-3 border-t border-border pt-1.5">
          <dt className="text-edge-400">Cost / 1K req</dt>
          <dd className="font-mono text-edge-200 tabular-nums">
            {per1k !== null ? fmtMoney(per1k) : '—'}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-edge-400">Cost / 1M tok</dt>
          <dd className="font-mono text-edge-200 tabular-nums">
            {per1m !== null ? fmtMoney(per1m) : '—'}
          </dd>
        </div>
      </dl>
    </div>
  );
}

export function ModelCostBar({
  rows,
  metric,
  loading,
}: {
  rows: ModelCostRow[];
  metric: CostBarMetric;
  loading?: boolean;
}) {
  const isNarrow = useSyncExternalStore(
    subscribeNarrowViewport,
    getNarrowViewportSnapshot,
    () => false,
  );

  const { bars, shown, total } = useMemo(() => {
    const ranked = [...rows]
      .filter((r) => (metric === 'cost' ? r.cost > 0 : r.requests > 0))
      .sort((a, b) => (metric === 'cost' ? b.cost - a.cost : b.requests - a.requests));
    const total = ranked.reduce((s, r) => s + (metric === 'cost' ? r.cost : r.requests), 0);
    const slice = ranked.slice(0, MAX_BARS);
    const bars: BarDatum[] = slice.map((r) => {
      const value = metric === 'cost' ? r.cost : r.requests;
      return {
        name: shortName(r.name),
        full: r.name,
        value,
        cost: r.cost,
        requests: r.requests,
        tokens: r.tokens,
        sharePct: total > 0 ? (value / total) * 100 : 0,
      };
    });
    const shown = bars.reduce((s, b) => s + b.value, 0);
    return { bars, shown, total };
  }, [rows, metric]);

  if (loading) return <ChartSkeleton height={260} />;
  if (!bars.length || total <= 0) {
    return (
      <ChartEmptyState
        title={metric === 'cost' ? 'No known cost in this window' : 'No requests in this window'}
        description={
          metric === 'cost'
            ? 'Models with priced usage will appear here. Unknown cost is excluded, never zero.'
            : undefined
        }
      />
    );
  }

  const barColor = metric === 'cost' ? PALETTE.cost : PALETTE.requests;
  const shownPct = total > 0 ? (shown / total) * 100 : 0;
  const maxLabelChars = isNarrow ? 14 : 22;

  return (
    <div className="min-w-0">
      <ChartContainer
        config={{
          value: {
            label: metric === 'cost' ? 'Known cost' : 'Requests',
            color: barColor,
          },
        }}
        className="aspect-auto w-full min-w-0"
        style={{ height: Math.max(200, bars.length * 36 + 34) }}
      >
        <BarChart
          layout="vertical"
          data={bars}
          margin={{ top: 4, right: isNarrow ? 10 : 18, left: isNarrow ? 0 : 4, bottom: 4 }}
          barSize={15}
        >
          <CartesianGrid stroke={GRID_STROKE} strokeDasharray="3 6" horizontal={false} />
          <YAxis
            type="category"
            dataKey="name"
            tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
            tickFormatter={(value: string) =>
              value.length > maxLabelChars ? `${value.slice(0, maxLabelChars - 2)}…` : value
            }
            tickLine={false}
            axisLine={false}
            width={isNarrow ? 98 : 150}
          />
          <XAxis
            type="number"
            tick={isNarrow ? { ...TICK, fontSize: 9.5 } : TICK}
            tickLine={false}
            axisLine={false}
            tickCount={isNarrow ? 4 : undefined}
            allowDecimals={metric === 'cost'}
            tickFormatter={(v: number) =>
              metric === 'cost' ? fmtMoney(Number(v)) : fmtInt(Number(v))
            }
          />
          <ChartTooltip
            cursor={{ fill: 'rgba(255, 255, 255, 0.04)' }}
            content={<ModelCostTooltip metric={metric} />}
          />
          <Bar
            dataKey="value"
            name={metric === 'cost' ? 'Known cost' : 'Requests'}
            radius={0}
            isAnimationActive={false}
          >
            {bars.map((r, i) => (
              <Cell key={r.full} fill={barColor} fillOpacity={Math.max(0.45, 1 - i * 0.055)} />
            ))}
          </Bar>
        </BarChart>
      </ChartContainer>
      <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-[11px] text-edge-400">
        <span>
          Top <span className="font-mono text-edge-200 tabular-nums">{bars.length}</span> of{' '}
          <span className="font-mono text-edge-200 tabular-nums">{rows.length}</span> models
        </span>
        <span>
          Shown{' '}
          <span className="font-mono font-medium text-edge-100 tabular-nums">
            {metric === 'cost' ? fmtMoney(shown) : `${fmtInt(shown)} req`}
          </span>{' '}
          of{' '}
          <span className="font-mono text-edge-200 tabular-nums">
            {metric === 'cost' ? fmtMoney(total) : `${fmtInt(total)} req`}
          </span>{' '}
          (<span className="font-mono text-primary tabular-nums">{fmtPct(shownPct, 1)}</span>)
        </span>
      </div>
    </div>
  );
}
