import { useMemo, useState } from 'react';
import {
  discoverUpstreamModels,
  fmtBytes,
  lookupModelHints,
  onboard,
  testUpstreamModel,
  type AdminModel,
  type AdminProvider,
  type DiscoveredModel,
  type ModelHint,
  type ModelsDevProvider,
  type ProbeConn,
  type TestResult,
} from '../../api';
import { toast } from 'sonner';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Field, FieldDescription, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { Textarea } from '../ui/textarea';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Loader2,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  Tag,
  Trash2,
} from 'lucide-react';
import { ModelLogo, ProviderLogo } from '../EntityLogo';
import { ProviderDirectoryPicker } from './ProviderDirectoryPicker';
import {
  API_FORMAT_BADGE_LABELS,
  API_FORMAT_LABELS,
  countStagedKeys,
  defaultAuthPlaceholders,
  describePricingStatus,
  emptyMeta,
  fillMetaGaps,
  findCatalogMatch,
  firstProbeKey,
  formatModelKindLabel,
  isSupportedModelKind,
  metaFromHint,
  metaFromMatch,
  parseAPIFormat,
  parseKeyLine,
  replaceModelIdPrefix,
  resolveModelsDevProviderDefaults,
  suggestVerlocId,
  uniquePrefix,
  type PendingConfirm,
  type ProviderAPIFormat,
  type WizMeta,
} from './shared';
import { ModelCapabilities } from './ModelCapabilities';

type OnboardingWizardProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialProvider?: string;
  providers: AdminProvider[];
  models: AdminModel[];
  busy: boolean;
  refresh: () => Promise<void>;
  setConfirm: (confirmation: PendingConfirm) => void;
};

type KindFilter = 'all' | 'chat' | 'systemone' | 'embeddings' | 'images' | 'speech' | 'transcription' | 'unknown';
type ManualKindChoice = 'auto' | 'chat' | 'systemone' | 'embeddings' | 'images' | 'speech' | 'transcription';

const KIND_FILTERS: readonly { id: KindFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'chat', label: 'Chat' },
  { id: 'systemone', label: 'System One' },
  { id: 'embeddings', label: 'Embeddings' },
  { id: 'images', label: 'Images' },
  { id: 'speech', label: 'Speech' },
  { id: 'transcription', label: 'Transcription' },
  { id: 'unknown', label: 'Unknown' },
];

const MODEL_KIND_OPTIONS: readonly { value: Exclude<ManualKindChoice, 'auto'>; label: string; short: string }[] = [
  { value: 'chat', label: 'Chat (/v1/chat/completions)', short: 'Chat' },
  { value: 'systemone', label: 'System One (/v1/systemone)', short: 'System One' },
  { value: 'embeddings', label: 'Embeddings (/v1/embeddings)', short: 'Embeddings' },
  { value: 'images', label: 'Images (/v1/images/generations)', short: 'Images' },
  { value: 'speech', label: 'Speech — TTS (/v1/audio/speech)', short: 'Speech' },
  { value: 'transcription', label: 'Transcription — STT (/v1/audio/transcriptions)', short: 'Transcription' },
];

type ProbeState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'ok'; count: number; ms: number }
  | { status: 'error'; message: string };

export function OnboardingWizard({
  open: wizOpen,
  onOpenChange: setWizOpen,
  initialProvider,
  providers,
  models,
  busy,
  refresh,
  setConfirm,
}: OnboardingWizardProps) {
  const [wizStep, setWizStep] = useState<1 | 2 | 3>(1);
  const [wUseExisting, setWUseExisting] = useState('');
  const [wName, setWName] = useState('');
  const [wBase, setWBase] = useState('');
  const [wAPIFormat, setWAPIFormat] = useState<ProviderAPIFormat>('openai');
  const [wKeysText, setWKeysText] = useState('');
  const [wNoAuth, setWNoAuth] = useState(false);
  const [wAllowPrivate, setWAllowPrivate] = useState(false);
  const [wSynth, setWSynth] = useState(false);
  const [wStrip, setWStrip] = useState(true);
  const [wCooldown, setWCooldown] = useState('30');
  const [wCap, setWCap] = useState('');
  const [wTimeout, setWTimeout] = useState('');
  const [wAuthH, setWAuthH] = useState('');
  const [wAuthF, setWAuthF] = useState('');
  const [wDiscovered, setWDiscovered] = useState<DiscoveredModel[]>([]);
  const [wFetchBusy, setWFetchBusy] = useState(false);
  const [wFetchErr, setWFetchErr] = useState<string | null>(null);
  const [wFilter, setWFilter] = useState('');
  const [wKindFilter, setWKindFilter] = useState<KindFilter>('all');
  const [wSelectedOnly, setWSelectedOnly] = useState(false);
  const [wBulkPrefix, setWBulkPrefix] = useState('');
  const [wManual, setWManual] = useState('');
  const [wManualKind, setWManualKind] = useState<ManualKindChoice>('auto');
  const [wSel, setWSel] = useState<Record<string, boolean>>({});
  const [wIds, setWIds] = useState<Record<string, string>>({});
  const [wMeta, setWMeta] = useState<Record<string, WizMeta>>({});
  const [wTestVoice, setWTestVoice] = useState<Record<string, string>>({});
  const [wTests, setWTests] = useState<Record<string, TestResult>>({});
  const [wTesting, setWTesting] = useState<Record<string, boolean>>({});
  const [wLookupBusy, setWLookupBusy] = useState<Record<string, boolean>>({});
  const [wBatchDetectBusy, setWBatchDetectBusy] = useState(false);
  const [wBatchTestBusy, setWBatchTestBusy] = useState(false);
  const [wPreset, setWPreset] = useState('');
  const [wProbe, setWProbe] = useState<ProbeState>({ status: 'idle' });
  const [wExpanded, setWExpanded] = useState<Record<string, boolean>>({});
  const [wSaving, setWSaving] = useState(false);

  const clearStagedModels = () => {
    setWDiscovered([]);
    setWSel({});
    setWIds({});
    setWMeta({});
    setWTestVoice({});
    setWTests({});
    setWExpanded({});
    setWProbe({ status: 'idle' });
    setWFetchErr(null);
  };

  const resetWizardState = () => {
    setWizStep(1);
    setWUseExisting('');
    setWPreset('');
    setWName('');
    setWBase('');
    setWAPIFormat('openai');
    setWKeysText('');
    setWNoAuth(false);
    setWAllowPrivate(false);
    setWSynth(false);
    setWStrip(true);
    setWCooldown('30');
    setWCap('');
    setWTimeout('');
    setWAuthH('');
    setWAuthF('');
    setWFilter('');
    setWKindFilter('all');
    setWSelectedOnly(false);
    setWBulkPrefix('');
    setWManual('');
    setWManualKind('auto');
    setWTesting({});
    setWLookupBusy({});
    clearStagedModels();
  };

  const applyModelsDevProvider = (item: ModelsDevProvider) => {
    const defaults = resolveModelsDevProviderDefaults(item);
    setWPreset(`md:${item.id}`);
    setWUseExisting('');
    setWName(defaults.name);
    setWBase(defaults.base_url);
    setWAPIFormat(defaults.api_format);
    setWNoAuth(defaults.no_auth);
    setWSynth(defaults.synthesize_cli_headers);
    setWStrip(defaults.strip_reasoning_content);
    setWAllowPrivate(defaults.allow_private_upstreams);
    clearStagedModels();
  };

  const selectCustomProvider = () => {
    setWPreset('');
    setWUseExisting('');
    setWName('');
    setWBase('');
    setWAPIFormat('openai');
    setWNoAuth(false);
    setWSynth(false);
    setWAllowPrivate(false);
    clearStagedModels();
    window.setTimeout(() => document.getElementById('wiz-name')?.focus(), 0);
  };

  const [previousOpen, setPreviousOpen] = useState(wizOpen);
  if (wizOpen !== previousOpen) {
    setPreviousOpen(wizOpen);
    if (wizOpen) {
      setWFetchErr(null);
      if (initialProvider && providers.some((p) => p.name === initialProvider)) {
        setWizStep(1);
        setWUseExisting(initialProvider);
        setWPreset('');
        setWBulkPrefix(uniquePrefix(initialProvider, providers, models));
        clearStagedModels();
      }
    }
  }

  const wizProviderName = wUseExisting || wName.trim();
  const existingProviderObj = useMemo(
    () => (wUseExisting ? providers.find((p) => p.name === wUseExisting) : undefined),
    [wUseExisting, providers],
  );
  const wizBaseUrl = existingProviderObj?.base_url || wBase.trim();
  const stagedKeyStats = useMemo(() => countStagedKeys(wKeysText), [wKeysText]);

  const wizProbeConn = (): ProbeConn => {
    if (wUseExisting) return { provider: wUseExisting, allow_private_upstreams: wAllowPrivate };
    const fk = firstProbeKey(wKeysText);
    return {
      provider: wName.trim() || undefined,
      base_url: wBase.trim(),
      api_format: wAPIFormat,
      api_key: fk.api_key,
      account_id: fk.account_id,
      auth_header: wAuthH || undefined,
      auth_header_format: wAuthF || undefined,
      no_auth: wNoAuth,
      synthesize_cli_headers: wSynth,
      allow_private_upstreams: wAllowPrivate,
    };
  };

  const wizEnsureRow = (upstream: string, providerName: string, hint?: ModelHint, explicitKind?: Exclude<ManualKindChoice, 'auto'>) => {
    const id = suggestVerlocId(providerName, upstream, providers, models);
    const local = findCatalogMatch(upstream, models, providerName);
    const base = metaFromMatch(upstream, local);
    const external = hint ? metaFromHint(upstream, hint) : null;
    const merged = external ? fillMetaGaps(upstream, base, external) : base;
    const meta: WizMeta = explicitKind
      ? { ...merged, kind: explicitKind, ops: [explicitKind] }
      : merged;
    setWIds((prev) => (prev[upstream] ? prev : { ...prev, [upstream]: id }));
    setWMeta((prev) => {
      const existing = prev[upstream];
      if (!existing) return { ...prev, [upstream]: meta };
      const filled = fillMetaGaps(upstream, existing, meta);
      return {
        ...prev,
        [upstream]: explicitKind ? { ...filled, kind: explicitKind, ops: [explicitKind] } : filled,
      };
    });
  };

  const setModelKind = (u: string, nextKind: Exclude<ManualKindChoice, 'auto'>) => {
    setWMeta((p) => ({
      ...p,
      [u]: { ...(p[u] || emptyMeta(u)), kind: nextKind, ops: [nextKind] },
    }));
    setWTests((p) => {
      const next = { ...p };
      delete next[u];
      return next;
    });
  };

  const wizLookupRow = async (upstream: string, preserveKind?: Exclude<ManualKindChoice, 'auto'>) => {
    setWLookupBusy((p) => ({ ...p, [upstream]: true }));
    setWFetchErr(null);
    try {
      const result = await lookupModelHints([upstream], {
        provider: wizProviderName,
        base_url: wUseExisting ? undefined : wBase.trim(),
      });
      const hint = result.hints[upstream];
      if (hint) {
        wizEnsureRow(upstream, wizProviderName, hint, preserveKind);
        toast.success(`Auto-detected metadata for ${upstream} (${hint.source || 'catalog'})`);
      } else {
        const local = findCatalogMatch(upstream, models, wizProviderName);
        if (local) {
          wizEnsureRow(upstream, wizProviderName, undefined, preserveKind);
          toast.success(`Filled metadata from local catalog match for ${upstream}`);
        } else if (!preserveKind) {
          toast.info(`No public catalog metadata found for ${upstream}`);
        }
      }
    } catch (error) {
      setWFetchErr(error instanceof Error ? error.message : 'Metadata lookup failed');
    } finally {
      setWLookupBusy((p) => ({ ...p, [upstream]: false }));
    }
  };

  const wizTestConnection = async () => {
    setWFetchErr(null);
    if (!wUseExisting && (!wName.trim() || !wBase.trim())) {
      setWProbe({ status: 'error', message: 'Enter a provider name and base URL first.' });
      return;
    }
    if (!wUseExisting && !wNoAuth && !firstProbeKey(wKeysText).api_key) {
      setWProbe({ status: 'error', message: 'Paste at least one API key or enable keyless mode.' });
      return;
    }
    setWProbe({ status: 'testing' });
    const started = performance.now();
    try {
      const res = await discoverUpstreamModels(wizProbeConn());
      const ms = Math.max(1, Math.round(performance.now() - started));
      setWProbe({ status: 'ok', count: (res.models || []).length, ms });
    } catch (e) {
      setWProbe({ status: 'error', message: e instanceof Error ? e.message : 'Connection failed' });
    }
  };

  const wizFetch = async () => {
    setWFetchErr(null);
    const name = wizProviderName;
    if (!wUseExisting && (!wName.trim() || !wBase.trim())) {
      setWFetchErr('Provider name and base URL are required.');
      return;
    }
    if (!wUseExisting && !wNoAuth && !firstProbeKey(wKeysText).api_key) {
      setWFetchErr('Paste at least one API key (or enable keyless access).');
      return;
    }
    setWFetchBusy(true);
    const started = performance.now();
    try {
      const res = await discoverUpstreamModels(wizProbeConn());
      const ms = Math.max(1, Math.round(performance.now() - started));
      const discovered = res.models || [];
      setWDiscovered(discovered);
      setWProbe({ status: 'ok', count: discovered.length, ms });
      setWBulkPrefix(uniquePrefix(name || 'xx', providers, models));
      const nextSel: Record<string, boolean> = {};
      discovered.forEach((m) => {
        const autoSelect = !m.hint?.type || isSupportedModelKind(m.hint.type);
        nextSel[m.id] = wSel[m.id] ?? autoSelect;
        wizEnsureRow(m.id, name || 'xx', m.hint);
      });
      setWSel(nextSel);
      setWizStep(2);
    } catch (e) {
      setWFetchErr((e as Error).message);
    } finally {
      setWFetchBusy(false);
    }
  };

  const wizSelectedUpstreams = useMemo(
    () => Object.keys(wSel).filter((u) => wSel[u]),
    [wSel],
  );

  const wizFiltered = useMemo(() => {
    const q = wFilter.trim().toLowerCase();
    return wDiscovered.filter((m) => {
      if (wSelectedOnly && !wSel[m.id]) return false;
      const detectedKind = wMeta[m.id]?.kind || m.hint?.type || '';
      if (wKindFilter !== 'all') {
        if (wKindFilter === 'unknown') {
          if (detectedKind && isSupportedModelKind(detectedKind)) return false;
        } else if (detectedKind !== wKindFilter) {
          return false;
        }
      }
      if (!q) return true;
      return `${m.id} ${m.owned_by || ''} ${detectedKind} ${(m.hint?.tags || []).join(' ')} ${wIds[m.id] || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [wDiscovered, wFilter, wKindFilter, wSelectedOnly, wSel, wMeta, wIds]);

  const wizAllFilteredSelected = wizFiltered.length > 0 && wizFiltered.every((m) => !!wSel[m.id]);

  const applyBulkPrefix = () => {
    const prefix = wBulkPrefix.trim().replace(/^\/+|\/+$/g, '');
    if (!prefix) {
      toast.info('Enter a prefix (e.g. oai or subq) first.');
      return;
    }
    const targets = wizSelectedUpstreams;
    if (targets.length === 0) return;
    setWIds((prev) => {
      const next = { ...prev };
      for (const u of targets) {
        next[u] = replaceModelIdPrefix(prev[u] || '', u, prefix);
      }
      return next;
    });
    toast.success(`Updated prefix to "${prefix}/" for ${targets.length} selected model${targets.length === 1 ? '' : 's'}`);
  };

  const addManualRow = () => {
    const u = wManual.trim();
    if (!u) return;
    const explicit = wManualKind === 'auto' ? undefined : wManualKind;
    setWDiscovered((p) => (p.some((x) => x.id === u) ? p : [{ id: u }, ...p]));
    setWSel((p) => ({ ...p, [u]: true }));
    wizEnsureRow(u, wizProviderName || 'xx', undefined, explicit);
    void wizLookupRow(u, explicit);
    setWManual('');
  };

  const wizTestRow = (upstream: string) => {
    const meta = wMeta[upstream] || emptyMeta(upstream);
    if (!isSupportedModelKind(meta.kind)) {
      setWTests((p) => ({
        ...p,
        [upstream]: {
          ok: false,
          status: 0,
          latency_ms: 0,
          error: meta.kind ? `Detected kind “${meta.kind}” is not served by verloc` : 'Choose an endpoint type before testing',
        },
      }));
      return;
    }
    const operation: 'chat' | 'systemone' | 'images' | 'embeddings' | 'speech' | 'transcription' =
      meta.kind === 'systemone' ||
      meta.kind === 'images' ||
      meta.kind === 'embeddings' ||
      meta.kind === 'speech' ||
      meta.kind === 'transcription'
        ? meta.kind
        : 'chat';
    const voice = operation === 'speech' ? (wTestVoice[upstream] || '').trim() : '';
    const run = () => {
      const conn = wizProbeConn();
      setWTesting((p) => ({ ...p, [upstream]: true }));
      testUpstreamModel({
        ...conn,
        upstream,
        operation,
        confirm_image_spend: operation === 'images',
        confirm_audio_spend: operation === 'speech' || operation === 'transcription',
        ...(voice ? { voice } : {}),
      })
        .then((res) => setWTests((p) => ({ ...p, [upstream]: res })))
        .catch((e) =>
          setWTests((p) => ({
            ...p,
            [upstream]: { ok: false, status: 0, latency_ms: 0, error: (e as Error).message },
          })),
        )
        .finally(() => setWTesting((p) => ({ ...p, [upstream]: false })));
    };
    if (operation === 'images') {
      setConfirm({
        title: `Generate one test image with ${upstream}?`,
        body: 'This sends a real image request to the provider and may consume credits. One image is generated, validated, and discarded — never stored or returned.',
        confirmLabel: 'Generate test image',
        run,
      });
      return;
    }
    if (operation === 'speech' || operation === 'transcription') {
      setConfirm({
        title: operation === 'speech' ? `Generate test speech with ${upstream}?` : `Run test transcription with ${upstream}?`,
        body: 'This sends a real audio request to the provider and may consume credits. The test audio is validated and discarded — never stored or returned.',
        confirmLabel: operation === 'speech' ? 'Generate test audio' : 'Run test transcription',
        run,
      });
      return;
    }
    run();
  };

  const wizAutoDetectAll = async () => {
    const rows = wizSelectedUpstreams;
    if (rows.length === 0) return;
    setWBatchDetectBusy(true);
    setWFetchErr(null);
    try {
      const result = await lookupModelHints(rows.slice(0, 256), {
        provider: wizProviderName,
        base_url: wUseExisting ? undefined : wBase.trim(),
      });
      let filled = 0;
      for (const u of rows) {
        const hint = result.hints[u];
        if (hint) {
          wizEnsureRow(u, wizProviderName || 'xx', hint);
          filled++;
        } else if (findCatalogMatch(u, models, wizProviderName)) {
          wizEnsureRow(u, wizProviderName || 'xx');
          filled++;
        }
      }
      toast.success(`Auto-detected metadata for ${filled} of ${rows.length} selected model${rows.length === 1 ? '' : 's'}`);
    } catch (error) {
      setWFetchErr(error instanceof Error ? error.message : 'Batch metadata lookup failed');
    } finally {
      setWBatchDetectBusy(false);
    }
  };

  const wizTestAllNonImage = async () => {
    const candidates = wizSelectedUpstreams.filter((u) => {
      const kind = (wMeta[u] || emptyMeta(u)).kind;
      return kind === 'chat' || kind === 'embeddings' || kind === 'systemone';
    });
    if (candidates.length === 0) {
      toast.info('No chat, System One, or embedding models selected to batch-test (image and voice models require individual spend confirmation).');
      return;
    }
    setWBatchTestBusy(true);
    setWFetchErr(null);
    const conn = wizProbeConn();
    try {
      await Promise.all(
        candidates.map(async (upstream) => {
          const meta = wMeta[upstream] || emptyMeta(upstream);
          const operation: 'chat' | 'systemone' | 'embeddings' =
            meta.kind === 'systemone' ? 'systemone' : meta.kind === 'embeddings' ? 'embeddings' : 'chat';
          setWTesting((p) => ({ ...p, [upstream]: true }));
          try {
            const res = await testUpstreamModel({ ...conn, upstream, operation, confirm_image_spend: false });
            setWTests((p) => ({ ...p, [upstream]: res }));
          } catch (e) {
            setWTests((p) => ({
              ...p,
              [upstream]: { ok: false, status: 0, latency_ms: 0, error: (e as Error).message },
            }));
          } finally {
            setWTesting((p) => ({ ...p, [upstream]: false }));
          }
        }),
      );
    } finally {
      setWBatchTestBusy(false);
    }
  };

  const doWizBulkSave = async () => {
    const backend = wizProviderName;
    const rows = wizSelectedUpstreams;
    setWSaving(true);
    setWFetchErr(null);
    try {
      const stagedProvider = wUseExisting
        ? undefined
        : {
            name: wName.trim(),
            base_url: wBase.trim(),
            auth_header: wAuthH,
            api_format: wAPIFormat,
            auth_header_format: wAuthF,
            no_auth: wNoAuth,
            synthesize_cli_headers: wSynth,
            allow_private_upstreams: wAllowPrivate,
            strip_reasoning_content: wStrip,
            cooldown_seconds: Number(wCooldown) || 0,
            request_timeout_seconds: Number(wTimeout) || 0,
            max_tokens: Number(wCap) || 0,
            keys: wKeysText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean)
              .map((line) => {
                const parsed = parseKeyLine(line);
                return parsed.account_id ? { account_id: parsed.account_id, api_key: parsed.api_key } : parsed.api_key;
              }),
          };
      const collisions = rows.filter((u) => models.some((m) => m.id === wIds[u]?.trim()));
      const providerCollision = !wUseExisting && providers.some((p) => p.name === wName.trim());
      await onboard({
        provider: stagedProvider,
        overwrite: collisions.length > 0 || providerCollision,
        models: rows.map((upstream) => {
          const meta = wMeta[upstream] || emptyMeta(upstream);
          const id = wIds[upstream].trim();
          return {
            id,
            backend,
            upstream,
            name: meta.dn.trim() || id,
            description: meta.description,
            owned_by: meta.owned_by,
            tags: meta.tags,
            context_window: Number(meta.ctx) || 0,
            max_tokens: Number(meta.mx) || 0,
            ...(meta.pi.trim() ? { pricing_input: Number(meta.pi) } : {}),
            ...(meta.po.trim() ? { pricing_output: Number(meta.po) } : {}),
            ...(meta.pc.trim() ? { pricing_cache: Number(meta.pc) } : {}),
            ...(meta.piImage.trim() ? { pricing_image: Number(meta.piImage) } : {}),
            ...(meta.piChars.trim() ? { pricing_per_million_chars: Number(meta.piChars) } : {}),
            ...(meta.piSecond.trim() ? { pricing_per_audio_second: Number(meta.piSecond) } : {}),
            ...(meta.imagePrices ? { image_prices: meta.imagePrices } : {}),
            ...(meta.ops.length ? { operations: meta.ops } : {}),
            kind: meta.kind,
            modalities: meta.modalities,
            attachment: meta.attachment,
            reasoning: meta.reasoning,
            temperature: meta.temperature,
          };
        }),
      });
      resetWizardState();
      toast.success(`${rows.length} model${rows.length > 1 ? 's' : ''} saved · live apply`);
      setWizOpen(false);
    } catch (e) {
      setWFetchErr((e as Error).message);
    } finally {
      setWSaving(false);
    }
    void refresh();
  };

  const wizBulkSave = () => {
    const backend = wizProviderName;
    if (!backend) {
      setWFetchErr('Choose an existing provider or enter a new provider first.');
      setWizStep(1);
      return;
    }
    if (!wUseExisting && (!wBase.trim() || (!wNoAuth && !firstProbeKey(wKeysText).api_key))) {
      setWFetchErr('Enter a provider endpoint and at least one credential, or explicitly enable keyless access.');
      setWizStep(1);
      return;
    }
    const rows = wizSelectedUpstreams;
    if (rows.length === 0) {
      setWFetchErr('Select or add at least one model.');
      setWizStep(2);
      return;
    }
    const unsupported = rows.filter((u) => !isSupportedModelKind(wMeta[u]?.kind));
    if (unsupported.length > 0) {
      setWFetchErr(`Choose a supported endpoint type (Chat, System One, Embeddings, Images, Speech, Transcription) or remove: ${unsupported.join(', ')}`);
      setWizStep(3);
      return;
    }
    for (const u of rows) {
      const id = (wIds[u] || '').trim();
      if (!id) {
        setWFetchErr(`Verloc model ID missing for ${u}`);
        return;
      }
      const mt = wMeta[u] || emptyMeta(u);
      for (const [label, raw] of [
        ['In $/1M', mt.pi],
        ['Out $/1M', mt.po],
        ['Cache $/1M', mt.pc],
        ['Image $/img', mt.piImage],
        ['Speech $/1M chars', mt.piChars],
        ['Transcription $/sec', mt.piSecond],
      ] as const) {
        if (raw.trim() && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) {
          setWFetchErr(`${id}: ${label} must be a finite, non-negative USD number`);
          setWizStep(3);
          return;
        }
      }
      for (const [label, raw] of [['Context tokens', mt.ctx], ['Max out', mt.mx]] as const) {
        if (raw.trim() && (!Number.isInteger(Number(raw)) || Number(raw) < 0 || Number(raw) > 16_777_216)) {
          setWFetchErr(`${id}: ${label} must be an integer between 0 and 16,777,216`);
          setWizStep(3);
          return;
        }
      }
    }
    const trimmedIds = rows.map((u) => (wIds[u] || '').trim());
    const duplicateBatchId = trimmedIds.find((id, idx) => trimmedIds.indexOf(id) !== idx);
    if (duplicateBatchId) {
      setWFetchErr(`Duplicate Verloc model ID in batch: ${duplicateBatchId}. Give each selected upstream a unique Verloc ID.`);
      setWizStep(2);
      return;
    }
    const collisions = rows.filter((u) => models.some((m) => m.id === wIds[u]?.trim()));
    const providerCollision = !wUseExisting && providers.some((p) => p.name === wName.trim());
    if (collisions.length > 0 || providerCollision) {
      setConfirm({
        title: `Overwrite ${collisions.length} model route${collisions.length === 1 ? '' : 's'}${providerCollision ? ' and the existing provider' : ''}?`,
        body: 'This changes live application routing. Provider and models apply together in one transaction.',
        confirmLabel: 'Save · live apply',
        run: () => { void doWizBulkSave(); },
      });
      return;
    }
    void doWizBulkSave();
  };

  // Summary counters for Step 3
  const step3Stats = useMemo(() => {
    let overwrites = 0;
    let passed = 0;
    let failed = 0;
    let testingCount = 0;
    let unknownPricing = 0;
    let unsupportedCount = 0;
    for (const u of wizSelectedUpstreams) {
      const id = (wIds[u] || '').trim();
      if (id && models.some((m) => m.id === id)) overwrites++;
      const t = wTests[u];
      if (t) {
        if (t.ok) passed++;
        else failed++;
      }
      if (wTesting[u]) testingCount++;
      const mt = wMeta[u] || emptyMeta(u);
      if (!isSupportedModelKind(mt.kind)) unsupportedCount++;
      const pStatus = describePricingStatus({
        pi: mt.pi,
        po: mt.po,
        pc: mt.pc,
        piImage: mt.piImage,
        piChars: mt.piChars,
        piSecond: mt.piSecond,
        imagePrices: mt.imagePrices,
      });
      if (pStatus.tone === 'unknown' || pStatus.tone === 'warning') unknownPricing++;
    }
    return {
      total: wizSelectedUpstreams.length,
      newRoutes: Math.max(0, wizSelectedUpstreams.length - overwrites),
      overwrites,
      passed,
      failed,
      testingCount,
      unknownPricing,
      unsupportedCount,
    };
  }, [wizSelectedUpstreams, wIds, models, wTests, wTesting, wMeta]);

  const isRowExpanded = (u: string, meta: WizMeta, t?: TestResult) => {
    if (wExpanded[u] !== undefined) return wExpanded[u];
    if (wizSelectedUpstreams.length <= 2) return true;
    if (!isSupportedModelKind(meta.kind)) return true;
    if (t && !t.ok) return true;
    return false;
  };

  const allStep3Expanded =
    wizSelectedUpstreams.length > 0 &&
    wizSelectedUpstreams.every((u) => isRowExpanded(u, wMeta[u] || emptyMeta(u), wTests[u]));

  const toggleAllStep3 = () => {
    const nextVal = !allStep3Expanded;
    const next: Record<string, boolean> = {};
    for (const u of wizSelectedUpstreams) next[u] = nextVal;
    setWExpanded(next);
  };

  const step1Complete = !!(wizProviderName && (wUseExisting || (wBase.trim() && (wNoAuth || stagedKeyStats.total > 0))));
  const step2Complete = wizSelectedUpstreams.length > 0;

  return (
    <Dialog open={wizOpen} onOpenChange={setWizOpen}>
      <DialogContent className="flex h-[94dvh] w-[calc(100vw-0.75rem)] max-w-[calc(100vw-0.75rem)] flex-col gap-0 overflow-hidden border-border bg-card p-0 sm:h-auto sm:max-h-[90dvh] sm:w-[calc(100vw-2rem)] sm:max-w-5xl sm:p-0">
        {/* Pinned Header + Stepper */}
        <div className="shrink-0 border-b border-border bg-edge-950 px-4 pt-4 pb-3.5 sm:px-6 sm:pt-5 sm:pb-4">
          <DialogHeader className="gap-1.5 pr-8">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-primary">
                Guided Onboarding
              </span>
              <Badge variant="outline" className="h-4.5 border-primary/30 bg-primary/5 px-1.5 text-[10px] font-normal text-primary">
                <ShieldCheck className="size-2.5" />Staged · Atomic apply
              </Badge>
              {wizProviderName && (
                <Badge variant="outline" className="h-4.5 border-border px-1.5 font-mono text-[10px] font-normal text-foreground">
                  <ProviderLogo name={wizProviderName} baseUrl={wizBaseUrl} size="xs" className="mr-1 -ml-0.5 size-3.5 border-0 bg-transparent" />
                  {wizProviderName}
                </Badge>
              )}
            </div>
            <DialogTitle className="break-words text-base sm:text-lg">
              {wUseExisting ? `Add models to ${wUseExisting}` : 'Connect a provider and publish model routes'}
            </DialogTitle>
            <DialogDescription className="text-[11.5px] sm:text-xs">
              Add Chat, System One, Embeddings, Images, or Audio models onto an existing provider or connect a new provider from models.dev / custom URL.
            </DialogDescription>
          </DialogHeader>

          {/* 3-Step Horizontal Stepper */}
          <nav aria-label="Onboarding progress" className="mt-3 grid grid-cols-3 gap-1.5 sm:mt-4 sm:gap-2">
            {([
              {
                step: 1 as const,
                title: 'Provider',
                detail: wUseExisting ? `Existing · ${wUseExisting}` : (wName.trim() || 'Existing, models.dev, or custom'),
                done: step1Complete && wizStep > 1,
              },
              {
                step: 2 as const,
                title: 'Select / add models',
                detail: wDiscovered.length > 0
                  ? `${wizSelectedUpstreams.length} of ${wDiscovered.length} selected`
                  : `${wizSelectedUpstreams.length} staged`,
                done: step2Complete && wizStep > 2,
              },
              {
                step: 3 as const,
                title: 'Review & apply',
                detail: step3Stats.passed > 0
                  ? `${step3Stats.passed}/${step3Stats.total} tested OK`
                  : 'Endpoint, pricing & test',
                done: false,
              },
            ]).map(({ step, title, detail, done }) => {
              const active = wizStep === step;
              return (
                <button
                  key={step}
                  type="button"
                  aria-current={active ? 'step' : undefined}
                  onClick={() => setWizStep(step)}
                  className={`group flex min-w-0 items-center gap-1.5 border px-2 py-2 text-left transition-colors sm:gap-3 sm:px-3 sm:py-2.5 ${
                    active
                      ? 'border-primary/50 bg-primary/10 text-foreground'
                      : done
                        ? 'border-border bg-card text-foreground hover:border-edge-500'
                        : 'border-border bg-card text-muted-foreground hover:border-edge-500 hover:text-foreground'
                  }`}
                >
                  <span
                    className={`flex size-5 shrink-0 items-center justify-center font-mono text-[10px] font-medium sm:size-6 sm:text-[11px] ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : done
                          ? 'bg-primary/20 text-primary'
                          : 'bg-edge-800 text-edge-400'
                    }`}
                  >
                    {done ? <Check className="size-3 sm:size-3.5" /> : step}
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] font-medium sm:text-xs">{title}</span>
                    <span className="hidden truncate text-[10.5px] text-muted-foreground sm:block">{detail}</span>
                  </div>
                </button>
              );
            })}
          </nav>

          {wFetchErr && (
            <div role="alert" className="mt-3 flex items-start gap-2 border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words text-destructive">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{wFetchErr}</span>
            </div>
          )}
        </div>

        {/* Scrollable Step Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {/* ---------------- STEP 1: CONNECTION ---------------- */}
          {wizStep === 1 && (
            <div className="space-y-5">
              {providers.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex w-full flex-wrap border border-border bg-edge-950 p-0.5 text-xs sm:inline-flex sm:w-auto">
                    <button
                      type="button"
                      onClick={() => {
                        const first = wUseExisting || providers[0]?.name || '';
                        setWUseExisting(first);
                        setWPreset('');
                        clearStagedModels();
                      }}
                      className={`flex-1 px-2.5 py-1.5 text-center font-medium transition-colors sm:flex-initial sm:px-3 ${
                        wUseExisting ? 'bg-edge-800 text-foreground' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      Add to existing provider ({providers.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setWUseExisting('');
                        clearStagedModels();
                      }}
                      className={`flex-1 px-2.5 py-1.5 text-center font-medium transition-colors sm:flex-initial sm:px-3 ${
                        !wUseExisting ? 'bg-edge-800 text-foreground' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      Connect new provider
                    </button>
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    Same provider serves Chat, System One, Embeddings, Images & Audio — no duplicate provider needed.
                  </span>
                </div>
              )}

              {wUseExisting ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {providers.map((p) => {
                      const active = wUseExisting === p.name;
                      return (
                        <button
                          key={p.name}
                          type="button"
                          onClick={() => {
                            setWUseExisting(p.name);
                            clearStagedModels();
                          }}
                          className={`flex min-w-0 items-center gap-3 border p-3 text-left transition-colors sm:p-3.5 ${
                            active
                              ? 'border-primary/50 bg-primary/10'
                              : 'border-border bg-edge-950 hover:border-edge-500'
                          }`}
                        >
                          <ProviderLogo name={p.name} baseUrl={p.base_url} size="md" />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="truncate font-mono text-xs font-medium text-foreground">{p.name}</span>
                              <div className="flex shrink-0 items-center gap-1">
                                <Badge variant="outline" className="h-4 border-border px-1.5 text-[10px] font-normal">
                                  {API_FORMAT_BADGE_LABELS[parseAPIFormat(p.api_format)]}
                                </Badge>
                                <Badge variant="outline" className="h-4 border-border px-1.5 font-mono text-[10px] font-normal">
                                  {p.model_count}m · {p.keys.length}k
                                </Badge>
                              </div>
                            </div>
                            <span className="block truncate font-mono text-[11px] text-muted-foreground">{p.base_url}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div className="border border-border bg-edge-950 px-3.5 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
                    Uses saved encrypted credentials server-side. Click <span className="font-medium text-foreground">Discover models</span> to fetch from <span className="font-mono text-foreground">/models</span>, or click <span className="font-medium text-foreground">Add model ID manually</span> if the upstream does not list a model (for example, adding a System One model like <span className="font-mono text-foreground">snap</span>).
                  </div>
                </div>
              ) : (
                <>
                  <ProviderDirectoryPicker
                    selectedId={wPreset}
                    onSelectModelsDev={applyModelsDevProvider}
                    onSelectCustom={selectCustomProvider}
                  />

                  {/* Endpoint & Credentials */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:gap-5">
                    <section className="min-w-0 space-y-3.5 border border-border bg-edge-950 p-3.5 sm:p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                          <span className="mr-1.5 font-mono text-primary">01</span>Endpoint
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={wProbe.status === 'testing' || wFetchBusy}
                          onClick={() => { void wizTestConnection(); }}
                        >
                          {wProbe.status === 'testing'
                            ? <><Loader2 className="size-3 animate-spin" />Testing…</>
                            : <><FlaskConical className="size-3" />Test connection</>}
                        </Button>
                      </div>

                      {wProbe.status === 'ok' && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border border-primary/35 bg-primary/10 px-2.5 py-1.5 text-[11px] text-primary">
                          <span className="flex items-center gap-1.5 font-medium">
                            <Check className="size-3" />Connected · {wProbe.count} models found
                          </span>
                          <span className="font-mono tabular-nums">{wProbe.ms}ms</span>
                        </div>
                      )}
                      {wProbe.status === 'error' && (
                        <div className="border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] break-words text-destructive">
                          {wProbe.message}
                        </div>
                      )}

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Field>
                          <FieldLabel htmlFor="wiz-name">Provider name</FieldLabel>
                          <Input
                            id="wiz-name"
                            value={wName}
                            onChange={(e) => setWName(e.target.value)}
                            placeholder="subq or openai"
                            className="font-mono"
                          />
                          <FieldDescription>Lowercase, no / : space.</FieldDescription>
                        </Field>
                        <Field>
                          <FieldLabel htmlFor="wiz-api-format">API format</FieldLabel>
                          <Select value={wAPIFormat} onValueChange={(value) => setWAPIFormat(parseAPIFormat(value))}>
                            <SelectTrigger id="wiz-api-format" aria-label="New provider API format">
                              <SelectValue>{API_FORMAT_LABELS[wAPIFormat]}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="openai">{API_FORMAT_LABELS.openai}</SelectItem>
                              <SelectItem value="systemone">{API_FORMAT_LABELS.systemone}</SelectItem>
                              <SelectItem value="fish">{API_FORMAT_LABELS.fish}</SelectItem>
                              <SelectItem value="elevenlabs">{API_FORMAT_LABELS.elevenlabs}</SelectItem>
                            </SelectContent>
                          </Select>
                        </Field>
                      </div>

                      <Field>
                        <FieldLabel htmlFor="wiz-base">Base URL</FieldLabel>
                        <Input
                          id="wiz-base"
                          value={wBase}
                          onChange={(e) => setWBase(e.target.value)}
                          placeholder={defaultAuthPlaceholders(wAPIFormat).baseUrl}
                          className="font-mono"
                        />
                        <FieldDescription>Usually ends in /v1 (Fish Audio and ElevenLabs use API root).</FieldDescription>
                      </Field>
                    </section>

                    <section className="min-w-0 space-y-3.5 border border-border bg-edge-950 p-3.5 sm:p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                          <span className="mr-1.5 font-mono text-chart-2">02</span>Credentials
                        </span>
                        <div className="flex items-center gap-1.5">
                          {stagedKeyStats.total > 0 && (
                            <Badge variant="outline" className="h-4.5 border-primary/35 px-1.5 font-mono text-[10px] text-primary">
                              {stagedKeyStats.total} key{stagedKeyStats.total === 1 ? '' : 's'}
                            </Badge>
                          )}
                          {stagedKeyStats.withAccount > 0 && (
                            <Badge variant="outline" className="h-4.5 border-chart-2/35 px-1.5 font-mono text-[10px] text-chart-2">
                              account_id:key
                            </Badge>
                          )}
                        </div>
                      </div>

                      <Field>
                        <FieldLabel htmlFor="wiz-keys">API keys (one per line)</FieldLabel>
                        <Textarea
                          id="wiz-keys"
                          value={wKeysText}
                          onChange={(e) => setWKeysText(e.target.value)}
                          placeholder={wNoAuth ? 'Optional — keyless mode enabled' : 'sk-…\nPaste multiple keys for pooled failover'}
                          rows={5}
                          className="font-mono text-xs"
                        />
                        <FieldDescription>
                          Staged in memory only; encrypted at rest on final apply. Use <code className="font-mono text-foreground/80">account_id:api_key</code> for Cloudflare.
                        </FieldDescription>
                      </Field>
                    </section>
                  </div>

                  {/* Advanced protocol options */}
                  <details className="border border-border bg-edge-950 px-3.5 py-3 sm:px-4">
                    <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                      Advanced connection, auth headers & protocol flags
                    </summary>
                    <div className="mt-4 space-y-4 border-t border-border pt-4">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                        <Field>
                          <FieldLabel htmlFor="wiz-auth-h">Auth header</FieldLabel>
                          <Input
                            id="wiz-auth-h"
                            value={wAuthH}
                            onChange={(e) => setWAuthH(e.target.value)}
                            placeholder={defaultAuthPlaceholders(wAPIFormat).header}
                            className="font-mono"
                          />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor="wiz-auth-f">Auth format</FieldLabel>
                          <Input
                            id="wiz-auth-f"
                            value={wAuthF}
                            onChange={(e) => setWAuthF(e.target.value)}
                            placeholder={defaultAuthPlaceholders(wAPIFormat).format}
                            className="font-mono"
                          />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor="wiz-cooldown">Cooldown (sec)</FieldLabel>
                          <Input id="wiz-cooldown" value={wCooldown} onChange={(e) => setWCooldown(e.target.value)} placeholder="30" inputMode="numeric" className="font-mono" />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor="wiz-timeout">Timeout (sec)</FieldLabel>
                          <Input id="wiz-timeout" value={wTimeout} onChange={(e) => setWTimeout(e.target.value)} placeholder="0" inputMode="numeric" className="font-mono" />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor="wiz-cap">Max tokens cap</FieldLabel>
                          <Input id="wiz-cap" value={wCap} onChange={(e) => setWCap(e.target.value)} placeholder="0" inputMode="numeric" className="font-mono" />
                        </Field>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {[
                          { id: 'wiz-opt-noauth', checked: wNoAuth, onChange: setWNoAuth, label: 'Keyless endpoint (no_auth)' },
                          { id: 'wiz-opt-private', checked: wAllowPrivate, onChange: setWAllowPrivate, label: 'Allow private / LAN upstream' },
                          { id: 'wiz-opt-synth', checked: wSynth, onChange: setWSynth, label: 'Synthesize CLI headers' },
                          { id: 'wiz-opt-strip', checked: wStrip, onChange: setWStrip, label: 'Strip reasoning content' },
                        ].map((opt) => (
                          <label key={opt.id} htmlFor={opt.id} className="flex cursor-pointer items-center gap-2 border border-border bg-card px-3 py-2 text-xs text-foreground">
                            <Checkbox id={opt.id} checked={opt.checked} onCheckedChange={(v) => opt.onChange(v === true)} />
                            <span>{opt.label}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </details>
                </>
              )}
            </div>
          )}

          {/* ---------------- STEP 2: SELECT MODELS ---------------- */}
          {wizStep === 2 && (
            <div className="space-y-4">
              {/* First-class Manual Model Adder (always visible) */}
              <div className="space-y-2 border border-primary/30 bg-edge-950 p-3 sm:p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">
                    Add model ID manually
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    Pick the endpoint type (e.g. <span className="font-mono text-foreground">snap</span> → <span className="font-mono text-primary">System One</span>) on <span className="font-mono text-foreground">{wizProviderName}</span>
                  </span>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <Input
                    aria-label="Manual upstream model ID"
                    value={wManual}
                    onChange={(e) => setWManual(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addManualRow();
                      }
                    }}
                    placeholder="Upstream model ID (e.g. snap, gpt-4o, whisper-1)…"
                    className="h-8 w-full font-mono text-xs sm:min-w-48 sm:flex-1"
                  />
                  <Select
                    value={wManualKind}
                    onValueChange={(v) => setWManualKind((v as ManualKindChoice) || 'auto')}
                  >
                    <SelectTrigger aria-label="Manual model endpoint type" className="h-8 w-full text-xs sm:w-44">
                      <SelectValue>
                        {wManualKind === 'auto'
                          ? 'Auto-detect endpoint'
                          : MODEL_KIND_OPTIONS.find((k) => k.value === wManualKind)?.short}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto-detect endpoint</SelectItem>
                      {MODEL_KIND_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button type="button" size="sm" className="w-full sm:w-auto" disabled={!wManual.trim()} onClick={addManualRow}>
                    <Plus className="size-3.5" />Add model
                  </Button>
                </div>
              </div>

              {/* Filter & Bulk Naming Toolbar */}
              <div className="space-y-3 border border-border bg-edge-950 p-3 sm:p-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-full sm:min-w-48 sm:flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      aria-label="Filter discovered models"
                      value={wFilter}
                      onChange={(e) => setWFilter(e.target.value)}
                      placeholder="Filter by upstream ID, Verloc ID, owner, or tag…"
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {KIND_FILTERS.map((kf) => (
                      <button
                        key={kf.id}
                        type="button"
                        onClick={() => setWKindFilter(kf.id)}
                        className={`px-2 py-1 text-[11px] font-medium transition-colors ${
                          wKindFilter === kf.id
                            ? 'bg-secondary text-foreground'
                            : 'text-muted-foreground hover:bg-edge-800 hover:text-foreground'
                        }`}
                      >
                        {kf.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setWSelectedOnly((v) => !v)}
                    className={`border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      wSelectedOnly
                        ? 'border-primary/45 bg-primary/15 text-primary'
                        : 'border-border bg-card text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Selected ({wizSelectedUpstreams.length})
                  </button>
                </div>

                {wizSelectedUpstreams.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
                    <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Tag className="size-3 text-primary" />Bulk prefix for selected:
                    </span>
                    <Input
                      aria-label="Bulk model ID prefix"
                      value={wBulkPrefix}
                      onChange={(e) => setWBulkPrefix(e.target.value)}
                      placeholder={uniquePrefix(wizProviderName || 'xx', providers, models)}
                      className="h-7 w-full font-mono text-xs sm:w-32"
                    />
                    <Button type="button" variant="outline" size="xs" className="w-full sm:w-auto" onClick={applyBulkPrefix}>
                      Apply prefix to {wizSelectedUpstreams.length}
                    </Button>
                    <span className="w-full text-[11px] tabular-nums text-muted-foreground sm:ml-auto sm:w-auto">
                      Showing {wizFiltered.length} of {wDiscovered.length} model{wDiscovered.length === 1 ? '' : 's'}
                    </span>
                  </div>
                )}
              </div>

              {wDiscovered.length === 0 ? (
                <div className="border border-dashed border-border bg-edge-950 p-6 text-center text-xs text-muted-foreground">
                  No models staged yet. Add an upstream model ID above (with its endpoint type), or go back to Connection and click Discover models.
                </div>
              ) : (
                <div className="min-w-0 max-h-[45vh] overflow-auto border border-border bg-edge-950">
                  <Table className="min-w-[780px]">
                    <TableHeader className="sticky top-0 z-10 bg-edge-950">
                      <TableRow>
                        <TableHead className="w-10 pl-3.5">
                          <Checkbox
                            aria-label="Select or unselect all filtered models"
                            checked={wizAllFilteredSelected}
                            onCheckedChange={(v) => {
                              const on = v === true;
                              if (on) wizFiltered.forEach((m) => wizEnsureRow(m.id, wizProviderName || 'xx', m.hint));
                              setWSel((prev) => {
                                const next = { ...prev };
                                wizFiltered.forEach((m) => { next[m.id] = on; });
                                return next;
                              });
                            }}
                          />
                        </TableHead>
                        <TableHead>Upstream model</TableHead>
                        <TableHead>Endpoint type</TableHead>
                        <TableHead>Verloc model ID</TableHead>
                        <TableHead>Display name</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {wizFiltered.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={5} className="py-8 text-center text-xs text-muted-foreground">
                            No models match the active filters.
                          </TableCell>
                        </TableRow>
                      )}
                      {wizFiltered.map((m) => {
                        const checked = !!wSel[m.id];
                        const idVal = wIds[m.id] || '';
                        const dup = idVal.trim() !== '' && models.some((x) => x.id === idVal.trim());
                        const detectedKind = wMeta[m.id]?.kind || m.hint?.type || '';
                        const unsupported = !!detectedKind && !isSupportedModelKind(detectedKind);
                        return (
                          <TableRow key={m.id} className={checked ? 'bg-primary/[0.04]' : ''}>
                            <TableCell className="pl-3.5">
                              <Checkbox
                                aria-label={`Select upstream model ${m.id}`}
                                checked={checked}
                                onCheckedChange={(v) => {
                                  const on = v === true;
                                  setWSel((p) => ({ ...p, [m.id]: on }));
                                  if (on) wizEnsureRow(m.id, wizProviderName || 'xx', m.hint);
                                }}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="flex items-start gap-2">
                                <ModelLogo
                                  id={idVal || m.id}
                                  upstream={m.id}
                                  ownedBy={m.owned_by || wMeta[m.id]?.owned_by}
                                  backend={wizProviderName}
                                  baseUrl={wizBaseUrl}
                                  size="xs"
                                  className="mt-0.5"
                                />
                                <div className="min-w-0">
                                  <div className="max-w-56 break-all font-mono text-[11.5px] font-medium text-foreground">{m.id}</div>
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    {m.owned_by && <span className="text-[10px] text-muted-foreground">{m.owned_by}</span>}
                                    {m.hint?.pricing_image !== undefined && (
                                      <span className="font-mono text-[10px] text-chart-4">${m.hint.pricing_image}/img</span>
                                    )}
                                    {m.hint?.pricing_input !== undefined && (
                                      <span className="font-mono text-[10px] text-muted-foreground">${m.hint.pricing_input}/1M</span>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell>
                              {checked ? (
                                <Select
                                  value={isSupportedModelKind(detectedKind) ? detectedKind : ''}
                                  onValueChange={(v) => {
                                    if (v && isSupportedModelKind(v)) {
                                      setModelKind(m.id, v as Exclude<ManualKindChoice, 'auto'>);
                                    }
                                  }}
                                >
                                  <SelectTrigger
                                    aria-label={`Endpoint type for ${m.id}`}
                                    className={`h-7.5 w-36 text-[11px] ${unsupported ? 'border-destructive/50 text-destructive' : ''}`}
                                  >
                                    <SelectValue placeholder="Choose…">
                                      {isSupportedModelKind(detectedKind)
                                        ? formatModelKindLabel(detectedKind, 'short')
                                        : undefined}
                                    </SelectValue>
                                  </SelectTrigger>
                                  <SelectContent>
                                    {MODEL_KIND_OPTIONS.map((opt) => (
                                      <SelectItem key={opt.value} value={opt.value}>
                                        {opt.short}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              ) : (
                                <Badge
                                  variant="outline"
                                  className={`h-4.5 px-1.5 text-[10px] font-normal normal-case ${
                                    unsupported
                                      ? 'border-destructive/40 text-destructive'
                                      : 'border-chart-2/35 text-chart-2'
                                  }`}
                                >
                                  {formatModelKindLabel(detectedKind, 'short')}
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell>
                              {checked ? (
                                <div className="flex min-w-44 items-center gap-1.5">
                                  <Input
                                    value={idVal}
                                    onChange={(e) => setWIds((p) => ({ ...p, [m.id]: e.target.value }))}
                                    placeholder={`${uniquePrefix(wizProviderName || 'xx', providers, models)}/${m.id}`}
                                    aria-label={`verloc id for ${m.id}`}
                                    className="h-7.5 font-mono text-[11.5px]"
                                  />
                                  {dup ? (
                                    <Badge variant="outline" className="h-5 shrink-0 border-chart-4/40 px-1.5 text-[10px] text-chart-4">
                                      Overwrites
                                    </Badge>
                                  ) : (
                                    <Badge variant="outline" className="h-5 shrink-0 border-primary/30 px-1.5 text-[10px] text-primary">
                                      New
                                    </Badge>
                                  )}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground/50">—</span>
                              )}
                            </TableCell>
                            <TableCell>
                              {checked ? (
                                <Input
                                  value={(wMeta[m.id] || emptyMeta(m.id)).dn}
                                  onChange={(e) =>
                                    setWMeta((p) => ({
                                      ...p,
                                      [m.id]: { ...(p[m.id] || emptyMeta(m.id)), dn: e.target.value },
                                    }))
                                  }
                                  placeholder="Display name"
                                  aria-label={`display name for ${m.id}`}
                                  className="h-7.5 min-w-32 text-xs"
                                />
                              ) : (
                                <span className="text-xs text-muted-foreground/50">—</span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}

          {/* ---------------- STEP 3: REVIEW + APPLY ---------------- */}
          {wizStep === 3 && (
            <div className="space-y-4">
              {/* Transactional Diff Summary Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 border border-border bg-edge-950 px-3.5 py-3 sm:gap-3 sm:px-4">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <ProviderLogo name={wizProviderName || 'provider'} baseUrl={wizBaseUrl} size="xs" />
                  <span className="font-medium text-foreground">Transaction plan:</span>
                  <Badge variant="outline" className="border-chart-2/40 font-normal text-chart-2">
                    {wUseExisting ? `Existing · ${wUseExisting}` : `New provider · ${wName.trim()}`}
                  </Badge>
                  {step3Stats.newRoutes > 0 && (
                    <Badge variant="outline" className="border-primary/40 font-mono font-normal text-primary">
                      +{step3Stats.newRoutes} new route{step3Stats.newRoutes === 1 ? '' : 's'}
                    </Badge>
                  )}
                  {step3Stats.overwrites > 0 && (
                    <Badge variant="outline" className="border-chart-4/40 font-mono font-normal text-chart-4">
                      {step3Stats.overwrites} overwrite{step3Stats.overwrites === 1 ? '' : 's'}
                    </Badge>
                  )}
                  {step3Stats.passed > 0 && (
                    <Badge variant="outline" className="border-primary/40 font-mono font-normal text-primary">
                      {step3Stats.passed} passed
                    </Badge>
                  )}
                  {step3Stats.failed > 0 && (
                    <Badge variant="outline" className="border-destructive/40 font-mono font-normal text-destructive">
                      {step3Stats.failed} failed
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={wBatchDetectBusy || wFetchBusy}
                    onClick={() => { void wizAutoDetectAll(); }}
                  >
                    <Search className="size-3" />
                    {wBatchDetectBusy ? 'Detecting…' : 'Auto-detect all'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={wBatchTestBusy || wFetchBusy}
                    onClick={() => { void wizTestAllNonImage(); }}
                  >
                    {wBatchTestBusy
                      ? <><Loader2 className="size-3 animate-spin" />Testing ({step3Stats.testingCount})…</>
                      : <><FlaskConical className="size-3" />Test chat / S1 / emb</>}
                  </Button>
                  {wizSelectedUpstreams.length > 1 && (
                    <Button type="button" variant="ghost" size="xs" onClick={toggleAllStep3}>
                      {allStep3Expanded ? 'Collapse all' : 'Expand all'}
                    </Button>
                  )}
                </div>
              </div>

              {/* Warnings */}
              {step3Stats.overwrites > 0 && (
                <div className="flex items-center gap-2 border border-chart-4/35 bg-chart-4/10 px-3 py-2 text-xs text-chart-4">
                  <AlertTriangle className="size-3.5 shrink-0" />
                  <span>{step3Stats.overwrites} existing model ID{step3Stats.overwrites === 1 ? '' : 's'} will be explicitly confirmed before transactional overwrite.</span>
                </div>
              )}

              {/* Staged Model Cards */}
              <div className="space-y-2.5">
                {wizSelectedUpstreams.map((u) => {
                  const meta = wMeta[u] || emptyMeta(u);
                  const setMeta = (patch: Partial<WizMeta>) =>
                    setWMeta((p) => ({ ...p, [u]: { ...(p[u] || emptyMeta(u)), ...patch } }));
                  const t = wTests[u];
                  const testing = !!wTesting[u];
                  const isVoiceKind = meta.kind === 'speech' || meta.kind === 'transcription';
                  const unsupported = !!meta.kind && !isSupportedModelKind(meta.kind);
                  const expanded = isRowExpanded(u, meta, t);
                  const pricingInfo = describePricingStatus({
                    pi: meta.pi,
                    po: meta.po,
                    pc: meta.pc,
                    piImage: meta.piImage,
                    piChars: meta.piChars,
                    piSecond: meta.piSecond,
                    imagePrices: meta.imagePrices,
                  });
                  const pricingBadgeClass =
                    pricingInfo.tone === 'priced'
                      ? 'border-chart-2/35 text-chart-2'
                      : pricingInfo.tone === 'free'
                        ? 'border-primary/35 text-primary'
                        : pricingInfo.tone === 'warning'
                          ? 'border-chart-4/40 text-chart-4'
                          : 'border-border text-muted-foreground';

                  return (
                    <div
                      key={u}
                      className={`border transition-colors ${
                        unsupported || (t && !t.ok)
                          ? 'border-destructive/40 bg-destructive/[0.03]'
                          : 'border-border bg-edge-950'
                      }`}
                    >
                      {/* Compact Card Header */}
                      <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 sm:items-center sm:px-3.5 sm:py-3">
                        <button
                          type="button"
                          onClick={() => setWExpanded((prev) => ({ ...prev, [u]: !expanded }))}
                          className="flex min-w-0 flex-1 items-start gap-2 text-left sm:gap-2.5"
                        >
                          {expanded ? (
                            <ChevronDown className="mt-1 size-4 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground" />
                          )}
                          <ModelLogo
                            id={wIds[u] || u}
                            upstream={u}
                            ownedBy={meta.owned_by}
                            backend={wizProviderName}
                            baseUrl={wizBaseUrl}
                            size="sm"
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="break-all font-mono text-xs font-medium text-foreground">
                                {wIds[u] || u}
                              </span>
                              <Badge
                                variant="outline"
                                className={`h-4.5 px-1.5 text-[10px] font-normal normal-case ${
                                  unsupported ? 'border-destructive/40 text-destructive' : 'border-chart-2/35 text-chart-2'
                                }`}
                              >
                                {formatModelKindLabel(meta.kind, 'short')}
                              </Badge>
                              <Badge variant="outline" className={`h-4.5 px-1.5 text-[10px] font-normal normal-case ${pricingBadgeClass}`}>
                                {pricingInfo.label}
                              </Badge>
                              {meta.src && (
                                <span className="text-[10px] text-muted-foreground">via {meta.src}</span>
                              )}
                            </div>
                            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                              <ArrowRight className="size-2.5 shrink-0" />
                              <span className="min-w-0 break-all sm:truncate">{wizProviderName}:{u}</span>
                            </div>
                          </div>
                        </button>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {t && (
                            t.ok ? (
                              <Badge variant="outline" className="h-5 border-primary/40 bg-primary/10 px-1.5 font-mono text-[10px] text-primary">
                                <Check className="size-3" />
                                {t.kind === 'images'
                                  ? `${t.images_known ? t.images : '?'} img`
                                  : t.kind === 'embeddings'
                                    ? `${t.dimensions || '?'} dims`
                                    : t.kind === 'speech'
                                      ? `${t.audio_bytes != null ? fmtBytes(t.audio_bytes) : 'audio'}`
                                      : t.kind === 'transcription'
                                        ? `${t.audio_seconds != null ? `${t.audio_seconds.toFixed(1)}s` : 'audio'}`
                                        : t.kind === 'systemone'
                                          ? 'systemone'
                                          : 'reply'} · {t.latency_ms}ms
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="h-5 border-destructive/40 bg-destructive/10 px-1.5 font-mono text-[10px] text-destructive">
                                fail · {t.status || 'err'}
                              </Badge>
                            )
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={!!wLookupBusy[u]}
                            onClick={() => { void wizLookupRow(u); }}
                          >
                            <Search className="size-3" />{wLookupBusy[u] ? 'Detecting…' : 'Detect'}
                          </Button>
                          <Button type="button" variant="outline" size="xs" disabled={testing} onClick={() => wizTestRow(u)}>
                            {testing ? <Loader2 className="size-3 animate-spin" /> : <FlaskConical className="size-3" />}
                            {testing ? 'Testing…' : 'Test'}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Remove ${u}`}
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => {
                              setWFetchErr(null);
                              setWSel((p) => ({ ...p, [u]: false }));
                            }}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </div>

                      {/* Expanded Card Detail */}
                      {expanded && (
                        <div className="space-y-4 border-t border-border px-3 py-3.5 sm:px-4 sm:py-4">
                          {unsupported && (
                            <div className="border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                              Detected kind “{meta.kind}” is not served by verloc. Choose a supported endpoint type below or remove this row.
                            </div>
                          )}

                          {t && !t.ok && (
                            <div className="border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs break-words text-destructive">
                              {t.error || 'Test failed'}{t.hint ? ` — ${t.hint}` : ''}
                            </div>
                          )}

                          {t?.ok && t.reply && (
                            <div className="border border-primary/25 bg-primary/5 px-3 py-1.5 text-[11px] text-muted-foreground">
                              Live reply: <span className="font-mono text-foreground">{t.reply}</span>
                            </div>
                          )}

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <Field>
                              <FieldLabel htmlFor={`wiz-${u}-kind`}>Endpoint type / test protocol</FieldLabel>
                              <Select
                                value={isSupportedModelKind(meta.kind) ? meta.kind : ''}
                                onValueChange={(v) => {
                                  if (v && isSupportedModelKind(v)) {
                                    setModelKind(u, v as Exclude<ManualKindChoice, 'auto'>);
                                  }
                                }}
                              >
                                <SelectTrigger id={`wiz-${u}-kind`}>
                                  <SelectValue placeholder="Choose endpoint type before saving or testing">
                                    {MODEL_KIND_OPTIONS.find((opt) => opt.value === meta.kind)?.label}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectContent>
                                  {MODEL_KIND_OPTIONS.map((opt) => (
                                    <SelectItem key={opt.value} value={opt.value}>
                                      {opt.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </Field>
                            <Field>
                              <FieldLabel htmlFor={`wiz-${u}-name`}>Display name</FieldLabel>
                              <Input
                                id={`wiz-${u}-name`}
                                value={meta.dn}
                                onChange={(e) => setMeta({ dn: e.target.value })}
                                placeholder={u}
                              />
                            </Field>
                          </div>

                          {meta.kind === 'speech' && (
                            <Field>
                              <FieldLabel htmlFor={`wiz-${u}-voice`}>Test voice ID (for upstream test)</FieldLabel>
                              <Input
                                id={`wiz-${u}-voice`}
                                value={wTestVoice[u] || ''}
                                onChange={(e) => setWTestVoice((p) => ({ ...p, [u]: e.target.value }))}
                                placeholder="Optional for OpenAI/Fish Audio; required for ElevenLabs (e.g. JBFqnCBsd6RMkjVDRZzb)"
                                className="font-mono"
                              />
                            </Field>
                          )}

                          {/* Pricing & limits grid */}
                          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
                            {!isVoiceKind && (
                              <>
                                <Field>
                                  <FieldLabel htmlFor={`wiz-${u}-pi`}>In $/1M</FieldLabel>
                                  <Input id={`wiz-${u}-pi`} value={meta.pi} onChange={(e) => setMeta({ pi: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                                </Field>
                                {meta.kind !== 'embeddings' && (
                                  <Field>
                                    <FieldLabel htmlFor={`wiz-${u}-po`}>Out $/1M</FieldLabel>
                                    <Input id={`wiz-${u}-po`} value={meta.po} onChange={(e) => setMeta({ po: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                                  </Field>
                                )}
                                <Field>
                                  <FieldLabel htmlFor={`wiz-${u}-pc`}>Cache $/1M</FieldLabel>
                                  <Input id={`wiz-${u}-pc`} value={meta.pc} onChange={(e) => setMeta({ pc: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                                </Field>
                                {(meta.kind === 'images' || !meta.kind) && (
                                  <Field>
                                    <FieldLabel htmlFor={`wiz-${u}-pimg`}>Image $/img</FieldLabel>
                                    <Input id={`wiz-${u}-pimg`} value={meta.piImage} onChange={(e) => setMeta({ piImage: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                                  </Field>
                                )}
                                <Field>
                                  <FieldLabel htmlFor={`wiz-${u}-ctx`}>{meta.kind === 'embeddings' ? 'Max input' : 'Context'}</FieldLabel>
                                  <Input id={`wiz-${u}-ctx`} value={meta.ctx} onChange={(e) => setMeta({ ctx: e.target.value })} inputMode="numeric" className="font-mono" />
                                </Field>
                                {meta.kind !== 'embeddings' && (
                                  <Field>
                                    <FieldLabel htmlFor={`wiz-${u}-mx`}>Max out</FieldLabel>
                                    <Input id={`wiz-${u}-mx`} value={meta.mx} onChange={(e) => setMeta({ mx: e.target.value })} inputMode="numeric" className="font-mono" />
                                  </Field>
                                )}
                              </>
                            )}
                            {(meta.kind === 'speech' || !meta.kind || meta.piChars !== '') && (
                              <Field className="col-span-2">
                                <FieldLabel htmlFor={`wiz-${u}-pchars`}>Speech $/1M chars</FieldLabel>
                                <Input id={`wiz-${u}-pchars`} value={meta.piChars} onChange={(e) => setMeta({ piChars: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                              </Field>
                            )}
                            {(meta.kind === 'transcription' || !meta.kind || meta.piSecond !== '') && (
                              <Field className="col-span-2">
                                <FieldLabel htmlFor={`wiz-${u}-psec`}>Transcription $/sec</FieldLabel>
                                <Input id={`wiz-${u}-psec`} value={meta.piSecond} onChange={(e) => setMeta({ piSecond: e.target.value })} placeholder="unknown" inputMode="decimal" className="font-mono" />
                              </Field>
                            )}
                          </div>

                          {meta.imagePrices?.unsupported_conditions && (
                            <p className="text-xs text-chart-4">
                              Unsupported or conflicting catalog price conditions. Image cost remains unknown until reviewed in the model editor.
                            </p>
                          )}
                          {meta.imagePrices?.variants?.length ? (
                            <p className="text-[11px] text-muted-foreground">
                              {meta.imagePrices.variants.length} size/quality price variant{meta.imagePrices.variants.length === 1 ? '' : 's'} detected; review in the model editor after saving.
                            </p>
                          ) : null}

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <Field>
                              <FieldLabel htmlFor={`wiz-${u}-description`}>Description</FieldLabel>
                              <Textarea id={`wiz-${u}-description`} value={meta.description} onChange={(e) => setMeta({ description: e.target.value })} rows={2} />
                            </Field>
                            <Field>
                              <FieldLabel htmlFor={`wiz-${u}-tags`}>Tags (comma-separated)</FieldLabel>
                              <Input
                                id={`wiz-${u}-tags`}
                                value={meta.tags.join(', ')}
                                onChange={(e) => setMeta({ tags: e.target.value.split(',').map((tag) => tag.trim()).filter(Boolean) })}
                                placeholder="fast, vision"
                              />
                            </Field>
                          </div>

                          <details className="border border-border bg-card p-3">
                            <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground hover:text-foreground">
                              Capabilities & modalities
                              {meta.attachment !== undefined || meta.reasoning !== undefined || meta.temperature !== undefined || meta.modalities
                                ? ' · detected'
                                : ' · optional'}
                            </summary>
                            <div className="mt-3">
                              <ModelCapabilities
                                idPrefix={`wiz-${u}`}
                                model={{
                                  attachment: meta.attachment,
                                  reasoning: meta.reasoning,
                                  temperature: meta.temperature,
                                  modalities: meta.modalities,
                                }}
                                onChange={(patch) => {
                                  const nextModalities =
                                    patch.input_modalities_text !== undefined || patch.output_modalities_text !== undefined
                                      ? {
                                          ...meta.modalities,
                                          ...(patch.input_modalities_text !== undefined
                                            ? { input: patch.input_modalities_text.split('\n').map((v) => v.trim()).filter(Boolean) }
                                            : {}),
                                          ...(patch.output_modalities_text !== undefined
                                            ? { output: patch.output_modalities_text.split('\n').map((v) => v.trim()).filter(Boolean) }
                                            : {}),
                                        }
                                      : patch.modalities ?? meta.modalities;
                                  setMeta({
                                    ...(patch.attachment !== undefined ? { attachment: patch.attachment } : {}),
                                    ...(patch.reasoning !== undefined ? { reasoning: patch.reasoning } : {}),
                                    ...(patch.temperature !== undefined ? { temperature: patch.temperature } : {}),
                                    modalities: nextModalities,
                                  });
                                }}
                              />
                            </div>
                          </details>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {step3Stats.unknownPricing > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  {step3Stats.unknownPricing} model{step3Stats.unknownPricing === 1 ? '' : 's'} have unknown pricing. Blank fields stay unknown (never counted as free $0 usage).
                </p>
              )}
            </div>
          )}
        </div>

        {/* Pinned Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-edge-950 px-4 py-3 sm:px-6 sm:py-3.5">
          {wizStep === 1 && (
            <>
              <Button type="button" variant="ghost" size="sm" disabled={wFetchBusy} onClick={resetWizardState}>
                <RotateCcw className="size-3.5" />Reset draft
              </Button>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={wFetchBusy}
                  onClick={() => {
                    if (!wizProviderName || (!wUseExisting && !wBase.trim())) {
                      setWFetchErr('Choose an existing provider or enter a provider name and base URL first.');
                      return;
                    }
                    setWBulkPrefix(uniquePrefix(wizProviderName || 'xx', providers, models));
                    setWizStep(2);
                  }}
                >
                  Add model ID manually
                </Button>
                <Button type="button" size="sm" disabled={wFetchBusy || busy} onClick={() => { void wizFetch(); }}>
                  {wFetchBusy
                    ? <><Loader2 className="size-3.5 animate-spin" />Discovering models…</>
                    : <>Discover models<ArrowRight className="size-3.5" /></>}
                </Button>
              </div>
            </>
          )}

          {wizStep === 2 && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => setWizStep(1)}>
                <ArrowLeft className="size-3.5" />Provider
              </Button>
              <div className="flex items-center gap-3">
                <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
                  {wizSelectedUpstreams.length} model{wizSelectedUpstreams.length === 1 ? '' : 's'} staged
                </span>
                <Button type="button" size="sm" disabled={wFetchBusy || wizSelectedUpstreams.length === 0} onClick={() => setWizStep(3)}>
                  Review {wizSelectedUpstreams.length}<ArrowRight className="size-3.5" />
                </Button>
              </div>
            </>
          )}

          {wizStep === 3 && (
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => setWizStep(2)}>
                <ArrowLeft className="size-3.5" />Select models
              </Button>
              <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  Atomic apply · live immediately
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={wSaving || wFetchBusy || wizSelectedUpstreams.length === 0 || step3Stats.unsupportedCount > 0}
                  onClick={() => wizBulkSave()}
                >
                  {wSaving ? (
                    <><Loader2 className="size-3.5 animate-spin" />Applying…</>
                  ) : (
                    <><Check className="size-3.5" />Save {wizSelectedUpstreams.length} model{wizSelectedUpstreams.length === 1 ? '' : 's'} · live apply</>
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
