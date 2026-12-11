import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  listAdminProviders,
  listAdminModels,
  upsertAdminProvider,
  deleteAdminProvider,
  deleteAdminModel,
  bulkModels,
  type AdminProvider,
  type AdminModel,
  type TabProps,
  type RouteTarget,
} from '../api';
import { ModelLogo, ProviderLogo } from '../components/EntityLogo';
import { primeLogoCatalog } from '../components/logoCatalog';
import { ProviderEditor } from '../components/admin/ProviderEditor';
import { useProviderEditor } from '../components/admin/useProviderEditor';
import { ModelEditor } from '../components/admin/ModelEditor';
import { useModelEditor } from '../components/admin/useModelEditor';
import { OnboardingWizard } from '../components/admin/OnboardingWizard';
import {
  API_FORMAT_BADGE_LABELS,
  formatModelKindLabel,
  parseAPIFormat,
  type PendingConfirm,
} from '../components/admin/shared';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../components/ui/alert-dialog';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardTitle } from '../components/ui/card';
import { Checkbox } from '../components/ui/checkbox';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';
import { Input } from '../components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import {
  AlertTriangle,
  Check,
  Compass,
  Copy,
  Database,
  KeyRound,
  Layers3,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react';

type Section = 'providers' | 'models';
type ProviderStatusFilter = 'all' | 'enabled' | 'disabled' | 'keyless';
type ModelKindFilter = 'all' | 'chat' | 'systemone' | 'embeddings' | 'images' | 'voice';

function InlineCopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    if (!navigator.clipboard) {
      toast.error('Clipboard unavailable in this browser context');
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true);
        toast.success(`Copied ${label}`);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => toast.error('Copy failed'),
    );
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={`Copy ${label}`}
      title={`Copy ${label}`}
      className="inline-flex size-5 shrink-0 items-center justify-center border border-transparent text-edge-500 transition-colors hover:border-border hover:bg-edge-800 hover:text-primary"
    >
      {copied ? <Check className="size-3 text-primary" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
    </button>
  );
}

export default function Admin({ state, section }: TabProps & { section: Section }) {
  const [providers, setProviders] = useState<AdminProvider[]>([]);
  const [models, setModels] = useState<AdminModel[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [pq, setPq] = useState('');
  const [pStatus, setPStatus] = useState<ProviderStatusFilter>('all');
  const [mq, setMq] = useState('');
  const [mProviderFilter, setMProviderFilter] = useState('__all');
  const [mKindFilter, setMKindFilter] = useState<ModelKindFilter>('all');
  const [mUnknownPricingOnly, setMUnknownPricingOnly] = useState(false);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [wizOpen, setWizOpen] = useState(false);
  const [wizInitialProvider, setWizInitialProvider] = useState<string | undefined>(undefined);

  const openWizard = useCallback((initialProvider?: string) => {
    setWizInitialProvider(initialProvider);
    setWizOpen(true);
  }, []);

  const refresh = useCallback(async (opts?: { keepErr?: boolean }) => {
    try {
      const [p, m] = await Promise.all([listAdminProviders(), listAdminModels()]);
      if (!opts?.keepErr) setErr(null);
      const nextProviders = p.providers || [];
      const nextModels = m.models || [];
      setProviders(nextProviders);
      setModels(nextModels);
      primeLogoCatalog(nextProviders, nextModels);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([listAdminProviders(), listAdminModels()])
      .then(([p, m]) => {
        if (active) {
          const nextProviders = p.providers || [];
          const nextModels = m.models || [];
          setProviders(nextProviders);
          setModels(nextModels);
          primeLogoCatalog(nextProviders, nextModels);
        }
      })
      .catch((e) => {
        if (active) setErr((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  // Open wizard when triggered from Cmd+K command palette
  useEffect(() => {
    const handler = () => openWizard();
    window.addEventListener('verloc:open-wizard', handler);
    return () => window.removeEventListener('verloc:open-wizard', handler);
  }, [openWizard]);

  const run = async (fn: () => Promise<void>, success: string) => {
    setBusy(true);
    setErr(null);
    let saved = false;
    try {
      await fn();
      saved = true;
      toast.success(success);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
    void refresh(saved ? undefined : { keepErr: true });
  };

  const providerEditor = useProviderEditor({ providers, run, setErr, setConfirm });
  const modelEditor = useModelEditor({ providers, models, run, setErr, setConfirm });
  const { editProvider } = providerEditor;
  const { editModel, setEditModel } = modelEditor;

  const providersByName = useMemo(
    () => Object.fromEntries(providers.map((p) => [p.name, p])),
    [providers],
  );

  const filteredProviders = useMemo(() => {
    const q = pq.trim().toLowerCase();
    return providers.filter((p) => {
      if (pStatus === 'enabled' && p.disabled) return false;
      if (pStatus === 'disabled' && !p.disabled) return false;
      if (pStatus === 'keyless' && !p.no_auth) return false;
      if (!q) return true;
      return `${p.name} ${p.base_url} ${p.api_format || ''}`.toLowerCase().includes(q);
    });
  }, [providers, pq, pStatus]);

  const filteredModels = useMemo(() => {
    const q = mq.trim().toLowerCase();
    return models.filter((m) => {
      if (mProviderFilter !== '__all' && m.backend !== mProviderFilter) return false;
      if (mUnknownPricingOnly && m.pricing_known) return false;
      if (mKindFilter !== 'all') {
        const k = m.kind || '';
        const ops = m.operations || [];
        if (mKindFilter === 'voice') {
          if (k !== 'speech' && k !== 'transcription' && !ops.includes('speech') && !ops.includes('transcription')) return false;
        } else if (k !== mKindFilter && !ops.includes(mKindFilter)) {
          return false;
        }
      }
      if (!q) return true;
      return `${m.id} ${m.name} ${m.backend} ${m.upstream} ${m.kind || ''} ${(m.operations || []).join(' ')} ${(m.tags || []).join(' ')} ${m.routing?.strategy || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [models, mq, mProviderFilter, mKindFilter, mUnknownPricingOnly]);

  const deleteProvider = (p: AdminProvider) => {
    setConfirm({
      title: `Delete provider ${p.name}?`,
      body: `Its ${p.keys.length} stored credential${p.keys.length === 1 ? '' : 's'} and connection settings are removed. Model routes pointing at ${p.name} stop working.`,
      confirmLabel: 'Delete provider',
      run: () => {
        void run(async () => {
          await deleteAdminProvider(p.name);
        }, 'Provider deleted');
      },
    });
  };

  const deleteModel = (id: string) => {
    setConfirm({
      title: `Delete model ${id}?`,
      body: 'Applications using this ID will fail until it is re-added. This cannot be undone.',
      confirmLabel: 'Delete model',
      run: () => {
        void run(async () => {
          await deleteAdminModel(id);
          if (editModel?.id === id) setEditModel(null);
        }, 'Model deleted');
      },
    });
  };

  const bulkAction = (action: 'enable' | 'disable' | 'delete') => {
    if (selectedModels.length === 0) return;
    if (action === 'delete') {
      setConfirm({
        title: `Delete ${selectedModels.length} model route${selectedModels.length === 1 ? '' : 's'}?`,
        body: 'Permanently removes the selected routes. This cannot be undone.',
        confirmLabel: 'Delete selected',
        run: () => {
          void run(async () => {
            await bulkModels(selectedModels, action);
            setSelectedModels([]);
          }, `${selectedModels.length} model(s) deleted`);
        },
      });
      return;
    }
    void run(async () => {
      await bulkModels(selectedModels, action);
      setSelectedModels([]);
    }, `${selectedModels.length} model(s): ${action}`);
  };

  const allFilteredSelected = filteredModels.length > 0 && filteredModels.every((m) => selectedModels.includes(m.id));
  const unknownPricingCount = useMemo(() => models.filter((m) => !m.pricing_known).length, [models]);

  const kpiCards = section === 'providers'
    ? [
        { label: 'Connections', value: providers.length, detail: 'Configured upstream providers', icon: Server, color: 'text-primary' },
        { label: 'Enabled', value: providers.filter((p) => !p.disabled).length, detail: 'Active connections serving traffic', icon: ShieldCheck, color: 'text-chart-2' },
        { label: 'Stored keys', value: providers.reduce((sum, p) => sum + p.keys.length, 0), detail: 'Encrypted upstream credentials', icon: KeyRound, color: 'text-chart-3' },
        { label: 'Keyless', value: providers.filter((p) => p.no_auth).length, detail: 'Endpoints without credential headers', icon: Layers3, color: 'text-edge-300' },
      ]
    : [
        { label: 'Model routes', value: models.length, detail: 'Application-facing model IDs', icon: Database, color: 'text-primary' },
        { label: 'Enabled', value: models.filter((m) => !m.disabled).length, detail: 'Active routes accepting requests', icon: ShieldCheck, color: 'text-chart-2' },
        { label: 'Multi-route', value: models.filter((m) => (m.routes || []).length > 0).length, detail: 'Models with fallback or weighted routes', icon: Layers3, color: 'text-chart-3' },
        { label: 'Unknown pricing', value: unknownPricingCount, detail: 'Excluded from spend totals (not $0)', icon: AlertTriangle, color: unknownPricingCount > 0 ? 'text-chart-4' : 'text-edge-300' },
      ];

  return (
    <div className="min-w-0 space-y-5 sm:space-y-6">
      {/* KPI strip */}
      <div className="grid grid-cols-2 gap-3.5 sm:gap-5 lg:grid-cols-4 lg:gap-6">
        {kpiCards.map(({ label, value, detail, icon: Icon, color }) => (
          <Card key={label} className="min-w-0 gap-0 border-border bg-card py-0">
            <CardContent className="min-w-0 p-3.5 sm:p-4.5">
              <div className="flex items-center justify-between gap-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.1em] text-edge-400 sm:gap-2 sm:text-[10.5px] sm:tracking-[0.12em]">
                <span className="truncate">{label}</span>
                <Icon className={`size-3.5 shrink-0 ${color}`} aria-hidden="true" />
              </div>
              <div className={`mt-2.5 font-heading text-[22px] leading-none font-medium tabular-nums tracking-[0.01em] sm:mt-3 sm:text-[26px] ${color}`}>
                {loading ? '—' : value}
              </div>
              <p className="mt-1.5 break-words font-mono text-[10.5px] leading-snug text-edge-500 sm:mt-2 sm:text-[11px]">{detail}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Inline error banner */}
      {err && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs sm:px-4 sm:py-3">
          <AlertTriangle className="size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words text-destructive">{err}</span>
          <Button variant="outline" size="xs" onClick={() => { void refresh(); }}>Retry</Button>
        </div>
      )}

      {/* Guided Onboarding Wizard */}
      <OnboardingWizard
        open={wizOpen}
        onOpenChange={(open) => {
          setWizOpen(open);
          if (!open) setWizInitialProvider(undefined);
        }}
        initialProvider={wizInitialProvider}
        providers={providers}
        models={models}
        busy={busy}
        refresh={refresh}
        setConfirm={setConfirm}
      />

      {/* Providers Directory */}
      {section === 'providers' && (
        <>
          <Card className="min-w-0 gap-0 border-border bg-card py-0">
            <div className="flex flex-col gap-3 border-b border-border p-3.5 sm:gap-3.5 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 sm:items-center">
                <div className="min-w-0">
                  <CardTitle className="flex flex-wrap items-baseline gap-2">
                    <span>Upstream providers</span>
                    <span className="font-mono text-[11.5px] font-normal text-edge-400">
                      {filteredProviders.length}{filteredProviders.length !== providers.length ? ` / ${providers.length}` : ''}
                    </span>
                  </CardTitle>
                  <CardDescription className="mt-1">
                    Encrypted credentials, circuit-breaker settings, and live pool health. Changes apply live.
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="ghost" size="sm" disabled={busy || loading} onClick={() => { void refresh(); }}>
                    <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />Refresh
                  </Button>
                  <Button variant="outline" size="sm" onClick={providerEditor.startNew}>
                    <Plus className="size-3.5" aria-hidden="true" />New provider
                  </Button>
                  <Button size="sm" onClick={() => openWizard()}>
                    <Compass className="size-3.5" aria-hidden="true" />Guided setup
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2.5 pt-0.5">
                <div className="inline-flex max-w-full flex-wrap items-center border border-border bg-edge-950 p-0.5">
                  {([
                    ['all', 'All'],
                    ['enabled', 'Enabled'],
                    ['disabled', 'Disabled'],
                    ['keyless', 'Keyless'],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setPStatus(id)}
                      className={`px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                        pStatus === id
                          ? 'bg-edge-800 text-foreground'
                          : 'text-edge-400 hover:text-edge-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-edge-500" aria-hidden="true" />
                  <Input
                    aria-label="Filter providers"
                    value={pq}
                    onChange={(e) => setPq(e.target.value)}
                    placeholder="Search connections…"
                    className="h-8 w-full pl-8 text-xs"
                  />
                </div>
              </div>
            </div>

            <CardContent className="min-w-0 px-0 pb-0">
              <div className="min-w-0 overflow-x-auto">
                <Table className="min-w-[740px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[42%] pl-4 sm:pl-5">Connection / Endpoint</TableHead>
                      <TableHead>Credentials &amp; Pool</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="pr-4 text-right sm:pr-5">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loading &&
                      Array.from({ length: 4 }).map((_, i) => (
                        <TableRow key={i}>
                          <TableCell colSpan={4}><Skeleton className="h-14 w-full" /></TableCell>
                        </TableRow>
                      ))}
                    {!loading && filteredProviders.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={4}>
                          <Empty className="py-12">
                            <EmptyHeader>
                              <EmptyTitle>{pq || pStatus !== 'all' ? 'No providers match' : 'No providers configured'}</EmptyTitle>
                              <EmptyDescription>
                                {pq || pStatus !== 'all'
                                  ? 'Try clearing your search or filter.'
                                  : 'Launch Guided setup to connect your first provider and auto-discover its models.'}
                              </EmptyDescription>
                            </EmptyHeader>
                          </Empty>
                        </TableCell>
                      </TableRow>
                    )}
                    {filteredProviders.map((p) => {
                      const pool = state?.keys?.[p.name] || [];
                      const up = pool.filter((k) => k.healthy).length;
                      const healthRatio = p.keys.length > 0 ? Math.min(100, Math.round((up / p.keys.length) * 100)) : 100;
                      const isEditing = editProvider?.name === p.name;
                      return (
                        <TableRow key={p.name} className={isEditing ? 'bg-primary/[0.06]' : ''}>
                          <TableCell className="py-4 pl-4 align-top sm:pl-5">
                            <div className="min-w-0 max-w-lg whitespace-normal">
                              <div className="flex items-center gap-2 font-mono text-xs font-medium text-foreground">
                                <ProviderLogo name={p.name} baseUrl={p.base_url} size="sm" />
                                <span className="break-all">{p.name}</span>
                              </div>
                              <div className="mt-1 flex items-center gap-1.5 font-mono text-[11px] text-edge-400">
                                <span className="break-all">{p.base_url}</span>
                                <InlineCopyButton value={p.base_url} label="base URL" />
                              </div>
                              <div className="mt-2.5 flex flex-wrap gap-1.5">
                                <Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px] font-normal">
                                  {p.model_count} model{p.model_count === 1 ? '' : 's'}
                                </Badge>
                                {p.api_format && p.api_format !== 'openai' && (
                                  <Badge variant="outline" className="h-4.5 border-chart-3/35 px-1.5 text-[10px] font-normal text-chart-3">
                                    {API_FORMAT_BADGE_LABELS[parseAPIFormat(p.api_format)]}
                                  </Badge>
                                )}
                                {p.no_auth && (
                                  <Badge variant="outline" className="h-4.5 border-chart-2/35 px-1.5 text-[10px] font-normal text-chart-2">
                                    Keyless
                                  </Badge>
                                )}
                                {p.max_tokens > 0 && (
                                  <Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px] font-normal">
                                    cap {p.max_tokens}
                                  </Badge>
                                )}
                                {p.max_in_flight && p.max_in_flight > 0 ? (
                                  <Badge variant="outline" className="h-4.5 border-chart-3/35 px-1.5 font-mono text-[10px] font-normal text-chart-3">
                                    bulkhead {p.max_in_flight}
                                  </Badge>
                                ) : null}
                                {p.keep_warm_seconds && p.keep_warm_seconds > 0 ? (
                                  <Badge variant="outline" className="h-4.5 border-chart-2/35 px-1.5 font-mono text-[10px] font-normal text-chart-2">
                                    warm {p.keep_warm_seconds}s
                                  </Badge>
                                ) : null}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="py-4 align-top">
                            <Tooltip>
                              <TooltipTrigger>
                                <span className="block w-28 text-left text-xs">
                                  <span className="block font-mono tabular-nums text-foreground">
                                    {p.keys.length} key{p.keys.length === 1 ? '' : 's'}
                                  </span>
                                  <span className={`mt-1 block font-mono text-[11px] tabular-nums ${up < p.keys.length ? 'text-chart-4' : 'text-primary'}`}>
                                    {p.no_auth && p.keys.length === 0 ? 'Keyless auth' : `${up} / ${p.keys.length} healthy`}
                                  </span>
                                  {p.keys.length > 0 && (
                                    <span className="mt-1.5 block h-1 w-full bg-edge-800">
                                      <span
                                        className={`block h-full ${up < p.keys.length ? 'bg-chart-4' : 'bg-primary'}`}
                                        style={{ width: `${healthRatio}%` }}
                                      />
                                    </span>
                                  )}
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                Live pool health from gateway state{pool.length !== p.keys.length ? ' (pool view may lag recent edits)' : ''}.
                              </TooltipContent>
                            </Tooltip>
                          </TableCell>
                          <TableCell className="py-4 align-top">
                            <Badge variant="outline" className={p.disabled ? 'border-chart-4/40 bg-chart-4/10 text-chart-4' : 'border-primary/35 bg-primary/10 text-primary'}>
                              {p.disabled ? 'Disabled' : 'Enabled'}
                            </Badge>
                          </TableCell>
                          <TableCell className="py-4 pr-4 align-top sm:pr-5">
                            <div className="flex min-w-48 flex-wrap justify-end gap-1.5">
                              <Button variant="outline" size="xs" onClick={() => openWizard(p.name)}>
                                <Plus className="size-3" aria-hidden="true" />Add models
                              </Button>
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={busy}
                                onClick={() => {
                                  void run(async () => {
                                    await upsertAdminProvider({ ...p, keys: undefined, model_count: undefined, disabled: !p.disabled });
                                  }, p.disabled ? 'Provider enabled' : 'Provider disabled');
                                }}
                              >
                                {p.disabled ? 'Enable' : 'Disable'}
                              </Button>
                              <Button variant="outline" size="xs" onClick={() => providerEditor.edit(p)}>
                                <Pencil className="size-3" aria-hidden="true" />Edit
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="text-edge-400 hover:bg-destructive/10 hover:text-destructive"
                                disabled={busy}
                                onClick={() => deleteProvider(p)}
                              >
                                <Trash2 className="size-3" aria-hidden="true" />Delete
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
            <div className="flex flex-wrap justify-between gap-2 border-t border-border bg-edge-950 px-4 py-2.5 font-mono text-[11px] text-edge-500 sm:px-5">
              <span>{loading ? 'Loading connections…' : `${filteredProviders.length} of ${providers.length} connections`}</span>
              <span>Upstream credentials are isolated from client API keys</span>
            </div>
          </Card>

          <ProviderEditor
            {...providerEditor}
            busy={busy}
            run={run}
            setConfirm={setConfirm}
            liveKeys={editProvider ? state?.keys?.[editProvider.name] : undefined}
          />
        </>
      )}

      {/* Models Directory */}
      {section === 'models' && (
        <>
          <Card className="min-w-0 gap-0 border-border bg-card py-0">
            <div className="flex flex-col gap-3 border-b border-border p-3.5 sm:gap-3.5 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 sm:items-center">
                <div className="min-w-0">
                  <CardTitle className="flex flex-wrap items-baseline gap-2">
                    <span>Model catalog</span>
                    <span className="font-mono text-[11.5px] font-normal text-edge-400">
                      {filteredModels.length}{filteredModels.length !== models.length ? ` / ${models.length}` : ''}
                    </span>
                  </CardTitle>
                  <CardDescription className="mt-1">
                    Application model IDs, primary targets, adaptive routing policies, and fallback routes.
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="ghost" size="sm" disabled={busy || loading} onClick={() => { void refresh(); }}>
                    <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />Refresh
                  </Button>
                  <Button variant="outline" size="sm" onClick={modelEditor.startNew}>
                    <Plus className="size-3.5" aria-hidden="true" />New model
                  </Button>
                  <Button size="sm" onClick={() => openWizard()}>
                    <Compass className="size-3.5" aria-hidden="true" />Guided setup
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <div className="inline-flex max-w-full flex-wrap items-center border border-border bg-edge-950 p-0.5">
                  {([
                    ['all', 'All'],
                    ['chat', 'Chat'],
                    ['systemone', 'System One'],
                    ['embeddings', 'Embeddings'],
                    ['images', 'Images'],
                    ['voice', 'Voice'],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setMKindFilter(id)}
                      className={`px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                        mKindFilter === id
                          ? 'bg-edge-800 text-foreground'
                          : 'text-edge-400 hover:text-edge-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {providers.length > 0 && (
                  <Select value={mProviderFilter} onValueChange={(v) => setMProviderFilter(v ?? '__all')}>
                    <SelectTrigger aria-label="Filter models by provider" className="h-8 w-full text-xs sm:w-44">
                      <SelectValue placeholder="All providers">
                        {mProviderFilter === '__all' ? 'All providers' : mProviderFilter}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__all">All providers</SelectItem>
                      {providers.map((p) => (
                        <SelectItem key={p.name} value={p.name}>{p.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}

                {unknownPricingCount > 0 && (
                  <button
                    type="button"
                    aria-pressed={mUnknownPricingOnly}
                    onClick={() => setMUnknownPricingOnly((v) => !v)}
                    className={`border px-2.5 py-1.5 font-mono text-[11px] font-medium transition-colors ${
                      mUnknownPricingOnly
                        ? 'border-chart-4/45 bg-chart-4/15 text-chart-4'
                        : 'border-border bg-edge-950 text-edge-400 hover:border-edge-500 hover:text-foreground'
                    }`}
                  >
                    Unknown pricing ({unknownPricingCount})
                  </button>
                )}

                <div className="relative w-full sm:ml-auto sm:w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-edge-500" aria-hidden="true" />
                  <Input
                    aria-label="Filter models"
                    value={mq}
                    onChange={(e) => setMq(e.target.value)}
                    placeholder="Search IDs, targets, tags…"
                    className="h-8 w-full pl-8 text-xs"
                  />
                </div>
              </div>
            </div>

            {selectedModels.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-primary/[0.06] px-3.5 py-2.5 text-xs sm:px-5">
                <div className="flex items-center gap-2">
                  <span className="font-mono font-medium text-primary">
                    {selectedModels.length} route{selectedModels.length === 1 ? '' : 's'} selected
                  </span>
                  <Button variant="ghost" size="xs" onClick={() => setSelectedModels([])}>
                    Clear
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button variant="outline" size="xs" disabled={busy} onClick={() => bulkAction('enable')}>Enable</Button>
                  <Button variant="outline" size="xs" disabled={busy} onClick={() => bulkAction('disable')}>Disable</Button>
                  <Button variant="destructive" size="xs" disabled={busy} onClick={() => bulkAction('delete')}>Delete</Button>
                </div>
              </div>
            )}

            <CardContent className="min-w-0 px-0 pb-0">
              <div className="min-w-0 overflow-x-auto">
                <Table className="min-w-[780px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10 pl-4 sm:w-11 sm:pl-5">
                        <Checkbox
                          aria-label="Select all filtered models"
                          checked={allFilteredSelected}
                          onCheckedChange={(v) => {
                            if (v === true) setSelectedModels(filteredModels.map((m) => m.id));
                            else setSelectedModels([]);
                          }}
                        />
                      </TableHead>
                      <TableHead className="w-[36%]">Application model / Pricing</TableHead>
                      <TableHead>Primary target &amp; Routing</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="pr-4 text-right sm:pr-5">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loading &&
                      Array.from({ length: 4 }).map((_, i) => (
                        <TableRow key={i}>
                          <TableCell colSpan={5}><Skeleton className="h-14 w-full" /></TableCell>
                        </TableRow>
                      ))}
                    {!loading && filteredModels.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5}>
                          <Empty className="py-12">
                            <EmptyHeader>
                              <EmptyTitle>{mq || mProviderFilter !== '__all' || mKindFilter !== 'all' || mUnknownPricingOnly ? 'No models match' : 'No models configured'}</EmptyTitle>
                              <EmptyDescription>
                                {mq || mProviderFilter !== '__all' || mKindFilter !== 'all' || mUnknownPricingOnly
                                  ? 'Adjust or clear your active filters.'
                                  : 'Add a model manually or launch Guided setup to discover models from your providers.'}
                              </EmptyDescription>
                            </EmptyHeader>
                          </Empty>
                        </TableCell>
                      </TableRow>
                    )}
                    {filteredModels.map((m) => {
                      const routes: RouteTarget[] = [{ backend: m.backend, upstream: m.upstream }, ...(m.routes || [])];
                      const fallbacks = routes.slice(1);
                      const weighted = m.routing?.strategy === 'weighted';
                      const providerBaseUrl = providersByName[m.backend]?.base_url;
                      const priceBits: string[] = [];
                      if (m.pricing_known) {
                        priceBits.push(
                          m.kind === 'embeddings'
                            ? `$${m.pricing_input}/1M in`
                            : `$${m.pricing_input} in / $${m.pricing_output} out`,
                        );
                      }
                      if (m.pricing_image != null) priceBits.push(`$${m.pricing_image}/img`);
                      if (m.pricing_per_million_chars != null) priceBits.push(`$${m.pricing_per_million_chars}/1M ch`);
                      if (m.pricing_per_audio_second != null) priceBits.push(`$${m.pricing_per_audio_second}/s`);
                      if (priceBits.length === 0 && m.image_prices?.variants?.length) {
                        priceBits.push(`${m.image_prices.variants.length} variant${m.image_prices.variants.length === 1 ? '' : 's'}`);
                      }
                      if (
                        priceBits.length === 0 &&
                        m.image_prices &&
                        ['text_input', 'image_input', 'text_output', 'image_output'].some(
                          (k) => m.image_prices?.[k as 'text_input'] !== undefined,
                        )
                      ) {
                        priceBits.push('Token components');
                      }
                      if (m.image_prices?.unsupported_conditions) priceBits.push('Review conditions');
                      const priceLabel = priceBits.length ? priceBits.join(' · ') : 'Pricing unknown';

                      return (
                        <TableRow
                          key={m.id}
                          className={selectedModels.includes(m.id) || editModel?.id === m.id ? 'bg-primary/[0.06]' : ''}
                        >
                          <TableCell className="py-4 pl-4 align-top sm:pl-5">
                            <Checkbox
                              aria-label={`Select ${m.id}`}
                              checked={selectedModels.includes(m.id)}
                              onCheckedChange={(v) =>
                                setSelectedModels(
                                  v === true ? [...selectedModels, m.id] : selectedModels.filter((id) => id !== m.id),
                                )
                              }
                            />
                          </TableCell>
                          <TableCell className="py-4 align-top">
                            <div className="min-w-0 max-w-md whitespace-normal">
                              <div className="flex items-center gap-2 font-mono text-xs font-medium text-foreground">
                                <ModelLogo
                                  id={m.id}
                                  upstream={m.upstream}
                                  ownedBy={m.owned_by}
                                  backend={m.backend}
                                  baseUrl={providerBaseUrl}
                                  size="sm"
                                />
                                <span className="break-all">{m.id}</span>
                                <InlineCopyButton value={m.id} label="model ID" />
                              </div>
                              <div className="mt-0.5 break-words text-[11px] text-edge-400">{m.name || m.upstream}</div>
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                <Badge variant="outline" className="h-4.5 border-chart-2/35 px-1.5 text-[10px] font-normal normal-case text-chart-2">
                                  {m.kind ? formatModelKindLabel(m.kind) : m.operations?.length ? m.operations.join(' + ') : 'unrestricted'}
                                </Badge>
                                <Badge
                                  variant="outline"
                                  className={`h-4.5 px-1.5 font-mono text-[10px] font-normal normal-case ${
                                    priceBits.length ? 'border-chart-4/35 text-chart-4' : 'border-border text-edge-400'
                                  }`}
                                >
                                  {priceLabel}
                                </Badge>
                                {m.routing?.strategy && m.routing.strategy !== 'ordered' && (
                                  <Badge variant="outline" className="h-4.5 border-chart-3/35 px-1.5 text-[10px] font-normal text-chart-3">
                                    {m.routing.strategy}
                                  </Badge>
                                )}
                                {m.routing?.hedge_delay_ms && m.routing.hedge_delay_ms > 0 ? (
                                  <Badge variant="outline" className="h-4.5 border-chart-3/35 px-1.5 font-mono text-[10px] font-normal text-chart-3">
                                    hedge {m.routing.hedge_delay_ms}ms
                                  </Badge>
                                ) : null}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="py-4 align-top">
                            <div className="min-w-0 max-w-xs whitespace-normal font-mono text-[11px]">
                              <div className="flex items-center gap-1.5 text-chart-2">
                                <ProviderLogo name={m.backend} baseUrl={providerBaseUrl} size="xs" />
                                <span className="break-all">
                                  {m.backend}{weighted ? ` · w:${m.routing?.primary_weight || 1}` : ''}
                                </span>
                              </div>
                              <div className="mt-1 break-all text-edge-400">{m.upstream}</div>
                              {fallbacks.length > 0 && (
                                <Tooltip>
                                  <TooltipTrigger>
                                    <span className="mt-1.5 inline-block cursor-help text-chart-3 underline decoration-dotted underline-offset-4">
                                      +{fallbacks.length} fallback{fallbacks.length === 1 ? '' : 's'}
                                    </span>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    <div className="max-w-sm space-y-1.5 break-all font-mono text-[11px]">
                                      {fallbacks.map((r, i) => (
                                        <div key={i}>
                                          {String(i + 2).padStart(2, '0')} · {r.backend}:{r.upstream}
                                          {weighted ? ` (w:${r.weight || 1})` : ''}
                                        </div>
                                      ))}
                                    </div>
                                  </TooltipContent>
                                </Tooltip>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="py-4 align-top">
                            <Badge variant="outline" className={m.disabled ? 'border-chart-4/40 bg-chart-4/10 text-chart-4' : 'border-primary/35 bg-primary/10 text-primary'}>
                              {m.disabled ? 'Disabled' : 'Enabled'}
                            </Badge>
                          </TableCell>
                          <TableCell className="py-4 pr-4 align-top sm:pr-5">
                            <div className="flex min-w-44 flex-wrap justify-end gap-1.5">
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={busy}
                                onClick={() => {
                                  void run(async () => {
                                    await bulkModels([m.id], m.disabled ? 'enable' : 'disable');
                                  }, m.disabled ? 'Model enabled' : 'Model disabled');
                                }}
                              >
                                {m.disabled ? 'Enable' : 'Disable'}
                              </Button>
                              <Button variant="outline" size="xs" onClick={() => modelEditor.edit(m)}>
                                <Pencil className="size-3" aria-hidden="true" />Edit
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                className="text-edge-400 hover:bg-destructive/10 hover:text-destructive"
                                disabled={busy}
                                onClick={() => deleteModel(m.id)}
                              >
                                <Trash2 className="size-3" aria-hidden="true" />Delete
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
            <div className="flex flex-wrap justify-between gap-2 border-t border-border bg-edge-950 px-4 py-2.5 font-mono text-[11px] text-edge-500 sm:px-5">
              <span>{loading ? 'Loading catalog…' : `${filteredModels.length} of ${models.length} model routes`}</span>
              <span>Unknown pricing is never counted as free ($0) usage</span>
            </div>
          </Card>

          <ModelEditor
            {...modelEditor}
            providers={providers}
            models={models}
            busy={busy}
            setBusy={setBusy}
            setErr={setErr}
            deleteModel={deleteModel}
          />
        </>
      )}

      {/* Explicit overwrite / destructive confirm */}
      <AlertDialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent className="border-edge-600 bg-card">
          <AlertDialogHeader>
            <AlertDialogTitle className="break-words">{confirm?.title}</AlertDialogTitle>
            <AlertDialogDescription className="break-words text-xs leading-relaxed">
              {confirm?.body}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                confirm?.run();
                setConfirm(null);
              }}
            >
              {confirm?.confirmLabel || 'Confirm'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
