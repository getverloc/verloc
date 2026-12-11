import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  Bell,
  Check,
  Copy,
  Database,
  Gauge,
  History,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Server,
} from 'lucide-react';
import {
  changePassword,
  createBackup,
  fmtDateTime,
  fmtInt,
  fmtPct,
  getAudit,
  getSettings,
  saveSettings,
  type AlertRule,
  type AuditEvent,
  type GatewayLimits,
  type ResponseCacheConfig,
  type Settings as GatewaySettings,
  type TabProps,
} from '../api';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '../components/ui/empty';
import { Field, FieldDescription, FieldLabel } from '../components/ui/field';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Skeleton } from '../components/ui/skeleton';
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Textarea } from '../components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip';
import { UpdateSection } from '../components/UpdateSection';

const SETTINGS_SECTIONS = [
  { num: '01', label: 'Updates', id: 'updates' },
  { num: '02', label: 'Limits', id: 'gateway-limits' },
  { num: '03', label: 'Cache', id: 'response-cache' },
  { num: '04', label: 'Alert Rules', id: 'alert-rules' },
  { num: '05', label: 'Security', id: 'owner-access' },
  { num: '06', label: 'Backups', id: 'backups' },
  { num: '07', label: 'Audit Log', id: 'audit' },
] as const;

const limitLabels: Record<keyof GatewayLimits, string> = {
  max_body_bytes: 'Max request body (bytes)',
  max_attempts: 'Max upstream attempts',
  retry_budget_seconds: 'Retry budget (seconds)',
  queue_timeout_seconds: 'Queue wait timeout (seconds)',
  max_in_flight: 'Global concurrent requests',
  max_queued: 'Global queued requests',
  stream_idle_timeout_seconds: 'Stream idle timeout (seconds)',
};

interface LimitGroup {
  title: string;
  description: string;
  keys: Array<keyof GatewayLimits>;
}

const limitGroups: LimitGroup[] = [
  {
    title: 'Traffic admission',
    description: 'Bound parallel work and queue pressure.',
    keys: ['max_in_flight', 'max_queued', 'queue_timeout_seconds'],
  },
  {
    title: 'Execution & retries',
    description: 'Control upstream failover attempts and stream lifetimes.',
    keys: ['max_attempts', 'retry_budget_seconds', 'stream_idle_timeout_seconds'],
  },
  {
    title: 'Request payload',
    description: 'Bound the maximum size of incoming request bodies.',
    keys: ['max_body_bytes'],
  },
];

const METRICS: Record<string, { help: string; threshold: number }> = {
  error_rate: { help: 'Share of requests that failed (%) over window', threshold: 5 },
  failover_rate: { help: 'Share of requests that needed a retry (%)', threshold: 10 },
  cost_per_hour: { help: 'Estimated spend rate ($/h) — notification only, not a billing budget', threshold: 1 },
  rps: { help: 'Requests per second', threshold: 100 },
  tokens_per_hour: { help: 'Token throughput (tok/h)', threshold: 1000000 },
  latency_p95: { help: 'p95 total latency (ms) — tracks output length as much as upstream health', threshold: 30000 },
  ttft_avg: { help: 'Average time-to-first-token (ms)', threshold: 2000 },
  ttft_p95: { help: 'p95 time-to-first-token of recorded streams (ms) — measures upstream responsiveness', threshold: 15000 },
  keys_in_cooldown: { help: 'Count of keys currently in cooldown', threshold: 1 },
  telemetry_errors: { help: 'Cumulative write errors and dropped telemetry records this process', threshold: 1 },
  telemetry_queued: { help: 'Telemetry records waiting to be written', threshold: 1536 },
};

const SEVERITIES = ['info', 'warning', 'critical'];
const MIB = 1024 * 1024;

interface CacheDraft {
  enabled: boolean;
  ttl_seconds: string;
  max_entries: string;
  max_mib: string;
  models_text: string;
}

function cacheDraftFrom(cfg?: ResponseCacheConfig): CacheDraft {
  return {
    enabled: !!cfg?.enabled,
    ttl_seconds: String(cfg?.ttl_seconds || 300),
    max_entries: String(cfg?.max_entries || 1024),
    max_mib: String(Math.max(1, Math.round((cfg?.max_bytes || 64 * MIB) / MIB))),
    models_text: (cfg?.models || []).join(', '),
  };
}

function fmtBinaryBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n >= MIB) return `${(n / MIB).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

export default function Settings({ state }: TabProps) {
  const [settings, setSettings] = useState<GatewaySettings | null>(null);
  const [cacheDraft, setCacheDraft] = useState<CacheDraft>(() => cacheDraftFrom());
  const [cacheError, setCacheError] = useState('');
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [limitsError, setLimitsError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [backup, setBackup] = useState('');
  const [backupError, setBackupError] = useState('');
  const [rules, setRules] = useState<string | null>(null);
  const [rulesError, setRulesError] = useState('');
  const [showHelp, setShowHelp] = useState(false);
  const [newId, setNewId] = useState('');
  const [newMetric, setNewMetric] = useState('error_rate');
  const [newThreshold, setNewThreshold] = useState('5');
  const [newSeverity, setNewSeverity] = useState('warning');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [auditBusy, setAuditBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [activeSection, setActiveSection] = useState<string>(() => {
    const hash = typeof window !== 'undefined' ? window.location.hash.replace(/^#/, '') : '';
    return SETTINGS_SECTIONS.some((s) => s.id === hash) ? hash : 'updates';
  });

  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash.replace(/^#/, '');
      if (SETTINGS_SECTIONS.some((s) => s.id === hash)) {
        setActiveSection(hash);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([getSettings(), getAudit()])
      .then(([s, a]) => {
        if (active) {
          setSettings(s);
          setCacheDraft(cacheDraftFrom(s.cache));
          setEvents(a.events || []);
          setLoadError('');
        }
      })
      .catch((e) => { if (active) setLoadError(e instanceof Error ? e.message : 'Could not load settings'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const refreshAudit = async () => {
    setAuditBusy(true);
    try {
      setEvents((await getAudit()).events || []);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Audit unavailable');
    } finally {
      setAuditBusy(false);
    }
  };

  const reload = () => {
    setLoading(true);
    setLoadError('');
    Promise.all([getSettings(), getAudit()])
      .then(([s, a]) => {
        setSettings(s);
        setCacheDraft(cacheDraftFrom(s.cache));
        setEvents(a.events || []);
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : 'Could not load settings'))
      .finally(() => setLoading(false));
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (newPassword.length < 12 || new TextEncoder().encode(newPassword).length > 1024 || newPassword !== confirmPassword) {
      setPasswordError('New password must be 12+ characters, at most 1024 bytes, and match the confirmation.');
      return;
    }
    setBusy(true);
    setPasswordError('');
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success('Password changed. All other owner sessions were revoked.');
      void refreshAudit();
    } catch (e) {
      setPasswordError(e instanceof Error ? e.message : 'Password change failed');
    } finally {
      setBusy(false);
    }
  };

  const submitLimits = async (event: FormEvent) => {
    event.preventDefault();
    if (!settings) return;
    setBusy(true);
    setLimitsError('');
    try {
      if (Object.values(settings.limits).some((v) => !Number.isInteger(v) || v < 0)) {
        throw new Error('Limits must be non-negative integers.');
      }
      await saveSettings({ limits: settings.limits });
      toast.success('Gateway limits saved.');
      void refreshAudit();
    } catch (e) {
      setLimitsError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  const submitCache = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setCacheError('');
    try {
      const ttl = Number(cacheDraft.ttl_seconds);
      const maxEntries = Number(cacheDraft.max_entries);
      const maxMib = Number(cacheDraft.max_mib);
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400) {
        throw new Error('TTL must be an integer between 1 and 86400 seconds.');
      }
      if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) {
        throw new Error('Max entries must be an integer between 1 and 100000.');
      }
      if (!Number.isInteger(maxMib) || maxMib < 1 || maxMib > 1024) {
        throw new Error('Max memory must be an integer between 1 and 1024 MiB.');
      }
      const models = cacheDraft.models_text
        .split(/[\n,]/)
        .map((m) => m.trim())
        .filter(Boolean);
      const cache: ResponseCacheConfig = {
        enabled: cacheDraft.enabled,
        ttl_seconds: ttl,
        max_entries: maxEntries,
        max_bytes: maxMib * MIB,
        models,
      };
      await saveSettings({ cache });
      const fresh = await getSettings();
      setSettings(fresh);
      setCacheDraft(cacheDraftFrom(fresh.cache));
      toast.success(cache.enabled ? 'Response cache enabled · applied live.' : 'Response cache disabled · applied live.');
      void refreshAudit();
    } catch (e) {
      setCacheError(e instanceof Error ? e.message : 'Could not save cache settings');
    } finally {
      setBusy(false);
    }
  };

  const rulesText = rules ?? JSON.stringify(state?.alert_rules || [], null, 2);

  const addRule = () => {
    const id = newId.trim();
    if (!id) {
      setRulesError('Give the rule an id before adding it.');
      return;
    }
    const threshold = Number(newThreshold);
    if (!Number.isFinite(threshold)) {
      setRulesError('Threshold must be a number.');
      return;
    }
    let current: AlertRule[];
    try {
      const parsed: unknown = JSON.parse(rulesText);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      current = parsed as AlertRule[];
    } catch {
      setRulesError('Fix the JSON below before adding a rule.');
      return;
    }
    if (current.some((r) => r && typeof r === 'object' && r.id === id)) {
      setRulesError(`A rule named "${id}" already exists.`);
      return;
    }
    current.push({
      id,
      metric: newMetric,
      scope: 'global',
      threshold,
      window_sec: 300,
      cooldown_sec: 3600,
      severity: newSeverity,
    });
    setRules(JSON.stringify(current, null, 2));
    setRulesError('');
    setNewId('');
  };

  const submitRules = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setRulesError('');
    try {
      const parsed: unknown = JSON.parse(rulesText);
      if (!Array.isArray(parsed)) throw new Error('Rules must be a JSON array.');
      for (const rule of parsed) {
        if (
          !rule ||
          typeof rule !== 'object' ||
          typeof (rule as AlertRule).id !== 'string' ||
          typeof (rule as AlertRule).metric !== 'string' ||
          typeof (rule as AlertRule).threshold !== 'number' ||
          !Number.isFinite((rule as AlertRule).threshold)
        ) {
          throw new Error('Each rule requires id, metric, and a numeric threshold.');
        }
      }
      await saveSettings({ alerts: parsed as AlertRule[] });
      toast.success('Alert rules saved.');
      void refreshAudit();
    } catch (e) {
      setRulesError(e instanceof Error ? e.message : 'Could not save alert rules');
    } finally {
      setBusy(false);
    }
  };

  const runBackup = async () => {
    setBusy(true);
    setBackupError('');
    try {
      const response = await createBackup();
      setBackup(response.backup);
      toast.success('Private backup created.');
      void refreshAudit();
    } catch (e) {
      setBackupError(e instanceof Error ? e.message : 'Backup failed');
    } finally {
      setBusy(false);
    }
  };

  const copyBaseUrl = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/v1`);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1600);
    } catch {
      toast.error('Clipboard unavailable.');
    }
  };

  const cacheStats = settings?.cache_stats;
  const cacheTotal = (cacheStats?.hits || 0) + (cacheStats?.misses || 0);
  const cacheHitPct = cacheTotal > 0 ? ((cacheStats?.hits || 0) / cacheTotal) * 100 : 0;
  const cacheMaxBytes = settings?.cache?.max_bytes || 64 * MIB;
  const cacheMemPct = cacheStats && cacheMaxBytes > 0 ? Math.min(100, (cacheStats.bytes / cacheMaxBytes) * 100) : 0;
  const cacheMemTone =
    cacheMemPct >= 90 ? 'bg-rose-400' : cacheMemPct >= 75 ? 'bg-amber-400' : 'bg-cyber-blue';

  return (
    <div className="min-w-0 space-y-6">
      {/* Horizontal architectural anchor bar */}
      <nav
        aria-label="Settings sections"
        className="frame-fade flex min-w-0 flex-wrap items-center gap-1 border border-border bg-card p-1.5"
      >
        {SETTINGS_SECTIONS.map(({ num, label, id }) => {
          const active = activeSection === id;
          return (
            <a
              key={id}
              href={`#${id}`}
              aria-current={active ? 'location' : undefined}
              onClick={() => setActiveSection(id)}
              className={`inline-flex shrink-0 items-center gap-2 border px-2.5 py-1.5 font-mono text-[11px] font-medium transition-colors sm:px-3 sm:text-[11.5px] ${
                active
                  ? 'border-edge-600 bg-edge-800 text-foreground'
                  : 'border-transparent text-edge-400 hover:border-border hover:bg-edge-900 hover:text-foreground'
              }`}
            >
              <span className={`text-[10px] tabular-nums ${active ? 'text-primary' : 'text-edge-500'}`}>
                {num}
              </span>
              <span>{label}</span>
            </a>
          );
        })}
      </nav>

      {loadError && (
        <div className="flex flex-wrap items-center gap-3 border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs">
          <p role="alert" className="min-w-0 flex-1 break-words text-rose-300">{loadError}</p>
          <Button variant="outline" size="sm" onClick={reload}>Retry</Button>
        </div>
      )}

      {/* 1. Software Updates */}
      <UpdateSection onAuditRefresh={() => void refreshAudit()} />

      {loading && !settings && (
        <Card className="min-w-0">
          <CardHeader className="border-b border-border">
            <CardTitle>Gateway configuration</CardTitle>
            <CardDescription>Loading limits, cache policy, and storage paths…</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-2/3" />
          </CardContent>
        </Card>
      )}

      {settings && (
        <>
          {/* 2. Gateway Limits */}
          <Card id="gateway-limits" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
            <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
              <span className="console-kicker text-primary">Runtime policy</span>
              <CardTitle className="flex items-center gap-2">
                <Gauge className="size-4 shrink-0 text-primary" aria-hidden="true" />
                Gateway limits
              </CardTitle>
              <CardDescription>
                Gateway-wide admission and retry bounds apply across all applications. Analytics history is retained indefinitely with no automatic expiry.
              </CardDescription>
            </CardHeader>
            <CardContent className="min-w-0 p-4 sm:p-6">
              <form className="min-w-0 space-y-5" onSubmit={(e) => void submitLimits(e)}>
                {limitsError && (
                  <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                    {limitsError}
                  </p>
                )}
                <div className="space-y-4">
                  {limitGroups.map((group) => (
                    <fieldset
                      key={group.title}
                      className="min-w-0 border border-border bg-edge-950 p-3.5 sm:p-4"
                    >
                      <legend className="px-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-edge-200">
                        {group.title}
                      </legend>
                      <p className="mb-3.5 text-xs text-edge-400">{group.description}</p>
                      <div className="grid min-w-0 grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
                        {group.keys.map((key) => (
                          <Field key={key} className="min-w-0">
                            <FieldLabel htmlFor={`limit-${key}`}>{limitLabels[key]}</FieldLabel>
                            <Input
                              id={`limit-${key}`}
                              type="number"
                              min={0}
                              step={1}
                              value={String(settings.limits[key])}
                              onChange={(e) =>
                                setSettings({
                                  ...settings,
                                  limits: { ...settings.limits, [key]: Number(e.target.value) },
                                })
                              }
                              className="w-full font-mono tabular-nums"
                            />
                          </Field>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save limits'}</Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* 3. Response Cache */}
          <Card id="response-cache" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
            <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
              <span className="console-kicker text-cyber-purple">Deterministic cache</span>
              <CardTitle className="flex items-center gap-2">
                <Layers className="size-4 shrink-0 text-cyber-purple" aria-hidden="true" />
                Response cache
              </CardTitle>
              <CardDescription>
                Opt-in in-memory LRU cache isolated per client API key. Caches non-streaming temperature-0 chat calls, embeddings, and System One decisions; honors Cache-Control directives.
              </CardDescription>
              <div className="mt-1 flex flex-wrap gap-1.5">
                <Badge
                  variant="outline"
                  className={
                    settings.cache?.enabled
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                      : 'border-border bg-edge-900 text-edge-400'
                  }
                >
                  {settings.cache?.enabled ? 'Enabled' : 'Disabled'}
                </Badge>
                {cacheStats && (
                  <Badge variant="outline" className="font-mono tabular-nums">
                    {fmtInt(cacheStats.entries)} entries
                  </Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="min-w-0 p-4 sm:p-6">
              <form className="min-w-0 space-y-5" onSubmit={(e) => void submitCache(e)}>
                {cacheError && (
                  <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                    {cacheError}
                  </p>
                )}

                <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                  <div className="min-w-0">
                    <Label htmlFor="cache-enabled">Enable deterministic response cache</Label>
                    <FieldDescription>
                      Responses carry X-Verloc-Cache: HIT or MISS. Saving rebuilds the in-memory cache immediately.
                    </FieldDescription>
                  </div>
                  <Switch
                    id="cache-enabled"
                    className="shrink-0"
                    checked={cacheDraft.enabled}
                    onCheckedChange={(v) => setCacheDraft({ ...cacheDraft, enabled: v === true })}
                  />
                </div>

                {cacheStats && (
                  <div className="min-w-0 space-y-4 border border-border bg-edge-950 p-3.5 sm:p-4">
                    {/* Architectural Cache KPI strip with Geist Pixel Square headline figures */}
                    <div className="grid grid-cols-1 gap-px border border-border bg-border sm:grid-cols-3">
                      <div className="min-w-0 bg-edge-950 p-3.5">
                        <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                          Hit Ratio
                        </div>
                        <div className="mt-1.5 font-heading text-[22px] font-medium leading-tight tracking-[0.01em] tabular-nums text-emerald-400">
                          {cacheTotal > 0 ? fmtPct(cacheHitPct, 1) : '—'}
                        </div>
                        <div className="mt-1 font-mono text-[11px] tabular-nums text-edge-400">
                          {fmtInt(cacheStats.hits)} hits · {fmtInt(cacheStats.misses)} misses
                        </div>
                      </div>

                      <div className="min-w-0 bg-edge-950 p-3.5">
                        <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                          Entries
                        </div>
                        <div className="mt-1.5 font-heading text-[22px] font-medium leading-tight tracking-[0.01em] tabular-nums text-foreground">
                          {fmtInt(cacheStats.entries)}
                        </div>
                        <div className="mt-1 font-mono text-[11px] tabular-nums text-edge-400">
                          Cap {fmtInt(settings.cache?.max_entries || 1024)} LRU slots
                        </div>
                      </div>

                      <div className="min-w-0 bg-edge-950 p-3.5">
                        <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                          Memory
                        </div>
                        <div className="mt-1.5 font-heading text-[22px] font-medium leading-tight tracking-[0.01em] tabular-nums text-cyber-blue">
                          {fmtBinaryBytes(cacheStats.bytes)}
                        </div>
                        <div className="mt-1 font-mono text-[11px] tabular-nums text-edge-400">
                          Budget {fmtBinaryBytes(cacheMaxBytes)} ({fmtPct(cacheMemPct, 0)})
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      {/* Visual Hit Ratio % Bar */}
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
                          <span className="text-edge-300">Hit efficiency</span>
                          <span className="font-mono tabular-nums text-emerald-400">
                            {cacheTotal > 0 ? fmtPct(cacheHitPct, 1) : 'No lookups yet'}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden bg-edge-800">
                          <div
                            className="h-full bg-emerald-400 transition-all"
                            style={{ width: `${cacheTotal > 0 ? Math.min(100, cacheHitPct) : 0}%` }}
                          />
                        </div>
                      </div>

                      {/* Visual Memory Usage Bar */}
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs">
                          <span className="text-edge-300">Memory footprint</span>
                          <span className="font-mono tabular-nums text-edge-200">
                            {fmtBinaryBytes(cacheStats.bytes)} / {fmtBinaryBytes(cacheMaxBytes)} ({fmtPct(cacheMemPct, 0)})
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden bg-edge-800">
                          <div
                            className={`h-full transition-all ${cacheMemTone}`}
                            style={{ width: `${Math.min(100, Math.max(cacheStats.bytes > 0 ? 2 : 0, cacheMemPct))}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="cache-ttl">TTL (seconds)</FieldLabel>
                    <Input
                      id="cache-ttl"
                      type="number"
                      min={1}
                      max={86400}
                      step={1}
                      value={cacheDraft.ttl_seconds}
                      onChange={(e) => setCacheDraft({ ...cacheDraft, ttl_seconds: e.target.value })}
                      className="w-full font-mono tabular-nums"
                    />
                    <FieldDescription>Entry lifetime (1–86400s). Default 300s.</FieldDescription>
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="cache-max-entries">Max entries</FieldLabel>
                    <Input
                      id="cache-max-entries"
                      type="number"
                      min={1}
                      max={100000}
                      step={1}
                      value={cacheDraft.max_entries}
                      onChange={(e) => setCacheDraft({ ...cacheDraft, max_entries: e.target.value })}
                      className="w-full font-mono tabular-nums"
                    />
                    <FieldDescription>LRU entry cap (1–100000). Default 1024.</FieldDescription>
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="cache-max-mib">Max memory (MiB)</FieldLabel>
                    <Input
                      id="cache-max-mib"
                      type="number"
                      min={1}
                      max={1024}
                      step={1}
                      value={cacheDraft.max_mib}
                      onChange={(e) => setCacheDraft({ ...cacheDraft, max_mib: e.target.value })}
                      className="w-full font-mono tabular-nums"
                    />
                    <FieldDescription>Byte budget (1–1024 MiB). Default 64 MiB.</FieldDescription>
                  </Field>
                </div>

                <Field className="min-w-0">
                  <FieldLabel htmlFor="cache-models">Allowed models (optional)</FieldLabel>
                  <Input
                    id="cache-models"
                    value={cacheDraft.models_text}
                    onChange={(e) => setCacheDraft({ ...cacheDraft, models_text: e.target.value })}
                    placeholder="Leave blank for all models, or comma-separated model IDs"
                    className="w-full font-mono text-xs"
                  />
                  <FieldDescription>Restrict caching to specific public Verloc model IDs. Empty allows every eligible model.</FieldDescription>
                </Field>

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save cache policy'}</Button>
                  <Button type="button" variant="outline" size="sm" disabled={busy || loading} onClick={reload}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />Refresh stats
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* 4. Alert Rules Editor */}
          <Card id="alert-rules" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
            <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
              <span className="console-kicker text-cyber-blue">Notifications</span>
              <CardTitle className="flex items-center gap-2">
                <Bell className="size-4 shrink-0 text-cyber-blue" aria-hidden="true" />
                Alert rules
              </CardTitle>
              <CardDescription>
                Rules persist with gateway settings. Spend thresholds notify only and do not block traffic. Each rule accepts id, metric, scope, threshold, window_sec, cooldown_sec, and severity.
              </CardDescription>
              <Badge variant="outline" className="mt-1 font-mono tabular-nums">
                {(state?.alert_rules || []).length} saved rules
              </Badge>
            </CardHeader>
            <CardContent className="min-w-0 p-4 sm:p-6">
              <form className="min-w-0 space-y-4" onSubmit={(e) => void submitRules(e)}>
                <div className="grid grid-cols-1 gap-3.5 border border-border bg-edge-950 p-3.5 sm:grid-cols-2 sm:p-4 2xl:grid-cols-4">
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="rule-id">Rule ID</FieldLabel>
                    <Input
                      id="rule-id"
                      value={newId}
                      onChange={(e) => setNewId(e.target.value)}
                      placeholder="high-error-rate"
                      className="w-full font-mono text-xs"
                    />
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="rule-metric">Metric</FieldLabel>
                    <Select
                      value={newMetric}
                      onValueChange={(v) => {
                        setNewMetric(v ?? 'error_rate');
                        setNewThreshold(String(METRICS[v ?? 'error_rate']?.threshold ?? 0));
                      }}
                    >
                      <SelectTrigger id="rule-metric" className="w-full min-w-0 font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.keys(METRICS).map((m) => (
                          <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="rule-threshold">Threshold</FieldLabel>
                    <Input
                      id="rule-threshold"
                      type="number"
                      value={newThreshold}
                      onChange={(e) => setNewThreshold(e.target.value)}
                      className="w-full font-mono tabular-nums"
                    />
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="rule-severity">Severity</FieldLabel>
                    <Select value={newSeverity} onValueChange={(v) => setNewSeverity(v ?? 'warning')}>
                      <SelectTrigger id="rule-severity" className="w-full min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SEVERITIES.map((s) => (
                          <SelectItem key={s} value={s}>{s}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <div className="flex flex-wrap items-end gap-2 sm:col-span-2 2xl:col-span-4">
                    <Button type="button" variant="outline" size="sm" onClick={addRule}>
                      <Plus className="size-3.5" aria-hidden="true" />Add rule to JSON
                    </Button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 px-3.5 py-3">
                  <div className="min-w-0">
                    <Label htmlFor="metric-help">Metric reference</Label>
                    <FieldDescription>Show definitions for supported alert metrics.</FieldDescription>
                  </div>
                  <Switch id="metric-help" className="shrink-0" checked={showHelp} onCheckedChange={(v) => setShowHelp(v === true)} />
                </div>

                {showHelp && (
                  <ul className="space-y-2.5 border border-border bg-edge-950 p-3.5 text-xs sm:space-y-2 sm:p-4">
                    {Object.entries(METRICS).map(([metric, meta]) => (
                      <li key={metric} className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-3">
                        <code className="shrink-0 font-mono break-all text-primary sm:w-40">{metric}</code>
                        <span className="min-w-0 text-edge-300">{meta.help}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {rulesError && (
                  <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                    {rulesError}
                  </p>
                )}

                <Field className="min-w-0">
                  <FieldLabel htmlFor="rules-json">Alert rules (JSON)</FieldLabel>
                  <Textarea
                    id="rules-json"
                    value={rulesText}
                    onChange={(e) => setRules(e.target.value)}
                    rows={11}
                    spellCheck={false}
                    className="w-full min-w-0 font-mono text-xs leading-relaxed"
                  />
                </Field>

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save alert rules'}</Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </>
      )}

      {/* 5. Owner Password */}
      <Card id="owner-access" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
        <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
          <span className="console-kicker text-primary">Identity &amp; access</span>
          <CardTitle className="flex items-center gap-2">
            <Lock className="size-4 shrink-0 text-primary" aria-hidden="true" />
            Owner password
          </CardTitle>
          <CardDescription>
            Changing the owner password revokes all prior dashboard sessions and renews this session. Client API keys are unaffected.
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 p-4 sm:p-6">
          <form className="min-w-0 space-y-4" onSubmit={(e) => void submitPassword(e)}>
            {passwordError && (
              <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                {passwordError}
              </p>
            )}
            <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-3">
              <Field className="min-w-0">
                <FieldLabel htmlFor="pw-current">Current password</FieldLabel>
                <Input
                  id="pw-current"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full"
                />
              </Field>
              <Field className="min-w-0">
                <FieldLabel htmlFor="pw-new">New password (12+ chars)</FieldLabel>
                <Input
                  id="pw-new"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full"
                />
              </Field>
              <Field className="min-w-0">
                <FieldLabel htmlFor="pw-confirm">Confirm new password</FieldLabel>
                <Input
                  id="pw-confirm"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full"
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={busy || !currentPassword || !newPassword}>
                Change password
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* 6. Backups & Database Paths */}
      {settings && (
        <div id="backups" className="grid min-w-0 scroll-mt-6 grid-cols-1 items-start gap-5 lg:gap-6 xl:grid-cols-2">
          <Card className="min-w-0 gap-0 py-0">
            <CardHeader className="border-b border-border py-4">
              <CardTitle className="flex items-center gap-2">
                <Database className="size-4 shrink-0 text-cyber-purple" aria-hidden="true" />
                Private backups
              </CardTitle>
              <CardDescription>
                Consistent server-side snapshot of management and analytics SQLite databases. Backups contain encrypted upstream credentials — protect them like production secrets.
              </CardDescription>
            </CardHeader>
            <CardContent className="min-w-0 space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={busy} onClick={() => void runBackup()}>
                  <Database className="size-3.5" aria-hidden="true" />
                  {busy ? 'Creating backup…' : 'Create backup snapshot'}
                </Button>
              </div>
              {backupError && (
                <p role="alert" className="border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs break-words text-rose-300">
                  {backupError}
                </p>
              )}
              {backup && (
                <div role="status" className="min-w-0 space-y-2 border border-emerald-500/30 bg-emerald-500/10 p-3.5 sm:p-4">
                  <p className="text-xs font-medium text-emerald-400">Backup saved on gateway host</p>
                  <code className="block min-w-0 max-w-full overflow-x-auto border border-border bg-edge-950 px-3 py-2 font-mono text-xs break-all text-foreground select-all">
                    {backup}
                  </code>
                  <p className="text-[11.5px] text-edge-300">
                    Copy this archive off-host yourself; back up the master-key file separately. Restore via CLI while the gateway is stopped.
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          <Card id="connection" className="min-w-0 scroll-mt-6 gap-0 py-0">
            <CardHeader className="border-b border-border py-4">
              <CardTitle className="flex items-center gap-2">
                <Server className="size-4 shrink-0 text-cyber-blue" aria-hidden="true" />
                Connection &amp; database paths
              </CardTitle>
              <CardDescription>Application inference endpoint, cookie transport security, and host database locations.</CardDescription>
            </CardHeader>
            <CardContent className="min-w-0 space-y-4 p-4 text-xs leading-relaxed sm:p-5">
              <div className="min-w-0 border border-border bg-edge-950 p-3.5">
                <div className="mb-1.5 text-[11px] text-edge-400">OpenAI-compatible base URL</div>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <code className="min-w-0 font-mono text-xs break-all text-primary select-all">{location.origin}/v1</code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0"
                    aria-label="Copy base URL"
                    onClick={() => void copyBaseUrl()}
                  >
                    {copiedUrl ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
                  </Button>
                </div>
              </div>

              <p className="break-words text-edge-300">
                Authenticate requests with <code className="border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[11px] break-all text-foreground">Authorization: Bearer YOUR_CLIENT_API_KEY</code>. Issue keys under API Keys.
              </p>

              <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-edge-950 px-3.5 py-2.5">
                <span className="text-edge-400">Session cookie transport</span>
                <Tooltip>
                  <TooltipTrigger>
                    <Badge
                      variant="outline"
                      className={
                        settings.secure_cookies || location.protocol === 'https:'
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                          : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                      }
                    >
                      {settings.secure_cookies || location.protocol === 'https:' ? 'Secure / HTTPS' : 'HTTP — enable HTTPS'}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Owner sessions use an HttpOnly cookie. Serve Verloc behind HTTPS before exposing it over untrusted networks.
                  </TooltipContent>
                </Tooltip>
              </div>

              <dl className="min-w-0 space-y-2.5 border-t border-border pt-3.5">
                <div className="min-w-0">
                  <dt className="text-[11px] text-edge-400">Management database</dt>
                  <dd className="mt-0.5 font-mono text-[11.5px] break-all text-edge-200">{settings.management_db}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[11px] text-edge-400">Analytics database</dt>
                  <dd className="mt-0.5 font-mono text-[11.5px] break-all text-edge-200">{settings.analytics_db}</dd>
                </div>
              </dl>

              <div className="flex flex-wrap gap-2 pt-1">
                <Badge variant="outline" className="font-mono tabular-nums">{fmtInt(settings.provider_count)} providers</Badge>
                <Badge variant="outline" className="font-mono tabular-nums">{fmtInt(settings.model_count)} models</Badge>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* 7. Audit Log Table */}
      <Card id="audit" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
        <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
          <span className="console-kicker text-primary">Accountability</span>
          <CardTitle className="flex items-center gap-2">
            <History className="size-4 shrink-0 text-primary" aria-hidden="true" />
            Audit log
          </CardTitle>
          <CardDescription>Recorded administrative mutations, credential lifecycle changes, and backup events.</CardDescription>
          <CardAction className="@md/card-header:self-center">
            <Button variant="outline" size="sm" disabled={auditBusy} onClick={() => void refreshAudit()}>
              <RefreshCw className={auditBusy ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
              {auditBusy ? 'Refreshing…' : 'Refresh audit'}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="min-w-0 overflow-x-auto p-0">
          {(loading || auditBusy) && events.length === 0 ? (
            <div className="space-y-3 p-4 sm:p-6">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ) : events.length === 0 ? (
            <Empty className="border-0 py-12">
              <EmptyHeader>
                <EmptyTitle>No audit events recorded</EmptyTitle>
                <EmptyDescription>Administrative actions will be logged here automatically.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table className="min-w-[520px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-5">Timestamp</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead className="pr-5">Subject</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((event) => (
                  <TableRow key={event.id}>
                    <TableCell className="py-3 pl-5 font-mono text-[11px] whitespace-nowrap tabular-nums text-edge-400">
                      {fmtDateTime(event.ts)}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="border-cyber-blue/25 bg-cyber-blue/10 font-mono text-[10.5px] text-cyber-blue">
                        {event.action}
                      </Badge>
                    </TableCell>
                    <TableCell className="pr-5 font-mono text-xs break-all whitespace-normal text-edge-200">
                      {event.subject}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
