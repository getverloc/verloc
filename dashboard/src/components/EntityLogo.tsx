import { useEffect, useState, useSyncExternalStore } from 'react';
import { entityLogoUrl } from '../api';
import {
  ensureLogoCatalogLoaded,
  getLogoCatalogVersion,
  resolveModelLogoCandidates,
  resolveProviderLogoCandidates,
  subscribeLogoCatalog,
  VALID_SLUG_RE,
  type LogoCandidate,
} from './logoCatalog';

// Remember logo URLs that returned 404/error during this session so list re-renders
// never trigger repeated failed network fetches.
const failedLogoCache = new Set<string>();

function monogramFor(label: string): string {
  const cleaned = label.trim().replace(/^@/, '');
  if (!cleaned) return '??';
  const lastSegment = cleaned.includes('/') ? cleaned.split('/').pop() || cleaned : cleaned;
  const parts = lastSegment.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return lastSegment.slice(0, 2).toUpperCase();
}

const SIZE_CLASSES = {
  xs: { box: 'size-5', img: 'size-3', text: 'text-[9px]' },
  sm: { box: 'size-6', img: 'size-3.5', text: 'text-[9.5px]' },
  md: { box: 'size-8', img: 'size-4.5', text: 'text-[11px]' },
} as const;

export type EntityLogoSize = keyof typeof SIZE_CLASSES;

function useLogoCatalog(): number {
  const version = useSyncExternalStore(
    subscribeLogoCatalog,
    getLogoCatalogVersion,
    getLogoCatalogVersion,
  );
  useEffect(() => {
    ensureLogoCatalogLoaded();
  }, []);
  return version;
}

export function EntityLogo({
  kind = 'provider',
  slug,
  candidates,
  label,
  size = 'sm',
  className = '',
}: {
  kind?: 'provider' | 'lab';
  slug?: string | null;
  candidates?: readonly LogoCandidate[];
  label: string;
  size?: EntityLogoSize;
  className?: string;
}) {
  const [, setFailTick] = useState(0);
  const sz = SIZE_CLASSES[size];

  const list: readonly LogoCandidate[] = candidates
    ? candidates
    : slug
      ? [{ kind, slug: slug.trim().toLowerCase() }]
      : [];

  const activeCandidate = list.find((c) => {
    const clean = c.slug.trim().toLowerCase();
    return clean !== '' && VALID_SLUG_RE.test(clean) && !failedLogoCache.has(`${c.kind}:${clean}`);
  });

  const activeKey = activeCandidate
    ? `${activeCandidate.kind}:${activeCandidate.slug.trim().toLowerCase()}`
    : '';

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center border border-border bg-edge-900 select-none ${sz.box} ${className}`}
      title={label}
      aria-hidden="true"
    >
      {activeCandidate ? (
        <img
          key={activeKey}
          src={entityLogoUrl(activeCandidate.kind, activeCandidate.slug.trim().toLowerCase())}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => {
            failedLogoCache.add(activeKey);
            setFailTick((t) => t + 1);
          }}
          className={`${sz.img} object-contain brightness-0 invert opacity-85`}
        />
      ) : (
        <span className={`font-mono font-medium uppercase leading-none tracking-tight text-edge-300 ${sz.text}`}>
          {monogramFor(label)}
        </span>
      )}
    </span>
  );
}

export function ProviderLogo({
  name,
  baseUrl,
  slug,
  label,
  size = 'sm',
  className = '',
}: {
  name: string;
  baseUrl?: string;
  slug?: string | null;
  label?: string;
  size?: EntityLogoSize;
  className?: string;
}) {
  useLogoCatalog();
  const candidates =
    slug !== undefined
      ? slug
        ? [{ kind: 'provider' as const, slug }]
        : []
      : resolveProviderLogoCandidates(name, baseUrl);
  return <EntityLogo candidates={candidates} label={label || name} size={size} className={className} />;
}

export function ModelLogo({
  id,
  upstream,
  ownedBy,
  backend,
  baseUrl,
  size = 'xs',
  className = '',
}: {
  id: string;
  upstream?: string;
  ownedBy?: string;
  backend?: string;
  baseUrl?: string;
  size?: EntityLogoSize;
  className?: string;
}) {
  useLogoCatalog();
  const { candidates, fallbackLabel } = resolveModelLogoCandidates({
    id,
    upstream,
    ownedBy,
    backend,
    baseUrl,
  });
  return (
    <EntityLogo
      candidates={candidates}
      label={fallbackLabel || upstream || id}
      size={size}
      className={className}
    />
  );
}
