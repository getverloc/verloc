import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Ban, Check, Clock, Copy, KeyRound, Pencil, Plus, RefreshCw, RotateCw, Search, ShieldAlert, Terminal, X } from 'lucide-react';
import { clientKeyStatus } from '../client-key-state';
import {
  createClientKey,
  editClientKey,
  fmtDateTime,
  fmtInt,
  listAdminModels,
  listClientKeys,
  revokeClientKey,
  rotateClientKey,
  type AdminModel,
  type ClientKey,
  type ClientKeyInput,
} from '../api';
import { KpiCard } from '../components/charts/shared';
import { ModelLogo } from '../components/EntityLogo';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../components/ui/alert-dialog';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import { Checkbox } from '../components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '../components/ui/empty';
import { Field, FieldDescription, FieldLabel, FieldLegend, FieldSet } from '../components/ui/field';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../components/ui/sheet';
import { Skeleton } from '../components/ui/skeleton';
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';

const EXPIRING_SOON_MS = 7 * 86_400_000;
const MAX_EXPIRY_TICK_MS = 30_000;

type KeyStatusFilter = 'all' | 'active' | 'expiring' | 'inactive';

const blank: ClientKeyInput = {
  name: '',
  allowed_models: ['*'],
  expires_at: 0,
  rpm: 0,
  tpm: 0,
  max_concurrent: 0,
};

const toLocalInput = (ts: number) =>
  new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function formatRemaining(ms: number): string {
  if (ms <= 60_000) return '<1m';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.ceil(hrs / 24)}d`;
}

function nextExpiryDelayMs(keys: ClientKey[], now: number): number | null {
  let nextBoundary = Number.POSITIVE_INFINITY;
  for (const key of keys) {
    if (key.revoked_at || key.expires_at <= 0 || key.expires_at <= now) continue;
    nextBoundary = Math.min(nextBoundary, key.expires_at);
    const soonAt = key.expires_at - EXPIRING_SOON_MS;
    if (soonAt > now) {
      nextBoundary = Math.min(nextBoundary, soonAt);
    }
  }
  if (!Number.isFinite(nextBoundary)) return null;
  return Math.max(1000, Math.min(MAX_EXPIRY_TICK_MS, nextBoundary - now));
}

export default function ClientKeys() {
  const [now, setNow] = useState(Date.now);
  const [keys, setKeys] = useState<ClientKey[]>([]);
  const [models, setModels] = useState<AdminModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<ClientKeyInput | null>(null);
  const [editing, setEditing] = useState('');
  const [formError, setFormError] = useState('');
  const [expiry, setExpiry] = useState('');
  const [hasExpiry, setHasExpiry] = useState(false);
  const [confirm, setConfirm] = useState<{ action: 'rotate' | 'revoke'; key: ClientKey } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>('all');
  // One-time secret: memory only, never written to browser storage.
  const [secret, setSecret] = useState('');
  const [secretModelHint, setSecretModelHint] = useState('');
  const [copied, setCopied] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [secretError, setSecretError] = useState('');

  const refresh = async () => {
    try {
      const result = await listClientKeys();
      setLoadError('');
      setNow(Date.now());
      setKeys(result.keys || []);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load API keys');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    listClientKeys()
      .then((result) => {
        if (!active) return;
        setKeys(result.keys || []);
        setNow(Date.now());
      })
      .catch((e) => {
        if (active) setLoadError(e instanceof Error ? e.message : 'Could not load API keys');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    listAdminModels()
      .then((m) => { if (active) setModels(m.models || []); })
      .catch((e) => { if (active) setLoadError(e instanceof Error ? e.message : 'Could not load model scopes'); });
    return () => { active = false; };
  }, []);

  // Smart visibility-aware expiry scheduler: sleeps up to 30s (or wakes right at an
  // imminent expiry boundary), pauses while hidden, and does zero work when no keys expire.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (document.visibilityState === 'hidden') return;
      const delay = nextExpiryDelayMs(keys, Date.now());
      if (delay === null) return;
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, delay);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNow(Date.now());
        schedule();
      } else if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [keys]);

  const openCreate = () => {
    setDraft({ ...blank, allowed_models: ['*'] });
    setEditing('');
    setExpiry('');
    setHasExpiry(false);
    setFormError('');
  };

  const openEdit = (key: ClientKey) => {
    setEditing(key.id);
    setDraft({
      name: key.name,
      allowed_models: key.allowed_models || [],
      expires_at: key.expires_at,
      rpm: key.rpm,
      tpm: key.tpm,
      max_concurrent: key.max_concurrent,
    });
    setHasExpiry(key.expires_at > 0);
    setExpiry(key.expires_at > 0 ? toLocalInput(key.expires_at) : '');
    setFormError('');
  };

  const pickModelHint = (allowedModels?: string[]): string => {
    const explicit = (allowedModels || []).find((m) => m && m !== '*');
    if (explicit) return explicit;
    return models.find((m) => !m.disabled)?.id || models[0]?.id || 'gpt-4o-mini';
  };

  const submitDraft = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const expires = hasExpiry ? new Date(expiry).getTime() : 0;
    if (
      !draft.name.trim() ||
      !Number.isFinite(expires) ||
      (expires > 0 && expires <= Date.now()) ||
      [draft.rpm, draft.tpm, draft.max_concurrent].some((v) => v < 0 || !Number.isInteger(v))
    ) {
      setFormError('Enter a name, a future expiry (or switch expiry off), and non-negative integer limits.');
      return;
    }
    if (!draft.allowed_models.includes('*') && draft.allowed_models.length === 0) {
      setFormError('Select at least one model, or switch All models on.');
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      const body = { ...draft, name: draft.name.trim(), expires_at: expires };
      if (editing) {
        await editClientKey(editing, body);
        toast.success('API key policy saved.');
      } else {
        const response = await createClientKey(body);
        setSecret(response.key);
        setSecretModelHint(pickModelHint(body.allowed_models));
        setCopied(false);
        setCopiedCurl(false);
        setSecretError('');
        toast.success('API key created. Save the secret now — it is shown only once.');
      }
      setDraft(null);
      setEditing('');
      await refresh();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'API key operation failed');
    } finally {
      setBusy(false);
    }
  };

  const doConfirm = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    setConfirmError('');
    try {
      if (confirm.action === 'rotate') {
        const result = await rotateClientKey(confirm.key.id);
        setSecret(result.key);
        setSecretModelHint(pickModelHint(confirm.key.allowed_models));
        setCopied(false);
        setCopiedCurl(false);
        setSecretError('');
        toast.success('API key rotated. Update your application now.');
      } else {
        await revokeClientKey(confirm.key.id);
        toast.success('API key revoked. Attribution history is retained.');
      }
      setConfirm(null);
      await refresh();
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : 'API key operation failed');
    } finally {
      setConfirmBusy(false);
    }
  };

  const curlQuickstart = useMemo(() => {
    if (!secret) return '';
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const modelId = secretModelHint || models[0]?.id || 'gpt-4o-mini';
    return [
      `curl ${origin}/v1/chat/completions \\`,
      `  -H "Authorization: Bearer ${secret}" \\`,
      '  -H "Content-Type: application/json" \\',
      `  -d '{"model":"${modelId}","messages":[{"role":"user","content":"Hello"}]}'`,
    ].join('\n');
  }, [secret, secretModelHint, models]);

  const copySecret = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      toast.success('Client API key copied.');
    } catch {
      setSecretError('Clipboard unavailable. Select and copy the secret manually.');
    }
  };

  const copyCurl = async () => {
    try {
      await navigator.clipboard.writeText(curlQuickstart);
      setCopiedCurl(true);
      toast.success('curl quickstart copied.');
      setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      setSecretError('Clipboard unavailable. Select and copy the curl command manually.');
    }
  };

  const allModels = !draft || draft.allowed_models.includes('*');
  const scopeIds = draft
    ? [...models.map((m) => m.id), ...draft.allowed_models].filter((id, i, arr) => arr.indexOf(id) === i)
    : [];

  const stats = useMemo(() => {
    let active = 0;
    let expiringSoon = 0;
    let expired = 0;
    let revoked = 0;
    let restricted = 0;
    for (const key of keys) {
      const status = clientKeyStatus(key, now);
      if (status === 'Revoked') {
        revoked += 1;
      } else if (status === 'Expired') {
        expired += 1;
      } else {
        active += 1;
        if (key.expires_at > 0 && key.expires_at - now <= EXPIRING_SOON_MS) expiringSoon += 1;
        if (key.allowed_models?.length && !key.allowed_models.includes('*')) restricted += 1;
      }
    }
    return { total: keys.length, active, expiringSoon, expired, revoked, inactive: expired + revoked, restricted };
  }, [keys, now]);

  const filteredKeys = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return keys.filter((key) => {
      const status = clientKeyStatus(key, now);
      const expiringSoon = status === 'Active' && key.expires_at > 0 && key.expires_at - now <= EXPIRING_SOON_MS;

      if (statusFilter === 'active' && status !== 'Active') return false;
      if (statusFilter === 'expiring' && !expiringSoon) return false;
      if (statusFilter === 'inactive' && status === 'Active') return false;

      if (!needle) return true;
      const hay = `${key.name} ${key.prefix} ${key.id} ${(key.allowed_models || []).join(' ')} ${status}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [keys, now, searchQuery, statusFilter]);

  const statusTabs: { id: KeyStatusFilter; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: stats.total },
    { id: 'active', label: 'Active', count: stats.active },
    { id: 'expiring', label: 'Expiring', count: stats.expiringSoon },
    { id: 'inactive', label: 'Revoked / Expired', count: stats.inactive },
  ];

  const kpiReady = !loading && !loadError;

  return (
    <div className="min-w-0 space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4 lg:gap-6">
        <KpiCard
          label="Active Keys"
          value={kpiReady ? fmtInt(stats.active) : '—'}
          accent="text-emerald-400"
          badge={
            kpiReady ? (
              <span className="border border-border bg-edge-950 px-2 py-0.5 font-mono text-[10.5px] text-edge-300 tabular-nums">
                {fmtInt(stats.total)} total
              </span>
            ) : undefined
          }
          sub="Authorized application credentials"
        />

        <KpiCard
          label="Expiring ≤7d"
          value={kpiReady ? fmtInt(stats.expiringSoon) : '—'}
          accent={stats.expiringSoon > 0 ? 'text-amber-300' : 'text-foreground'}
          badge={
            kpiReady && stats.expiringSoon > 0 ? (
              <span className="border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[10.5px] text-amber-300">
                Action soon
              </span>
            ) : undefined
          }
          sub={stats.expiringSoon > 0 ? 'Rotate before expiry window' : 'No imminent expirations'}
        />

        <KpiCard
          label="Inactive / Revoked"
          value={kpiReady ? fmtInt(stats.inactive) : '—'}
          accent={stats.inactive > 0 ? 'text-edge-200' : 'text-edge-400'}
          sub={
            <span className="font-mono tabular-nums">
              {kpiReady ? `${fmtInt(stats.revoked)} revoked · ${fmtInt(stats.expired)} expired` : 'Attribution retained'}
            </span>
          }
        />

        <KpiCard
          label="Model-Scoped"
          value={kpiReady ? fmtInt(stats.restricted) : '—'}
          accent="text-cyber-blue"
          sub="Active keys with explicit allowlists"
        />
      </div>

      {loadError && (
        <div className="flex flex-wrap items-center gap-3 border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs">
          <p role="alert" className="min-w-0 flex-1 break-words text-rose-300">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => { setLoading(true); void refresh(); }}>
            Retry
          </Button>
        </div>
      )}

      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="border-b border-border py-4">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="size-4 shrink-0 text-primary" aria-hidden="true" />
            Client API keys
          </CardTitle>
          <CardDescription>
            Application access credentials. Owner sessions and upstream provider credentials are managed separately.
          </CardDescription>
          <CardAction className="@md/card-header:self-center">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={busy || loading} onClick={() => void refresh()}>
                <RefreshCw className="size-3.5" aria-hidden="true" />Refresh
              </Button>
              <Button size="sm" onClick={openCreate}>
                <Plus className="size-3.5" aria-hidden="true" />Create API key
              </Button>
            </div>
          </CardAction>
        </CardHeader>

        {/* Live search + status filter toolbar */}
        {!loading && keys.length > 0 && (
          <div className="flex flex-col gap-3 border-b border-border bg-edge-950/70 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5">
            <div
              role="group"
              aria-label="Filter keys by status"
              className="flex flex-wrap items-center gap-0.5 border border-border bg-edge-950 p-0.5 sm:inline-flex"
            >
              {statusTabs.map((tab) => {
                const active = statusFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setStatusFilter(tab.id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-edge-800 text-foreground'
                        : 'text-edge-400 hover:bg-edge-900 hover:text-edge-200'
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span className={`tabular-nums ${active ? 'text-primary' : 'text-edge-500'}`}>
                      {fmtInt(tab.count)}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-edge-400" aria-hidden="true" />
              <Input
                aria-label="Search client API keys"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search name, prefix, model…"
                className="w-full border-border bg-edge-900 pr-8 pl-9 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-edge-400 hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        )}

        <CardContent className="min-w-0 overflow-x-auto px-0">
          {loading && (
            <div className="space-y-3 p-4 sm:p-5">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          )}

          {!loading && keys.length === 0 && !loadError && (
            <Empty className="border-0 py-14">
              <EmptyHeader>
                <EmptyMedia variant="icon"><KeyRound /></EmptyMedia>
                <EmptyTitle>No client API keys yet</EmptyTitle>
                <EmptyDescription>Create a scoped API key with rate limits and model allowlists for your first application.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={openCreate}>
                  <Plus className="size-3.5" aria-hidden="true" />Create API key
                </Button>
              </EmptyContent>
            </Empty>
          )}

          {!loading && keys.length > 0 && filteredKeys.length === 0 && (
            <Empty className="border-0 py-14">
              <EmptyHeader>
                <EmptyMedia variant="icon"><KeyRound /></EmptyMedia>
                <EmptyTitle>No matching API keys</EmptyTitle>
                <EmptyDescription>Adjust the status tab or search term to see other client credentials.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => { setSearchQuery(''); setStatusFilter('all'); }}
                >
                  Reset filters
                </Button>
              </EmptyContent>
            </Empty>
          )}

          {!loading && filteredKeys.length > 0 && (
            <Table className="min-w-[1040px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-5">Application &amp; prefix</TableHead>
                  <TableHead>Model scope</TableHead>
                  <TableHead>Admission limits</TableHead>
                  <TableHead>Lifecycle</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredKeys.map((key) => {
                  const status = clientKeyStatus(key, now);
                  const expiringSoon = status === 'Active' && key.expires_at > 0 && key.expires_at - now <= EXPIRING_SOON_MS;
                  const isAllModels = key.allowed_models?.includes('*') || !key.allowed_models?.length;
                  const visibleModels = isAllModels ? [] : key.allowed_models.slice(0, 3);
                  const extraModels = isAllModels ? [] : key.allowed_models.slice(3);

                  const badgeClass =
                    status === 'Revoked'
                      ? 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                      : status === 'Expired'
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        : expiringSoon
                          ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                          : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400';

                  return (
                    <TableRow key={key.id} className={key.revoked_at ? 'opacity-60' : undefined}>
                      <TableCell className="py-3.5 pl-5 whitespace-normal">
                        <div className="flex min-w-0 items-center gap-3">
                          <span className="flex size-8 shrink-0 items-center justify-center border border-border bg-edge-950 text-primary">
                            <KeyRound className="size-3.5" aria-hidden="true" />
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-foreground">{key.name}</div>
                            <code className="mt-0.5 inline-block border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[11px] text-edge-400">
                              {key.prefix}…
                            </code>
                          </div>
                        </div>
                      </TableCell>

                      <TableCell className="max-w-64 whitespace-normal">
                        {isAllModels ? (
                          <Badge variant="outline" className="font-mono text-[10.5px]">All models (*)</Badge>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1">
                            {visibleModels.map((modelId) => (
                              <Badge
                                key={modelId}
                                variant="secondary"
                                className="max-w-44 truncate font-mono text-[10.5px]"
                                title={modelId}
                              >
                                {modelId}
                              </Badge>
                            ))}
                            {extraModels.length > 0 && (
                              <Tooltip>
                                <TooltipTrigger render={<span className="cursor-help" />}>
                                  <Badge variant="outline" className="font-mono text-[10px]">
                                    +{extraModels.length} more
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent className="max-w-xs font-mono text-[11px]">
                                  {extraModels.join(', ')}
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        )}
                      </TableCell>

                      <TableCell>
                        <div className="flex flex-col gap-1 font-mono text-[11px] tabular-nums">
                          <div className="flex items-center gap-2">
                            <span className="w-10 text-[10px] text-edge-500">RPM</span>
                            <span className={key.rpm ? 'text-foreground' : 'text-edge-500'}>
                              {key.rpm ? fmtInt(key.rpm) : 'Unlimited'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="w-10 text-[10px] text-edge-500">TPM</span>
                            <span className={key.tpm ? 'text-foreground' : 'text-edge-500'}>
                              {key.tpm ? fmtInt(key.tpm) : 'Unlimited'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="w-10 text-[10px] text-edge-500">Conc.</span>
                            <span className={key.max_concurrent ? 'text-foreground' : 'text-edge-500'}>
                              {key.max_concurrent ? fmtInt(key.max_concurrent) : 'Unlimited'}
                            </span>
                          </div>
                        </div>
                      </TableCell>

                      <TableCell>
                        <div className="font-mono text-[11px] tabular-nums text-edge-200">
                          {fmtDateTime(key.created_at)}
                        </div>
                        <div className={`mt-1 text-[11px] ${expiringSoon ? 'text-amber-300' : 'text-edge-400'}`}>
                          {key.expires_at > 0 ? (
                            <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                              {expiringSoon && <Clock className="size-3 shrink-0" aria-hidden="true" />}
                              Expires {fmtDateTime(key.expires_at)}
                            </span>
                          ) : (
                            'Never expires'
                          )}
                        </div>
                      </TableCell>

                      <TableCell>
                        <Badge variant="outline" className={badgeClass}>
                          {expiringSoon ? `Expiring in ${formatRemaining(key.expires_at - now)}` : status}
                        </Badge>
                      </TableCell>

                      <TableCell className="pr-5 text-right">
                        {!key.revoked_at ? (
                          <div className="flex justify-end gap-1.5">
                            <Button variant="outline" size="sm" disabled={busy} onClick={() => openEdit(key)}>
                              <Pencil className="size-3.5" aria-hidden="true" />Edit
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => { setConfirm({ action: 'rotate', key }); setConfirmError(''); }}
                            >
                              <RotateCw className="size-3.5" aria-hidden="true" />Rotate
                            </Button>
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={busy}
                              onClick={() => { setConfirm({ action: 'revoke', key }); setConfirmError(''); }}
                            >
                              <Ban className="size-3.5" aria-hidden="true" />Revoke
                            </Button>
                          </div>
                        ) : (
                          <span className="font-mono text-[11px] text-edge-500">Revoked</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>

        <CardFooter className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[11px] text-edge-400 sm:px-5">
          <span>Zero limits mean unlimited within gateway-wide bounds. Secrets are displayed once upon creation or rotation and cannot be retrieved later.</span>
          {!loading && keys.length > 0 && (
            <span className="font-mono tabular-nums text-edge-500">
              Showing {fmtInt(filteredKeys.length)} of {fmtInt(keys.length)}
            </span>
          )}
        </CardFooter>
      </Card>

      <Sheet open={draft !== null} onOpenChange={(open) => { if (!open && !busy) setDraft(null); }}>
        <SheetContent className="w-full max-w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader className="px-4! py-4! pr-12! sm:px-6! sm:py-5! sm:pr-12!">
            <span className="console-kicker text-primary">
              {editing ? 'Edit access policy' : 'New client credential'}
            </span>
            <SheetTitle className="pr-0!">{editing ? 'Edit API key policy' : 'Create client API key'}</SheetTitle>
            <SheetDescription>
              {editing
                ? 'Update model scopes, rate limits, and expiry. The secret itself never changes here.'
                : 'The generated secret is shown once after creation and never stored in the browser.'}
            </SheetDescription>
          </SheetHeader>

          {draft && (
            <form className="flex min-w-0 flex-1 flex-col" onSubmit={(e) => void submitDraft(e)}>
              <div className="min-w-0 flex-1 space-y-6 px-4 py-4 sm:px-6 sm:py-5">
                {formError && (
                  <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                    {formError}
                  </p>
                )}

                <section className="min-w-0 space-y-4">
                  <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Application identity</h3>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="key-name">Application name</FieldLabel>
                    <Input
                      id="key-name"
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="production-backend"
                      className="w-full"
                    />
                  </Field>
                  <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                    <div className="min-w-0">
                      <Label htmlFor="key-expiry-switch">Set expiry</Label>
                      <p className="mt-0.5 text-[11.5px] text-edge-400">Off means this credential never expires.</p>
                    </div>
                    <Switch
                      id="key-expiry-switch"
                      className="shrink-0"
                      checked={hasExpiry}
                      onCheckedChange={(v) => {
                        const on = v === true;
                        setHasExpiry(on);
                        if (on && !expiry) setExpiry(toLocalInput(Date.now() + 30 * 86400000));
                      }}
                    />
                  </div>
                  {hasExpiry && (
                    <Field className="min-w-0">
                      <FieldLabel htmlFor="key-expiry">Expires at (local time)</FieldLabel>
                      <Input
                        id="key-expiry"
                        type="datetime-local"
                        value={expiry}
                        onChange={(e) => setExpiry(e.target.value)}
                        className="w-full font-mono text-xs"
                      />
                    </Field>
                  )}
                </section>

                <FieldSet className="min-w-0 space-y-4 border-t border-border pt-5">
                  <FieldLegend className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Model access</FieldLegend>
                  <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                    <div className="min-w-0">
                      <Label htmlFor="key-all-models">Allow all models</Label>
                      <FieldDescription>Includes future models configured on this gateway.</FieldDescription>
                    </div>
                    <Switch
                      id="key-all-models"
                      className="shrink-0"
                      checked={allModels}
                      onCheckedChange={(v) => {
                        setDraft({ ...draft, allowed_models: v === true ? ['*'] : [] });
                      }}
                    />
                  </div>
                  {!allModels && (
                    <div className="max-h-64 min-w-0 space-y-2.5 overflow-y-auto border border-border bg-edge-950 p-3 sm:max-h-72 sm:p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <FieldDescription>Select models this key may invoke. Disabled models remain blocked.</FieldDescription>
                        <Badge variant={draft.allowed_models.length > 0 ? 'default' : 'outline'} className="shrink-0 font-mono tabular-nums">
                          {draft.allowed_models.length} selected
                        </Badge>
                      </div>
                      {draft.allowed_models.length === 0 && (
                        <p className="text-xs text-amber-300">
                          Select at least one model, or switch Allow all models back on.
                        </p>
                      )}
                      <div className="space-y-1.5 pt-1">
                        {scopeIds.map((id) => (
                          <Label
                            key={id}
                            className="flex min-w-0 cursor-pointer items-center gap-2.5 px-2 py-1.5 font-normal hover:bg-edge-900"
                          >
                            <Checkbox
                              className="shrink-0"
                              checked={draft.allowed_models.includes(id)}
                              onCheckedChange={(v) =>
                                setDraft({
                                  ...draft,
                                  allowed_models:
                                    v === true
                                      ? [...draft.allowed_models, id]
                                      : draft.allowed_models.filter((m) => m !== id),
                                })
                              }
                            />
                            <ModelLogo id={id} size="xs" />
                            <span className="min-w-0 break-all font-mono text-xs text-edge-200">{id}</span>
                          </Label>
                        ))}
                      </div>
                      {scopeIds.length === 0 && (
                        <p className="text-xs text-edge-400">
                          No models configured yet — this key will match no models until scopes are added.
                        </p>
                      )}
                    </div>
                  )}
                </FieldSet>

                <section className="min-w-0 space-y-4 border-t border-border pt-5">
                  <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-edge-300">Admission limits</h3>
                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                    {(['rpm', 'tpm', 'max_concurrent'] as const).map((field) => (
                      <Field key={field} className="min-w-0">
                        <FieldLabel htmlFor={`key-${field}`}>
                          {field === 'rpm' ? 'Requests / min' : field === 'tpm' ? 'Tokens / min' : 'Max concurrent'}
                        </FieldLabel>
                        <Input
                          id={`key-${field}`}
                          type="number"
                          min={0}
                          step={1}
                          value={String(draft[field])}
                          onChange={(e) => setDraft({ ...draft, [field]: Number(e.target.value) })}
                          className="w-full font-mono tabular-nums"
                        />
                      </Field>
                    ))}
                  </div>
                  <FieldDescription>
                    TPM is conservatively reserved before an upstream call and reconciled when token usage arrives. Zero means unlimited. Limits are not billing budgets.
                  </FieldDescription>
                </section>
              </div>

              <SheetFooter className="flex-wrap px-4 sm:px-6">
                <Button type="button" variant="outline" disabled={busy} onClick={() => setDraft(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? 'Saving…' : editing ? 'Save policy' : 'Create key'}
                </Button>
              </SheetFooter>
            </form>
          )}
        </SheetContent>
      </Sheet>

      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open && !confirmBusy) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.action === 'rotate' ? `Rotate ${confirm.key.name}?` : `Revoke ${confirm?.key.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.action === 'rotate'
                ? 'Its current secret stops working immediately. A new secret will be revealed once.'
                : 'This immediately blocks new requests and cannot be undone. Historical request attribution is retained.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirmError && (
            <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs break-words text-rose-300">
              {confirmError}
            </p>
          )}
          <AlertDialogFooter>
            <Button variant="outline" disabled={confirmBusy} onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant={confirm?.action === 'revoke' ? 'destructive' : 'default'}
              disabled={confirmBusy}
              onClick={() => void doConfirm()}
            >
              {confirmBusy ? 'Working…' : confirm?.action === 'rotate' ? 'Rotate key' : 'Revoke key'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={secret !== ''}>
        <DialogContent
          showCloseButton={false}
          className="min-w-0 max-w-[calc(100vw-1rem)] gap-4 overflow-x-hidden border-primary/35 p-4 sm:max-w-xl sm:gap-5 sm:p-5"
        >
          <DialogHeader className="min-w-0">
            <div className="mb-1 flex items-center gap-2 text-xs font-medium text-primary">
              <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
              One-time secret — action required
            </div>
            <DialogTitle className="pr-0! font-heading text-lg font-medium tracking-[0.01em]">
              Save your API key now
            </DialogTitle>
            <DialogDescription>
              This secret is shown only once and is never persisted in browser storage. Copy it directly to your secret manager or test it immediately below.
            </DialogDescription>
          </DialogHeader>

          <div className="min-w-0 max-w-full border border-primary/35 bg-edge-950 p-3.5 sm:p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-primary">
                Client bearer token
              </p>
              <Button type="button" variant="outline" size="sm" onClick={() => void copySecret()}>
                {copied ? <Check className="size-3.5 text-emerald-400" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                {copied ? 'Copied' : 'Copy secret'}
              </Button>
            </div>
            <code className="block min-w-0 max-w-full overflow-x-auto font-mono text-xs leading-relaxed break-all text-foreground select-all sm:text-sm">
              {secret}
            </code>
          </div>

          {/* Ready-to-copy curl quickstart block */}
          <div className="min-w-0 max-w-full overflow-hidden border border-border bg-edge-950">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-edge-900 px-3 py-2 sm:px-3.5">
              <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-edge-300">
                <Terminal className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                curl quickstart
              </span>
              <Button type="button" variant="outline" size="sm" onClick={() => void copyCurl()}>
                {copiedCurl ? <Check className="size-3.5 text-emerald-400" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                {copiedCurl ? 'Copied curl' : 'Copy curl'}
              </Button>
            </div>
            <pre className="min-w-0 max-w-full overflow-x-auto p-3 font-mono text-[11px] leading-relaxed text-edge-200 select-all sm:p-3.5">
              {curlQuickstart}
            </pre>
          </div>

          {secretError && (
            <p role="alert" className="text-xs break-words text-rose-300">{secretError}</p>
          )}
          <DialogFooter className="-mx-4 -mb-4 px-4 sm:-mx-5 sm:-mb-5 sm:px-5">
            <Button variant="outline" onClick={() => void copySecret()}>
              {copied ? <Check className="size-3.5 text-emerald-400" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
              {copied ? 'Secret copied' : 'Copy secret'}
            </Button>
            <Button onClick={() => setSecret('')}>I saved it · Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
