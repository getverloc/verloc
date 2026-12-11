import { useEffect, useState } from 'react';
import { RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import type { HistoryFilter } from '../history-filters';
import {
  listAdminModels,
  listAdminProviders,
  listClientKeys,
  type AdminModel,
  type AdminProvider,
  type ClientKey,
} from '../api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

interface FilterOptionsCache {
  models: AdminModel[];
  providers: AdminProvider[];
  clients: ClientKey[];
  fetchedAt: number;
}

const OPTIONS_TTL_MS = 30_000;
let optionsCache: FilterOptionsCache | null = null;
let inflightOptions: Promise<FilterOptionsCache> | null = null;

function loadFilterOptions(force = false): Promise<FilterOptionsCache> {
  if (!force && optionsCache && Date.now() - optionsCache.fetchedAt < OPTIONS_TTL_MS) {
    return Promise.resolve(optionsCache);
  }
  if (!force && inflightOptions) {
    return inflightOptions;
  }
  const req = Promise.all([listAdminModels(), listAdminProviders(), listClientKeys()])
    .then(([m, p, c]) => {
      const next: FilterOptionsCache = {
        models: m.models || [],
        providers: p.providers || [],
        clients: c.keys || [],
        fetchedAt: Date.now(),
      };
      optionsCache = next;
      return next;
    })
    .finally(() => {
      if (inflightOptions === req) inflightOptions = null;
    });
  inflightOptions = req;
  return req;
}

const ENDPOINT_OPTIONS = [
  'chat',
  'responses',
  'systemone',
  'embeddings',
  'images/generations',
  'images/edits',
  'audio/speech',
  'audio/transcriptions',
  'unknown',
].map((value) => ({ value, label: value === 'unknown' ? 'Unknown / legacy' : value }));

const EMPTY_FILTERS: HistoryFilter = {
  endpoint: '',
  model: '',
  backend: '',
  client_key_id: '',
  status: '',
  q: '',
  since: '',
  until: '',
};

function FilterSelectField({
  id,
  label,
  value,
  placeholder,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
}) {
  const ALL = '__all__';
  const known = new Set(options.map((o) => o.value));
  const extra = value && !known.has(value) ? [{ value, label: value }] : [];
  const selectedLabel = value ? (options.find((option) => option.value === value)?.label || value) : placeholder;

  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id} className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-400">
        {label}
      </Label>
      <Select value={value || ALL} onValueChange={(v) => onChange(v === ALL ? '' : (v ?? ''))}>
        <SelectTrigger id={id} className="w-full min-w-0 border-border bg-edge-950">
          <SelectValue placeholder={placeholder} className="truncate">{selectedLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{placeholder}</SelectItem>
          {[...extra, ...options].map((o) => (
            <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function HistoryFilters({
  filters,
  onChange,
  onRefresh,
  busy,
}: {
  filters: HistoryFilter;
  onChange: (filter: HistoryFilter) => void;
  onRefresh: () => void;
  busy: boolean;
}) {
  const [models, setModels] = useState<AdminModel[]>(() => optionsCache?.models ?? []);
  const [providers, setProviders] = useState<AdminProvider[]>(() => optionsCache?.providers ?? []);
  const [clients, setClients] = useState<ClientKey[]>(() => optionsCache?.clients ?? []);
  const [optionsError, setOptionsError] = useState('');
  const [optionsRefresh, setOptionsRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    loadFilterOptions(optionsRefresh > 0)
      .then((res) => {
        if (!active) return;
        setOptionsError('');
        setModels(res.models);
        setProviders(res.providers);
        setClients(res.clients);
      })
      .catch((e) => {
        if (active) setOptionsError(e instanceof Error ? e.message : 'Filter choices unavailable');
      });
    return () => { active = false; };
  }, [optionsRefresh]);

  const update = (key: keyof HistoryFilter, value: string) => onChange({ ...filters, [key]: value });
  const activeCount = Object.values(filters).filter(Boolean).length;

  return (
    <div className="frame-fade min-w-0 space-y-4 border border-border bg-edge-950 p-3.5 sm:p-4">
      {optionsError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300"
        >
          <span className="min-w-0 break-words">Could not load filter choices: {optionsError}.</span>
          <Button size="sm" variant="outline" onClick={() => setOptionsRefresh((v) => v + 1)}>
            Retry choices
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="min-w-0 space-y-1.5 sm:col-span-2">
          <Label htmlFor="hf-q" className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-400">
            Search request metadata
          </Label>
          <div className="relative min-w-0">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-edge-400" aria-hidden="true" />
            <Input
              id="hf-q"
              value={filters.q}
              onChange={(e) => update('q', e.target.value)}
              placeholder="Request ID, model, client, upstream…"
              className="w-full min-w-0 border-border bg-edge-900 pl-9"
            />
          </div>
        </div>

        <div className="min-w-0 space-y-1.5">
          <Label htmlFor="hf-since" className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-400">
            From (local time)
          </Label>
          <Input
            id="hf-since"
            type="datetime-local"
            value={filters.since}
            onChange={(e) => update('since', e.target.value)}
            aria-describedby="hf-window-note"
            className="w-full min-w-0 border-border bg-edge-900 font-mono text-xs"
          />
        </div>

        <div className="min-w-0 space-y-1.5">
          <Label htmlFor="hf-until" className="font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-edge-400">
            Until (local time)
          </Label>
          <Input
            id="hf-until"
            type="datetime-local"
            value={filters.until}
            onChange={(e) => update('until', e.target.value)}
            className="w-full min-w-0 border-border bg-edge-900 font-mono text-xs"
          />
        </div>

        <FilterSelectField
          id="hf-model"
          label="Model"
          placeholder="All models"
          value={filters.model}
          options={models.map((m) => ({ value: m.id, label: m.id }))}
          onChange={(v) => update('model', v)}
        />

        <FilterSelectField
          id="hf-provider"
          label="Provider"
          placeholder="All providers"
          value={filters.backend}
          options={providers.map((p) => ({ value: p.name, label: p.name }))}
          onChange={(v) => update('backend', v)}
        />

        <FilterSelectField
          id="hf-client"
          label="Client API key"
          placeholder="All clients"
          value={filters.client_key_id}
          options={clients.map((c) => ({
            value: c.id,
            label: `${c.name}${c.revoked_at ? ' (revoked)' : ''}`,
          }))}
          onChange={(v) => update('client_key_id', v)}
        />

        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <FilterSelectField
            id="hf-status"
            label="Outcome"
            placeholder="All outcomes"
            value={filters.status}
            options={[
              { value: 'ok', label: 'Successful' },
              { value: 'error', label: 'Failed' },
            ]}
            onChange={(v) => update('status', v)}
          />

          <FilterSelectField
            id="hf-endpoint"
            label="Endpoint"
            placeholder="All endpoints"
            value={filters.endpoint}
            options={ENDPOINT_OPTIONS}
            onChange={(v) => update('endpoint', v)}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5 text-[11.5px] text-edge-400">
          <Badge variant={activeCount > 0 ? 'default' : 'outline'} className="gap-1.5">
            <SlidersHorizontal className="size-3" aria-hidden="true" />
            {activeCount > 0 ? (
              <span className="font-mono tabular-nums">{activeCount} active {activeCount === 1 ? 'filter' : 'filters'}</span>
            ) : (
              'All dimensions'
            )}
          </Badge>
          <span id="hf-window-note" className="text-[11px] text-edge-400">
            Custom From/Until overrides the global reporting window.
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={activeCount === 0}
            onClick={() => onChange({ ...EMPTY_FILTERS })}
          >
            <X className="size-3.5" aria-hidden="true" />
            Reset filters
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={onRefresh}>
            <RotateCcw className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
            {busy ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
      </div>
    </div>
  );
}
