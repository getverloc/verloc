import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listCatalogProviders, type ModelsDevProvider } from '../../api';
import { AlertTriangle, ChevronDown, ExternalLink, Loader2, PencilLine, Search } from 'lucide-react';
import { EntityLogo } from '../EntityLogo';
import { Input } from '../ui/input';
import { resolveModelsDevProviderDefaults } from './shared';

type PickerMode = 'modelsdev' | 'custom';

const PAGE_SIZE = 60;

// Pin the most commonly connected providers at the top of the default browse list
// before sorting the remaining 300+ models.dev providers by API availability and model count.
const FEATURED_ORDER: readonly string[] = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'deepseek',
  'groq',
  'xai',
  'mistral',
  'cerebras',
  'togetherai',
  'fireworks-ai',
  'nvidia',
  'vercel',
  'deepinfra',
  'cloudflare-workers-ai',
  'ollama-cloud',
  'perplexity',
  'novita-ai',
  'siliconflow',
  'hyperbolic',
  'moonshotai',
  'zhipuai',
  'cohere',
  'minimax',
];
const FEATURED_RANK = new Map<string, number>(FEATURED_ORDER.map((id, idx) => [id, idx]));

export interface ProviderDirectoryPickerProps {
  selectedId: string;
  onSelectModelsDev: (provider: ModelsDevProvider) => void;
  onSelectCustom: () => void;
  compact?: boolean;
}

export function ProviderDirectoryPicker({
  selectedId,
  onSelectModelsDev,
  onSelectCustom,
  compact = false,
}: ProviderDirectoryPickerProps) {
  const [mode, setMode] = useState<PickerMode>('modelsdev');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [catalog, setCatalog] = useState<ModelsDevProvider[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    listCatalogProviders()
      .then((list) => {
        if (!active) return;
        setCatalog(list);
        setCatalogError(null);
      })
      .catch((err) => {
        if (!active) return;
        setCatalogError(err instanceof Error ? err.message : 'Failed to load models.dev directory');
      })
      .finally(() => {
        if (active) setCatalogLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const selectedProvider = useMemo(
    () => (selectedId ? catalog.find((p) => `md:${p.id}` === selectedId) : undefined),
    [catalog, selectedId],
  );
  const selectedNote = useMemo(
    () => (selectedProvider ? resolveModelsDevProviderDefaults(selectedProvider).note : undefined),
    [selectedProvider],
  );

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? catalog.filter((p) => {
          const resolved = resolveModelsDevProviderDefaults(p);
          return `${p.name} ${p.id} ${p.api || ''} ${resolved.base_url} ${(p.env || []).join(' ')}`
            .toLowerCase()
            .includes(q);
        })
      : catalog;

    return [...list].sort((a, b) => {
      if (!q) {
        const ra = FEATURED_RANK.get(a.id);
        const rb = FEATURED_RANK.get(b.id);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
      }
      const aApi = resolveModelsDevProviderDefaults(a).base_url ? 1 : 0;
      const bApi = resolveModelsDevProviderDefaults(b).base_url ? 1 : 0;
      if (aApi !== bApi) return bApi - aApi;
      if (b.model_count !== a.model_count) return b.model_count - a.model_count;
      return a.name.localeCompare(b.name);
    });
  }, [catalog, query]);

  const visibleCatalog = useMemo(
    () => filteredCatalog.slice(0, visibleCount),
    [filteredCatalog, visibleCount],
  );
  const remainingCount = Math.max(0, filteredCatalog.length - visibleCatalog.length);
  const hasMore = remainingCount > 0;

  const loadMore = useCallback(() => {
    setVisibleCount((prev) => Math.min(prev + PAGE_SIZE, filteredCatalog.length));
  }, [filteredCatalog.length]);

  const showAll = useCallback(() => {
    setVisibleCount(filteredCatalog.length);
  }, [filteredCatalog.length]);

  // Auto-load the next page as the user scrolls near the bottom of the provider grid.
  useEffect(() => {
    if (mode !== 'modelsdev' || !hasMore) return;
    const root = listRef.current;
    const target = sentinelRef.current;
    if (!root || !target || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore();
        }
      },
      { root, rootMargin: '0px 0px 120px 0px', threshold: 0 },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [mode, hasMore, loadMore, visibleCatalog.length]);

  const handleListScroll = useCallback(() => {
    if (!hasMore) return;
    const el = listRef.current;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
      loadMore();
    }
  }, [hasMore, loadMore]);

  const handleQueryChange = (next: string) => {
    setQuery(next);
    setVisibleCount(PAGE_SIZE);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const switchToCustom = () => {
    setMode('custom');
    onSelectCustom();
  };

  return (
    <section className="min-w-0 space-y-3 border border-border bg-edge-950 p-3 sm:p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="inline-flex w-full border border-border bg-card p-0.5 text-[11px] sm:w-auto">
          <button
            type="button"
            onClick={() => setMode('modelsdev')}
            className={`flex-1 px-2.5 py-1 text-center font-medium transition-colors sm:flex-initial ${
              mode === 'modelsdev'
                ? 'bg-edge-800 text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            models.dev{catalog.length > 0 ? ` (${catalog.length})` : ''}
          </button>
          <button
            type="button"
            onClick={switchToCustom}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 px-2.5 py-1 font-medium transition-colors sm:flex-initial ${
              mode === 'custom'
                ? 'bg-edge-800 text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <PencilLine className="size-3" />
            Custom
          </button>
        </div>

        {mode === 'modelsdev' && (
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Search models.dev providers"
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              placeholder={catalog.length > 0 ? `Search ${catalog.length} models.dev providers…` : 'Search models.dev providers…'}
              className="h-7 w-full pl-8 text-xs"
            />
          </div>
        )}
      </div>

      {mode === 'custom' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-card px-3 py-2.5 text-xs text-muted-foreground sm:px-3.5">
          <span>
            Custom provider mode — enter any name, base URL, and credentials below (OpenAI-compatible, System One, local Ollama/vLLM, Fish Audio, ElevenLabs).
          </span>
          <button
            type="button"
            onClick={() => setMode('modelsdev')}
            className="shrink-0 font-mono text-[11px] text-primary underline underline-offset-4 hover:text-primary/80"
          >
            Browse models.dev
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="min-w-0">
              Pick a provider from <span className="font-mono text-foreground">models.dev</span> to prefill name and API endpoint, or switch to{' '}
              <button
                type="button"
                onClick={switchToCustom}
                className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
              >
                Custom
              </button>{' '}
              for unlisted or self-hosted endpoints.
            </span>
            {filteredCatalog.length > 0 && (
              <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 font-mono tabular-nums">
                <span>
                  Showing {visibleCatalog.length} of {filteredCatalog.length}
                </span>
                {hasMore && (
                  <button
                    type="button"
                    onClick={showAll}
                    className="text-primary underline underline-offset-4 hover:text-primary/80"
                  >
                    Show all
                  </button>
                )}
              </span>
            )}
          </div>

          {catalogLoading && catalog.length === 0 ? (
            <div className="flex items-center justify-center gap-2 border border-border bg-card py-8 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Loading models.dev provider directory…
            </div>
          ) : catalogError && catalog.length === 0 ? (
            <div className="flex flex-wrap items-start justify-between gap-2.5 border border-chart-4/35 bg-chart-4/10 px-3 py-2.5 text-xs text-chart-4">
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{catalogError}. Switch to Custom to enter any provider URL manually.</span>
              </span>
              <button
                type="button"
                onClick={switchToCustom}
                className="shrink-0 underline underline-offset-4"
              >
                Use Custom
              </button>
            </div>
          ) : (
            <div
              ref={listRef}
              onScroll={handleListScroll}
              className={`grid overflow-y-auto pr-0.5 gap-1.5 ${
                compact
                  ? 'max-h-48 grid-cols-1 sm:grid-cols-2'
                  : 'max-h-56 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
              }`}
            >
              {visibleCatalog.map((item) => {
                const key = `md:${item.id}`;
                const selected = selectedId === key;
                const resolved = resolveModelsDevProviderDefaults(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectModelsDev(item)}
                    className={`flex min-w-0 items-center gap-2.5 border px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? 'border-primary/50 bg-primary/10'
                        : 'border-border bg-card hover:border-edge-500 hover:bg-edge-900'
                    }`}
                  >
                    <EntityLogo kind="provider" slug={item.id} label={item.name || item.id} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">{item.name || item.id}</span>
                        {item.model_count > 0 && (
                          <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-muted-foreground">
                            {item.model_count}m
                          </span>
                        )}
                      </div>
                      <span className="block truncate font-mono text-[10px] text-muted-foreground">
                        {resolved.base_url || item.id}
                      </span>
                    </div>
                  </button>
                );
              })}

              {hasMore && (
                <div
                  ref={sentinelRef}
                  className="col-span-full flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border border-border bg-card px-3 py-2 text-center text-[11px]"
                >
                  <button
                    type="button"
                    onClick={loadMore}
                    className="inline-flex items-center gap-1.5 font-mono text-foreground hover:text-primary"
                  >
                    <ChevronDown className="size-3.5" />
                    Load {Math.min(PAGE_SIZE, remainingCount)} more ({remainingCount} remaining)
                  </button>
                  <span className="text-muted-foreground/50">·</span>
                  <button
                    type="button"
                    onClick={showAll}
                    className="font-mono text-muted-foreground underline underline-offset-4 hover:text-foreground"
                  >
                    Show all {filteredCatalog.length}
                  </button>
                </div>
              )}

              {visibleCatalog.length === 0 && (
                <div className="col-span-full flex flex-wrap items-center justify-center gap-2 py-5 text-center text-xs text-muted-foreground">
                  <span>No models.dev providers match “{query}”.</span>
                  <button
                    type="button"
                    onClick={switchToCustom}
                    className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
                  >
                    Configure custom provider
                  </button>
                </div>
              )}
            </div>
          )}

          {selectedNote && (
            <div className="flex items-start gap-2 border border-chart-4/35 bg-chart-4/10 px-3 py-2 text-xs text-chart-4">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{selectedNote}</span>
            </div>
          )}

          <p className="flex items-start gap-1.5 text-[10.5px] leading-snug text-muted-foreground">
            <ExternalLink className="mt-0.5 size-3 shrink-0" />
            <span>All standard providers support Chat, System One, Embeddings, Images, and Audio on the same provider record.</span>
          </p>
        </div>
      )}
    </section>
  );
}
