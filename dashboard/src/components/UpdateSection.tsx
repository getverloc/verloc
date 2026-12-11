import { useEffect, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Terminal,
  TriangleAlert,
} from 'lucide-react';
import {
  applyUpdate,
  checkForUpdates,
  fmtDateTime,
  fmtVersion,
  getState,
  getUpdateStatus,
  saveSettings,
  type BuildInfo,
  type UpdateConfig,
  type UpdateStatus,
} from '../api';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Field, FieldDescription, FieldLabel } from './ui/field';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Skeleton } from './ui/skeleton';
import { Switch } from './ui/switch';

interface UpdateSectionProps {
  onAuditRefresh?: () => void;
}

const ACTIVE_STATES = new Set(['downloading', 'verifying', 'installing', 'restarting']);

const INTERVAL_OPTIONS: { value: string; label: string }[] = [
  { value: '1', label: 'Every hour' },
  { value: '6', label: 'Every 6 hours' },
  { value: '12', label: 'Every 12 hours' },
  { value: '24', label: 'Daily (24 hours)' },
  { value: '168', label: 'Weekly (7 days)' },
];

function fmtBuildTime(raw?: string): string {
  if (!raw || raw === 'unknown') return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString();
}

function fmtSizeMB(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function channelBadgeClass(channel?: string): string {
  if (channel === 'stable') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400';
  if (channel === 'prerelease') return 'border-amber-500/35 bg-amber-500/10 text-amber-300';
  return 'border-border bg-edge-900 text-edge-400';
}

export function UpdateSection({ onAuditRefresh }: UpdateSectionProps) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [targetVersion, setTargetVersion] = useState('');
  const [error, setError] = useState('');

  // Editable policy draft
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [intervalHours, setIntervalHours] = useState('6');
  const [includePrereleases, setIncludePrereleases] = useState(false);
  const policyInitRef = useRef(false);

  const syncPolicyDraft = (policy: UpdateConfig) => {
    setAutoCheck(policy.auto_check !== false);
    setAutoUpdate(!!policy.auto_update);
    const hrs = policy.check_interval_hours || 6;
    setIntervalHours(String(INTERVAL_OPTIONS.some((o) => Number(o.value) === hrs) ? hrs : 6));
    setIncludePrereleases(!!policy.include_prereleases);
  };

  useEffect(() => {
    let active = true;
    getUpdateStatus()
      .then((res) => {
        if (!active) return;
        setStatus(res);
        if (!policyInitRef.current) {
          policyInitRef.current = true;
          syncPolicyDraft(res.policy);
        }
        setError('');
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Could not load update status');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const isUpdating = !!status && ACTIVE_STATES.has(status.state);

  // Poll live progress while downloading / verifying / installing / restarting.
  useEffect(() => {
    if (!isUpdating || reconnecting) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const fresh = await getUpdateStatus();
        if (cancelled) return;
        setStatus(fresh);
        if (fresh.state === 'restarting') {
          setReconnecting(true);
        }
      } catch {
        if (!cancelled) {
          setReconnecting(true);
        }
      }
    }, 800);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isUpdating, reconnecting]);

  // Smooth post-restart reconnection: wait for the updated gateway to come back
  // online, then reload the dashboard so the new embedded SPA assets take effect.
  useEffect(() => {
    if (!reconnecting) return;
    let cancelled = false;
    const prevVersion = status?.current.version || '';
    const startedAt = Date.now();
    const poll = async () => {
      while (!cancelled && Date.now() - startedAt < 60_000) {
        await new Promise((r) => setTimeout(r, 1200));
        if (cancelled) return;
        try {
          const freshState = await getState();
          if (cancelled) return;
          const nextVer = freshState.build?.version || freshState.version;
          const changed = !!nextVer && nextVer !== prevVersion;
          const freshUp = await getUpdateStatus().catch(() => null);
          if (changed || (freshUp && freshUp.state !== 'restarting' && !ACTIVE_STATES.has(freshUp.state))) {
            toast.success(`Updated to ${fmtVersion(nextVer || targetVersion)} — reloading dashboard…`);
            setTimeout(() => window.location.reload(), 900);
            return;
          }
        } catch {
          // Gateway is still draining/restarting; keep polling.
        }
      }
      if (!cancelled) {
        setReconnecting(false);
        setError('Gateway is taking longer than expected to reconnect. Refresh this page in a moment.');
      }
    };
    void poll();
    return () => { cancelled = true; };
  }, [reconnecting, status?.current.version, targetVersion]);

  const handleCheck = async () => {
    setChecking(true);
    setError('');
    try {
      const fresh = await checkForUpdates();
      setStatus(fresh);
      if (fresh.last_error) {
        setError(fresh.last_error);
      } else if (fresh.update_available && fresh.latest) {
        toast.info(`New release available: ${fmtVersion(fresh.latest.version)}`);
      } else {
        toast.success(`You are up to date (${fmtVersion(fresh.current.version)}).`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Update check failed');
    } finally {
      setChecking(false);
    }
  };

  const handleApply = async () => {
    if (!status?.latest) return;
    setError('');
    setTargetVersion(status.latest.version);
    try {
      const started = await applyUpdate();
      setStatus(started);
      toast.info(`Updating verloc to ${fmtVersion(status.latest.version)}…`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start update');
    }
  };

  const handleSavePolicy = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const update: UpdateConfig = {
        auto_check: autoCheck,
        auto_update: autoUpdate,
        check_interval_hours: Number(intervalHours) || 6,
        include_prereleases: includePrereleases,
        repo: status?.policy.repo,
      };
      await saveSettings({ update });
      const fresh = await getUpdateStatus();
      setStatus(fresh);
      syncPolicyDraft(fresh.policy);
      toast.success(autoUpdate ? 'Auto-update policy enabled.' : 'Update policy saved.');
      onAuditRefresh?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save update policy');
    } finally {
      setSaving(false);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success('Update command copied.');
    } catch {
      toast.error('Could not copy command to clipboard.');
    }
  };

  const build: BuildInfo | undefined = status?.current;
  const latest = status?.latest;
  const progress = reconnecting ? 100 : (status?.progress_pct || 0);

  return (
    <Card id="updates" className="min-w-0 scroll-mt-6 gap-0 py-0 lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
      <CardHeader className="flex min-w-0 flex-col items-start gap-2.5 border-b border-border bg-edge-950 p-4 sm:p-6 lg:border-r lg:border-b-0">
        <span className="console-kicker text-primary">Software updates</span>
        <CardTitle className="flex items-center gap-2">
          <ArrowUpCircle className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Version &amp; updates
        </CardTitle>
        <CardDescription>
          Check GitHub Releases, verify SHA-256 checksums, and update the verloc binary in place. Databases, credentials, API keys, and settings are preserved.
        </CardDescription>
        {build && (
          <div className="mt-1 flex flex-wrap gap-1.5">
            <Badge variant="outline" className="font-mono text-foreground">
              {fmtVersion(build.version)}
            </Badge>
            <Badge variant="outline" className={channelBadgeClass(build.channel)}>
              {build.channel}
            </Badge>
            {status?.policy.auto_update && status.can_self_update && (
              <Badge variant="outline" className="border-primary/35 bg-primary/10 text-primary">
                Auto-update on
              </Badge>
            )}
          </div>
        )}
      </CardHeader>

      <CardContent className="min-w-0 space-y-5 p-4 sm:p-6">
        {loading && !status ? (
          <div className="space-y-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <>
            {build && (
              <div className="grid grid-cols-2 gap-px border border-border bg-border sm:grid-cols-4">
                <div className="min-w-0 bg-edge-950 p-3 sm:p-3.5">
                  <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                    Version
                  </div>
                  <div
                    className="mt-1.5 truncate font-heading text-[17px] font-medium leading-tight tracking-[0.01em] tabular-nums text-primary sm:text-[20px]"
                    title={fmtVersion(build.version)}
                  >
                    {fmtVersion(build.version)}
                  </div>
                </div>
                <div className="min-w-0 bg-edge-950 p-3 sm:p-3.5">
                  <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                    Commit
                  </div>
                  <div className="mt-2 truncate font-mono text-xs tabular-nums text-foreground" title={build.commit || '—'}>
                    {build.commit || '—'}
                  </div>
                </div>
                <div className="min-w-0 bg-edge-950 p-3 sm:p-3.5">
                  <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                    Built
                  </div>
                  <div className="mt-2 truncate font-mono text-xs tabular-nums text-foreground" title={fmtBuildTime(build.build_time)}>
                    {fmtBuildTime(build.build_time)}
                  </div>
                </div>
                <div className="min-w-0 bg-edge-950 p-3 sm:p-3.5">
                  <div className="font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-edge-400">
                    Runtime
                  </div>
                  <div
                    className="mt-2 truncate font-mono text-xs tabular-nums text-foreground"
                    title={`${build.os}/${build.arch} · ${build.go_version}`}
                  >
                    {build.os}/{build.arch} · {build.go_version}
                  </div>
                </div>
              </div>
            )}

            {(error || status?.last_error) && (
              <div
                role="alert"
                className="flex items-start gap-2.5 border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-300"
              >
                <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{error || status?.last_error}</span>
              </div>
            )}

            {/* Active update / restart progress */}
            {(isUpdating || reconnecting) && (
              <div role="status" className="min-w-0 space-y-3 border border-primary/35 bg-primary/10 p-3.5 sm:p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="flex min-w-0 items-center gap-2 font-medium text-primary">
                    <RefreshCw className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                    <span className="min-w-0 break-words">
                      {reconnecting
                        ? `Restarting gateway and reconnecting to ${fmtVersion(targetVersion || latest?.version)}…`
                        : (status?.message || `Updating (${status?.state})…`)}
                    </span>
                  </span>
                  <span className="shrink-0 font-heading text-sm font-medium tracking-[0.01em] tabular-nums text-primary">
                    {progress}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden bg-edge-950">
                  <div
                    className="h-full bg-primary transition-all duration-300"
                    style={{ width: `${Math.max(8, Math.min(100, progress))}%` }}
                  />
                </div>
                <p className="text-[11.5px] text-edge-300">
                  Active requests drain cleanly before the updated binary takes over. SQLite databases and keys remain untouched.
                </p>
              </div>
            )}

            {/* Update available panel */}
            {!isUpdating && !reconnecting && status?.update_available && latest && (
              <div className="min-w-0 space-y-4 border border-primary/35 bg-edge-950 p-3.5 sm:p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Version comparison readout: current -> latest */}
                      <span className="inline-flex max-w-full flex-wrap items-center gap-2 border border-primary/35 bg-edge-900 px-3 py-1.5 font-heading text-sm font-medium tracking-[0.01em] tabular-nums">
                        <span className="text-edge-400">{fmtVersion(status.current.version)}</span>
                        <ArrowRight className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span className="text-primary">{fmtVersion(latest.version)}</span>
                      </span>
                      {latest.prerelease && (
                        <Badge variant="outline" className="border-amber-500/35 bg-amber-500/10 text-amber-300">
                          Pre-release
                        </Badge>
                      )}
                      {latest.asset_size ? (
                        <Badge variant="outline" className="font-mono tabular-nums text-edge-300">
                          {fmtSizeMB(latest.asset_size)}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-[11.5px] text-edge-400">
                      {latest.published_at ? `Published ${fmtBuildTime(latest.published_at)}` : 'New release available on GitHub'}
                      {status.last_checked_at ? ` · Checked ${fmtDateTime(status.last_checked_at)}` : ''}
                    </p>
                  </div>
                  {latest.url && (
                    <a
                      href={latest.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1.5 border border-border bg-edge-900 px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:border-edge-600 hover:bg-edge-800"
                    >
                      GitHub release <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  )}
                </div>

                {latest.notes && (
                  <details className="group min-w-0 overflow-hidden border border-border bg-edge-950">
                    <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 text-xs font-medium text-edge-200 hover:bg-edge-900">
                      <ChevronRight className="size-3.5 shrink-0 text-edge-400 transition-transform group-open:rotate-90" aria-hidden="true" />
                      Release notes &amp; changelog
                    </summary>
                    <pre className="max-h-60 max-w-full overflow-auto border-t border-border p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-edge-300 sm:p-3.5">
                      {latest.notes}
                    </pre>
                  </details>
                )}

                {status.can_self_update && latest.asset_ready ? (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button disabled={checking || saving} onClick={() => void handleApply()}>
                        <Download className="size-3.5" aria-hidden="true" />
                        Update to {fmtVersion(latest.version)}
                      </Button>
                      <Button variant="outline" size="sm" disabled={checking} onClick={() => void handleCheck()}>
                        <RefreshCw className={checking ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
                        {checking ? 'Checking…' : 'Recheck'}
                      </Button>
                    </div>
                    <p className="flex items-start gap-1.5 text-[11.5px] text-edge-400">
                      <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                      <span>Verified via SHA-256 checksum, backs up previous binary, and preserves all user data.</span>
                    </p>
                  </div>
                ) : (
                  <div className="min-w-0 space-y-2.5 border border-border bg-edge-900 p-3.5 text-xs">
                    <p className="break-words text-edge-300">
                      {!status.can_self_update
                        ? status.cannot_update_reason
                        : `Release ${fmtVersion(latest.version)} does not yet include a verified ${build?.os}/${build?.arch} archive.`}
                    </p>
                    {status.update_command && (
                      <div className="flex min-w-0 max-w-full items-center justify-between gap-2 border border-border bg-edge-950 px-3 py-2">
                        <code className="flex min-w-0 max-w-full flex-1 items-center gap-2 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-primary">
                          <Terminal className="size-3.5 shrink-0 text-edge-400" aria-hidden="true" />
                          <span>{status.update_command}</span>
                        </code>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0"
                          aria-label="Copy update command"
                          onClick={() => void copyCommand(status.update_command!)}
                        >
                          <Copy className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Up-to-date panel */}
            {!isUpdating && !reconnecting && status && !status.update_available && (
              <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-edge-950 p-3.5 sm:p-4">
                <div className="flex min-w-0 items-start gap-2.5">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-baseline gap-2 text-xs font-medium text-foreground">
                      <span>{latest ? 'Up to date — running' : (status.message || 'Running')}</span>
                      <span className="font-heading text-sm font-medium tracking-[0.01em] text-primary">
                        {fmtVersion(status.current.version)}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-edge-400">
                      {status.last_checked_at
                        ? `Last checked ${fmtDateTime(status.last_checked_at)}`
                        : 'Not checked yet in this session'}
                      {latest ? ` · Latest: ${fmtVersion(latest.version)}` : ''}
                    </div>
                  </div>
                </div>
                <Button variant="outline" size="sm" disabled={checking} onClick={() => void handleCheck()}>
                  <RefreshCw className={checking ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
                  {checking ? 'Checking…' : 'Check for updates'}
                </Button>
              </div>
            )}

            {/* Automatic update policy */}
            <form className="min-w-0 space-y-3.5 border-t border-border pt-5" onSubmit={(e) => void handleSavePolicy(e)}>
              <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                <div className="min-w-0">
                  <Label htmlFor="update-auto-check">Check for new releases automatically</Label>
                  <FieldDescription>
                    Periodically polls GitHub Releases using ETag caching and surfaces new versions in the dashboard.
                  </FieldDescription>
                </div>
                <Switch
                  id="update-auto-check"
                  className="shrink-0"
                  checked={autoCheck}
                  onCheckedChange={(v) => {
                    const next = v === true;
                    setAutoCheck(next);
                    if (!next) setAutoUpdate(false);
                  }}
                />
              </div>

              <div className="flex items-center justify-between gap-3 border border-border bg-edge-950 p-3.5">
                <div className="min-w-0">
                  <Label htmlFor="update-auto-apply">Automatically install new releases</Label>
                  <FieldDescription>
                    {status && !status.can_self_update
                      ? status.cannot_update_reason
                      : 'Downloads SHA-256 verified releases, backs up the previous binary, drains requests, and restarts with zero data loss.'}
                  </FieldDescription>
                </div>
                <Switch
                  id="update-auto-apply"
                  className="shrink-0"
                  checked={autoUpdate}
                  disabled={!autoCheck || (!!status && !status.can_self_update)}
                  onCheckedChange={(v) => setAutoUpdate(v === true)}
                />
              </div>

              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Field className="min-w-0">
                  <FieldLabel htmlFor="update-interval">Check interval</FieldLabel>
                  <Select value={intervalHours} onValueChange={(v) => setIntervalHours(v ?? '6')}>
                    <SelectTrigger id="update-interval" className="w-full min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {INTERVAL_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription>How often verloc checks for published releases.</FieldDescription>
                </Field>

                <div className="flex min-w-0 items-center justify-between gap-3 border border-border bg-edge-950 px-3.5 py-3">
                  <div className="min-w-0">
                    <Label htmlFor="update-prerelease">Include pre-releases</Label>
                    <FieldDescription>Opt into beta / RC tags (e.g. v1.2.0-rc.1).</FieldDescription>
                  </div>
                  <Switch
                    id="update-prerelease"
                    className="shrink-0"
                    checked={includePrereleases}
                    onCheckedChange={(v) => setIncludePrereleases(v === true)}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <Button type="submit" disabled={saving || isUpdating}>
                  {saving ? 'Saving…' : 'Save update policy'}
                </Button>
                {status?.executable_path && (
                  <span className="min-w-0 max-w-full truncate font-mono text-[11px] text-edge-400" title={status.executable_path}>
                    Binary: {status.executable_path}
                  </span>
                )}
              </div>
            </form>
          </>
        )}
      </CardContent>
    </Card>
  );
}
