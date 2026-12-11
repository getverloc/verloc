import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  Copy,
  Gauge,
  Image as ImageIcon,
  Inbox,
  Info,
  Pause,
  Play,
  Radio,
  Repeat2,
  Zap,
} from 'lucide-react';
import {
  connectLive,
  fmtBytes,
  fmtDateTime,
  fmtInt,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtTokens,
  getRequests,
  type ReqRecord,
  type RequestPage,
  type TabProps,
} from '../api';
import type { HistoryFilter } from '../history-filters';
import { HistoryFilters } from '../components/HistoryFilters';
import { useHistoryFilters } from '../useHistoryFilters';
import { InlineError, KpiCard } from '../components/charts/shared';
import { ModelLogo, ProviderLogo } from '../components/EntityLogo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Pagination, PaginationContent, PaginationItem, PaginationNext, PaginationPrevious } from '@/components/ui/pagination';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

type TriageFilter = 'all' | 'errors' | 'streaming' | 'failovers' | 'unpriced';

function statusBadgeClass(status: number): string {
  if (status >= 200 && status < 300) return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400';
  if (status >= 400 && status < 500) return 'border-amber-500/30 bg-amber-500/10 text-amber-300';
  if (status >= 500) return 'border-rose-500/30 bg-rose-500/10 text-rose-400';
  return 'border-border bg-edge-950 text-edge-400';
}

function statusBarFill(status: number): string {
  if (status >= 200 && status < 300) return 'bg-emerald-400/80';
  if (status >= 400 && status < 500) return 'bg-amber-400/80';
  if (status >= 500) return 'bg-rose-400/85';
  return 'bg-edge-400/70';
}

function latencyBarTone(latMs: number, ratio: number): string {
  if (latMs >= 15_000 || (ratio >= 0.85 && latMs >= 5_000)) return 'bg-rose-400/80';
  if (latMs >= 5_000 || (ratio >= 0.65 && latMs >= 2_000)) return 'bg-amber-400/80';
  return 'bg-cyber-blue/75';
}

function outcomeLabel(r: ReqRecord): string {
  return r.outcome || (r.ok ? 'completed' : 'failed');
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function formatAudioUsage(r: ReqRecord): string | null {
  if (r.endpoint === 'audio/speech') {
    if (r.characters != null) return `${fmtInt(r.characters)} chars`;
    if (r.audio_bytes != null && r.audio_bytes > 0) return fmtBytes(r.audio_bytes);
    return null;
  }
  if (r.endpoint === 'audio/transcriptions') {
    if (r.audio_seconds != null) return `${r.audio_seconds.toFixed(2)}s`;
    return null;
  }
  if (r.characters != null) return `${fmtInt(r.characters)} chars`;
  if (r.audio_seconds != null) return `${r.audio_seconds.toFixed(2)}s`;
  if (r.audio_bytes != null && r.audio_bytes > 0) return fmtBytes(r.audio_bytes);
  return null;
}

function matchesLiveFilters(r: ReqRecord, f: HistoryFilter): boolean {
  if (f.model && r.model !== f.model) return false;
  if (f.backend && r.backend !== f.backend) return false;
  if (f.client_key_id && r.client_key_id !== f.client_key_id) return false;
  if (f.endpoint) {
    const ep = r.endpoint || 'unknown';
    if (ep !== f.endpoint) return false;
  }
  if (f.status) {
    if (f.status === 'ok' && !r.ok) return false;
    if (f.status === 'error' && r.ok) return false;
    if (f.status !== 'ok' && f.status !== 'error' && String(r.status) !== f.status) return false;
  }
  if (f.q) {
    const q = f.q.trim().toLowerCase();
    const hay = `${r.id} ${r.model} ${r.upstream} ${r.backend} ${r.client_name || ''} ${r.client_key_id || ''} ${r.upstream_request_id || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="combobox"], [role="textbox"]'));
}

function CopyIdButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error('Clipboard unavailable.');
    }
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      onClick={() => void copy()}
      aria-label={`Copy ${label}`}
      title={copied ? 'Copied' : `Copy ${label}`}
      className="shrink-0 text-edge-400 hover:text-foreground"
    >
      {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
    </Button>
  );
}

function CopyJsonButton({ record }: { record: ReqRecord }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(record, null, 2));
      setCopied(true);
      toast.success('Request diagnostic JSON copied.');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('Clipboard unavailable.');
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void copy()}
      className="shrink-0 font-mono text-[11px]"
    >
      {copied ? <Check className="size-3 text-emerald-400" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
      {copied ? 'Copied JSON' : 'Copy JSON'}
    </Button>
  );
}

function SkeletonRows({ rows = 8 }: { rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <TableRow key={i}>
          <TableCell><div className="space-y-1.5"><Skeleton className="h-3.5 w-32" /><Skeleton className="h-3 w-24" /></div></TableCell>
          <TableCell><Skeleton className="h-3.5 w-32" /></TableCell>
          <TableCell><Skeleton className="h-3.5 w-20" /></TableCell>
          <TableCell><Skeleton className="h-3.5 w-24" /></TableCell>
          <TableCell><Skeleton className="h-5 w-16" /></TableCell>
          <TableCell><div className="space-y-1.5"><Skeleton className="h-3.5 w-24" /><Skeleton className="h-1.5 w-24" /></div></TableCell>
          <TableCell><Skeleton className="h-3.5 w-24" /></TableCell>
          <TableCell className="text-right"><Skeleton className="ml-auto h-3.5 w-16" /></TableCell>
        </TableRow>
      ))}
    </>
  );
}

function ExecutionWaterfall({ record }: { record: ReqRecord }) {
  const latMs = Math.max(0, record.lat_ms || 0);
  const rawTtft = record.ttft_ms != null && record.ttft_ms > 0 ? record.ttft_ms : null;
  const ttftMs = rawTtft != null && latMs > 0 ? Math.min(rawTtft, latMs) : null;
  const genMs = ttftMs != null ? Math.max(0, latMs - ttftMs) : null;
  const ttftPct = ttftMs != null && latMs > 0 ? (ttftMs / latMs) * 100 : 0;
  const genPct = ttftMs != null && latMs > 0 ? Math.max(0, 100 - ttftPct) : 0;

  const attemptTimeline = useMemo(() => {
    const list = record.attempts ?? [];
    if (!list.length) return [];
    const totalAttemptMs = list.reduce((sum, a) => sum + Math.max(0, a.lat_ms || 0), 0);
    const scaleMs = Math.max(totalAttemptMs, latMs, 1);
    const out: {
      backend: string;
      upstream: string;
      status: number;
      outcome: string;
      lat_ms: number;
      index: number;
      startPct: number;
      widthPct: number;
    }[] = [];
    let offset = 0;
    for (let idx = 0; idx < list.length; idx++) {
      const a = list[idx];
      const dur = Math.max(0, a.lat_ms || 0);
      const startPct = Math.min((offset / scaleMs) * 100, 96);
      const rawWidth = (dur / scaleMs) * 100;
      const widthPct = Math.max(Math.min(rawWidth, 100 - startPct), dur > 0 ? 2 : 1);
      offset += dur;
      out.push({ ...a, index: idx + 1, startPct, widthPct });
    }
    return out;
  }, [record.attempts, latMs]);

  return (
    <section className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">
          Execution waterfall &amp; attempts
        </h3>
        <span className="font-mono text-[11px] tabular-nums text-edge-400">
          Total {fmtMs(record.lat_ms)}
        </span>
      </div>

      {/* TTFT vs Generation Time Breakdown */}
      <div className="min-w-0 border border-border bg-edge-950 p-3.5">
        {ttftMs != null && genMs != null ? (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1.5 text-edge-300">
                  <span className="size-2 bg-cyber-purple" aria-hidden="true" />
                  TTFT <span className="font-mono tabular-nums text-foreground">{fmtMs(ttftMs)}</span>
                  <span className="font-mono text-[10px] tabular-nums text-edge-400">({fmtPct(ttftPct, 0)})</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-edge-300">
                  <span className="size-2 bg-cyber-blue" aria-hidden="true" />
                  Generation <span className="font-mono tabular-nums text-foreground">{fmtMs(genMs)}</span>
                  <span className="font-mono text-[10px] tabular-nums text-edge-400">({fmtPct(genPct, 0)})</span>
                </span>
              </div>
              <span className="font-mono text-[11px] tabular-nums text-edge-400">
                {fmtMs(latMs)}
              </span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden bg-edge-800">
              <div
                className="h-full bg-cyber-purple transition-all"
                style={{ width: `${Math.max(ttftPct, 2)}%` }}
                title={`TTFT: ${fmtMs(ttftMs)} (${fmtPct(ttftPct, 1)})`}
              />
              {genMs > 0 && (
                <div
                  className="h-full border-l border-edge-950 bg-cyber-blue transition-all"
                  style={{ width: `${Math.max(genPct, 2)}%` }}
                  title={`Generation: ${fmtMs(genMs)} (${fmtPct(genPct, 1)})`}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-edge-400">
                {record.stream ? 'Stream latency (TTFT not recorded)' : 'End-to-end request latency'}
              </span>
              <span className="font-mono tabular-nums text-foreground">{fmtMs(record.lat_ms)}</span>
            </div>
            <div className="h-2 w-full overflow-hidden bg-edge-800">
              <div className={`h-full ${statusBarFill(record.status)}`} style={{ width: latMs > 0 ? '100%' : '0%' }} />
            </div>
          </div>
        )}
      </div>

      {/* Upstream Attempt Timeline */}
      {attemptTimeline.length > 0 ? (
        <div className="min-w-0 divide-y divide-border overflow-hidden border border-border bg-edge-950">
          {attemptTimeline.map((a) => (
            <div key={a.index} className="min-w-0 space-y-2 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 border border-border bg-edge-900 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-edge-400">
                    #{a.index}
                  </span>
                  <ProviderLogo name={a.backend} size="xs" />
                  <span className="shrink-0 text-xs font-medium text-foreground">{a.backend}</span>
                  <span className="shrink-0 text-edge-600">/</span>
                  <span className="min-w-0 truncate font-mono text-[11px] text-edge-300" title={a.upstream}>
                    {a.upstream}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className={`font-mono tabular-nums ${statusBadgeClass(a.status)}`}>
                    {a.status <= 0 ? 'ERR' : a.status}
                  </Badge>
                  <span className="text-[11px] text-edge-400">{a.outcome}</span>
                  <span className="min-w-[54px] shrink-0 text-right font-mono text-[11px] tabular-nums text-foreground">
                    {fmtMs(a.lat_ms)}
                  </span>
                </div>
              </div>
              <div className="relative h-2 w-full overflow-hidden bg-edge-800">
                <div
                  className={`absolute inset-y-0 ${statusBarFill(a.status)}`}
                  style={{ left: `${a.startPct}%`, width: `${a.widthPct}%` }}
                  title={`Attempt #${a.index} · ${a.backend} · ${fmtMs(a.lat_ms)}`}
                />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="border border-border bg-edge-950 px-3.5 py-3 text-xs text-edge-400">
          Upstream attempt breakdown was not recorded for this request.
        </p>
      )}
    </section>
  );
}

function RequestDetail({ record }: { record: ReqRecord }) {
  const isAudio = !!record.endpoint?.startsWith('audio/');
  const isImages = !!record.endpoint?.startsWith('images');
  const cacheShare = record.tok_in > 0 && record.tok_cache > 0 ? (record.tok_cache / record.tok_in) * 100 : null;
  const audioUsage = isAudio ? formatAudioUsage(record) : null;

  const usageHeadline = isAudio
    ? (audioUsage ?? 'Unknown')
    : record.usage_known
      ? fmtTokens(record.tok_in + record.tok_out)
      : 'Unknown';

  const metadataRows: { label: string; value: string; mono?: boolean; copyValue?: string }[] = [
    { label: 'Timestamp', value: fmtDateTime(record.ts), mono: true },
    { label: 'Endpoint', value: record.endpoint || 'Unknown / legacy', mono: true },
    { label: 'Model', value: record.model, mono: true },
    { label: 'Upstream model', value: record.upstream || 'Not recorded', mono: true },
    { label: 'Provider', value: record.backend || 'Unrouted' },
    { label: 'Client', value: record.client_name || record.client_key_id || 'Anonymous' },
    { label: 'Client IP', value: record.ip || '—', mono: true },
    { label: 'Upstream credential', value: record.key || '—', mono: true },
    { label: 'User agent', value: record.ua || '—' },
    ...(record.upstream_request_id
      ? [{ label: 'Upstream request ID', value: record.upstream_request_id, mono: true, copyValue: record.upstream_request_id }]
      : []),
  ];

  return (
    <div className="min-w-0 space-y-6">
      {record.err_msg && (
        <div
          role="alert"
          className="min-w-0 border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs leading-relaxed break-words text-rose-300"
        >
          {record.err_msg}
        </div>
      )}

      {/* Overview KPI Strip */}
      <section className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className={`font-mono tabular-nums ${statusBadgeClass(record.status)}`}>
            {record.status <= 0 ? 'No response' : record.status}
          </Badge>
          <Badge variant="secondary">{outcomeLabel(record)}</Badge>
          <Badge variant="outline" className="font-mono">{record.endpoint || 'unknown'}</Badge>
          {record.stream && (
            <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary">
              <Zap className="size-3" aria-hidden="true" />Stream
            </Badge>
          )}
          {!record.stream && (
            <Badge variant="outline">{record.endpoint === 'audio/speech' ? 'Audio' : 'JSON'}</Badge>
          )}
          {record.failover > 0 && (
            <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 font-mono text-amber-300">
              Failover ×{record.failover}
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">Latency</div>
            <div className="mt-1 font-mono text-base font-medium tabular-nums text-cyber-blue">{fmtMs(record.lat_ms)}</div>
          </div>
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">TTFT</div>
            <div className="mt-1 font-mono text-base font-medium tabular-nums text-cyber-purple">{fmtMs(record.ttft_ms)}</div>
          </div>
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">Known cost</div>
            <div className="mt-1 font-mono text-base font-medium tabular-nums text-amber-300">
              {record.cost_known ? fmtMoney(record.cost) : 'Unknown'}
            </div>
          </div>
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">{isAudio ? 'Audio usage' : 'Tokens'}</div>
            <div className="mt-1 font-mono text-base font-medium tabular-nums text-foreground">{usageHeadline}</div>
          </div>
        </div>
      </section>

      {/* Execution Waterfall & Attempts */}
      <ExecutionWaterfall record={record} />

      {/* Token & Media Breakdown */}
      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">
          Token &amp; media breakdown
        </h3>
        {!isAudio ? (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <div className="min-w-0 border border-border bg-edge-950 p-3">
              <div className="text-[11px] text-edge-400">Input tokens</div>
              <div className="mt-1 font-mono text-sm tabular-nums text-foreground">
                {record.usage_known ? fmtInt(record.tok_in) : 'Unknown'}
              </div>
            </div>
            <div className="min-w-0 border border-border bg-edge-950 p-3">
              <div className="text-[11px] text-edge-400">Output tokens</div>
              <div className="mt-1 font-mono text-sm tabular-nums text-foreground">
                {record.usage_known ? fmtInt(record.tok_out) : 'Unknown'}
              </div>
            </div>
            <div className="col-span-2 min-w-0 border border-border bg-edge-950 p-3 sm:col-span-1">
              <div className="text-[11px] text-edge-400">Cached input</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-1.5 font-mono text-sm tabular-nums text-primary">
                <span>{record.usage_known ? fmtInt(record.tok_cache) : 'Unknown'}</span>
                {cacheShare != null && (
                  <span className="text-[10px] text-edge-400">({fmtPct(cacheShare, 0)})</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {(record.endpoint === 'audio/speech' || record.characters != null) && (
              <div className="min-w-0 border border-border bg-edge-950 p-3">
                <div className="text-[11px] text-edge-400">Billed characters</div>
                <div className="mt-1 font-mono text-sm tabular-nums text-foreground">
                  {record.characters != null ? fmtInt(record.characters) : 'Unknown'}
                </div>
              </div>
            )}
            {(record.endpoint === 'audio/speech' || (record.audio_bytes != null && record.audio_bytes > 0)) && (
              <div className="min-w-0 border border-border bg-edge-950 p-3">
                <div className="text-[11px] text-edge-400">Audio size</div>
                <div className="mt-1 font-mono text-sm tabular-nums text-foreground">
                  {record.audio_bytes != null ? fmtBytes(record.audio_bytes) : 'Unknown'}
                </div>
              </div>
            )}
            {(record.endpoint === 'audio/transcriptions' || record.audio_seconds != null) && (
              <div className="min-w-0 border border-border bg-edge-950 p-3">
                <div className="text-[11px] text-edge-400">Audio duration</div>
                <div className="mt-1 font-mono text-sm tabular-nums text-foreground">
                  {record.audio_seconds != null ? `${record.audio_seconds.toFixed(2)}s` : 'Unknown'}
                </div>
              </div>
            )}
            <div className="min-w-0 border border-border bg-edge-950 p-3">
              <div className="text-[11px] text-edge-400">Usage source</div>
              <div className="mt-1 font-mono text-xs break-words text-edge-200">{record.usage_source || 'Unknown'}</div>
            </div>
          </div>
        )}

        {(isImages || record.media_tokens) && (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {isImages && (
              <div className="min-w-0 border border-border bg-edge-950 p-3">
                <div className="text-[11px] text-edge-400">Generated images</div>
                <div className="mt-1 font-mono text-sm tabular-nums text-rose-300">
                  {record.images_known ? fmtInt(record.images ?? 0) : 'Unknown'}
                </div>
              </div>
            )}
            {record.media_tokens && (
              <div className="min-w-0 border border-border bg-edge-950 p-3">
                <div className="text-[11px] text-edge-400">Multimodal tokens (text / image)</div>
                <div className="mt-1 font-mono text-xs break-words tabular-nums text-edge-200">
                  In {fmtInt(record.media_tokens.text_input)} / {fmtInt(record.media_tokens.image_input)} · Out {fmtInt(record.media_tokens.text_output)} / {fmtInt(record.media_tokens.image_output)}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Cost & Pricing Snapshot */}
      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">
          Cost &amp; pricing snapshot
        </h3>
        <div className="grid grid-cols-2 gap-2.5">
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">Recorded cost</div>
            <div className="mt-1 font-mono text-sm tabular-nums text-amber-300">
              {record.cost_known ? fmtMoney(record.cost) : 'Unknown'}
            </div>
          </div>
          <div className="min-w-0 border border-border bg-edge-950 p-3">
            <div className="text-[11px] text-edge-400">Cost source</div>
            <div className="mt-1 font-mono text-xs break-words text-edge-200">
              {record.cost_source || (record.cost_known ? 'Calculated (legacy)' : 'Unknown')}
            </div>
          </div>
        </div>
        {record.price_snapshot && (
          <details className="min-w-0 overflow-hidden border border-border bg-edge-950">
            <summary className="cursor-pointer px-3.5 py-2.5 text-xs font-medium text-amber-300">
              Request-time pricing snapshot (USD)
            </summary>
            <pre className="max-w-full overflow-x-auto border-t border-border p-3.5 font-mono text-[11px] leading-relaxed text-edge-300">
              {JSON.stringify(record.price_snapshot, null, 2)}
            </pre>
          </details>
        )}
      </section>

      {/* Client & Request Metadata */}
      <section className="min-w-0 space-y-3 border-t border-border pt-5">
        <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">
          Client &amp; request metadata
        </h3>
        <dl className="grid min-w-0 gap-x-5 gap-y-0.5 sm:grid-cols-2">
          {metadataRows.map((row) => (
            <div key={row.label} className="min-w-0 space-y-1 border-b border-border py-2.5">
              <dt className="text-[11px] text-edge-400">{row.label}</dt>
              <dd className={`flex min-w-0 items-center justify-between gap-2 text-xs leading-relaxed break-all text-edge-100 ${row.mono ? 'font-mono tabular-nums' : ''}`}>
                <span className="min-w-0">{row.value}</span>
                {row.copyValue && <CopyIdButton value={row.copyValue} label={row.label} />}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

export default function Requests({ range, rangeAnchor }: TabProps) {
  const { filters, setFilters, params, refreshWindow } = useHistoryFilters(range, rangeAnchor);
  const [result, setResult] = useState<{ requestKey: { scope: string }; data: RequestPage | null; error: string } | null>(null);
  const query = params.toString();
  const [page, setPage] = useState({ query, cursor: '', previous: [] as string[] });
  if (page.query !== query) setPage({ query, cursor: '', previous: [] });
  const { cursor, previous } = page.query === query ? page : { cursor: '', previous: [] as string[] };

  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<ReqRecord | null>(null);
  const [liveTail, setLiveTail] = useState(true);
  const [liveState, setLiveState] = useState<{ key: string; rows: ReqRecord[] }>({ key: '', rows: [] });
  const [triage, setTriage] = useState<TriageFilter>('all');
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());

  const scope = JSON.stringify([query, cursor, refresh]);
  const requestKey = useMemo(() => ({ scope }), [scope]);
  const current = result?.requestKey === requestKey ? result : null;
  const data = current?.data ?? null;
  const error = current?.error ?? '';
  const busy = current === null;

  useEffect(() => {
    const ac = new AbortController();
    const request = new URLSearchParams(query);
    request.set('limit', '50');
    if (cursor) request.set('cursor', cursor);
    getRequests(request, ac.signal)
      .then((res) => { if (!ac.signal.aborted) setResult({ requestKey, data: res, error: '' }); })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setResult({ requestKey, data: null, error: e instanceof Error ? e.message : 'Could not load requests' });
        }
      });
    return () => ac.abort();
  }, [query, cursor, requestKey]);

  const canLiveTail = range.to === null && !filters.until && !cursor;
  const liveActive = liveTail && canLiveTail;

  useEffect(() => {
    if (!liveActive) return;
    const close = connectLive({
      onReq: (rec) => {
        if (!matchesLiveFilters(rec, filters)) return;
        setLiveState((prev) => {
          const base = prev.key === scope ? prev.rows : [];
          if (base.some((existing) => existing.id === rec.id)) return prev;
          return { key: scope, rows: [rec, ...base].slice(0, 25) };
        });
      },
    });
    return () => close();
  }, [liveActive, filters, scope]);

  const liveRows = useMemo(
    () => (liveState.key === scope ? liveState.rows : []),
    [liveState, scope],
  );
  const liveIdSet = useMemo(() => new Set(liveRows.map((r) => r.id)), [liveRows]);

  const rows = useMemo(() => {
    const base = data?.requests ?? [];
    if (!liveRows.length) return base;
    const baseIds = new Set(base.map((r) => r.id));
    const novel = liveRows.filter((r) => !baseIds.has(r.id));
    return [...novel, ...base];
  }, [data, liveRows]);

  const triageCounts = useMemo(() => {
    let errors = 0;
    let streaming = 0;
    let failovers = 0;
    let unpriced = 0;
    let totalRetries = 0;
    for (const r of rows) {
      if (!r.ok) errors += 1;
      if (r.stream) streaming += 1;
      if (r.failover > 0) {
        failovers += 1;
        totalRetries += r.failover;
      }
      if (!r.cost_known) unpriced += 1;
    }
    return { all: rows.length, errors, streaming, failovers, unpriced, totalRetries };
  }, [rows]);

  const visibleRows = useMemo(() => {
    if (triage === 'all') return rows;
    if (triage === 'errors') return rows.filter((r) => !r.ok);
    if (triage === 'streaming') return rows.filter((r) => r.stream);
    if (triage === 'failovers') return rows.filter((r) => r.failover > 0);
    return rows.filter((r) => !r.cost_known);
  }, [rows, triage]);

  const latStats = useMemo(() => {
    const vals = rows
      .map((r) => r.lat_ms)
      .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
    return {
      count: vals.length,
      p50: percentile(vals, 50),
      p95: percentile(vals, 95),
    };
  }, [rows]);

  const maxPageLatency = useMemo(
    () => visibleRows.reduce((max, r) => Math.max(max, r.lat_ms || 0), 0),
    [visibleRows],
  );

  // Keyboard row navigation: j/ArrowDown, k/ArrowUp, Enter to inspect, Escape to close.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === 'Escape') {
        if (selected) {
          e.preventDefault();
          setSelected(null);
        } else if (focusedId) {
          setFocusedId(null);
        }
        return;
      }

      if (visibleRows.length === 0) return;

      if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault();
        const anchorId = selected?.id ?? focusedId;
        const idx = anchorId ? visibleRows.findIndex((r) => r.id === anchorId) : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(visibleRows.length - 1, idx + 1);
        const nextRow = visibleRows[nextIdx];
        setFocusedId(nextRow.id);
        if (selected) setSelected(nextRow);
        rowRefs.current.get(nextRow.id)?.scrollIntoView({ block: 'nearest' });
        return;
      }

      if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault();
        const anchorId = selected?.id ?? focusedId;
        const idx = anchorId ? visibleRows.findIndex((r) => r.id === anchorId) : visibleRows.length;
        const nextIdx = idx <= 0 ? 0 : idx - 1;
        const nextRow = visibleRows[nextIdx];
        setFocusedId(nextRow.id);
        if (selected) setSelected(nextRow);
        rowRefs.current.get(nextRow.id)?.scrollIntoView({ block: 'nearest' });
        return;
      }

      if (e.key === 'Enter' && !selected && focusedId) {
        const hit = visibleRows.find((r) => r.id === focusedId);
        if (hit) {
          e.preventDefault();
          setSelected(hit);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visibleRows, focusedId, selected]);

  const summary = data?.summary;
  const successRate = summary && summary.requests > 0
    ? ((summary.requests - summary.errors) / summary.requests) * 100
    : null;
  const errRate = summary && summary.requests > 0
    ? (summary.errors / summary.requests) * 100
    : 0;
  const cachePct = summary && summary.tok_in > 0
    ? (summary.tok_cache / summary.tok_in) * 100
    : null;
  const pricedReq = summary ? Math.max(0, summary.requests - summary.unknown_cost) : 0;
  const pricedCoveragePct = summary && summary.requests > 0 ? (pricedReq / summary.requests) * 100 : null;

  const refreshAll = () => {
    refreshWindow();
    setPage({ query, cursor: '', previous: [] });
    setLiveState({ key: '', rows: [] });
    setRefresh((v) => v + 1);
  };
  const canPrev = previous.length > 0;

  const triageOptions: { id: TriageFilter; label: string; count: number; tone?: string }[] = [
    { id: 'all', label: 'All', count: triageCounts.all },
    { id: 'errors', label: 'Errors', count: triageCounts.errors, tone: triageCounts.errors > 0 ? 'text-rose-400' : undefined },
    { id: 'streaming', label: 'Streaming', count: triageCounts.streaming, tone: triageCounts.streaming > 0 ? 'text-primary' : undefined },
    { id: 'failovers', label: 'Failovers', count: triageCounts.failovers, tone: triageCounts.failovers > 0 ? 'text-amber-300' : undefined },
    { id: 'unpriced', label: 'Unpriced', count: triageCounts.unpriced, tone: triageCounts.unpriced > 0 ? 'text-amber-300' : undefined },
  ];

  return (
    <div className="min-w-0 space-y-6">
      <Card className="min-w-0">
        <CardHeader className="border-b border-border">
          <CardTitle>Filter retained requests</CardTitle>
          <CardDescription>
            Durable metadata retained indefinitely. Totals cover every matching request with available detail, not just this page. Prompts, completions, and credentials are never logged.
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0">
          <HistoryFilters filters={filters} onChange={setFilters} busy={busy} onRefresh={refreshAll} />
        </CardContent>
      </Card>

      {error && <InlineError message={error} onRetry={() => setRefresh((v) => v + 1)} />}

      {/* Tier 1: Executive KPI cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:gap-6 xl:grid-cols-4">
        <KpiCard
          label="Matched Requests"
          value={summary ? fmtInt(summary.requests) : '—'}
          badge={
            successRate !== null ? (
              <span
                className={`border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                  successRate >= 99
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                    : successRate >= 95
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                }`}
              >
                {fmtPct(successRate, 1)} ok
              </span>
            ) : undefined
          }
          sub={
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
              <span className={summary && summary.errors > 0 ? 'text-rose-400' : 'text-edge-300'}>
                {summary ? `${fmtInt(summary.errors)} errors` : 'Retained detail'}
              </span>
              <span className="text-edge-500">
                {data ? `${fmtInt(rows.length)} loaded` : '—'}
              </span>
            </div>
          }
        />

        <KpiCard
          label="Known Spend"
          value={summary ? fmtMoney(summary.cost) : '—'}
          accent="text-amber-300"
          badge={
            summary && summary.unknown_cost > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex cursor-help items-center gap-1 border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] text-amber-300 tabular-nums" />
                  }
                >
                  <Info className="size-3 shrink-0" aria-hidden="true" />
                  {fmtInt(summary.unknown_cost)} unpriced
                </TooltipTrigger>
                <TooltipContent>
                  {fmtInt(summary.unknown_cost)} matching requests lack token counts or model pricing and are excluded from known spend (never counted as $0).
                </TooltipContent>
              </Tooltip>
            ) : pricedCoveragePct !== null ? (
              <span className="border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10.5px] text-emerald-400 tabular-nums">
                {fmtPct(pricedCoveragePct, 0)} priced
              </span>
            ) : undefined
          }
          sub={
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
              <span className="text-edge-300">
                {summary && pricedReq > 0 ? `${fmtMoney((summary.cost / pricedReq) * 1000)} / 1K req` : 'Priced requests'}
              </span>
              <span className="text-edge-500">
                {summary ? `${fmtInt(pricedReq)} priced` : '—'}
              </span>
            </div>
          }
        />

        <KpiCard
          label="Latency p95"
          value={
            latStats.count > 0
              ? fmtMs(latStats.p95)
              : summary
                ? fmtMs(summary.avg_latency_ms)
                : '—'
          }
          accent={latStats.p95 >= 10_000 ? 'text-rose-400' : 'text-cyber-blue'}
          badge={
            <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-300">
              {latStats.count > 0 ? 'page p95' : 'avg'}
            </span>
          }
          sub={
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
              <span>
                <span className="text-edge-500">p50</span>{' '}
                <span className="text-primary">{latStats.count > 0 ? fmtMs(latStats.p50) : '—'}</span>
              </span>
              <span>
                <span className="text-edge-500">avg</span>{' '}
                <span className="text-edge-200">{summary ? fmtMs(summary.avg_latency_ms) : '—'}</span>
              </span>
            </div>
          }
        />

        <KpiCard
          label="Token Throughput"
          value={summary ? fmtTokens(summary.tok_in + summary.tok_out) : '—'}
          badge={
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={`inline-flex cursor-help items-center gap-1 border px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                      cachePct !== null && cachePct > 0
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                        : 'border-border bg-edge-950 text-edge-400'
                    }`}
                  />
                }
              >
                {cachePct !== null ? `${fmtPct(cachePct, 1)} cache` : '— cache'}
              </TooltipTrigger>
              <TooltipContent>
                Cached input tokens ({summary ? fmtTokens(summary.tok_cache) : '0'}) are a subset of input tokens ({summary ? fmtTokens(summary.tok_in) : '0'}) and are never double-counted.
              </TooltipContent>
            </Tooltip>
          }
          sub={
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
              <span className="text-edge-300">
                {summary ? `${fmtTokens(summary.tok_in)} in · ${fmtTokens(summary.tok_out)} out` : 'Input + output'}
              </span>
              <span className="text-primary">
                {summary ? `${fmtTokens(summary.tok_cache)} cache` : '—'}
              </span>
            </div>
          }
        />
      </div>

      {/* Tier 2: Compact secondary operational telemetry strip */}
      <div className="frame-fade min-w-0 space-y-3 border border-border bg-card px-4 py-3 text-[12px]">
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <AlertTriangle
              className={`size-3.5 shrink-0 ${summary && summary.errors > 0 ? 'text-rose-400' : 'text-emerald-400'}`}
              aria-hidden="true"
            />
            <span className="text-edge-400">Errors</span>
            <span
              className={`font-mono font-medium tabular-nums ${
                summary && summary.errors > 0 ? 'text-rose-400' : 'text-emerald-400'
              }`}
            >
              {summary ? fmtInt(summary.errors) : '—'}
            </span>
            {summary && summary.requests > 0 && (
              <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                ({fmtPct(errRate, 2)})
              </span>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <Repeat2
              className={`size-3.5 shrink-0 ${triageCounts.failovers > 0 ? 'text-amber-300' : 'text-edge-500'}`}
              aria-hidden="true"
            />
            <span className="text-edge-400">Failovers / retries</span>
            <span
              className={`font-mono font-medium tabular-nums ${
                triageCounts.failovers > 0 ? 'text-amber-300' : 'text-edge-200'
              }`}
            >
              {fmtInt(triageCounts.failovers)}
            </span>
            {triageCounts.totalRetries > 0 && (
              <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                ({fmtInt(triageCounts.totalRetries)} retries on page)
              </span>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <Gauge className="size-3.5 shrink-0 text-cyber-purple" aria-hidden="true" />
            <span className="text-edge-400">Avg TTFT</span>
            <span className="font-mono font-medium text-cyber-purple tabular-nums">
              {summary ? fmtMs(summary.avg_ttft_ms) : '—'}
            </span>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <Info
              className={`size-3.5 shrink-0 ${summary && summary.unknown_usage > 0 ? 'text-amber-300' : 'text-edge-500'}`}
              aria-hidden="true"
            />
            <span className="text-edge-400">Unmetered</span>
            <span
              className={`font-mono font-medium tabular-nums ${
                summary && summary.unknown_usage > 0 ? 'text-amber-300' : 'text-edge-200'
              }`}
            >
              {summary ? fmtInt(summary.unknown_usage) : '—'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-border/60 pt-2.5">
          {summary && (summary.images > 0 || summary.unknown_images > 0) ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <ImageIcon className="size-3.5 shrink-0 text-rose-300" aria-hidden="true" />
              <span className="text-edge-400">Images</span>
              <span className="font-mono font-medium text-rose-300 tabular-nums">
                {fmtInt(summary.images)}
              </span>
              {summary.unknown_images > 0 && (
                <span className="font-mono text-[11px] text-edge-500 tabular-nums">
                  (+{fmtInt(summary.unknown_images)}?)
                </span>
              )}
            </div>
          ) : (
            <span />
          )}

          <span className="font-mono text-[11px] text-edge-500 tabular-nums">
            {data ? `${fmtInt(data.total)} matched` : 'Querying…'}
          </span>
        </div>
      </div>

      {/* Request Ledger Card */}
      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="border-b border-border py-4">
          <CardTitle>Request ledger</CardTitle>
          <CardDescription>
            {data
              ? `${fmtInt(data.total)} matches · page ${previous.length + 1} · up to 50 records`
              : 'Loading retained metadata…'}{' '}
            · Select any row to inspect execution waterfall and attempts.
          </CardDescription>
          <CardAction className="@md/card-header:self-center">
            <div className="flex flex-wrap items-center gap-2">
              {canLiveTail ? (
                <>
                  <Badge
                    variant="outline"
                    className={
                      liveActive
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                        : 'border-border bg-edge-950 text-edge-400'
                    }
                  >
                    <Radio className="size-3" aria-hidden="true" />
                    {liveActive ? 'Live tail' : 'Tail paused'}
                    {liveRows.length > 0 && (
                      <span className="font-mono tabular-nums">+{liveRows.length}</span>
                    )}
                  </Badge>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setLiveTail((v) => !v)}
                  >
                    {liveTail ? <Pause className="size-3.5" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
                    {liveTail ? 'Pause tail' : 'Resume tail'}
                  </Button>
                </>
              ) : (
                <Badge variant="outline" className="border-border bg-edge-950 text-edge-400">
                  {cursor ? `Historical · Page ${previous.length + 1}` : 'Fixed range'}
                </Badge>
              )}
            </div>
          </CardAction>
        </CardHeader>

        {/* 1-click quick triage toolbar + keyboard navigation hint */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-edge-950/70 px-4 py-2.5 sm:px-5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick triage filter">
            {triageOptions.map((chip) => {
              const active = triage === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTriage(chip.id)}
                  className={`inline-flex items-center gap-1.5 border px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-edge-600 bg-edge-800 text-foreground'
                      : 'border-border bg-edge-950 text-edge-400 hover:bg-edge-900 hover:text-edge-200'
                  }`}
                >
                  <span>{chip.label}</span>
                  <span className={`tabular-nums ${active ? 'text-primary' : (chip.tone || 'text-edge-500')}`}>
                    {fmtInt(chip.count)}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2.5">
            {triage !== 'all' && (
              <span className="font-mono text-[11px] text-edge-400 tabular-nums">
                Showing {fmtInt(visibleRows.length)} of {fmtInt(rows.length)}
              </span>
            )}
            <span
              className="hidden items-center gap-1.5 border border-border bg-edge-950 px-2 py-1 font-mono text-[10.5px] text-edge-400 md:inline-flex"
              title="Keyboard row navigation: j / k or arrows to move, Enter to inspect, Esc to close"
            >
              j/k · ↵
            </span>
          </div>
        </div>

        <CardContent className="min-w-0 overflow-x-auto px-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time / request</TableHead>
                <TableHead>Model &amp; mode</TableHead>
                <TableHead>Provider</TableHead>
                <TableHead>Client</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Latency / TTFT</TableHead>
                <TableHead>Usage</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {busy && <SkeletonRows />}
              {!busy && !error && visibleRows.map((r) => {
                const isAudio = !!r.endpoint?.startsWith('audio/');
                const audioUsage = isAudio ? formatAudioUsage(r) : null;
                const usageText = isAudio
                  ? (audioUsage ?? 'Unknown')
                  : (r.usage_known ? `${fmtTokens(r.tok_in)} / ${fmtTokens(r.tok_out)}` : 'Unknown');
                const usageKnown = isAudio ? audioUsage !== null : !!r.usage_known;
                const latRatio = maxPageLatency > 0 ? Math.min(1, (r.lat_ms || 0) / maxPageLatency) : 0;
                const isLiveRow = liveIdSet.has(r.id);
                const isFocused = focusedId === r.id || selected?.id === r.id;

                return (
                  <TableRow
                    key={r.ts + r.id}
                    ref={(el) => {
                      if (el) rowRefs.current.set(r.id, el);
                      else rowRefs.current.delete(r.id);
                    }}
                    data-state={isFocused ? 'selected' : undefined}
                    className={`cursor-pointer transition-colors ${
                      isFocused
                        ? 'bg-edge-800 hover:bg-edge-800'
                        : 'hover:bg-edge-900/75'
                    }`}
                    onClick={() => {
                      setFocusedId(r.id);
                      setSelected(r);
                    }}
                  >
                    <TableCell className={isFocused ? 'border-l-2 border-l-primary' : undefined}>
                      <div className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-edge-300">
                        <span>{fmtDateTime(r.ts)}</span>
                        {isLiveRow && (
                          <span className="border border-emerald-500/30 bg-emerald-500/10 px-1 py-0.5 text-[9px] font-medium tracking-wider text-emerald-400 uppercase">
                            live
                          </span>
                        )}
                      </div>
                      <Button
                        variant="link"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setFocusedId(r.id);
                          setSelected(r);
                        }}
                        className="mt-0.5 h-auto max-w-44 justify-start truncate p-0 font-mono text-[11px] text-primary"
                        title={`Inspect request ${r.id}`}
                      >
                        {r.id}
                      </Button>
                    </TableCell>

                    <TableCell className="max-w-60" title={r.model}>
                      <div className="flex min-w-0 items-center gap-2">
                        <ModelLogo id={r.model} upstream={r.upstream} backend={r.backend} size="xs" />
                        <div className="truncate font-mono text-xs text-foreground">{r.model}</div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-edge-400">
                          {r.endpoint || 'unknown'}
                        </span>
                        {r.stream && (
                          <Badge variant="outline" className="min-h-4 border-primary/25 bg-primary/8 px-1.5 py-0 text-[9.5px] text-primary">
                            Stream
                          </Badge>
                        )}
                        {r.failover > 0 && (
                          <Badge variant="outline" className="min-h-4 border-amber-500/30 bg-amber-500/10 px-1.5 py-0 font-mono text-[9.5px] text-amber-300">
                            ×{r.failover} retry
                          </Badge>
                        )}
                        {r.images_known && (
                          <span className="font-mono text-[10px] text-rose-300">{r.images ?? 0} img</span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="text-xs text-edge-300">
                      {r.backend ? (
                        <div className="flex items-center gap-2">
                          <ProviderLogo name={r.backend} size="xs" />
                          <span className="truncate font-mono text-xs">{r.backend}</span>
                        </div>
                      ) : (
                        <span className="text-edge-500">Unrouted</span>
                      )}
                    </TableCell>

                    <TableCell
                      className="max-w-36 truncate text-xs text-edge-300"
                      title={r.client_name || r.client_key_id || 'Anonymous'}
                    >
                      {r.client_name || r.client_key_id || <span className="text-edge-500">Anonymous</span>}
                    </TableCell>

                    <TableCell>
                      <Badge variant="outline" className={`font-mono tabular-nums ${statusBadgeClass(r.status)}`}>
                        {r.status <= 0 ? 'ERR' : r.status}
                      </Badge>
                      <div className="mt-1 text-[11px] text-edge-400">{outcomeLabel(r)}</div>
                    </TableCell>

                    <TableCell className="min-w-[138px]">
                      <div className="flex items-baseline gap-1 font-mono text-xs tabular-nums">
                        <span className="text-foreground">{fmtMs(r.lat_ms)}</span>
                        <span className="text-edge-600">/</span>
                        <span className="text-[11px] text-cyber-purple">{fmtMs(r.ttft_ms)}</span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden bg-edge-950">
                        <div
                          className={`h-full ${latencyBarTone(r.lat_ms || 0, latRatio)}`}
                          style={{ width: `${r.lat_ms > 0 ? Math.max(4, latRatio * 100) : 0}%` }}
                        />
                      </div>
                    </TableCell>

                    <TableCell className={`font-mono text-xs tabular-nums ${usageKnown ? 'text-edge-200' : 'text-amber-300'}`}>
                      {usageText}
                    </TableCell>

                    <TableCell className="text-right font-mono text-xs tabular-nums text-amber-300">
                      {r.cost_known ? fmtMoney(r.cost) : <span className="text-edge-500">Unknown</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          {!busy && !error && !visibleRows.length && (
            <Empty className="border-0 py-14">
              <EmptyHeader>
                <EmptyMedia variant="icon"><Inbox /></EmptyMedia>
                <EmptyTitle>{rows.length > 0 ? `No ${triage} requests on this page` : 'No requests match'}</EmptyTitle>
                <EmptyDescription>
                  {rows.length > 0
                    ? 'Switch the quick triage filter back to All or refine the query above.'
                    : 'Try widening the reporting window or resetting active filters.'}
                </EmptyDescription>
              </EmptyHeader>
              {rows.length > 0 && triage !== 'all' && (
                <Button type="button" variant="outline" size="sm" onClick={() => setTriage('all')}>
                  Show all loaded rows
                </Button>
              )}
            </Empty>
          )}
          {!busy && !!error && !data && (
            <Empty className="border-0 py-14">
              <EmptyHeader>
                <EmptyMedia variant="icon"><Inbox /></EmptyMedia>
                <EmptyTitle>History unavailable</EmptyTitle>
                <EmptyDescription>Retry above to reload retained request metadata.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </CardContent>

        <CardFooter className="flex-col items-stretch gap-2 px-4 py-3">
          <Pagination>
            <PaginationContent className="w-full flex-wrap items-center justify-between gap-2">
              <PaginationItem>
                <PaginationPrevious
                  href="#"
                  aria-disabled={!canPrev || busy}
                  className={!canPrev || busy ? 'pointer-events-none opacity-50' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    if (canPrev && !busy) {
                      setPage({ query, cursor: previous[previous.length - 1], previous: previous.slice(0, -1) });
                    }
                  }}
                />
              </PaginationItem>
              <PaginationItem className="order-last w-full text-center sm:order-none sm:w-auto">
                <span className="px-2 font-mono text-xs tabular-nums text-edge-400">
                  Page {previous.length + 1}{data ? ` · ${fmtInt(data.total)} matches` : ''}
                </span>
              </PaginationItem>
              <PaginationItem>
                <PaginationNext
                  href="#"
                  aria-disabled={busy || !data?.next_cursor}
                  className={busy || !data?.next_cursor ? 'pointer-events-none opacity-50' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    if (data?.next_cursor && !busy) {
                      setPage({ query, cursor: data.next_cursor, previous: [...previous, cursor] });
                    }
                  }}
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        </CardFooter>
      </Card>

      <Sheet open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent side="right" className="w-full max-w-full overflow-y-auto sm:max-w-2xl">
          <SheetHeader className="px-4! py-4! pr-12! sm:px-6! sm:py-5! sm:pr-12!">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <span className="console-kicker text-primary">Request execution detail</span>
                <div className="flex min-w-0 items-center gap-1.5">
                  <SheetTitle className="min-w-0 pr-0! font-mono text-sm break-all">{selected?.id}</SheetTitle>
                  {selected && <CopyIdButton value={selected.id} label="request ID" />}
                </div>
                <SheetDescription className="font-mono text-xs tabular-nums">
                  {selected ? fmtDateTime(selected.ts) : ''}
                </SheetDescription>
              </div>
              {selected && <CopyJsonButton record={selected} />}
            </div>
          </SheetHeader>
          <div className="min-w-0 px-4 py-4 sm:px-6 sm:py-5">{selected && <RequestDetail record={selected} />}</div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
