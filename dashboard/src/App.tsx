import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  Bell,
  BookOpen,
  CalendarRange,
  ChevronRight,
  Clock3,
  CircleAlert,
  Command,
  Compass,
  KeyRound,
  LayoutDashboard,
  ListOrdered,
  LogOut,
  Menu,
  Radio,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Settings as SettingsIcon,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  getState,
  getSeriesRange,
  getAlerts,
  getKeyEvents,
  connectLive,
  logout,
  fmtMoney,
  fmtInt,
  fmtTokens,
  fmtUptime,
  fmtVersion,
  type ActiveInference,
  type State,
  type SeriesPoint,
  type RangePreset,
  type AlertEvent,
  type KeyEvent,
  type TabProps,
} from './api';
import { rollupSeries, fmtSpan } from './window';
import { readRange, writeRange } from './time-range';
import { DateRangePicker } from './components/DateRangePicker';
import Overview from './tabs/Overview';
import Auth from './components/Auth';
import { MicroSlats } from './components/MicroSlats';
import { Button } from './components/ui/button';
import { Badge } from './components/ui/badge';
import { Card, CardContent } from './components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './components/ui/empty';
import { Sheet, SheetContent, SheetTitle } from './components/ui/sheet';
import { Skeleton } from './components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip';

// Lazy-load secondary tabs so first paint & Auth bundle stay lean and fast.
const Requests = lazy(() => import('./tabs/Requests'));
const Backends = lazy(() => import('./tabs/Backends'));
const Keys = lazy(() => import('./tabs/Keys'));
const Alerts = lazy(() => import('./tabs/Alerts'));
const ClientKeys = lazy(() => import('./tabs/ClientKeys'));
const Settings = lazy(() => import('./tabs/Settings'));
const Admin = lazy(() => import('./tabs/Admin'));
const Analytics = lazy(() => import('./tabs/Analytics'));
const Docs = lazy(() => import('./tabs/Docs'));

const TABS = [
  { key: 'overview', label: 'Overview', description: 'Live traffic, known spend, latency percentiles, and gateway health.' },
  { key: 'requests', label: 'Requests', description: 'Inspect request metadata, status codes, token efficiency, and upstream failover attempts.' },
  { key: 'providers', label: 'Providers', description: 'Manage upstream provider connections, API key pools, and live backend diagnostics.' },
  { key: 'models', label: 'Models', description: 'Configure public model IDs, routing strategies, pricing, and capability metadata.' },
  { key: 'api-keys', label: 'API Keys', description: 'Issue scoped client keys with model allowlists, expiry, and RPM/TPM limits.' },
  { key: 'analytics', label: 'Analytics', description: 'Multi-dimensional cost, latency distributions, and model efficiency breakdowns.' },
  { key: 'alerts', label: 'Alerts', description: 'Threshold monitors and real-time operational events.' },
  { key: 'settings', label: 'Settings', description: 'Owner access, gateway limits, response caching, software updates, and backups.' },
  { key: 'docs', label: 'Docs', description: 'Gateway API reference: endpoints, schemas, error codes, routing, and configuration.' },
] as const;
export type TabKey = (typeof TABS)[number]['key'];
type Tab = (typeof TABS)[number];

const TAB_ICONS: Record<TabKey, LucideIcon> = {
  overview: LayoutDashboard,
  requests: ScrollText,
  providers: Server,
  models: ListOrdered,
  'api-keys': KeyRound,
  analytics: Activity,
  alerts: Bell,
  settings: SettingsIcon,
  docs: BookOpen,
};

const NAV_GROUPS: { index: string; label: string; keys: TabKey[] }[] = [
  { index: '01', label: 'Monitor', keys: ['overview', 'requests', 'analytics', 'alerts'] },
  { index: '02', label: 'Manage', keys: ['providers', 'models', 'api-keys'] },
  { index: '03', label: 'System', keys: ['settings', 'docs'] },
];

const WINDOW_TABS = new Set<TabKey>(['overview', 'requests', 'analytics', 'alerts']);

function locationTab(): TabKey {
  const value = new URLSearchParams(location.search).get('tab');
  return TABS.find((t) => t.key === value)?.key || 'overview';
}
function locationRange(): RangePreset { return readRange(location.search); }
const EMPTY_SERIES: SeriesPoint[] = [];

function TabFallback() {
  return (
    <div className="space-y-5 sm:space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3 lg:gap-6">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

export default function App() { return <Auth><Gateway /></Auth>; }

function Gateway() {
  const [tab, setTab] = useState<TabKey>(locationTab);
  const [providerView, setProviderView] = useState<'connections' | 'diagnostics'>('connections');
  const [range, setRange] = useState<RangePreset>(locationRange);
  const [rangeAnchor, setRangeAnchor] = useState(Date.now);
  const [navOpen, setNavOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [cmdIndex, setCmdIndex] = useState(0);
  const [state, setState] = useState<State | null>(null);
  const [series, setSeries] = useState<SeriesPoint[]>(EMPTY_SERIES);
  const [seriesKey, setSeriesKey] = useState('');
  const [error, setError] = useState('');
  const [seriesError, setSeriesError] = useState('');
  const [stateNonce, setStateNonce] = useState(0);
  const [seriesNonce, setSeriesNonce] = useState(0);
  const [liveAlerts, setLiveAlerts] = useState<AlertEvent[]>([]);
  const [liveKeyEvents, setLiveKeyEvents] = useState<KeyEvent[]>([]);
  const [inFlight, setInFlight] = useState<ActiveInference[]>([]);
  const inFlightRevRef = useRef(0);
  const [liveOn, setLiveOn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [dismissedUpdate, setDismissedUpdate] = useState('');

  const showWindow = WINDOW_TABS.has(tab);

  useEffect(() => {
    const pop = () => { setTab(locationTab()); setRange(locationRange()); setRangeAnchor(Date.now()); };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);

  const navigate = useCallback((next: TabKey, hash?: string) => {
    const url = new URL(location.href);
    url.searchParams.set('tab', next);
    url.hash = hash || '';
    history.pushState(null, '', url);
    setTab(next);
    setNavOpen(false);
    if (hash) {
      setTimeout(() => document.getElementById(hash.replace(/^#/, ''))?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    }
  }, []);

  const changeRange = useCallback((next: RangePreset, anchor = Date.now()) => {
    const url = new URL(location.href);
    writeRange(url, next);
    history.pushState(null, '', url);
    setRange(next);
    setRangeAnchor(anchor);
  }, []);

  // Global Cmd/Ctrl + K instant command palette shortcut.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((open) => {
          if (!open) { setCmdQuery(''); setCmdIndex(0); }
          return !open;
        });
      } else if (e.key === 'Escape' && cmdOpen) {
        setCmdOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cmdOpen]);

  // Visibility-aware gateway state polling (pauses in background tabs).
  useEffect(() => {
    let stopped = false;
    let reqInFlight = false;
    const tick = async () => {
      if (reqInFlight || stopped) return;
      reqInFlight = true;
      try {
        const response = await getState();
        if (!stopped) { setState(response); setError(''); }
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : 'Gateway unavailable');
      } finally {
        reqInFlight = false;
      }
    };
    void tick();
    const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void tick();
    }, 3000);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [stateNonce]);

  // Visibility-aware & tab-aware historical series polling.
  useEffect(() => {
    if (!showWindow) return;
    const controller = new AbortController();
    let stopped = false;
    let reqInFlight = false;
    const tick = async () => {
      if (reqInFlight || stopped) return;
      reqInFlight = true;
      try {
        const response = await getSeriesRange(range, 800, controller.signal);
        if (!stopped) { setSeries(response || EMPTY_SERIES); setSeriesKey(range.key); setSeriesError(''); }
      } catch (e) {
        if (!stopped) setSeriesError(e instanceof Error ? e.message : 'Historical charts unavailable');
      } finally {
        reqInFlight = false;
      }
    };
    void tick();
    if (range.to !== null) {
      return () => { stopped = true; controller.abort(); };
    }
    const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void tick();
    }, 10_000);
    return () => {
      stopped = true;
      controller.abort();
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [range, seriesNonce, showWindow]);

  // Live SSE stream: alerts, key events, and live in-flight inference telemetry.
  useEffect(() => {
    let stopped = false;
    getAlerts(100).then((events) => {
      if (!stopped) {
        setLiveAlerts((previous) =>
          [...previous, ...events.filter((e) => !previous.some((p) => p.ts === e.ts && p.rule_id === e.rule_id))]
            .sort((a, b) => b.ts - a.ts)
            .slice(0, 200),
        );
      }
    }).catch(() => { /* Live events still arrive over SSE. */ });
    getKeyEvents(100).then((events) => {
      if (!stopped) {
        setLiveKeyEvents((previous) => [...previous, ...events].sort((a, b) => b.ts - a.ts).slice(0, 100));
      }
    }).catch(() => { /* Key health remains in state. */ });

    const close = connectLive({
      onAlert: (alert) => setLiveAlerts((previous) => [alert, ...previous].slice(0, 200)),
      onKeyEvent: (event) => setLiveKeyEvents((previous) => [event, ...previous].slice(0, 100)),
      onInit: () => {
        inFlightRevRef.current = 0;
        setLiveOn(true);
      },
      onInFlight: (snap) => {
        if (snap.revision >= inFlightRevRef.current) {
          inFlightRevRef.current = snap.revision;
          setInFlight(snap.active);
        }
      },
      onRequestStart: ({ revision, request }) => {
        if (revision > inFlightRevRef.current) {
          inFlightRevRef.current = revision;
          setInFlight((prev) => [...prev.filter((item) => item.id !== request.id), request]);
        }
      },
      onRequestComplete: ({ revision, id }) => {
        if (revision > inFlightRevRef.current) {
          inFlightRevRef.current = revision;
          setInFlight((prev) => prev.filter((item) => item.id !== id));
        }
      },
      onClose: () => setLiveOn(false),
    });
    return () => { stopped = true; close(); };
  }, []);

  const viewSeries = seriesKey === range.key ? series : EMPTY_SERIES;
  const roll = useMemo(() => rollupSeries(viewSeries), [viewSeries]);
  const props: TabProps = useMemo(
    () => ({ state, series: viewSeries, rollup: roll, range, rangeAnchor, liveAlerts, liveKeyEvents, inFlight }),
    [state, viewSeries, roll, range, rangeAnchor, liveAlerts, liveKeyEvents, inFlight],
  );

  const selectedTab = TABS.find((item) => item.key === tab)!;
  const selectedGroup = NAV_GROUPS.find((group) => group.keys.includes(tab))!;
  const telemetry = state?.telemetry;
  const telemetryWarning = !!telemetry && (telemetry.dropped_requests > 0 || telemetry.dropped_key_events > 0 || telemetry.write_errors > 0 || telemetry.queued > 1000);
  const cooldownKeys = state ? Object.values(state.keys).flat().filter((k) => !k.healthy).length : 0;
  const build = state?.build;
  const versionLabel = fmtVersion(build?.version || state?.version);
  const updateSummary = state?.update;
  const updateActive = !!updateSummary && ['downloading', 'verifying', 'installing', 'restarting'].includes(updateSummary.state);
  const showUpdateBanner = !!updateSummary?.update_available && !!updateSummary.latest_version && dismissedUpdate !== updateSummary.latest_version && !updateActive;
  const buildTooltip = build
    ? `${versionLabel} (${build.channel}) · commit ${build.commit}${build.build_time && build.build_time !== 'unknown' ? ` · built ${new Date(build.build_time).toLocaleString()}` : ''} · ${build.os}/${build.arch}`
    : versionLabel;

  const inFlightBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of inFlight) {
      const ep = item.endpoint || 'inference';
      counts.set(ep, (counts.get(ep) || 0) + 1);
    }
    return [...counts.entries()];
  }, [inFlight]);

  const cmdItems = useMemo(() => {
    const base: { id: string; group: string; label: string; hint: string; action: () => void }[] = [
      {
        id: 'action:wizard',
        group: 'Quick Actions',
        label: 'Guided provider & model setup',
        hint: 'Discover models, test routes, and save live',
        action: () => {
          navigate('providers');
          setProviderView('connections');
          setTimeout(() => window.dispatchEvent(new Event('verloc:open-wizard')), 80);
        },
      },
      ...TABS.map((t) => ({
        id: `tab:${t.key}`,
        group: 'Navigate',
        label: t.label,
        hint: t.description,
        action: () => navigate(t.key),
      })),
    ];
    const q = cmdQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((item) => item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q) || item.group.toLowerCase().includes(q));
  }, [cmdQuery, navigate]);

  const signOut = async () => {
    setSigningOut(true);
    try { await logout(); window.dispatchEvent(new Event('verloc:logout')); }
    catch (e) { setError(e instanceof Error ? e.message : 'Sign out failed'); }
    finally { setSigningOut(false); }
  };

  const renderNavLink = (item: Tab) => {
    const Icon = TAB_ICONS[item.key];
    const active = tab === item.key;
    return (
      <a
        key={item.key}
        href={`?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(location.search)), tab: item.key })}`}
        aria-current={active ? 'page' : undefined}
        onClick={(e) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); navigate(item.key); }}
        className="nav-link"
      >
        <Icon className="size-4 shrink-0" strokeWidth={1.65} aria-hidden="true" />
        <span>{item.label}</span>
        {item.key === 'alerts' && liveAlerts.length > 0 && (
          <span className="ml-auto border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">{liveAlerts.length}</span>
        )}
        {item.key === 'providers' && cooldownKeys > 0 && (
          <span className="ml-auto border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300" title={`${cooldownKeys} key(s) in cooldown`}>{cooldownKeys}</span>
        )}
        {item.key === 'settings' && updateSummary?.update_available && (
          <span className="ml-auto border border-primary/35 bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-primary">
            NEW
          </span>
        )}
      </a>
    );
  };

  const navBody = (label: string) => (
    <div className="console-sidebar flex h-full flex-col">
      <div className="flex h-[58px] shrink-0 items-center gap-3 border-b border-sidebar-border px-4">
        <div className="brand-mark" aria-hidden="true"><img src="/dash/logo.png" alt="" /></div>
        <div className="min-w-0">
          <div className="font-heading text-[18px] leading-none font-medium tracking-[0.02em] text-foreground">verloc</div>
          <div className="mt-1 font-mono text-[10px] leading-none uppercase tracking-[0.12em] text-edge-500">Control Plane</div>
        </div>
      </div>

      <div className="px-3 pt-3">
        <button
          type="button"
          onClick={() => { setNavOpen(false); setCmdQuery(''); setCmdIndex(0); setCmdOpen(true); }}
          className="flex w-full items-center gap-2 border border-border bg-edge-950 px-2.5 py-1.5 text-[12px] text-edge-400 transition-colors hover:border-edge-500 hover:text-edge-100"
        >
          <Search className="size-3.5 text-edge-500" aria-hidden="true" />
          <span className="flex-1 text-left">Jump to…</span>
          <kbd className="hidden items-center gap-0.5 border border-border bg-edge-900 px-1.5 py-0.5 font-mono text-[10px] text-edge-400 sm:inline-flex">
            <Command className="size-2.5" aria-hidden="true" />K
          </kbd>
        </button>
      </div>

      <nav aria-label={label} className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {NAV_GROUPS.map((group) => (
          <div key={group.label}>
            <div className="console-kicker mb-1.5 flex items-center gap-1.5 px-2.5 text-edge-500">
              <span className="text-edge-600">{group.index}</span>
              <span className="text-edge-700">/</span>
              <span>{group.label}</span>
            </div>
            <div className="space-y-0.5">{group.keys.map((key) => renderNavLink(TABS.find((item) => item.key === key)!))}</div>
          </div>
        ))}
      </nav>

      <div className="shrink-0 space-y-2 border-t border-sidebar-border p-3">
        <div className="border border-border bg-edge-950 p-2.5 font-mono text-[11px]">
          <div className="flex items-center justify-between">
            <span className="text-edge-400">Stream</span>
            <span className={`font-medium uppercase tracking-wider ${liveOn ? 'text-primary' : 'text-amber-300'}`}>
              {liveOn ? 'LIVE' : 'SYNC'}
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between border-t border-border/70 pt-1.5 text-edge-500">
            <span>Cooldown keys</span>
            <span className={cooldownKeys ? 'text-amber-300' : 'text-edge-300'}>{cooldownKeys}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('settings', '#updates')}
          className="flex w-full items-center justify-between gap-2 border border-border bg-edge-950 px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors hover:border-edge-500 hover:bg-edge-900"
          title={buildTooltip}
        >
          <span className="truncate text-edge-300">{versionLabel}</span>
          {updateActive ? (
            <span className="shrink-0 text-[10px] font-medium text-primary">UPDATING</span>
          ) : updateSummary?.update_available && updateSummary.latest_version ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-primary">
              <ArrowUpCircle className="size-3" aria-hidden="true" />{fmtVersion(updateSummary.latest_version)}
            </span>
          ) : (
            <span className="shrink-0 text-[10px] uppercase text-edge-500">{build?.channel || 'build'}</span>
          )}
        </button>

        <Button variant="ghost" size="sm" disabled={signingOut} className="w-full justify-start gap-2.5 text-edge-400" onClick={() => void signOut()}>
          <LogOut className="size-3.5" aria-hidden="true" />{signingOut ? 'Signing out…' : 'Sign out'}
        </Button>
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-background text-edge-200">
      <a href="#main-content" className="sr-only z-[60] bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2">Skip to content</a>
      <aside className="hidden w-[236px] shrink-0 border-r border-sidebar-border md:block">{navBody('Main navigation')}</aside>
      <MicroSlats className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-[54px] shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:h-[58px] sm:gap-3 sm:px-4 md:px-9">
          <div className="flex min-w-0 items-center gap-2 font-mono text-[12px]">
            <Button variant="ghost" size="icon-sm" className="-ml-1 shrink-0 md:hidden" aria-label="Open navigation" onClick={() => setNavOpen(true)}>
              <Menu aria-hidden="true" />
            </Button>
            <span className="hidden text-edge-600 sm:inline">{selectedGroup.index}</span>
            <span className="hidden text-edge-500 sm:inline">{selectedGroup.label}</span>
            <ChevronRight className="hidden size-3.5 text-edge-600 sm:block" aria-hidden="true" />
            <span className="truncate font-medium text-foreground">{selectedTab.label}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              className="md:hidden"
              aria-label="Open quick command palette"
              onClick={() => { setCmdQuery(''); setCmdIndex(0); setCmdOpen(true); }}
            >
              <Search className="size-3.5 text-edge-400" aria-hidden="true" />
            </Button>

            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={`inline-flex cursor-default items-center gap-1.5 border px-2 py-1 font-mono text-[10.5px] transition-colors sm:px-2.5 sm:text-[11px] ${
                      inFlight.length > 0
                        ? 'border-primary/45 bg-primary/10 text-primary'
                        : 'border-border bg-edge-950 text-edge-400'
                    }`}
                  />
                }
              >
                <Radio className={`size-3 shrink-0 ${inFlight.length > 0 ? 'text-primary' : 'text-edge-500'}`} aria-hidden="true" />
                <span className="tabular-nums">{inFlight.length}</span>
                <span className="hidden min-[400px]:inline">in flight</span>
              </TooltipTrigger>
              <TooltipContent>
                {inFlight.length === 0
                  ? 'No active inference requests right now'
                  : `Active requests: ${inFlightBreakdown.map(([ep, count]) => `${count} ${ep}`).join(', ')}`}
              </TooltipContent>
            </Tooltip>

            {state && (
              <span className="hidden items-center gap-1.5 border border-border bg-edge-950 px-2.5 py-1 font-mono text-[11px] text-edge-400 lg:inline-flex">
                <Clock3 className="size-3 text-edge-500" aria-hidden="true" />
                {fmtUptime(state.uptime_sec)}
              </span>
            )}

            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={`inline-flex cursor-default items-center border px-2 py-1 font-mono text-[10.5px] font-medium uppercase tracking-wider sm:px-2.5 sm:text-[11px] ${
                      liveOn
                        ? 'border-primary/35 bg-primary/10 text-primary'
                        : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                    }`}
                  />
                }
              >
                <span aria-live="polite">{liveOn ? 'LIVE' : 'SYNC'}</span>
              </TooltipTrigger>
              <TooltipContent>{liveOn ? 'Connected to real-time SSE event stream' : 'Connecting to gateway event stream…'}</TooltipContent>
            </Tooltip>
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto outline-none">
          <div className="console-content">
            <div className="console-page-heading">
              <div className="flex flex-wrap items-start justify-between gap-3 sm:gap-4">
                <div className="min-w-0 flex-1">
                  <div className="console-section-marker console-kicker mb-1.5 text-edge-500">
                    <span>{selectedGroup.index} / {selectedGroup.label}</span>
                  </div>
                  <h1>{selectedTab.label}</h1>
                  <p className="mt-1">{selectedTab.description}</p>
                </div>
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                  {tab === 'overview' && state && (
                    <Badge variant="outline" className={state.ready ? 'border-emerald-500/35 bg-emerald-500/10 font-mono text-emerald-400' : 'border-amber-500/35 bg-amber-500/10 font-mono text-amber-300'}>
                      {state.ready ? 'GATEWAY READY' : 'GATEWAY NOT READY'}
                    </Badge>
                  )}
                  {tab === 'providers' && (
                    <div className="inline-flex w-full border border-border bg-edge-950 p-0.5 sm:w-auto" role="tablist" aria-label="Providers view">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={providerView === 'connections'}
                        onClick={() => setProviderView('connections')}
                        className={`flex-1 px-3 py-1.5 font-mono text-[11.5px] font-medium transition-colors sm:flex-initial ${
                          providerView === 'connections' ? 'bg-edge-800 text-foreground' : 'text-edge-400 hover:text-edge-200'
                        }`}
                      >
                        Connections
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={providerView === 'diagnostics'}
                        onClick={() => setProviderView('diagnostics')}
                        className={`inline-flex flex-1 items-center justify-center gap-1.5 px-3 py-1.5 font-mono text-[11.5px] font-medium transition-colors sm:flex-initial ${
                          providerView === 'diagnostics' ? 'bg-edge-800 text-foreground' : 'text-edge-400 hover:text-edge-200'
                        }`}
                      >
                        <Activity className="size-3.5 shrink-0 text-cyber-blue" aria-hidden="true" />
                        <span className="truncate">Health &amp; Key Pool</span>
                        {cooldownKeys > 0 && (
                          <span className="border border-amber-500/35 bg-amber-500/15 px-1.5 font-mono text-[10px] text-amber-300">{cooldownKeys}</span>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {showWindow && (
              <div className="frame-fade window-bar mb-5 border border-border bg-card p-3 sm:mb-7 sm:px-4 sm:py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-edge-300">
                    <CalendarRange className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span className="font-mono text-[11.5px] font-medium text-edge-100">{range.label}</span>
                    <span className="hidden text-edge-600 sm:inline">/</span>
                    <span role="status" className="w-full font-mono text-[11px] leading-relaxed text-edge-400 sm:w-auto">
                      {seriesKey !== range.key
                        ? 'Loading historical snapshots…'
                        : !viewSeries.length
                          ? 'No samples in window'
                          : `${fmtInt(roll.requests)} req · ${fmtMoney(roll.cost)} known · ${fmtTokens(roll.tokIn + roll.tokOut)} tok · ${fmtSpan(roll.from, roll.to)}`}
                    </span>
                  </div>
                </div>
                <div className="w-full shrink-0 sm:w-auto">
                  <DateRangePicker range={range} onChange={(next) => changeRange(next, Date.now())} />
                </div>
              </div>
            )}

            <div className="space-y-5 sm:space-y-6">
              {error && (
                <Card role="alert" className="border-rose-500/35 bg-rose-500/8">
                  <CardContent className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-rose-300">
                    <span className="min-w-0 flex-1">Gateway connection: {error}. Your open forms are preserved; reconnecting automatically.</span>
                    <Button variant="outline" size="sm" onClick={() => setStateNonce((n) => n + 1)}>
                      <RotateCw aria-hidden="true" />Retry now
                    </Button>
                  </CardContent>
                </Card>
              )}
              {showWindow && seriesError && (
                <Card role="alert" className="border-rose-500/35 bg-rose-500/8">
                  <CardContent className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-rose-300">
                    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                      <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                      Historical charts: {seriesError}. Retrying automatically.
                    </span>
                    <Button variant="outline" size="sm" onClick={() => setSeriesNonce((n) => n + 1)}>
                      <RotateCw aria-hidden="true" />Retry now
                    </Button>
                  </CardContent>
                </Card>
              )}
              {updateActive && updateSummary && (
                <Card role="status" className="border-primary/40 bg-primary/8">
                  <CardContent className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-primary">
                    <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                      <RotateCw className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                      Updating Verloc ({updateSummary.state}{updateSummary.progress_pct ? ` · ${updateSummary.progress_pct}%` : ''})…
                    </span>
                    {tab !== 'settings' && (
                      <Button variant="outline" size="sm" onClick={() => navigate('settings', '#updates')}>View progress</Button>
                    )}
                  </CardContent>
                </Card>
              )}
              {showUpdateBanner && updateSummary?.latest_version && (
                <Card role="status" className="border-primary/35 bg-primary/8">
                  <CardContent className="flex flex-wrap items-center justify-between gap-3 text-[12px]">
                    <span className="inline-flex min-w-0 flex-1 items-center gap-2 text-edge-100">
                      <ArrowUpCircle className="size-4 shrink-0 text-primary" aria-hidden="true" />
                      <span>
                        <strong className="font-mono text-primary">{fmtVersion(updateSummary.latest_version)}</strong> is available (running <span className="font-mono">{versionLabel}</span>). In-place update preserves all data.
                      </span>
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button size="sm" onClick={() => navigate('settings', '#updates')}>Review &amp; update</Button>
                      <Button variant="ghost" size="icon-sm" aria-label="Dismiss update notification" onClick={() => setDismissedUpdate(updateSummary.latest_version || '')}>
                        <X className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}
              {telemetryWarning && (
                <Card role="alert" className="border-amber-500/40 bg-amber-500/8">
                  <CardContent className="flex gap-2.5 text-[12px] leading-relaxed text-amber-300">
                    <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <p className="min-w-0">
                      <strong>Analytics telemetry needs attention.</strong> {telemetry?.queued} queued · {telemetry?.dropped_requests} dropped requests · {telemetry?.dropped_key_events} dropped credential events · {telemetry?.write_errors} write errors. Totals may be incomplete. Last write: {telemetry?.last_write_ts ? new Date(telemetry.last_write_ts).toLocaleString() : 'not recorded'}.
                    </p>
                  </CardContent>
                </Card>
              )}

              {tab === 'overview' && (
                state && seriesKey === range.key ? (
                  <Overview {...props} />
                ) : (
                  <div className="space-y-5 sm:space-y-6">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 xl:grid-cols-4 xl:gap-6">
                      <Skeleton className="h-24" />
                      <Skeleton className="h-24" />
                      <Skeleton className="h-24" />
                      <Skeleton className="h-24" />
                    </div>
                    <Empty role="status">
                      <EmptyHeader>
                        <EmptyTitle>Loading gateway telemetry</EmptyTitle>
                        <EmptyDescription>Fetching live gateway health and historical snapshots…</EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  </div>
                )
              )}

              {tab === 'requests' && <Suspense fallback={<TabFallback />}><Requests {...props} /></Suspense>}

              {tab === 'providers' && providerView === 'connections' && (
                <Suspense fallback={<TabFallback />}><Admin key="providers" {...props} section="providers" /></Suspense>
              )}
              {tab === 'providers' && providerView === 'diagnostics' && (
                <Suspense fallback={<TabFallback />}>
                  <div className="space-y-5 sm:space-y-6">
                    <p className="text-[12px] text-edge-400">
                      Live process-session health and credential pool telemetry. Durable client attribution is available under Analytics.
                    </p>
                    <Backends {...props} />
                    <Keys {...props} />
                  </div>
                </Suspense>
              )}

              {tab === 'models' && <Suspense fallback={<TabFallback />}><Admin key="models" {...props} section="models" /></Suspense>}
              {tab === 'api-keys' && <Suspense fallback={<TabFallback />}><ClientKeys /></Suspense>}
              {tab === 'analytics' && <Suspense fallback={<TabFallback />}><Analytics {...props} /></Suspense>}
              {tab === 'alerts' && <Suspense fallback={<TabFallback />}><Alerts {...props} /></Suspense>}
              {tab === 'settings' && <Suspense fallback={<TabFallback />}><Settings {...props} /></Suspense>}
              {tab === 'docs' && <Suspense fallback={<TabFallback />}><Docs /></Suspense>}
            </div>

            <footer className="console-footer">
              <span>verloc <span className="text-edge-300">{versionLabel}</span> · gateway control plane</span>
              <span>Metadata-only telemetry · no prompts or completions stored</span>
            </footer>
          </div>
        </main>
      </MicroSlats>

      <Sheet open={navOpen} onOpenChange={(open) => setNavOpen(open)}>
        <SheetContent side="left" className="w-[min(280px,86vw)] gap-0 p-0 sm:max-w-[280px]">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          {navBody('Mobile navigation')}
        </SheetContent>
      </Sheet>

      {/* Instant keyboard command bar (zero open/close animation for crisp repeat use). */}
      {cmdOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-3 pt-[6vh] sm:px-4 sm:pt-[14vh]"
          onClick={() => setCmdOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Quick command palette"
        >
          <div
            className="w-full max-w-lg overflow-hidden border border-edge-600 bg-popover shadow-[0_24px_64px_rgb(0_0_0/75%)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-border px-3 py-2.5 sm:px-3.5">
              <Search className="size-4 shrink-0 text-edge-400" aria-hidden="true" />
              <input
                autoFocus
                value={cmdQuery}
                onChange={(e) => { setCmdQuery(e.target.value); setCmdIndex(0); }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setCmdIndex((i) => Math.min(cmdItems.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setCmdIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter' && cmdItems[cmdIndex]) {
                    e.preventDefault();
                    cmdItems[cmdIndex].action();
                    setCmdOpen(false);
                  }
                }}
                placeholder="Jump to page or launch guided setup…"
                className="w-full min-w-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-edge-500"
              />
              <kbd className="hidden border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[10px] text-edge-400 sm:inline">ESC</kbd>
              <button
                type="button"
                aria-label="Close command palette"
                onClick={() => setCmdOpen(false)}
                className="p-1 text-edge-400 hover:text-foreground sm:hidden"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="max-h-[min(340px,58dvh)] overflow-y-auto p-1.5">
              {cmdItems.length === 0 ? (
                <div className="px-3 py-8 text-center text-[12px] text-edge-400">No matching commands.</div>
              ) : (
                cmdItems.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setCmdIndex(idx)}
                    onClick={() => { item.action(); setCmdOpen(false); }}
                    className={`flex w-full items-center justify-between gap-3 border px-3 py-2 text-left transition-colors ${
                      idx === cmdIndex ? 'border-edge-600 bg-edge-800 text-foreground' : 'border-transparent text-edge-300 hover:bg-edge-900'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[12.5px] font-medium">
                        {item.id === 'action:wizard' && <Compass className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
                        <span className="truncate">{item.label}</span>
                      </div>
                      <div className="truncate text-[11px] text-edge-400">{item.hint}</div>
                    </div>
                    <span className="shrink-0 border border-border bg-edge-950 px-1.5 py-0.5 font-mono text-[10px] text-edge-400">{item.group}</span>
                  </button>
                ))
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border bg-edge-950 px-3 py-2 font-mono text-[10px] text-edge-500 sm:px-3.5">
              <div className="hidden items-center gap-3 sm:flex">
                <span><kbd className="border border-border px-1 py-0.5 text-edge-300">↑↓</kbd> navigate</span>
                <span><kbd className="border border-border px-1 py-0.5 text-edge-300">↵</kbd> select</span>
              </div>
              <span className="sm:ml-auto">{cmdItems.length} {cmdItems.length === 1 ? 'item' : 'items'}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
