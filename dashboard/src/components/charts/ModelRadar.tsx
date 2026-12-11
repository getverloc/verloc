// Multi-Metric Model Comparison Matrix (replaces distorted radar polygon).
// Small-multiples horizontal bullet bars inside a sortable enterprise table:
// preserves true linear magnitude and explicit polarity (lower latency & error
// rate are better; higher cache hit % is better). Exported as `ModelRadar` for
// seamless import compatibility.

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Download } from 'lucide-react';
import { fmtInt, fmtMoney, fmtMs, fmtPct, fmtTokens } from '../../api';
import { ModelLogo } from '../EntityLogo';
import { Button } from '../ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { ChartEmptyState, ChartSkeleton } from './shared';
import { cacheHitRatio, costPer1MTokens, exportCsv, PALETTE, shortName } from './config';

export interface ModelFootprint {
  name: string;
  requests: number;
  errors: number;
  cost: number;
  latencyMs: number;
  tokens: number;
  images: number;
  tokIn?: number;
  tokOut?: number;
  tokCache?: number;
  unknownCost?: number;
}

type SortKey = 'name' | 'requests' | 'cost' | 'costPer1M' | 'latencyMs' | 'cacheHit' | 'errorRate';
type SortDir = 'asc' | 'desc';

interface EnrichedModel {
  raw: ModelFootprint;
  costPer1M: number | null;
  cacheHit: number | null;
  errorRate: number | null;
}

function latencyTone(ms: number): { bar: string; text: string } {
  if (ms <= 0) return { bar: 'transparent', text: 'text-edge-500' };
  if (ms < 1000) return { bar: '#34d399', text: 'text-emerald-400' };
  if (ms < 3000) return { bar: '#fbbf24', text: 'text-amber-300' };
  return { bar: '#fb7185', text: 'text-rose-400' };
}

function errorTone(pct: number): { bar: string; text: string } {
  if (pct <= 0) return { bar: '#34d399', text: 'text-emerald-400' };
  if (pct <= 5) return { bar: '#fbbf24', text: 'text-amber-300' };
  return { bar: '#fb7185', text: 'text-rose-400' };
}

function MetricBar({ pct, color }: { pct: number; color: string }) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="mt-1.5 h-1.5 w-full overflow-hidden bg-edge-800">
      <div
        className="h-full transition-all duration-150"
        style={{ width: `${clamped}%`, background: color }}
      />
    </div>
  );
}

export function ModelRadar({
  models,
  loading,
}: {
  models: ModelFootprint[];
  loading?: boolean;
}) {
  const [sortKey, setSortKey] = useState<SortKey>('requests');
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' || key === 'latencyMs' || key === 'errorRate' ? 'asc' : 'desc');
    }
  };

  const { sorted, peaks } = useMemo(() => {
    const filtered: EnrichedModel[] = models
      .filter((m) => Boolean(m.name) && m.name !== '(unknown)')
      .map((m) => ({
        raw: m,
        costPer1M: costPer1MTokens(m.cost, m.tokens),
        cacheHit: m.tokIn != null ? cacheHitRatio(m.tokCache ?? 0, m.tokIn) : null,
        errorRate: m.requests > 0 ? (m.errors / m.requests) * 100 : null,
      }));

    const peaks = {
      requests: Math.max(...filtered.map((r) => r.raw.requests), 1),
      cost: Math.max(...filtered.map((r) => r.raw.cost), 0),
      costPer1M: Math.max(...filtered.map((r) => r.costPer1M ?? 0), 0),
      latencyMs: Math.max(...filtered.map((r) => r.raw.latencyMs), 0),
      errorRate: Math.max(...filtered.map((r) => r.errorRate ?? 0), 5),
    };

    const numVal = (r: EnrichedModel, key: Exclude<SortKey, 'name'>): number => {
      switch (key) {
        case 'requests':
          return r.raw.requests;
        case 'cost':
          return r.raw.cost;
        case 'costPer1M':
          return r.costPer1M ?? -1;
        case 'latencyMs':
          return r.raw.latencyMs > 0 ? r.raw.latencyMs : Number.POSITIVE_INFINITY;
        case 'cacheHit':
          return r.cacheHit ?? -1;
        case 'errorRate':
          return r.errorRate ?? -1;
      }
    };

    const sorted = [...filtered].sort((a, b) => {
      if (sortKey === 'name') {
        const cmp = a.raw.name.localeCompare(b.raw.name);
        return sortDir === 'asc' ? cmp : -cmp;
      }
      const av = numVal(a, sortKey);
      const bv = numVal(b, sortKey);
      if (av === bv) return b.raw.requests - a.raw.requests;
      return sortDir === 'asc' ? av - bv : bv - av;
    });

    return { sorted, peaks };
  }, [models, sortKey, sortDir]);

  if (loading) return <ChartSkeleton height={240} />;
  if (!sorted.length) {
    return (
      <ChartEmptyState
        title="No models in this window"
        description="Per-model efficiency metrics will appear here once traffic is recorded."
      />
    );
  }

  const handleExportCsv = () => {
    exportCsv(
      'verloc-model-comparison.csv',
      [
        'model',
        'requests',
        'errors',
        'error_rate_pct',
        'known_spend_usd',
        'unknown_cost_requests',
        'cost_per_1m_tokens_usd',
        'tokens_total',
        'tokens_in',
        'tokens_out',
        'tokens_cached',
        'cache_hit_pct',
        'avg_latency_ms',
        'images',
      ],
      sorted.map((row) => {
        const m = row.raw;
        // Strict Verloc invariant: unknown/unpriced cost is left blank "", never written as 0.
        const knownCost = m.cost > 0 ? m.cost.toFixed(6) : '';
        return [
          m.name,
          m.requests,
          m.errors,
          row.errorRate !== null ? row.errorRate.toFixed(2) : '',
          knownCost,
          m.unknownCost ?? '',
          row.costPer1M !== null ? row.costPer1M.toFixed(6) : '',
          m.tokens,
          m.tokIn ?? '',
          m.tokOut ?? '',
          m.tokCache ?? '',
          row.cacheHit !== null ? row.cacheHit.toFixed(2) : '',
          m.latencyMs > 0 ? Math.round(m.latencyMs) : '',
          m.images,
        ];
      }),
    );
  };

  const renderSortHead = (key: SortKey, label: string, align: 'left' | 'right' = 'right') => {
    const active = sortKey === key;
    const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <TableHead
        className={align === 'right' ? 'text-right' : 'text-left'}
        aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          onClick={() => toggleSort(key)}
          className={`inline-flex items-center gap-1 text-[10.5px] font-medium tracking-[0.06em] uppercase transition-colors ${
            align === 'right' ? 'flex-row-reverse' : ''
          } ${active ? 'text-primary' : 'text-edge-400 hover:text-edge-100'}`}
        >
          <span>{label}</span>
          <Icon className="size-3 shrink-0" aria-hidden="true" />
        </button>
      </TableHead>
    );
  };

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-edge-400 tabular-nums">
          <span className="text-edge-200">{fmtInt(sorted.length)}</span>{' '}
          {sorted.length === 1 ? 'model' : 'models'} compared
        </span>
        <Button type="button" variant="outline" size="xs" onClick={handleExportCsv}>
          <Download aria-hidden="true" />
          Export CSV
        </Button>
      </div>

      <div className="min-w-0 overflow-hidden border border-border bg-edge-950">
        <Table className="text-[12px]">
          <TableHeader>
            <TableRow>
              {renderSortHead('name', 'Model', 'left')}
              {renderSortHead('requests', 'Requests')}
              {renderSortHead('cost', 'Known Spend')}
              {renderSortHead('costPer1M', '$/1M Tok')}
              {renderSortHead('latencyMs', 'Avg Latency')}
              {renderSortHead('cacheHit', 'Cache Hit %')}
              {renderSortHead('errorRate', 'Error Rate')}
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((row) => {
              const m = row.raw;
              const latStyle = latencyTone(m.latencyMs);
              const errStyle = errorTone(row.errorRate ?? 0);
              const costUnknown = m.cost <= 0 && (m.unknownCost ?? 0) > 0;

              return (
                <TableRow key={m.name}>
                  <TableCell className="max-w-[170px] sm:max-w-[230px]">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ModelLogo id={m.name} size="xs" />
                      <div className="min-w-0">
                        <div
                          className="truncate font-mono text-[12px] font-medium text-edge-100"
                          title={m.name}
                        >
                          {shortName(m.name)}
                        </div>
                        <div className="font-mono text-[10px] text-edge-500 tabular-nums">
                          {m.images > 0 && m.tokens === 0
                            ? `${fmtInt(m.images)} img`
                            : `${fmtTokens(m.tokens)} tok`}
                        </div>
                      </div>
                    </div>
                  </TableCell>

                  <TableCell className="min-w-[96px] text-right sm:min-w-[110px]">
                    <div className="font-mono font-medium text-edge-100 tabular-nums">
                      {fmtInt(m.requests)}
                    </div>
                    <MetricBar
                      pct={(m.requests / peaks.requests) * 100}
                      color={PALETTE.requests}
                    />
                  </TableCell>

                  <TableCell className="min-w-[100px] text-right sm:min-w-[115px]">
                    <div
                      className={`font-mono font-medium tabular-nums ${
                        costUnknown ? 'text-amber-300' : m.cost > 0 ? 'text-chart-4' : 'text-edge-500'
                      }`}
                    >
                      {costUnknown ? 'Unknown' : m.cost > 0 ? fmtMoney(m.cost) : '—'}
                    </div>
                    <MetricBar
                      pct={peaks.cost > 0 ? (m.cost / peaks.cost) * 100 : 0}
                      color={PALETTE.cost}
                    />
                  </TableCell>

                  <TableCell className="min-w-[96px] text-right sm:min-w-[105px]">
                    <div className="font-mono text-edge-200 tabular-nums">
                      {row.costPer1M !== null ? fmtMoney(row.costPer1M) : '—'}
                    </div>
                    <MetricBar
                      pct={
                        peaks.costPer1M > 0 && row.costPer1M !== null
                          ? (row.costPer1M / peaks.costPer1M) * 100
                          : 0
                      }
                      color={PALETTE.tokens}
                    />
                  </TableCell>

                  <TableCell className="min-w-[100px] text-right sm:min-w-[115px]">
                    <div className={`font-mono font-medium tabular-nums ${latStyle.text}`}>
                      {m.latencyMs > 0 ? fmtMs(m.latencyMs) : '—'}
                    </div>
                    <MetricBar
                      pct={
                        peaks.latencyMs > 0 && m.latencyMs > 0
                          ? (m.latencyMs / peaks.latencyMs) * 100
                          : 0
                      }
                      color={latStyle.bar}
                    />
                  </TableCell>

                  <TableCell className="min-w-[96px] text-right sm:min-w-[110px]">
                    <div
                      className={`font-mono font-medium tabular-nums ${
                        row.cacheHit !== null && row.cacheHit > 0
                          ? 'text-emerald-400'
                          : 'text-edge-400'
                      }`}
                    >
                      {row.cacheHit !== null ? fmtPct(row.cacheHit, 1) : '—'}
                    </div>
                    <MetricBar pct={row.cacheHit ?? 0} color={PALETTE.cache} />
                  </TableCell>

                  <TableCell className="min-w-[100px] text-right sm:min-w-[115px]">
                    <div className={`font-mono font-medium tabular-nums ${errStyle.text}`}>
                      {row.errorRate !== null ? fmtPct(row.errorRate, 1) : '—'}
                      {m.errors > 0 && (
                        <span className="ml-1 text-[10px] font-normal text-edge-400">
                          ({fmtInt(m.errors)})
                        </span>
                      )}
                    </div>
                    <MetricBar
                      pct={
                        row.errorRate !== null && row.errorRate > 0
                          ? Math.max(4, (row.errorRate / peaks.errorRate) * 100)
                          : 0
                      }
                      color={row.errorRate !== null && row.errorRate > 0 ? errStyle.bar : 'transparent'}
                    />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-[11px] text-edge-400">
        <span>
          Bars are linearly normalized per column peak (Cache Hit % uses absolute 0–100% scale).
        </span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px]">
          <span>Lower is better: Latency, Error Rate</span>
          <span className="text-edge-600" aria-hidden="true">·</span>
          <span>Higher is better: Cache Hit %</span>
        </span>
      </div>
    </div>
  );
}
