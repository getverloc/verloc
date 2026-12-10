import type { AdminModel, ImagePricing, ModelHint } from '../../api';

export type ProviderAPIFormat = 'openai' | 'systemone' | 'fish' | 'elevenlabs';

export const API_FORMAT_LABELS: Record<ProviderAPIFormat, string> = {
  openai: 'OpenAI-compatible',
  systemone: 'System One (typed questions)',
  fish: 'Fish Audio (native voice)',
  elevenlabs: 'ElevenLabs (native voice)',
};

export const API_FORMAT_BADGE_LABELS: Record<ProviderAPIFormat, string> = {
  openai: 'OpenAI',
  systemone: 'System One',
  fish: 'Fish Audio',
  elevenlabs: 'ElevenLabs',
};

export function parseAPIFormat(value: string | null | undefined): ProviderAPIFormat {
  if (value === 'systemone' || value === 'fish' || value === 'elevenlabs') return value;
  return 'openai';
}

export function defaultAuthPlaceholders(apiFormat: ProviderAPIFormat): { header: string; format: string; baseUrl: string } {
  if (apiFormat === 'elevenlabs') {
    return { header: 'xi-api-key (default)', format: '%s (default)', baseUrl: 'https://api.elevenlabs.io' };
  }
  if (apiFormat === 'fish') {
    return { header: 'Authorization (default)', format: 'Bearer %s (default)', baseUrl: 'https://api.fish.audio' };
  }
  return { header: 'Authorization (default)', format: 'Bearer %s (default)', baseUrl: 'https://api.example.com/v1' };
}

export const SUPPORTED_MODEL_KINDS = ['chat', 'images', 'embeddings', 'systemone', 'speech', 'transcription'] as const;

export function isSupportedModelKind(kind?: string): boolean {
  return !!kind && (SUPPORTED_MODEL_KINDS as readonly string[]).includes(kind);
}

export function formatModelKindLabel(kind?: string, style: 'short' | 'detail' = 'short'): string {
  switch (kind) {
    case 'images':
      return style === 'detail' ? 'image generation' : 'image';
    case 'embeddings':
      return style === 'detail' ? 'embeddings' : 'embedding';
    case 'chat':
      return 'chat';
    case 'systemone':
      return 'System One';
    case 'speech':
      return style === 'detail' ? 'speech (TTS)' : 'speech';
    case 'transcription':
      return style === 'detail' ? 'transcription (STT)' : 'transcription';
    default:
      if (kind) return `unsupported / ${kind}`;
      return style === 'detail' ? 'kind not detected' : 'kind unknown';
  }
}

export type ProviderPreset = {
  id: string;
  label: string;
  name: string;
  base_url: string;
  api_format: ProviderAPIFormat;
  no_auth?: boolean;
  synthesize_cli_headers?: boolean;
  strip_reasoning_content?: boolean;
  allow_private_upstreams?: boolean;
  max_tokens?: string;
  note?: string;
};

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: 'google', label: 'Google Gemini', name: 'google', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', api_format: 'openai', strip_reasoning_content: true },
  { id: 'openai', label: 'OpenAI', name: 'openai', base_url: 'https://api.openai.com/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'deepseek', label: 'DeepSeek', name: 'deepseek', base_url: 'https://api.deepseek.com/v1', api_format: 'openai', strip_reasoning_content: false },
  { id: 'xai', label: 'xAI (Grok)', name: 'xai', base_url: 'https://api.x.ai/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'nvidia', label: 'NVIDIA NIM', name: 'nvidia', base_url: 'https://integrate.api.nvidia.com/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'openrouter', label: 'OpenRouter', name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'vercel', label: 'Vercel AI Gateway', name: 'vercel', base_url: 'https://ai-gateway.vercel.sh/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'groq', label: 'Groq', name: 'groq', base_url: 'https://api.groq.com/openai/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'cerebras', label: 'Cerebras', name: 'cerebras', base_url: 'https://api.cerebras.ai/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'mistral', label: 'Mistral', name: 'mistral', base_url: 'https://api.mistral.ai/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'cloudflare', label: 'Cloudflare Workers AI', name: 'cf', base_url: 'https://api.cloudflare.com/client/v4/accounts/%ACCOUNT%/ai/v1', api_format: 'openai', strip_reasoning_content: true, note: 'Paste credentials as account_id:api_key' },
  { id: 'siliconflow', label: 'SiliconFlow', name: 'siliconflow', base_url: 'https://api.siliconflow.com/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'novita', label: 'Novita AI', name: 'novita', base_url: 'https://api.novita.ai/v3/openai', api_format: 'openai', strip_reasoning_content: true },
  { id: 'gmi', label: 'GMI Cloud', name: 'gmi', base_url: 'https://api.gmi-serving.com/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'together', label: 'Together AI', name: 'together', base_url: 'https://api.together.xyz/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'fireworks', label: 'Fireworks AI', name: 'fireworks', base_url: 'https://api.fireworks.ai/inference/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'hyperbolic', label: 'Hyperbolic', name: 'hyper', base_url: 'https://api.hyperbolic.xyz/v1', api_format: 'openai', strip_reasoning_content: false },
  { id: 'wandb', label: 'W&B Inference', name: 'wandb', base_url: 'https://api.inference.wandb.ai/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'zenmux', label: 'ZenMux', name: 'zenmux', base_url: 'https://zenmux.ai/api/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'opencode', label: 'OpenCode Zen (keyless)', name: 'opencode', base_url: 'https://opencode.ai/zen/v1', api_format: 'openai', no_auth: true, synthesize_cli_headers: true, strip_reasoning_content: false },
  { id: 'typesafe', label: 'TypeSafe (System One)', name: 'typesafe', base_url: 'https://api.typesafe.ai/v1', api_format: 'systemone', strip_reasoning_content: true },
  { id: 'fish', label: 'Fish Audio', name: 'fish', base_url: 'https://api.fish.audio', api_format: 'fish', strip_reasoning_content: true },
  { id: 'elevenlabs', label: 'ElevenLabs', name: 'elevenlabs', base_url: 'https://api.elevenlabs.io', api_format: 'elevenlabs', strip_reasoning_content: true },
  { id: 'ollama-cloud', label: 'Ollama Cloud', name: 'ollama', base_url: 'https://ollama.com/v1', api_format: 'openai', strip_reasoning_content: true },
  { id: 'ollama-local', label: 'Ollama (Local / LAN)', name: 'ollama', base_url: 'http://127.0.0.1:11434/v1', api_format: 'openai', no_auth: true, allow_private_upstreams: true, strip_reasoning_content: true },
] as const;

export type WizMeta = {
  dn: string; description: string; owned_by: string; tags: string[];
  pi: string; po: string; pc: string; piImage: string; piChars: string; piSecond: string; ctx: string; mx: string; src: string;
  kind: string; ops: string[]; imagePrices?: ImagePricing;
  modalities?: AdminModel['modalities']; attachment?: boolean; reasoning?: boolean; temperature?: boolean;
};

export const emptyMeta = (upstream: string): WizMeta => ({
  dn: upstream, description: '', owned_by: '', tags: [],
  pi: '', po: '', pc: '', piImage: '', piChars: '', piSecond: '', ctx: '', mx: '', src: '', kind: '', ops: [],
});

function existingPrefixes(providers: { name: string }[], models: { id: string }[]): Set<string> {
  const s = new Set<string>();
  for (const p of providers) if (p.name) s.add(p.name);
  for (const m of models) {
    const i = m.id.indexOf('/');
    if (i > 0) s.add(m.id.slice(0, i));
  }
  return s;
}

export function uniquePrefix(providerName: string, providers: { name: string }[], models: { id: string }[]): string {
  const cleanName = (providerName || '').trim().toLowerCase();
  // If this provider already has configured models with a consistent prefix,
  // reuse that provider's own prefix so adding more models to an existing
  // provider keeps a uniform namespace (e.g. "nv/..." for "nvidia").
  if (cleanName) {
    const ownModels = (models as { id: string; backend?: string }[]).filter((m) => m.backend === cleanName);
    const counts = new Map<string, number>();
    for (const m of ownModels) {
      const i = m.id.indexOf('/');
      if (i > 0) {
        const p = m.id.slice(0, i);
        counts.set(p, (counts.get(p) || 0) + 1);
      }
    }
    let bestPrefix = '';
    let bestCount = 0;
    for (const [p, c] of counts) {
      if (c > bestCount) {
        bestPrefix = p;
        bestCount = c;
      }
    }
    if (bestPrefix) return bestPrefix;
  }
  const letters = cleanName.replace(/[^a-z0-9]/g, '') || 'xx';
  const taken = existingPrefixes(providers, models);
  const cands = [letters.slice(0, 2) || 'xx', letters.slice(0, 3), letters.slice(0, 4)];
  for (const c of cands) if (c && !taken.has(c)) return c;
  const base = letters.slice(0, 2) || 'xx';
  let suffix = 1;
  while (taken.has(`${base}${suffix}`)) suffix++;
  return `${base}${suffix}`;
}

export function suggestVerlocId(providerName: string, upstream: string, providers: { name: string }[] = [], models: { id: string }[] = []): string {
  const up = (upstream || '').replace(/^\/+/, '');
  return `${uniquePrefix(providerName, providers, models)}/${up}`;
}

export function findCatalogMatch(upstream: string, models: AdminModel[], backend: string): AdminModel | null {
  const normalized = upstream.trim().toLowerCase();
  const matches = models.filter((model) =>
    model.backend === backend && model.upstream.trim().toLowerCase() === normalized);
  if (matches.length === 0) return null;
  const first = matches[0];
  // Aliases with conflicting prices, kinds, or operation scopes cannot
  // establish reliable metadata.
  return matches.every((model) =>
    model.pricing_known === first.pricing_known &&
    model.pricing_input === first.pricing_input && model.pricing_output === first.pricing_output &&
    model.pricing_cache === first.pricing_cache &&
    (model.pricing_image ?? null) === (first.pricing_image ?? null) &&
    (model.pricing_per_million_chars ?? null) === (first.pricing_per_million_chars ?? null) &&
    (model.pricing_per_audio_second ?? null) === (first.pricing_per_audio_second ?? null) &&
    model.kind === first.kind &&
    JSON.stringify(model.image_prices) === JSON.stringify(first.image_prices) &&
    JSON.stringify(model.operations || []) === JSON.stringify(first.operations || []) &&
    model.context_window === first.context_window && model.max_tokens === first.max_tokens) ? first : null;
}

export function metaFromMatch(upstream: string, match: AdminModel | null): WizMeta {
  if (!match) return emptyMeta(upstream);
  return {
    dn: match.name || upstream,
    description: match.description || '',
    owned_by: match.owned_by || '',
    tags: match.tags || [],
    pi: hasPriceField(match, 'input') ? String(match.pricing_input) : '',
    po: hasPriceField(match, 'output') ? String(match.pricing_output) : '',
    pc: hasPriceField(match, 'cache_read') ? String(match.pricing_cache) : '',
    piImage: match.pricing_image != null ? String(match.pricing_image) : '',
    piChars: match.pricing_per_million_chars != null ? String(match.pricing_per_million_chars) : '',
    piSecond: match.pricing_per_audio_second != null ? String(match.pricing_per_audio_second) : '',
    imagePrices: match.image_prices,
    kind: match.kind || (match.operations?.length === 1 ? match.operations[0] : ''),
    ops: match.operations || [],
    modalities: match.modalities, attachment: match.attachment, reasoning: match.reasoning, temperature: match.temperature,
    ctx: match.context_window > 0 ? String(match.context_window) : '',
    mx: match.max_tokens > 0 ? String(match.max_tokens) : '',
    src: 'catalog',
  };
}

export function metaFromHint(upstream: string, hint: ModelHint): WizMeta {
  return {
    dn: hint.name || upstream,
    description: hint.description || '',
    owned_by: hint.owned_by || '',
    tags: hint.tags || [],
    pi: hint.pricing_input !== undefined ? String(hint.pricing_input) : '',
    po: hint.pricing_output !== undefined ? String(hint.pricing_output) : '',
    pc: hint.pricing_cache !== undefined ? String(hint.pricing_cache) : '',
    piImage: hint.pricing_image !== undefined ? String(hint.pricing_image) : '',
    piChars: '',
    piSecond: '',
    imagePrices: hint.image_prices,
    kind: hint.type || (hint.operations?.length === 1 ? hint.operations[0] : ''),
    ops: hint.operations || [],
    modalities: hint.modalities, attachment: hint.attachment, reasoning: hint.reasoning, temperature: hint.temperature,
    ctx: (hint.context_window || 0) > 0 ? String(hint.context_window) : '',
    mx: (hint.max_tokens || 0) > 0 ? String(hint.max_tokens) : '',
    src: hint.source || 'catalog',
  };
}

export function fillMetaGaps(upstream: string, current: WizMeta, hint: WizMeta): WizMeta {
  return {
    dn: current.dn !== upstream ? current.dn : hint.dn,
    description: current.description || hint.description,
    owned_by: current.owned_by || hint.owned_by,
    tags: current.tags.length ? current.tags : hint.tags,
    pi: current.pi || hint.pi, po: current.po || hint.po, pc: current.pc || hint.pc,
    piImage: current.piImage || hint.piImage,
    piChars: current.piChars || hint.piChars,
    piSecond: current.piSecond || hint.piSecond,
    imagePrices: current.imagePrices || hint.imagePrices,
    kind: current.kind || hint.kind,
    ops: current.ops.length ? current.ops : hint.ops,
    modalities: { ...hint.modalities, ...current.modalities },
    attachment: current.attachment ?? hint.attachment,
    reasoning: current.reasoning ?? hint.reasoning,
    temperature: current.temperature ?? hint.temperature,
    ctx: current.ctx || hint.ctx, mx: current.mx || hint.mx,
    src: current.src === hint.src ? current.src : [current.src, hint.src].filter(Boolean).join(' + '),
  };
}

export function hasPriceField(model: AdminModel, field: string): boolean {
  return model.pricing_fields ? model.pricing_fields.includes(field) : model.pricing_known;
}

// Lookup fills gaps in the current draft, including edits made while it was loading.
export function fillModelDraftGaps<T extends {
  name?: string; description?: string; owned_by?: string; tags_text: string;
  context_window?: string; max_tokens?: string; pricing_input?: string; pricing_output?: string;
  pricing_cache?: string; pricing_image?: string; pricing_per_million_chars?: string; pricing_per_audio_second?: string;
  image_prices?: ImagePricing; operations?: string[];
  modalities?: AdminModel['modalities']; attachment?: boolean; reasoning?: boolean; temperature?: boolean;
}>(current: T, meta: WizMeta): T {
  return {
    ...current, name: current.name || meta.dn, description: current.description || meta.description,
    owned_by: current.owned_by || meta.owned_by, tags_text: current.tags_text || meta.tags.join(', '),
    context_window: current.context_window || meta.ctx, max_tokens: current.max_tokens || meta.mx,
    pricing_input: current.pricing_input || meta.pi, pricing_output: current.pricing_output || meta.po,
    pricing_cache: current.pricing_cache || meta.pc, pricing_image: current.pricing_image || meta.piImage,
    pricing_per_million_chars: current.pricing_per_million_chars || meta.piChars,
    pricing_per_audio_second: current.pricing_per_audio_second || meta.piSecond,
    image_prices: current.image_prices ?? meta.imagePrices,
    operations: current.operations ?? (meta.ops.length ? meta.ops : undefined),
    modalities: { ...meta.modalities, ...current.modalities },
    attachment: current.attachment ?? meta.attachment, reasoning: current.reasoning ?? meta.reasoning,
    temperature: current.temperature ?? meta.temperature,
  };
}

export function firstProbeKey(keysText: string): { api_key: string; account_id?: string } {
  const line = (keysText || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  if (!line) return { api_key: '' };
  return parseKeyLine(line);
}

export function parseKeyLine(line: string): { api_key: string; account_id?: string } {
  const i = line.indexOf(':');
  if (i > 0 && !line.startsWith('sk-') && !line.startsWith('Bearer')) {
    const left = line.slice(0, i);
    const right = line.slice(i + 1);
    if (left.length <= 64 && !left.includes(' ')) {
      return { account_id: left, api_key: right };
    }
  }
  return { api_key: line };
}

// Scroll the main pane only, and only when the form is actually off screen.
export function revealForm(el: HTMLElement | null) {
  if (!el) return;
  const scroller = el.closest('main');
  const top = scroller ? scroller.getBoundingClientRect().top : 0;
  const bottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
  const r = el.getBoundingClientRect();
  if (r.top >= top && r.top <= bottom - 48) return;
  el.scrollIntoView({ behavior: 'auto', block: 'start' });
}

export type PendingConfirm = { title: string; body: string; confirmLabel: string; run: () => void };

export type MutationRunner = (fn: () => Promise<void>, success: string) => Promise<void>;
export type EditorActions = {
  run: MutationRunner;
  setErr: (message: string | null) => void;
  setConfirm: (confirmation: PendingConfirm) => void;
};
