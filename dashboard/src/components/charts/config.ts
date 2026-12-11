// Shared chart palette, axis typography, and derived data-science helpers.
// Every metric helper enforces Verloc's strict invariants:
// - Unknown cost is never treated as $0 (free).
// - Cached input tokens are a subset of input tokens, never added twice.

export const PALETTE = {
  requests: '#2dd4bf',
  cost: '#fbbf24',
  errors: '#f46d7e',
  tokens: '#a78bfa',
  tokensIn: '#60a5fa',
  tokensOut: '#a78bfa',
  latency: '#60a5fa',
  ttft: '#a78bfa',
  p50: '#2dd4bf',
  p95: '#60a5fa',
  p99: '#fbbf24',
  cache: '#34d399',
  providers: ['#2dd4bf', '#60a5fa', '#a78bfa', '#fbbf24', '#f46d7e', '#34d399', '#38bdf8', '#c084fc'],
  models: ['#2dd4bf', '#60a5fa', '#a78bfa', '#fbbf24', '#f46d7e', '#34d399', '#38bdf8', '#c084fc'],
} as const;

export const GRID_STROKE = '#1c2531';

export const TICK = {
  fill: 'var(--color-edge-400)',
  fontSize: 10.5,
  fontFamily: 'var(--font-mono)',
} as const;

export const CHART_TOOLTIP_CLASS =
  'border border-edge-600 bg-popover px-3 py-2.5 text-[11px] text-popover-foreground shadow-[0_14px_32px_rgb(0_0_0/65%)]';

export function shortName(name: string): string {
  const parts = name.split('/');
  return parts.length > 1 ? parts.slice(-2).join('/') : name;
}

/** Cost per 1,000 priced requests. Returns null if spend is unknown or denominator is 0. */
export function costPer1kRequests(cost: number, pricedRequests: number): number | null {
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(pricedRequests) || pricedRequests <= 0) {
    return null;
  }
  return (cost / pricedRequests) * 1000;
}

/** Cost per 1,000,000 tokens (in + out). Returns null if spend is unknown or token count is 0. */
export function costPer1MTokens(cost: number, totalTokens: number): number | null {
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(totalTokens) || totalTokens <= 0) {
    return null;
  }
  return (cost / totalTokens) * 1_000_000;
}

/** Cache hit ratio (%) = tok_cache / tok_in * 100. Cached tokens are a subset of input tokens. */
export function cacheHitRatio(tokCache: number, tokIn: number): number | null {
  if (!Number.isFinite(tokIn) || tokIn <= 0) return null;
  const clamped = Math.max(0, Math.min(tokCache || 0, tokIn));
  return (clamped / tokIn) * 100;
}

/** Output-to-input token ratio (e.g. 0.42x). Returns null if input tokens are 0. */
export function outInRatio(tokOut: number, tokIn: number): number | null {
  if (!Number.isFinite(tokIn) || tokIn <= 0) return null;
  return Math.max(0, tokOut || 0) / tokIn;
}

/** Semantic latency bucket color: fast teal → mid blue → slow amber → tail rose. */
export function latencyBucketColor(boundMs: number | null): string {
  if (boundMs === null) return '#f46d7e';
  if (boundMs <= 500) return '#2dd4bf';
  if (boundMs <= 2000) return '#60a5fa';
  if (boundMs <= 10000) return '#fbbf24';
  return '#f46d7e';
}

export type CsvCell = string | number | null | undefined;

function escapeCsvField(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Serialize RFC-4180 CSV and trigger a clean client-side download. */
export function exportCsv(filename: string, headers: string[], rows: CsvCell[][]): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const lines = [
    headers.map(escapeCsvField).join(','),
    ...rows.map((row) => row.map(escapeCsvField).join(',')),
  ];
  const csv = `${lines.join('\r\n')}\r\n`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
