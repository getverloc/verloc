import type { AdminModel, AdminProvider } from '../api';

export interface LogoCandidate {
  kind: 'provider' | 'lab';
  slug: string;
}

export interface ModelCatalogInfo {
  backend: string;
  baseUrl?: string;
  upstream?: string;
  ownedBy?: string;
}

export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const PROVIDER_ALIASES: Record<string, string> = {
  oai: 'openai',
  openai: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  or: 'openrouter',
  openrouter: 'openrouter',
  cf: 'cloudflare-workers-ai',
  cloudflare: 'cloudflare-workers-ai',
  'cloudflare-workers-ai': 'cloudflare-workers-ai',
  nv: 'nvidia',
  nvidia: 'nvidia',
  nim: 'nvidia',
  groq: 'groq',
  cerebras: 'cerebras',
  together: 'togetherai',
  togetherai: 'togetherai',
  fireworks: 'fireworks-ai',
  'fireworks-ai': 'fireworks-ai',
  deepinfra: 'deepinfra',
  deepseek: 'deepseek',
  mistral: 'mistral',
  mistralai: 'mistral',
  google: 'google',
  gemini: 'google',
  vertex: 'google-vertex',
  'google-vertex': 'google-vertex',
  xai: 'xai',
  'x-ai': 'xai',
  grok: 'xai',
  perplexity: 'perplexity',
  pplx: 'perplexity',
  cohere: 'cohere',
  moonshot: 'moonshotai',
  moonshotai: 'moonshotai',
  kimi: 'moonshotai',
  zhipu: 'zhipuai',
  zhipuai: 'zhipuai',
  zai: 'zai',
  'z-ai': 'zai',
  'zai-org': 'zai',
  glm: 'zai',
  hyper: 'hyperbolic',
  hyperbolic: 'hyperbolic',
  vercel: 'vercel',
  ollama: 'ollama',
  'ollama-local': 'ollama',
  'ollama-cloud': 'ollama',
  bedrock: 'amazon-bedrock',
  'amazon-bedrock': 'amazon-bedrock',
  azure: 'azure',
  github: 'github-models',
  'github-models': 'github-models',
  hf: 'huggingface',
  huggingface: 'huggingface',
  alibaba: 'alibaba',
  dashscope: 'alibaba',
  qwen: 'alibaba',
  minimax: 'minimax',
  baseten: 'baseten',
  nebius: 'nebius',
  novita: 'novita-ai',
  'novita-ai': 'novita-ai',
  sambanova: 'sambanova',
  scaleway: 'scaleway',
  siliconflow: 'siliconflow',
  venice: 'venice',
  chutes: 'chutes',
  synthetic: 'synthetic',
  subq: 'subq',
  su: 'subq',
  subnp: 'subnp',
  el: 'elevenlabs',
  eleven: 'elevenlabs',
  elevenlabs: 'elevenlabs',
  fi: 'fish',
  fish: 'fish',
  fishaudio: 'fish',
  'fish-audio': 'fish',
  lmstudio: 'lmstudio',
  vllm: 'vllm',
};

const HOST_TO_PROVIDER: readonly [RegExp, string][] = [
  [/api\.openai\.com/i, 'openai'],
  [/api\.anthropic\.com/i, 'anthropic'],
  [/openrouter\.ai/i, 'openrouter'],
  [/api\.groq\.com/i, 'groq'],
  [/api\.deepseek\.com/i, 'deepseek'],
  [/api\.mistral\.ai/i, 'mistral'],
  [/api\.x\.ai/i, 'xai'],
  [/googleapis\.com/i, 'google'],
  [/api\.nvidia\.com/i, 'nvidia'],
  [/api\.together\.xyz/i, 'togetherai'],
  [/api\.fireworks\.ai/i, 'fireworks-ai'],
  [/api\.cerebras\.ai/i, 'cerebras'],
  [/api\.cloudflare\.com/i, 'cloudflare-workers-ai'],
  [/api\.perplexity\.ai/i, 'perplexity'],
  [/api\.moonshot\.(ai|cn)/i, 'moonshotai'],
  [/api\.z\.ai/i, 'zai'],
  [/bigmodel\.cn/i, 'zhipuai'],
  [/api\.subq\.ai|subq\.ai/i, 'subq'],
  [/elevenlabs\.io/i, 'elevenlabs'],
  [/fish\.audio/i, 'fish'],
  [/api\.hyperbolic\.xyz/i, 'hyperbolic'],
  [/ollama\.com/i, 'ollama'],
  [/ai-gateway\.vercel\.sh/i, 'vercel'],
  [/api\.deepinfra\.com/i, 'deepinfra'],
  [/api\.cohere\.(com|ai)/i, 'cohere'],
  [/dashscope\.aliyuncs\.com/i, 'alibaba'],
  [/api\.minimax\.(io|chat)/i, 'minimax'],
  [/huggingface\.co/i, 'huggingface'],
  [/api\.sambanova\.ai/i, 'sambanova'],
  [/api\.nebius\.ai/i, 'nebius'],
  [/api\.novita\.ai/i, 'novita-ai'],
  [/api\.venice\.ai/i, 'venice'],
  [/chutes\.ai/i, 'chutes'],
  [/siliconflow/i, 'siliconflow'],
  [/inference\.baseten\.co/i, 'baseten'],
  [/scaleway\.com/i, 'scaleway'],
  [/azure\.com/i, 'azure'],
  [/amazonaws\.com/i, 'amazon-bedrock'],
  [/models\.inference\.ai\.azure\.com|models\.github\.ai/i, 'github-models'],
];

const LAB_ALIASES: Record<string, string> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  deepmind: 'google',
  meta: 'meta',
  'meta-llama': 'meta',
  facebook: 'meta',
  deepseek: 'deepseek',
  'deepseek-ai': 'deepseek',
  qwen: 'qwen',
  alibaba: 'qwen',
  mistral: 'mistral',
  mistralai: 'mistral',
  xai: 'xai',
  'x-ai': 'xai',
  nvidia: 'nvidia',
  cohere: 'cohere',
  moonshot: 'moonshotai',
  moonshotai: 'moonshotai',
  zhipu: 'zhipuai',
  zhipuai: 'zhipuai',
  zai: 'zai',
  'z-ai': 'zai',
  'zai-org': 'zai',
  minimax: 'minimax',
  microsoft: 'microsoft',
  amazon: 'amazon',
  ibm: 'ibm',
  perplexity: 'perplexity',
  'black-forest-labs': 'black-forest-labs',
  bfl: 'black-forest-labs',
  bytedance: 'bytedance',
  stepfun: 'stepfun',
  '01-ai': '01-ai',
  baichuan: 'baichuan',
  baidu: 'baidu',
  tencent: 'tencent',
  allenai: 'allenai',
  nousresearch: 'nous',
  nous: 'nous',
  cloudflare: 'cloudflare',
  baai: 'baai',
  subq: 'subq',
  elevenlabs: 'elevenlabs',
  fish: 'fish',
};

const MODEL_NAME_TO_VENDOR: readonly [RegExp, string][] = [
  [/\bclaude\b/i, 'anthropic'],
  [/(^|[/._-])(gpt|chatgpt|o1|o3|o4|dall-e|whisper|tts-1|text-embedding)/i, 'openai'],
  [/(^|[/._-])(gemini|gemma|imagen|veo)\b/i, 'google'],
  [/deepseek/i, 'deepseek'],
  [/(^|[/._-])llama/i, 'meta'],
  [/(^|[/._-])(qwen|qwq|wan\d)/i, 'qwen'],
  [/(^|[/._-])(mistral|mixtral|codestral|pixtral|ministral|devstral|magistral)/i, 'mistral'],
  [/(^|[/._-])grok/i, 'xai'],
  [/(^|[/._-])glm/i, 'zai'],
  [/(^|[/._-])(kimi|moonshot)/i, 'moonshotai'],
  [/(^|[/._-])(command-r|rerank-)/i, 'cohere'],
  [/(^|[/._-])nemotron/i, 'nvidia'],
  [/minimax/i, 'minimax'],
  [/(^|[/._-])flux/i, 'black-forest-labs'],
  [/(^|[/._-])phi-[1-9]/i, 'microsoft'],
  [/(^|[/._-])(nova-|titan-)/i, 'amazon'],
  [/(^|[/._-])sonar/i, 'perplexity'],
  [/(^|[/._-])granite/i, 'ibm'],
  [/(^|[/._-])bge-/i, 'baai'],
  [/(^|[/._-])subq/i, 'subq'],
  [/(^|[/._-])(eleven[_-]|scribe[_-])/i, 'elevenlabs'],
];

// Shared, lightweight client cache of configured providers + models so telemetry
// tabs (Overview, Analytics, Cost, Latency, Requests, Keys) resolve each model's
// configured upstream provider and base URL without extra per-tab plumbing.
const CATALOG_TTL_MS = 60_000;
let catalogVersion = 0;
let lastLoadedAt = 0;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

const providerBaseUrls = new Map<string, string>();
const modelCatalog = new Map<string, ModelCatalogInfo>();
const prefixCatalog = new Map<string, { backend: string; baseUrl?: string }>();

function notifyCatalogListeners() {
  catalogVersion += 1;
  for (const fn of listeners) fn();
}

export function subscribeLogoCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLogoCatalogVersion(): number {
  return catalogVersion;
}

export function primeLogoCatalog(providers: readonly AdminProvider[], models: readonly AdminModel[]): void {
  providerBaseUrls.clear();
  modelCatalog.clear();
  prefixCatalog.clear();

  for (const p of providers) {
    const key = (p.name || '').trim().toLowerCase();
    if (key && p.base_url) {
      providerBaseUrls.set(key, p.base_url);
    }
  }

  const prefixCounts = new Map<string, Map<string, number>>();
  for (const m of models) {
    const idKey = (m.id || '').trim().toLowerCase();
    const backend = (m.backend || '').trim();
    if (!idKey || !backend) continue;
    const baseUrl = providerBaseUrls.get(backend.toLowerCase());
    modelCatalog.set(idKey, {
      backend,
      baseUrl,
      upstream: m.upstream,
      ownedBy: m.owned_by,
    });
    const slash = idKey.indexOf('/');
    if (slash > 0) {
      const prefix = idKey.slice(0, slash);
      let counts = prefixCounts.get(prefix);
      if (!counts) {
        counts = new Map<string, number>();
        prefixCounts.set(prefix, counts);
      }
      counts.set(backend, (counts.get(backend) ?? 0) + 1);
    }
  }

  for (const [prefix, counts] of prefixCounts) {
    let bestBackend = '';
    let bestCount = -1;
    for (const [backend, count] of counts) {
      if (count > bestCount) {
        bestBackend = backend;
        bestCount = count;
      }
    }
    if (bestBackend) {
      prefixCatalog.set(prefix, {
        backend: bestBackend,
        baseUrl: providerBaseUrls.get(bestBackend.toLowerCase()),
      });
    }
  }

  lastLoadedAt = Date.now();
  notifyCatalogListeners();
}

export function resetLogoCatalogForTest(): void {
  providerBaseUrls.clear();
  modelCatalog.clear();
  prefixCatalog.clear();
  lastLoadedAt = 0;
  inFlight = null;
  notifyCatalogListeners();
}

export function ensureLogoCatalogLoaded(): void {
  if (typeof window === 'undefined') return;
  if (inFlight) return;
  if (lastLoadedAt > 0 && Date.now() - lastLoadedAt < CATALOG_TTL_MS) return;

  inFlight = import('../api')
    .then(({ listAdminProviders, listAdminModels }) => Promise.all([listAdminProviders(), listAdminModels()]))
    .then(([p, m]) => {
      primeLogoCatalog(p.providers || [], m.models || []);
    })
    .catch(() => {
      // Mark attempted briefly so we don't spam unauthenticated/errored requests on every render.
      lastLoadedAt = Date.now();
    })
    .finally(() => {
      inFlight = null;
    });
}

export function lookupProviderBaseUrl(name?: string): string | undefined {
  const key = (name || '').trim().toLowerCase();
  return key ? providerBaseUrls.get(key) : undefined;
}

export function lookupModelCatalogEntry(id?: string): ModelCatalogInfo | undefined {
  const key = (id || '').trim().toLowerCase();
  if (!key) return undefined;
  const exact = modelCatalog.get(key);
  if (exact) return exact;
  const slash = key.indexOf('/');
  if (slash > 0) {
    const byPrefix = prefixCatalog.get(key.slice(0, slash));
    if (byPrefix) {
      return { backend: byPrefix.backend, baseUrl: byPrefix.baseUrl };
    }
  }
  return undefined;
}

function pushCandidate(out: LogoCandidate[], seen: Set<string>, kind: 'provider' | 'lab', rawSlug?: string | null) {
  const slug = (rawSlug || '').trim().toLowerCase();
  if (!slug || !VALID_SLUG_RE.test(slug)) return;
  const key = `${kind}:${slug}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ kind, slug });
}

export function resolveProviderLogoCandidates(name?: string, baseUrl?: string): LogoCandidate[] {
  const out: LogoCandidate[] = [];
  const seen = new Set<string>();
  const normName = (name || '').trim().toLowerCase();
  const effectiveUrl = (baseUrl || lookupProviderBaseUrl(name) || '').trim();

  if (normName && PROVIDER_ALIASES[normName]) {
    pushCandidate(out, seen, 'provider', PROVIDER_ALIASES[normName]);
  }
  if (effectiveUrl) {
    for (const [pattern, slug] of HOST_TO_PROVIDER) {
      if (pattern.test(effectiveUrl)) {
        pushCandidate(out, seen, 'provider', slug);
        break;
      }
    }
  }
  if (normName) {
    const firstSeg = normName.split(/[-_]/)[0];
    if (firstSeg && PROVIDER_ALIASES[firstSeg]) {
      pushCandidate(out, seen, 'provider', PROVIDER_ALIASES[firstSeg]);
    }
    pushCandidate(out, seen, 'provider', normName);
  }
  return out;
}

/**
 * Resolves logo candidates for a model with **provider-first** priority:
 * 1. Explicit or catalog-resolved upstream provider logo (`kind: 'provider'`).
 * 2. Model ID prefix alias mapped to a provider (`su/` -> `subq`, `el/` -> `elevenlabs`, etc.).
 * 3. Vendor/lab fallback (`provider` then `lab`) if the provider has no logo on models.dev.
 */
export function resolveModelLogoCandidates(opts: {
  id?: string;
  upstream?: string;
  ownedBy?: string;
  backend?: string;
  baseUrl?: string;
}): { candidates: LogoCandidate[]; fallbackLabel: string } {
  const out: LogoCandidate[] = [];
  const seen = new Set<string>();

  const catalogEntry = lookupModelCatalogEntry(opts.id);
  const effectiveBackend = (opts.backend || catalogEntry?.backend || '').trim();
  const effectiveBaseUrl = (
    opts.baseUrl ||
    catalogEntry?.baseUrl ||
    lookupProviderBaseUrl(effectiveBackend) ||
    ''
  ).trim();
  const effectiveUpstream = (opts.upstream || catalogEntry?.upstream || '').trim();
  const effectiveOwnedBy = (opts.ownedBy || catalogEntry?.ownedBy || '').trim();

  // 1. Provider logo first (from explicit backend or configured model->provider mapping).
  if (effectiveBackend || effectiveBaseUrl) {
    for (const c of resolveProviderLogoCandidates(effectiveBackend, effectiveBaseUrl)) {
      pushCandidate(out, seen, c.kind, c.slug);
    }
  }

  // 2. Prefix segment on model ID (e.g. "su/subq-savant-1.4", "el/eleven_v4", "zai-org/GLM-5.3-Flash").
  const normId = (opts.id || '').trim().toLowerCase();
  if (normId) {
    const parts = normId.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const prefix = parts[0] === '@cf' ? 'cloudflare-workers-ai' : parts[0];
      if (PROVIDER_ALIASES[prefix]) {
        pushCandidate(out, seen, 'provider', PROVIDER_ALIASES[prefix]);
      }
    }
  }

  // 3. Fallback to vendor/lab logo when provider itself has no logo on models.dev.
  const pushVendor = (slug: string) => {
    pushCandidate(out, seen, 'provider', slug);
    pushCandidate(out, seen, 'lab', slug);
  };

  const normOwned = effectiveOwnedBy.toLowerCase();
  if (normOwned && LAB_ALIASES[normOwned]) {
    pushVendor(LAB_ALIASES[normOwned]);
  }

  for (const raw of [effectiveUpstream, opts.id]) {
    const s = (raw || '').trim().toLowerCase();
    if (!s) continue;
    const parts = s.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const seg = parts[0] === '@cf' && parts.length >= 3 ? parts[1] : parts[0];
      if (LAB_ALIASES[seg]) {
        pushVendor(LAB_ALIASES[seg]);
      }
    }
  }

  for (const raw of [effectiveUpstream, opts.id]) {
    const s = (raw || '').trim();
    if (!s) continue;
    for (const [pattern, slug] of MODEL_NAME_TO_VENDOR) {
      if (pattern.test(s)) {
        pushVendor(slug);
        break;
      }
    }
  }

  // Prefer provider name for fallback monogram when no logo exists on models.dev.
  const fallbackLabel = effectiveBackend || effectiveUpstream || opts.id || '';
  return { candidates: out, fallbackLabel };
}
