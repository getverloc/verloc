import { useState } from 'react';
import {
  deleteAdminProviderKey,
  discoverUpstreamModels,
  listAdminProviders,
  type KeyStat,
  type ModelsDevProvider,
  type ProbeConn,
} from '../../api';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Field, FieldDescription, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { Check, Eye, EyeOff, FlaskConical, KeyRound, Loader2, ShieldCheck, Trash2 } from 'lucide-react';
import { ProviderLogo } from '../EntityLogo';
import { ProviderDirectoryPicker } from './ProviderDirectoryPicker';
import {
  API_FORMAT_BADGE_LABELS,
  API_FORMAT_LABELS,
  countStagedKeys,
  defaultAuthPlaceholders,
  firstProbeKey,
  parseAPIFormat,
  resolveModelsDevProviderDefaults,
  type EditorActions,
} from './shared';
import type { ProviderEditorState } from './useProviderEditor';

type ProviderEditorProps = ProviderEditorState &
  Pick<EditorActions, 'run' | 'setConfirm'> & {
    busy: boolean;
    liveKeys?: KeyStat[];
  };

type ProbeStatus =
  | { state: 'idle' }
  | { state: 'testing' }
  | { state: 'ok'; count: number; ms: number }
  | { state: 'error'; message: string };

export function ProviderEditor({
  editProvider,
  setEditProvider,
  originalProviderName,
  saveProvider,
  busy,
  run,
  setConfirm,
  liveKeys,
}: ProviderEditorProps) {
  const [selectedDirectoryId, setSelectedDirectoryId] = useState('');
  const [showAppendKey, setShowAppendKey] = useState(false);
  const [probe, setProbe] = useState<ProbeStatus>({ state: 'idle' });
  const [trackedKey, setTrackedKey] = useState<string | null>(null);

  const editorKey = editProvider ? `${originalProviderName || '__new'}` : null;
  if (editorKey !== trackedKey) {
    setTrackedKey(editorKey);
    setSelectedDirectoryId('');
    setShowAppendKey(false);
    setProbe({ state: 'idle' });
  }

  const editingExistingProvider = !!originalProviderName;
  const apiFormat = parseAPIFormat(editProvider?.api_format);
  const placeholders = defaultAuthPlaceholders(apiFormat);
  const stagedKeyStats = countStagedKeys(editProvider?.keys_text || '');
  const hasCustomAuth = !!(editProvider?.auth_header?.trim() || editProvider?.auth_header_format?.trim());

  const applyModelsDevProvider = (item: ModelsDevProvider) => {
    if (!editProvider) return;
    const defaults = resolveModelsDevProviderDefaults(item);
    setSelectedDirectoryId(`md:${item.id}`);
    setProbe({ state: 'idle' });
    setEditProvider({
      ...editProvider,
      name: defaults.name,
      base_url: defaults.base_url || editProvider.base_url || '',
      api_format: defaults.api_format,
      no_auth: defaults.no_auth,
      synthesize_cli_headers: defaults.synthesize_cli_headers,
      strip_reasoning_content: defaults.strip_reasoning_content,
      allow_private_upstreams: defaults.allow_private_upstreams,
    });
  };

  const selectCustomProvider = () => {
    if (!editProvider) return;
    setSelectedDirectoryId('');
    setProbe({ state: 'idle' });
    setEditProvider({
      ...editProvider,
      name: '',
      base_url: '',
      api_format: 'openai',
      no_auth: false,
      synthesize_cli_headers: false,
      strip_reasoning_content: true,
      allow_private_upstreams: false,
    });
    window.setTimeout(() => document.getElementById('ep-name')?.focus(), 0);
  };

  const testConnection = async () => {
    if (!editProvider) return;
    if (!editingExistingProvider && !editProvider.base_url?.trim()) {
      setProbe({ state: 'error', message: 'Enter a base URL before testing.' });
      return;
    }
    const fk = firstProbeKey(editProvider.keys_text || '');
    const appendFk = firstProbeKey(editProvider.append_key || '');
    if (!editingExistingProvider && !editProvider.no_auth && !fk.api_key) {
      setProbe({ state: 'error', message: 'Paste at least one API key or enable keyless access.' });
      return;
    }

    const conn: ProbeConn = editingExistingProvider && !appendFk.api_key
      ? {
          provider: originalProviderName,
          allow_private_upstreams: !!editProvider.allow_private_upstreams,
        }
      : {
          provider: editProvider.name?.trim() || undefined,
          base_url: editProvider.base_url?.trim(),
          api_format: apiFormat,
          api_key: appendFk.api_key || fk.api_key || undefined,
          account_id: appendFk.account_id || fk.account_id || undefined,
          auth_header: editProvider.auth_header?.trim() || undefined,
          auth_header_format: editProvider.auth_header_format?.trim() || undefined,
          no_auth: !!editProvider.no_auth,
          synthesize_cli_headers: !!editProvider.synthesize_cli_headers,
          allow_private_upstreams: !!editProvider.allow_private_upstreams,
        };

    setProbe({ state: 'testing' });
    const started = performance.now();
    try {
      const res = await discoverUpstreamModels(conn);
      const ms = Math.max(1, Math.round(performance.now() - started));
      setProbe({ state: 'ok', count: (res.models || []).length, ms });
    } catch (e) {
      setProbe({ state: 'error', message: e instanceof Error ? e.message : 'Connection test failed' });
    }
  };

  return (
    <Sheet open={!!editProvider} onOpenChange={(open) => { if (!open) setEditProvider(null); }}>
      <SheetContent side="right" className="flex h-dvh w-full flex-col overflow-hidden sm:max-w-2xl">
        {editProvider && (
          <>
            <SheetHeader className="shrink-0 border-b border-border bg-edge-950 px-4 pr-12 sm:px-6 sm:pr-12">
              <div className="flex items-start gap-3">
                <ProviderLogo
                  name={editProvider.name || 'provider'}
                  baseUrl={editProvider.base_url}
                  size="md"
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-primary">
                      {editingExistingProvider ? 'Edit provider connection' : 'New provider connection'}
                    </span>
                    <Badge variant="outline" className="h-4.5 border-border px-1.5 text-[10px] font-normal">
                      {API_FORMAT_BADGE_LABELS[apiFormat]}
                    </Badge>
                    {editProvider.no_auth && (
                      <Badge variant="outline" className="h-4.5 border-chart-2/40 px-1.5 text-[10px] font-normal text-chart-2">
                        Keyless
                      </Badge>
                    )}
                    {editProvider.disabled && (
                      <Badge variant="outline" className="h-4.5 border-chart-4/40 px-1.5 text-[10px] font-normal text-chart-4">
                        Disabled
                      </Badge>
                    )}
                  </div>
                  <SheetTitle className="mt-1 break-all font-mono text-base">
                    {editingExistingProvider ? editProvider.name : (editProvider.name.trim() || 'New upstream provider')}
                  </SheetTitle>
                  <SheetDescription>
                    {editingExistingProvider
                      ? 'Connection settings apply live on save. Stored credentials are encrypted at rest and never exposed.'
                      : 'Choose a provider from models.dev or configure a custom provider below.'}
                  </SheetDescription>
                </div>
              </div>
            </SheetHeader>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:space-y-6 sm:px-6 sm:py-5">
              {!editingExistingProvider && (
                <ProviderDirectoryPicker
                  selectedId={selectedDirectoryId}
                  onSelectModelsDev={applyModelsDevProvider}
                  onSelectCustom={selectCustomProvider}
                  compact
                />
              )}

              {/* 01 / Identity + endpoint */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                    <span className="mr-2 font-mono text-primary">01</span>Identity & Endpoint
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={probe.state === 'testing' || busy}
                    onClick={() => { void testConnection(); }}
                  >
                    {probe.state === 'testing'
                      ? <><Loader2 className="size-3 animate-spin" />Testing…</>
                      : <><FlaskConical className="size-3" />Test connection</>}
                  </Button>
                </div>

                {probe.state === 'ok' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border border-primary/35 bg-primary/10 px-3 py-2 text-xs text-primary">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Check className="size-3.5 shrink-0" />
                      Reachable · {probe.count} upstream model{probe.count === 1 ? '' : 's'} discovered
                    </span>
                    <span className="font-mono text-[11px] tabular-nums">{probe.ms}ms</span>
                  </div>
                )}
                {probe.state === 'error' && (
                  <div role="alert" className="border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words text-destructive">
                    {probe.message}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="ep-name">Provider name</FieldLabel>
                    <Input
                      id="ep-name"
                      value={editProvider.name || ''}
                      onChange={(e) => setEditProvider({ ...editProvider, name: e.target.value })}
                      disabled={editingExistingProvider}
                      placeholder="openai or subq"
                      className="font-mono"
                    />
                    <FieldDescription>Lowercase identifier; no spaces or slashes.</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ep-api-format">API format</FieldLabel>
                    <Select
                      value={apiFormat}
                      onValueChange={(value) => setEditProvider({ ...editProvider, api_format: parseAPIFormat(value) })}
                    >
                      <SelectTrigger id="ep-api-format" aria-label="Provider API format">
                        <SelectValue>{API_FORMAT_LABELS[apiFormat]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="openai">{API_FORMAT_LABELS.openai}</SelectItem>
                        <SelectItem value="systemone">{API_FORMAT_LABELS.systemone}</SelectItem>
                        <SelectItem value="fish">{API_FORMAT_LABELS.fish}</SelectItem>
                        <SelectItem value="elevenlabs">{API_FORMAT_LABELS.elevenlabs}</SelectItem>
                      </SelectContent>
                    </Select>
                    <FieldDescription>
                      Standard providers serve Chat, System One, Embeddings, Images, and Audio on one provider.
                    </FieldDescription>
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="ep-base">Base URL</FieldLabel>
                  <Input
                    id="ep-base"
                    value={editProvider.base_url || ''}
                    onChange={(e) => setEditProvider({ ...editProvider, base_url: e.target.value })}
                    placeholder={placeholders.baseUrl}
                    className="font-mono"
                  />
                  <FieldDescription>Usually ends in /v1 (Fish Audio and ElevenLabs use the API root).</FieldDescription>
                </Field>

                <details className="border border-border bg-edge-950 px-3 py-2.5 sm:px-3.5" open={hasCustomAuth}>
                  <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground">
                    Custom authentication header & format {hasCustomAuth ? '· customized' : '· default'}
                  </summary>
                  <div className="mt-3 grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="ep-auth-header">Auth header</FieldLabel>
                      <Input
                        id="ep-auth-header"
                        value={editProvider.auth_header || ''}
                        onChange={(e) => setEditProvider({ ...editProvider, auth_header: e.target.value })}
                        placeholder={placeholders.header}
                        className="font-mono"
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="ep-auth-format">Auth format (%s = key)</FieldLabel>
                      <Input
                        id="ep-auth-format"
                        value={editProvider.auth_header_format || ''}
                        onChange={(e) => setEditProvider({ ...editProvider, auth_header_format: e.target.value })}
                        placeholder={placeholders.format}
                        className="font-mono"
                      />
                    </Field>
                  </div>
                </details>
              </section>

              {/* 02 / Credential vault */}
              <section className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                  <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                    <span className="mr-2 font-mono text-chart-2">02</span>Credential Vault
                  </p>
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <ShieldCheck className="size-3 text-primary" />Encrypted at rest
                  </span>
                </div>

                {!editingExistingProvider ? (
                  <Field>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <FieldLabel htmlFor="ep-keys">API keys</FieldLabel>
                      {stagedKeyStats.total > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="h-4.5 border-primary/35 px-1.5 font-mono text-[10px] text-primary">
                            {stagedKeyStats.total} key{stagedKeyStats.total === 1 ? '' : 's'} staged
                          </Badge>
                          {stagedKeyStats.withAccount > 0 && (
                            <Badge variant="outline" className="h-4.5 border-chart-2/35 px-1.5 font-mono text-[10px] text-chart-2">
                              {stagedKeyStats.withAccount} account_id:key
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                    <Textarea
                      id="ep-keys"
                      value={editProvider.keys_text || ''}
                      onChange={(e) => setEditProvider({ ...editProvider, keys_text: e.target.value })}
                      placeholder={editProvider.no_auth ? 'Optional (keyless mode enabled)' : 'sk-…\nOne key per line for automatic round-robin & failover'}
                      rows={4}
                      className="font-mono text-xs"
                    />
                    <FieldDescription>
                      Paste one key per line for pooled failover, or <code className="font-mono text-foreground/80">account_id:api_key</code> for Cloudflare Workers AI.
                    </FieldDescription>
                  </Field>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <FieldLabel>Stored keys ({(editProvider.keys || []).length})</FieldLabel>
                      {liveKeys && liveKeys.length > 0 && (
                        <span className="text-[10.5px] tabular-nums text-muted-foreground">
                          {liveKeys.filter((k) => k.healthy).length}/{liveKeys.length} healthy in live pool
                        </span>
                      )}
                    </div>
                    {(editProvider.keys || []).length === 0 ? (
                      <div className="border border-dashed border-border bg-edge-950 px-4 py-4 text-center text-xs text-muted-foreground">
                        {editProvider.no_auth ? 'Keyless provider — no stored credentials required.' : 'No stored credentials yet. Append a key below.'}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {(editProvider.keys || []).map((k) => {
                          const live = liveKeys?.find((lk) => lk.key === k.masked);
                          return (
                            <div
                              key={k.id}
                              className="flex min-w-0 flex-wrap items-center justify-between gap-2 border border-border bg-edge-950 px-3 py-2.5 text-xs"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                                <div className="min-w-0">
                                  <div className="truncate font-mono text-[11.5px] text-foreground">
                                    {k.masked}
                                    {k.account_id ? <span className="text-muted-foreground"> · {k.account_id}</span> : null}
                                  </div>
                                  {live && (
                                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] tabular-nums text-muted-foreground">
                                      <span className={live.healthy ? 'text-primary' : 'text-chart-4'}>
                                        {live.healthy ? 'Healthy' : live.cooldown_sec > 0 ? `Cooldown ${live.cooldown_sec}s` : 'Unhealthy'}
                                      </span>
                                      <span>· {live.requests.toLocaleString()} req</span>
                                      {live.err > 0 && <span className="text-destructive">· {live.err} err</span>}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                disabled={busy}
                                onClick={() => {
                                  setConfirm({
                                    title: `Remove credential ${k.masked}?`,
                                    body: 'In-flight requests may still finish. The remaining keys keep serving.',
                                    confirmLabel: 'Remove credential',
                                    run: () => {
                                      void run(async () => {
                                        await deleteAdminProviderKey(editProvider.name, k.id);
                                        const p = (await listAdminProviders()).providers.find((x) => x.name === editProvider.name);
                                        if (p) setEditProvider({ ...editProvider, keys: p.keys, append_key: '' });
                                      }, 'Credential removed');
                                    },
                                  });
                                }}
                              >
                                <Trash2 className="size-3" />Remove
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <Field>
                      <FieldLabel htmlFor="ep-append-key">Append new credential</FieldLabel>
                      <div className="relative">
                        <Input
                          id="ep-append-key"
                          type={showAppendKey ? 'text' : 'password'}
                          value={editProvider.append_key || ''}
                          onChange={(e) => setEditProvider({ ...editProvider, append_key: e.target.value })}
                          placeholder="sk-… or account_id:api_key"
                          className="pr-9 font-mono"
                        />
                        <button
                          type="button"
                          aria-label={showAppendKey ? 'Hide credential' : 'Show credential'}
                          onClick={() => setShowAppendKey((v) => !v)}
                          className="absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        >
                          {showAppendKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                        </button>
                      </div>
                      <FieldDescription>Added to the key pool encrypted on save without disturbing existing keys.</FieldDescription>
                    </Field>
                  </div>
                )}
              </section>

              {/* 03 / Resilience, limits & protocol */}
              <section className="space-y-4">
                <p className="border-b border-border pb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                  <span className="mr-2 font-mono text-chart-3">03</span>Resilience, Limits & Protocol
                </p>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor="ep-cooldown">Cooldown (sec)</FieldLabel>
                    <Input
                      id="ep-cooldown"
                      value={editProvider.cooldown_seconds ?? ''}
                      onChange={(e) => setEditProvider({ ...editProvider, cooldown_seconds: e.target.value })}
                      placeholder="30"
                      inputMode="numeric"
                      className="font-mono"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ep-timeout">Timeout (sec)</FieldLabel>
                    <Input
                      id="ep-timeout"
                      value={editProvider.request_timeout_seconds ?? ''}
                      onChange={(e) => setEditProvider({ ...editProvider, request_timeout_seconds: e.target.value })}
                      placeholder="0 (default)"
                      inputMode="numeric"
                      className="font-mono"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ep-max-tokens">Max tokens cap</FieldLabel>
                    <Input
                      id="ep-max-tokens"
                      value={editProvider.max_tokens ?? ''}
                      onChange={(e) => setEditProvider({ ...editProvider, max_tokens: e.target.value })}
                      placeholder="0 (none)"
                      inputMode="numeric"
                      className="font-mono"
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="ep-max-in-flight">Max in-flight (bulkhead)</FieldLabel>
                    <Input
                      id="ep-max-in-flight"
                      value={editProvider.max_in_flight ?? ''}
                      onChange={(e) => setEditProvider({ ...editProvider, max_in_flight: e.target.value })}
                      placeholder="0 (unbounded)"
                      inputMode="numeric"
                      className="font-mono"
                    />
                    <FieldDescription>Per-provider concurrency cap (0–4096). Excess requests fail over immediately.</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ep-keep-warm">Keep-warm interval (sec)</FieldLabel>
                    <Input
                      id="ep-keep-warm"
                      value={editProvider.keep_warm_seconds ?? ''}
                      onChange={(e) => setEditProvider({ ...editProvider, keep_warm_seconds: e.target.value })}
                      placeholder="0 (off)"
                      inputMode="numeric"
                      className="font-mono"
                    />
                    <FieldDescription>Periodic TLS keep-alive probe (1–300s) to reduce cold-start latency.</FieldDescription>
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {[
                    {
                      id: 'ep-opt-disabled',
                      checked: !!editProvider.disabled,
                      onChange: (v: boolean) => setEditProvider({ ...editProvider, disabled: v }),
                      title: 'Disabled',
                      desc: 'Preserve config without serving live traffic.',
                    },
                    {
                      id: 'ep-opt-private',
                      checked: !!editProvider.allow_private_upstreams,
                      onChange: (v: boolean) => setEditProvider({ ...editProvider, allow_private_upstreams: v }),
                      title: 'Allow private / LAN upstream',
                      desc: 'Enable only for local or internal RFC1918 endpoints.',
                    },
                    {
                      id: 'ep-opt-noauth',
                      checked: !!editProvider.no_auth,
                      onChange: (v: boolean) => setEditProvider({ ...editProvider, no_auth: v }),
                      title: 'Keyless endpoint (no_auth)',
                      desc: 'Skip sending upstream credential headers.',
                    },
                    {
                      id: 'ep-opt-synth',
                      checked: !!editProvider.synthesize_cli_headers,
                      onChange: (v: boolean) => setEditProvider({ ...editProvider, synthesize_cli_headers: v }),
                      title: 'Synthesize CLI headers',
                      desc: 'Add CLI-compatible headers for endpoints like OpenCode Zen.',
                    },
                    {
                      id: 'ep-opt-strip',
                      checked: editProvider.strip_reasoning_content !== false,
                      onChange: (v: boolean) => setEditProvider({ ...editProvider, strip_reasoning_content: v }),
                      title: 'Strip reasoning content',
                      desc: 'Omit upstream reasoning_content from standard responses.',
                    },
                  ].map((opt) => (
                    <label
                      key={opt.id}
                      htmlFor={opt.id}
                      className={`flex cursor-pointer items-start gap-2.5 border p-3 transition-colors ${
                        opt.checked
                          ? 'border-primary/35 bg-primary/5'
                          : 'border-border bg-edge-950 hover:border-border'
                      }`}
                    >
                      <Checkbox
                        id={opt.id}
                        className="mt-0.5"
                        checked={opt.checked}
                        onCheckedChange={(v) => opt.onChange(v === true)}
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-foreground">{opt.title}</span>
                        <span className="mt-0.5 block text-[10.5px] leading-snug text-muted-foreground">{opt.desc}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </section>
            </div>

            <SheetFooter className="shrink-0 flex-wrap justify-between gap-2 border-t border-border bg-edge-950 px-4 py-3 sm:px-6 sm:py-4">
              <Button type="button" variant="outline" onClick={() => setEditProvider(null)}>
                Cancel
              </Button>
              <Button type="button" disabled={busy} onClick={saveProvider}>
                <Check className="size-3.5" />
                Save & apply live
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
