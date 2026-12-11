import { lookupModelHints, type AdminModel, type AdminProvider } from '../../api';
import { toast } from 'sonner';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Field, FieldDescription, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { ArrowRight, Check, Database, GitBranch, Hash, Plus, Trash2, Zap } from 'lucide-react';
import { ModelLogo, ProviderLogo } from '../EntityLogo';
import {
  describePricingStatus,
  fillMetaGaps,
  fillModelDraftGaps,
  findCatalogMatch,
  formatModelKindLabel,
  isSupportedModelKind,
  metaFromHint,
  metaFromMatch,
  suggestVerlocId,
  type EditorActions,
} from './shared';
import { ModelCapabilities } from './ModelCapabilities';
import type { ModelEditorState } from './useModelEditor';

type ModelEditorProps = ModelEditorState & {
  providers: AdminProvider[];
  models: AdminModel[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setErr: EditorActions['setErr'];
  deleteModel: (id: string) => void;
};

const STRATEGY_LABELS: Record<'ordered' | 'latency' | 'weighted', string> = {
  ordered: 'Ordered (primary first)',
  latency: 'Latency (Peak EWMA)',
  weighted: 'Weighted (smooth WRR)',
};

const ENDPOINT_OPTIONS = [
  { id: 'chat', label: 'Chat' },
  { id: 'systemone', label: 'System One' },
  { id: 'embeddings', label: 'Embeddings' },
  { id: 'images', label: 'Images' },
  { id: 'speech', label: 'Speech (TTS)' },
  { id: 'transcription', label: 'Transcription (STT)' },
] as const;

const ROUTE_COLORS = ['bg-primary', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'];

export function ModelEditor({
  editModel,
  setEditModel,
  originalModelID,
  saveModel,
  providers,
  models,
  busy,
  setBusy,
  setErr,
  deleteModel,
}: ModelEditorProps) {
  const editingExistingModel = !!originalModelID;
  const strategy = editModel?.routing_strategy || 'ordered';
  const fallbacks = editModel?.routes || [];
  const hedgeMs = Number(editModel?.routing_hedge_delay_ms) || 0;
  const hasCustomRouting = strategy !== 'ordered' || hedgeMs > 0;

  const ops = editModel?.operations || [];
  const isOnlyEmbeddings = ops.length === 1 && ops[0] === 'embeddings';
  const isImageFocused = ops.includes('images') || editModel?.kind === 'images';
  const isSpeechFocused = ops.includes('speech') || editModel?.kind === 'speech';
  const isTranscriptionFocused = ops.includes('transcription') || editModel?.kind === 'transcription';

  const selectedProvider = providers.find((p) => p.name === editModel?.backend);

  const pricingStatus = editModel
    ? describePricingStatus({
        pi: editModel.pricing_input,
        po: editModel.pricing_output,
        pc: editModel.pricing_cache,
        piImage: editModel.pricing_image,
        piChars: editModel.pricing_per_million_chars,
        piSecond: editModel.pricing_per_audio_second,
        imagePrices: editModel.image_prices,
      })
    : { tone: 'unknown' as const, label: 'Pricing unknown' };

  const hasSecondaryPricingValues = !!(
    editModel?.pricing_image?.trim() ||
    editModel?.pricing_per_million_chars?.trim() ||
    editModel?.pricing_per_audio_second?.trim() ||
    editModel?.image_prices?.variants?.length ||
    editModel?.image_prices?.unsupported_conditions ||
    editModel?.image_prices?.provider_cost ||
    (editModel?.image_prices &&
      ['text_input', 'image_input', 'text_output', 'image_output'].some(
        (k) => editModel.image_prices?.[k as 'text_input'] !== undefined,
      ))
  );

  // Compute weighted split percentages for topology visualization
  const primaryWeightVal = Math.max(1, Number(editModel?.routing_primary_weight) || 1);
  const allTargets = editModel
    ? [
        {
          label: 'Primary',
          backend: editModel.backend || 'unassigned',
          upstream: editModel.upstream || '—',
          weight: primaryWeightVal,
        },
        ...fallbacks.map((r, i) => ({
          label: `Route ${i + 2}`,
          backend: r.backend || 'unassigned',
          upstream: r.upstream || '—',
          weight: Math.max(1, Number(r.weight) || 1),
        })),
      ]
    : [];
  const totalWeight = allTargets.reduce((sum, t) => sum + t.weight, 0) || 1;

  const pricingBadgeClass =
    pricingStatus.tone === 'priced'
      ? 'border-chart-2/40 text-chart-2'
      : pricingStatus.tone === 'free'
        ? 'border-primary/40 text-primary'
        : pricingStatus.tone === 'warning'
          ? 'border-chart-4/40 text-chart-4'
          : 'border-border text-muted-foreground';

  return (
    <Sheet open={!!editModel} onOpenChange={(open) => { if (!open) setEditModel(null); }}>
      <SheetContent side="right" className="flex h-dvh w-full flex-col overflow-hidden sm:max-w-2xl">
        {editModel && (
          <>
            <SheetHeader className="shrink-0 border-b border-border bg-edge-950 px-4 pr-12 sm:px-6 sm:pr-12">
              <div className="flex items-start gap-3">
                <ModelLogo
                  id={editModel.id || 'model'}
                  upstream={editModel.upstream}
                  ownedBy={editModel.owned_by}
                  backend={editModel.backend}
                  baseUrl={selectedProvider?.base_url}
                  size="md"
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-chart-3">
                      {editingExistingModel ? 'Edit model route' : 'New model route'}
                    </span>
                    <Badge variant="outline" className="h-4.5 border-chart-2/40 px-1.5 text-[10px] font-normal normal-case text-chart-2">
                      {ops.length === 1
                        ? formatModelKindLabel(ops[0])
                        : editModel.kind
                          ? formatModelKindLabel(editModel.kind)
                          : 'unrestricted'}
                    </Badge>
                    <Badge variant="outline" className={`h-4.5 px-1.5 text-[10px] font-normal normal-case ${pricingBadgeClass}`}>
                      {pricingStatus.label}
                    </Badge>
                    {editModel.disabled && (
                      <Badge variant="outline" className="h-4.5 border-chart-4/40 px-1.5 text-[10px] font-normal text-chart-4">
                        Disabled
                      </Badge>
                    )}
                  </div>
                  <SheetTitle className="mt-1 break-all font-mono text-base">
                    {editingExistingModel ? editModel.id : (editModel.id.trim() || 'New application model')}
                  </SheetTitle>
                  <SheetDescription>
                    Configure upstream target, adaptive routing, endpoints, and pricing. Changes apply live immediately on save.
                  </SheetDescription>
                </div>
              </div>
            </SheetHeader>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:space-y-6 sm:px-6 sm:py-5">
              {/* 01 / Identity + primary route */}
              <section className="space-y-4">
                <p className="border-b border-border pb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                  <span className="mr-2 font-mono text-primary">01</span>Identity & Primary Target
                </p>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="em-backend">Primary provider</FieldLabel>
                    <Select
                      value={editModel.backend || ''}
                      onValueChange={(v) => setEditModel({ ...editModel, backend: v ?? '' })}
                    >
                      <SelectTrigger id="em-backend" aria-label="Primary model provider">
                        <SelectValue placeholder="Choose a provider…" />
                      </SelectTrigger>
                      <SelectContent>
                        {providers.map((p) => (
                          <SelectItem key={p.name} value={p.name}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="em-upstream">Upstream model ID</FieldLabel>
                    <Input
                      id="em-upstream"
                      value={editModel.upstream || ''}
                      onChange={(e) => setEditModel({ ...editModel, upstream: e.target.value })}
                      placeholder="gpt-4o-mini or snap"
                      className="font-mono"
                    />
                  </Field>
                </div>

                <Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel htmlFor="em-id">Verloc model ID</FieldLabel>
                    {!editingExistingModel && editModel.backend && editModel.upstream?.trim() && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-5 px-1.5 text-[10.5px] text-primary"
                        onClick={() => {
                          setEditModel({
                            ...editModel,
                            id: suggestVerlocId(editModel.backend || '', editModel.upstream || '', providers, models),
                          });
                        }}
                      >
                        <Hash className="size-3" />Auto-suggest ID
                      </Button>
                    )}
                  </div>
                  <Input
                    id="em-id"
                    value={editModel.id}
                    onChange={(e) => setEditModel({ ...editModel, id: e.target.value })}
                    disabled={editingExistingModel}
                    placeholder="oai/gpt-4o-mini"
                    className="font-mono"
                  />
                  <FieldDescription>Application-facing model identifier: short unique prefix followed by /upstream-id.</FieldDescription>
                </Field>

                <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-edge-950 px-3 py-2.5 sm:px-3.5">
                  <span className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted-foreground">
                    Auto-fill empty metadata, limits, and pricing from Verloc’s catalog. Existing overrides and $0 rates are preserved.
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    disabled={busy || !editModel.upstream?.trim()}
                    onClick={async () => {
                      const upstream = editModel.upstream?.trim() || '';
                      setBusy(true);
                      setErr(null);
                      try {
                        const result = await lookupModelHints([upstream], { provider: editModel.backend || undefined });
                        const local = metaFromMatch(upstream, findCatalogMatch(upstream, models, editModel.backend || ''));
                        const hint = result.hints[upstream];
                        if (!hint && !local.src) {
                          setErr(`No metadata found for ${upstream}`);
                          return;
                        }
                        const meta = hint ? fillMetaGaps(upstream, local, metaFromHint(upstream, hint)) : local;
                        if (meta.kind && !isSupportedModelKind(meta.kind)) {
                          setErr(`Unsupported model kind: ${meta.kind}. Metadata was not applied.`);
                          return;
                        }
                        setEditModel((current) =>
                          !current || current.upstream?.trim() !== upstream || current.backend !== editModel.backend
                            ? current
                            : fillModelDraftGaps(current, meta),
                        );
                        toast.success(`Empty fields filled from ${meta.src}; existing values preserved`);
                      } catch (error) {
                        setErr(error instanceof Error ? error.message : 'Metadata lookup failed');
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <Database className="size-3" />Lookup catalog
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="em-name">Display name</FieldLabel>
                    <Input
                      id="em-name"
                      value={editModel.name || ''}
                      onChange={(e) => setEditModel({ ...editModel, name: e.target.value })}
                      placeholder="GPT-4o mini"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="em-owner">Owned by</FieldLabel>
                    <Input
                      id="em-owner"
                      value={editModel.owned_by || ''}
                      onChange={(e) => setEditModel({ ...editModel, owned_by: e.target.value })}
                      placeholder="openai"
                    />
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="em-description">Description</FieldLabel>
                  <Textarea
                    id="em-description"
                    value={editModel.description || ''}
                    onChange={(e) => setEditModel({ ...editModel, description: e.target.value })}
                    rows={2}
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="em-tags">Tags</FieldLabel>
                  <Input
                    id="em-tags"
                    value={editModel.tags_text}
                    onChange={(e) => setEditModel({ ...editModel, tags_text: e.target.value })}
                    placeholder="fast, vision, tool-use"
                    aria-describedby="em-tags-help"
                  />
                  <FieldDescription id="em-tags-help">Comma-separated tags for filtering and client discovery.</FieldDescription>
                </Field>

                <label className={`flex cursor-pointer items-center gap-2.5 border px-3.5 py-2.5 text-xs transition-colors ${editModel.disabled ? 'border-chart-4/40 bg-chart-4/5 text-chart-4' : 'border-border bg-edge-950 text-foreground'}`}>
                  <Checkbox
                    checked={!!editModel.disabled}
                    onCheckedChange={(v) => setEditModel({ ...editModel, disabled: v === true })}
                  />
                  <span>Disabled — preserve route configuration without serving traffic</span>
                </label>
              </section>

              {/* 02 / Routing & failover topology */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                    <span className="mr-2 font-mono text-chart-3">02</span>Routing & Failover Topology
                  </p>
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline" className="h-4.5 border-chart-3/40 px-1.5 text-[10px] font-normal text-chart-3">
                      {strategy === 'ordered' ? 'Ordered' : strategy === 'latency' ? 'Peak EWMA' : 'Weighted WRR'}
                    </Badge>
                    {hedgeMs > 0 && (
                      <Badge variant="outline" className="h-4.5 border-primary/40 px-1.5 font-mono text-[10px] font-normal text-primary">
                        <Zap className="size-2.5" />Hedge {hedgeMs}ms
                      </Badge>
                    )}
                  </div>
                </div>

                {/* Live topology preview */}
                <div className="min-w-0 space-y-3 border border-border bg-edge-950 p-3 sm:p-3.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                    {allTargets.map((t, idx) => {
                      const pct = Math.round((t.weight / totalWeight) * 100);
                      return (
                        <div key={`${t.label}-${idx}`} className="flex min-w-0 max-w-full items-center gap-1.5">
                          {idx > 0 && <ArrowRight className="size-3 shrink-0 text-muted-foreground/70" />}
                          <div className="inline-flex min-w-0 max-w-full items-center gap-1.5 border border-border bg-background/80 px-2 py-1 font-mono text-[10.5px]">
                            <ProviderLogo name={t.backend} size="xs" className="size-4 shrink-0 border-0 bg-transparent" />
                            <span className="min-w-0 break-all">
                              <span className="text-foreground">{t.backend}</span>
                              <span className="text-muted-foreground">:{t.upstream}</span>
                            </span>
                            {strategy === 'weighted' && (
                              <span className="ml-0.5 shrink-0 bg-edge-800 px-1 text-[10px] tabular-nums text-primary">{pct}%</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {strategy === 'weighted' && allTargets.length > 1 && (
                    <div className="space-y-1">
                      <div className="flex h-2 w-full overflow-hidden bg-background/80">
                        {allTargets.map((t, idx) => (
                          <div
                            key={`bar-${idx}`}
                            style={{ width: `${(t.weight / totalWeight) * 100}%` }}
                            className={`${ROUTE_COLORS[idx % ROUTE_COLORS.length]} transition-all duration-150`}
                          />
                        ))}
                      </div>
                      <p className="text-[10px] text-muted-foreground">
                        Smooth weighted round-robin split across {allTargets.length} targets.
                      </p>
                    </div>
                  )}
                </div>

                <details className="border border-border bg-edge-950 p-3 sm:p-3.5" open={fallbacks.length > 0 || hasCustomRouting}>
                  <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-xs font-medium text-foreground">
                    <span className="flex items-center gap-1.5">
                      <GitBranch className="size-3.5 text-chart-3" />
                      Configure strategy, hedging & fallback routes ({fallbacks.length})
                    </span>
                  </summary>
                  <div className="mt-3.5 space-y-4 border-t border-border pt-3.5">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel htmlFor="em-routing-strategy">Routing strategy</FieldLabel>
                        <Select
                          value={strategy}
                          onValueChange={(v) =>
                            setEditModel({
                              ...editModel,
                              routing_strategy: v === 'latency' || v === 'weighted' ? v : 'ordered',
                            })
                          }
                        >
                          <SelectTrigger id="em-routing-strategy" aria-label="Model routing strategy">
                            <SelectValue>{STRATEGY_LABELS[strategy]}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="ordered">Ordered (primary first)</SelectItem>
                            <SelectItem value="latency">Latency (Peak EWMA)</SelectItem>
                            <SelectItem value="weighted">Weighted (smooth WRR)</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                      {strategy === 'weighted' && (
                        <Field>
                          <FieldLabel htmlFor="em-primary-weight">Primary weight</FieldLabel>
                          <Input
                            id="em-primary-weight"
                            value={editModel.routing_primary_weight ?? ''}
                            onChange={(e) => setEditModel({ ...editModel, routing_primary_weight: e.target.value })}
                            placeholder="1 (default)"
                            inputMode="numeric"
                            className="font-mono"
                          />
                          <FieldDescription>Relative share for primary target (1–1000).</FieldDescription>
                        </Field>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field>
                        <FieldLabel htmlFor="em-hedge-delay">Hedge delay (ms)</FieldLabel>
                        <Input
                          id="em-hedge-delay"
                          value={editModel.routing_hedge_delay_ms ?? ''}
                          onChange={(e) => setEditModel({ ...editModel, routing_hedge_delay_ms: e.target.value })}
                          placeholder="0 (off)"
                          inputMode="numeric"
                          className="font-mono"
                        />
                        <FieldDescription>Speculatively race next route after delay (non-streaming).</FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="em-max-hedges">Max hedges</FieldLabel>
                        <Select
                          value={editModel.routing_max_hedges || '1'}
                          onValueChange={(v) => setEditModel({ ...editModel, routing_max_hedges: v ?? '1' })}
                          disabled={!editModel.routing_hedge_delay_ms || Number(editModel.routing_hedge_delay_ms) <= 0}
                        >
                          <SelectTrigger id="em-max-hedges" aria-label="Maximum speculative hedges">
                            <SelectValue>{editModel.routing_max_hedges === '2' ? '2 backup routes' : '1 backup route (default)'}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="1">1 backup route (default)</SelectItem>
                            <SelectItem value="2">2 backup routes</SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                    </div>

                    {fallbacks.map((route, index) => (
                      <div
                        key={index}
                        className="space-y-2.5 border border-border bg-edge-950 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[10.5px] font-medium text-chart-3">Route {index + 2}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="h-6 text-muted-foreground hover:text-destructive"
                            onClick={() =>
                              setEditModel({
                                ...editModel,
                                routes: fallbacks.filter((_, i) => i !== index),
                              })
                            }
                          >
                            <Trash2 className="size-3" />Remove
                          </Button>
                        </div>
                        <div className={`grid grid-cols-1 gap-3 ${strategy === 'weighted' ? 'sm:grid-cols-[1fr_1fr_88px]' : 'sm:grid-cols-2'}`}>
                          <Field>
                            <FieldLabel htmlFor={`em-fallback-${index}-provider`}>Provider</FieldLabel>
                            <Select
                              value={route.backend}
                              onValueChange={(v) =>
                                setEditModel({
                                  ...editModel,
                                  routes: fallbacks.map((r, i) => (i === index ? { ...r, backend: v ?? '' } : r)),
                                })
                              }
                            >
                              <SelectTrigger id={`em-fallback-${index}-provider`} aria-label={`Fallback provider ${index + 1}`}>
                                <SelectValue placeholder="provider…" />
                              </SelectTrigger>
                              <SelectContent>
                                {providers.map((p) => (
                                  <SelectItem key={p.name} value={p.name}>{p.name}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </Field>
                          <Field>
                            <FieldLabel htmlFor={`em-fallback-${index}-upstream`}>Upstream model ID</FieldLabel>
                            <Input
                              id={`em-fallback-${index}-upstream`}
                              value={route.upstream}
                              onChange={(e) =>
                                setEditModel({
                                  ...editModel,
                                  routes: fallbacks.map((r, i) => (i === index ? { ...r, upstream: e.target.value } : r)),
                                })
                              }
                              className="font-mono"
                            />
                          </Field>
                          {strategy === 'weighted' && (
                            <Field>
                              <FieldLabel htmlFor={`em-fallback-${index}-weight`}>Weight</FieldLabel>
                              <Input
                                id={`em-fallback-${index}-weight`}
                                value={route.weight ? String(route.weight) : ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const parsed = raw === '' ? undefined : Number(raw);
                                  setEditModel({
                                    ...editModel,
                                    routes: fallbacks.map((r, i) =>
                                      i === index ? { ...r, weight: Number.isFinite(parsed) ? parsed : r.weight } : r,
                                    ),
                                  });
                                }}
                                placeholder="1"
                                inputMode="numeric"
                                className="font-mono"
                              />
                            </Field>
                          )}
                        </div>
                      </div>
                    ))}

                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setEditModel({
                          ...editModel,
                          routes: [...fallbacks, { backend: providers[0]?.name || '', upstream: '' }],
                        })
                      }
                    >
                      <Plus className="size-3.5" />Add fallback route
                    </Button>
                  </div>
                </details>
              </section>

              {/* 03 / Endpoints & Context limits */}
              <section className="space-y-4">
                <p className="border-b border-border pb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                  <span className="mr-2 font-mono text-chart-2">03</span>Endpoints & Token Limits
                </p>

                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {ENDPOINT_OPTIONS.map((ep) => {
                      const active = ops.includes(ep.id);
                      return (
                        <button
                          key={ep.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            if (ep.id === 'systemone') {
                              setEditModel({
                                ...editModel,
                                operations: active ? [] : ['systemone'],
                                kind: active ? undefined : 'systemone',
                              });
                              return;
                            }
                            const next = new Set(ops.filter((op) => op !== 'systemone'));
                            if (active) next.delete(ep.id);
                            else next.add(ep.id);
                            const nextOps = Array.from(next);
                            setEditModel({
                              ...editModel,
                              operations: nextOps,
                              kind: nextOps.length === 1 ? nextOps[0] : undefined,
                            });
                          }}
                          className={`border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            active
                              ? 'border-primary/45 bg-primary/15 text-primary'
                              : 'border-border bg-edge-950 text-muted-foreground hover:border-edge-500 hover:text-foreground'
                          }`}
                        >
                          {ep.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Standard providers can serve Chat, System One, Embeddings, Images, Speech, and Transcription on the same provider. Select System One or Voice explicitly to authorize those endpoints.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="em-context">
                      {isOnlyEmbeddings ? 'Max input tokens' : 'Context window (tokens)'}
                    </FieldLabel>
                    <Input
                      id="em-context"
                      value={editModel.context_window ?? ''}
                      onChange={(e) => setEditModel({ ...editModel, context_window: e.target.value })}
                      placeholder="128000"
                      inputMode="numeric"
                      className="font-mono"
                    />
                  </Field>
                  {!isOnlyEmbeddings && (
                    <Field>
                      <FieldLabel htmlFor="em-max-tokens">Max output tokens</FieldLabel>
                      <Input
                        id="em-max-tokens"
                        value={editModel.max_tokens ?? ''}
                        onChange={(e) => setEditModel({ ...editModel, max_tokens: e.target.value })}
                        placeholder="16384"
                        inputMode="numeric"
                        className="font-mono"
                      />
                    </Field>
                  )}
                </div>
              </section>

              {/* 04 / Pricing */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                    <span className="mr-2 font-mono text-chart-4">04</span>Pricing (USD)
                  </p>
                  <Badge variant="outline" className={`h-4.5 px-1.5 text-[10px] font-normal normal-case ${pricingBadgeClass}`}>
                    {pricingStatus.label}
                  </Badge>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  Leave blank when pricing is unknown. Enter <code className="font-mono text-foreground/80">0</code> only when usage is explicitly free — unknown cost is never counted as $0.
                </p>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor="em-price-input">Input ($/1M tok)</FieldLabel>
                    <Input
                      id="em-price-input"
                      value={editModel.pricing_input ?? ''}
                      onChange={(e) => setEditModel({ ...editModel, pricing_input: e.target.value })}
                      placeholder="unknown"
                      inputMode="decimal"
                      className="font-mono"
                    />
                  </Field>
                  {!isOnlyEmbeddings && (
                    <Field>
                      <FieldLabel htmlFor="em-price-output">Output ($/1M tok)</FieldLabel>
                      <Input
                        id="em-price-output"
                        value={editModel.pricing_output ?? ''}
                        onChange={(e) => setEditModel({ ...editModel, pricing_output: e.target.value })}
                        placeholder="unknown"
                        inputMode="decimal"
                        className="font-mono"
                      />
                    </Field>
                  )}
                  <Field>
                    <FieldLabel htmlFor="em-price-cache">Cache read ($/1M)</FieldLabel>
                    <Input
                      id="em-price-cache"
                      value={editModel.pricing_cache ?? ''}
                      onChange={(e) => setEditModel({ ...editModel, pricing_cache: e.target.value })}
                      placeholder="unknown"
                      inputMode="decimal"
                      className="font-mono"
                    />
                  </Field>
                </div>

                {(isImageFocused || isSpeechFocused || isTranscriptionFocused) && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    {isImageFocused && (
                      <Field>
                        <FieldLabel htmlFor="em-price-image">Image ($/image)</FieldLabel>
                        <Input
                          id="em-price-image"
                          value={editModel.pricing_image ?? ''}
                          onChange={(e) => setEditModel({ ...editModel, pricing_image: e.target.value })}
                          placeholder="unknown"
                          inputMode="decimal"
                          className="font-mono"
                        />
                      </Field>
                    )}
                    {isSpeechFocused && (
                      <Field>
                        <FieldLabel htmlFor="em-price-chars">Speech ($/1M chars)</FieldLabel>
                        <Input
                          id="em-price-chars"
                          value={editModel.pricing_per_million_chars ?? ''}
                          onChange={(e) => setEditModel({ ...editModel, pricing_per_million_chars: e.target.value })}
                          placeholder="unknown"
                          inputMode="decimal"
                          className="font-mono"
                        />
                      </Field>
                    )}
                    {isTranscriptionFocused && (
                      <Field>
                        <FieldLabel htmlFor="em-price-second">Transcription ($/sec)</FieldLabel>
                        <Input
                          id="em-price-second"
                          value={editModel.pricing_per_audio_second ?? ''}
                          onChange={(e) => setEditModel({ ...editModel, pricing_per_audio_second: e.target.value })}
                          placeholder="unknown"
                          inputMode="decimal"
                          className="font-mono"
                        />
                      </Field>
                    )}
                  </div>
                )}

                <details
                  className="border border-border bg-edge-950 p-3.5"
                  open={hasSecondaryPricingValues || !!editModel.image_prices?.unsupported_conditions}
                >
                  <summary className="cursor-pointer text-[11px] font-medium text-chart-4">
                    Media, voice & image variant pricing {hasSecondaryPricingValues ? '· configured' : '· optional'}
                  </summary>
                  <div className="mt-3.5 space-y-4 border-t border-border pt-3.5">
                    {(!isImageFocused || !isSpeechFocused || !isTranscriptionFocused) && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        {!isImageFocused && (
                          <Field>
                            <FieldLabel htmlFor="em-price-image-extra">Image ($/image)</FieldLabel>
                            <Input
                              id="em-price-image-extra"
                              value={editModel.pricing_image ?? ''}
                              onChange={(e) => setEditModel({ ...editModel, pricing_image: e.target.value })}
                              placeholder="blank"
                              inputMode="decimal"
                              className="font-mono"
                            />
                          </Field>
                        )}
                        {!isSpeechFocused && (
                          <Field>
                            <FieldLabel htmlFor="em-price-chars-extra">Speech ($/1M chars)</FieldLabel>
                            <Input
                              id="em-price-chars-extra"
                              value={editModel.pricing_per_million_chars ?? ''}
                              onChange={(e) => setEditModel({ ...editModel, pricing_per_million_chars: e.target.value })}
                              placeholder="blank"
                              inputMode="decimal"
                              className="font-mono"
                            />
                          </Field>
                        )}
                        {!isTranscriptionFocused && (
                          <Field>
                            <FieldLabel htmlFor="em-price-second-extra">Transcription ($/sec)</FieldLabel>
                            <Input
                              id="em-price-second-extra"
                              value={editModel.pricing_per_audio_second ?? ''}
                              onChange={(e) => setEditModel({ ...editModel, pricing_per_audio_second: e.target.value })}
                              placeholder="blank"
                              inputMode="decimal"
                              className="font-mono"
                            />
                          </Field>
                        )}
                      </div>
                    )}

                    {editModel.image_prices?.unsupported_conditions && (
                      <div role="alert" className="space-y-2 border border-chart-4/40 bg-chart-4/10 p-3 text-xs text-chart-4">
                        <p>Catalog pricing has unsupported or conflicting conditions. Image cost stays unknown until you review and replace those rates.</p>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            setEditModel({
                              ...editModel,
                              image_prices: { ...editModel.image_prices, unsupported_conditions: false },
                            })
                          }
                        >
                          Use reviewed manual rates
                        </Button>
                      </div>
                    )}

                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      Precedence: opted-in provider USD cost, most-specific size/quality variant, flat image rate, then token rates. Unmatched conditions remain unknown.
                    </p>

                    {(editModel.image_prices?.variants || []).map((variant, index) => (
                      <div key={index} className="grid min-w-0 grid-cols-1 gap-3 border border-border bg-edge-950 p-3 sm:grid-cols-3">
                        {(['size', 'quality', 'price'] as const).map((field) => (
                          <Field key={field}>
                            <FieldLabel htmlFor={`em-variant-${index}-${field}`}>
                              {field === 'price' ? 'USD / image' : field}
                            </FieldLabel>
                            <Input
                              id={`em-variant-${index}-${field}`}
                              value={variant[field]}
                              onChange={(e) =>
                                setEditModel({
                                  ...editModel,
                                  image_prices: {
                                    ...editModel.image_prices,
                                    variants: (editModel.image_prices?.variants || []).map((v, i) =>
                                      i === index ? { ...v, [field]: e.target.value } : v,
                                    ),
                                  },
                                })
                              }
                              className="font-mono"
                            />
                          </Field>
                        ))}
                        <div className="sm:col-span-3">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() =>
                              setEditModel({
                                ...editModel,
                                image_prices: {
                                  ...editModel.image_prices,
                                  variants: (editModel.image_prices?.variants || []).filter((_, i) => i !== index),
                                },
                              })
                            }
                          >
                            <Trash2 className="size-3" />Remove variant
                          </Button>
                        </div>
                      </div>
                    ))}

                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        setEditModel({
                          ...editModel,
                          image_prices: {
                            ...editModel.image_prices,
                            variants: [...(editModel.image_prices?.variants || []), { size: '', quality: '', price: '' }],
                          },
                        })
                      }
                    >
                      <Plus className="size-3" />Add image price variant
                    </Button>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {(['text_input', 'image_input', 'text_output', 'image_output'] as const).map((field) => (
                        <Field key={field}>
                          <FieldLabel htmlFor={`em-image-${field}`}>{field.replace('_', ' ')} $/1M tokens</FieldLabel>
                          <Input
                            id={`em-image-${field}`}
                            inputMode="decimal"
                            value={editModel.image_prices?.[field] ?? ''}
                            onChange={(e) =>
                              setEditModel({
                                ...editModel,
                                image_prices: {
                                  ...editModel.image_prices,
                                  [field]: e.target.value.trim() || undefined,
                                },
                              })
                            }
                            className="font-mono"
                          />
                        </Field>
                      ))}
                    </div>

                    <Label className="flex cursor-pointer items-start gap-2 text-xs font-normal">
                      <Checkbox
                        checked={!!editModel.image_prices?.provider_cost}
                        onCheckedChange={(v) =>
                          setEditModel({
                            ...editModel,
                            image_prices: { ...editModel.image_prices, provider_cost: v === true },
                          })
                        }
                      />
                      Trust upstream usage.cost as USD (only when documented by this provider)
                    </Label>
                  </div>
                </details>
              </section>

              {/* 05 / Capabilities & Modalities */}
              <section className="space-y-3">
                <p className="border-b border-border pb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                  <span className="mr-2 font-mono text-chart-5">05</span>Capabilities & Modalities
                </p>
                <ModelCapabilities model={editModel} onChange={(patch) => setEditModel({ ...editModel, ...patch })} />
              </section>
            </div>

            <SheetFooter className="shrink-0 flex-wrap justify-between gap-2 border-t border-border bg-edge-950 px-4 py-3 sm:px-6 sm:py-4">
              <div>
                {editingExistingModel && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={busy}
                    onClick={() => deleteModel(editModel.id)}
                  >
                    <Trash2 className="size-3.5" />Delete model
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" onClick={() => setEditModel(null)}>
                  Cancel
                </Button>
                <Button type="button" disabled={busy} onClick={saveModel}>
                  <Check className="size-3.5" />Save & apply live
                </Button>
              </div>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
