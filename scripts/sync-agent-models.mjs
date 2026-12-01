#!/usr/bin/env bun
// Sync the live verloc catalog into local coding-agent model registries.
// Usage: bun scripts/sync-agent-models.mjs [--dry-run] [--url=...] [--only=a,b]
// The script never prints credentials. It reads VERLOC_API_KEY when set,
// otherwise reuses the key already stored in an agent registry.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const DEFAULT_URL = process.env.VERLOC_URL || 'http://127.0.0.1:8080';
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.slice(7).split(',').filter(Boolean)) : null;
const urlArg = args.find((a) => a.startsWith('--url='));
const baseUrl = (urlArg ? urlArg.slice(6) : DEFAULT_URL).replace(/\/+$/, '');
const catalogUrl = `${baseUrl}/v1/models`;

const paths = {
  omp: path.join(HOME, '.omp/agent/models.yml'),
  pi: path.join(HOME, '.pi/agent/models.json'),
  opencode: path.join(HOME, '.config/opencode/opencode.jsonc'),
  goose: path.join(HOME, '.config/goose/custom_providers/custom_verloc.json'),
  zero: path.join(HOME, '.config/zero/config.json'),
  claurst: path.join(HOME, '.config/claurst/settings.json'),
  crush: path.join(HOME, '.local/share/crush/crush.json'),
  droid: path.join(HOME, '.factory/settings.json'),
  zed: path.join(HOME, '.config/zed/settings.json'),
  codex: path.join(HOME, '.codex/config.toml'),
};

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}
function readJson(file) {
  return JSON.parse(readText(file));
}
function readJsonc(file) {
  return Bun.JSONC.parse(readText(file));
}
function readYaml(file) {
  return Bun.YAML.parse(readText(file));
}
function writeAtomic(file, text) {
  const mode = fs.statSync(file).mode;
  const tmp = `${file}.agent-sync.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}
function backup(file) {
  const dest = `${file}.bak.agent-sync`;
  try {
    fs.copyFileSync(file, dest);
  } catch {
    // first run or unreadable source: nothing to back up
  }
}
function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}
function slug(id) {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function isClef(model) {
  return /(^|\/)clef(?:-flash)?$/i.test(model.id) || /(^|\/)clef(?:-flash)?$/i.test(model.upstream || '');
}
function keyFromExisting() {
  const candidates = [
    () => readJson(paths.pi)?.providers?.verloc?.apiKey,
    () => readJsonc(paths.opencode)?.provider?.verloc?.options?.apiKey,
    () => readJson(paths.claurst)?.providers?.['custom-openai']?.api_key,
    () => readJson(paths.droid)?.customModels?.find((m) => m.baseUrl === `${baseUrl}/v1`)?.apiKey,
    () => readJson(paths.crush)?.providers?.verloc?.api_key,
  ];
  for (const get of candidates) {
    try {
      const value = get();
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      // ignore missing or malformed configs
    }
  }
  return '';
}

async function loadCatalog(apiKey) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const response = await fetch(catalogUrl, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
  const body = await response.json();
  const rows = Array.isArray(body.data) ? body.data : [];
  const models = rows
    .filter((m) => m && typeof m.id === 'string')
    .filter((m) => m.type !== 'systemone')
    .filter((m) => !isClef(m))
    .map((m) => {
      const pricing = m.pricing_per_million || {};
      const modalities = m.modalities || {};
      const inputMods = Array.isArray(modalities.input) && modalities.input.length ? modalities.input : ['text'];
      const outputMods = Array.isArray(modalities.output) && modalities.output.length ? modalities.output : ['text'];
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      return {
        id: m.id,
        name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id,
        description: typeof m.description === 'string' ? m.description : '',
        contextWindow: num(m.context_window),
        maxTokens: num(m.max_tokens),
        reasoning: m.reasoning === true,
        attachment: m.attachment === true,
        temperature: m.temperature === true,
        inputMods,
        outputMods,
        tags: Array.isArray(m.tags) ? m.tags : [],
        pricing: {
          input: num(pricing.input),
          output: num(pricing.output),
          cacheRead: num(pricing.cache_read),
        },
        pricingKnown: m.pricing_known === true,
      };
    });
  if (models.length === 0) throw new Error('catalog returned no chat models');
  return models;
}

function diffCounts(previousIds, models) {
  const next = new Set(models.map((m) => m.id));
  const prev = new Set(previousIds);
  return {
    added: models.filter((m) => !prev.has(m.id)).length,
    updated: models.filter((m) => prev.has(m.id)).length,
    removed: [...prev].filter((id) => !next.has(id)).length,
  };
}

const adapters = {
  omp: {
    label: 'OMP',
    file: paths.omp,
    load: () => readYaml(paths.omp),
    previousIds: (doc) => (doc?.providers?.verloc?.models || []).map((m) => m.id),
    apply: (doc, models, apiKey) => {
      doc.providers ||= {};
      const existing = doc.providers.verloc || {};
      doc.providers.verloc = {
        ...existing,
        api: existing.api || 'openai-completions',
        baseUrl: existing.baseUrl || `${baseUrl}/v1`,
        ...(existing.apiKey ? {} : apiKey ? { apiKey } : {}),
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          input: (() => {
            const input = m.inputMods.filter((v) => v === 'text' || v === 'image');
            if (!input.includes('text')) input.unshift('text');
            return input;
          })(),
          cost: {
            input: m.pricing.input,
            output: m.pricing.output,
            cacheRead: m.pricing.cacheRead,
            cacheWrite: 0,
          },
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
        })),
      };
      return Bun.YAML.stringify(doc, null, 2);
    },
  },
  pi: {
    label: 'Pi',
    file: paths.pi,
    load: () => readJson(paths.pi),
    previousIds: (doc) => (doc?.providers?.verloc?.models || []).map((m) => m.id),
    apply: (doc, models, apiKey) => {
      doc.providers ||= {};
      const existing = doc.providers.verloc || {};
      doc.providers.verloc = {
        ...existing,
        api: existing.api || 'openai-completions',
        baseUrl: existing.baseUrl || `${baseUrl}/v1`,
        ...(existing.apiKey ? {} : apiKey ? { apiKey } : {}),
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          input: (() => {
            const input = m.inputMods.filter((v) => v === 'text' || v === 'image');
            if (!input.includes('text')) input.unshift('text');
            return input;
          })(),
          cost: {
            input: m.pricing.input,
            output: m.pricing.output,
            cacheRead: m.pricing.cacheRead,
            cacheWrite: 0,
          },
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
        })),
      };
      return json(doc);
    },
  },
  opencode: {
    label: 'OpenCode',
    file: paths.opencode,
    load: () => readJsonc(paths.opencode),
    previousIds: (doc) => {
      const models = doc?.providers?.verloc?.models || doc?.provider?.verloc?.models || {};
      return Object.values(models).map((m) => m.modelID || m.id).filter(Boolean);
    },
    apply: (doc, models, apiKey) => {
      doc.providers ||= {};
      const existing = doc.providers.verloc || doc.provider?.verloc || {};
      const oldModels = existing.models || {};
      const next = {};
      for (const m of models) {
        const key = slug(m.id);
        const old = oldModels[key];
        next[key] = {
          modelID: m.id,
          name: m.name,
          type: 'chat',
          capabilities: {
            tools: true,
            input: m.inputMods,
            output: m.outputMods,
            temperature: m.temperature,
            reasoning: m.reasoning ? { supported: true, toggle: true } : { supported: false },
          },
          cost: {
            input: m.pricing.input,
            output: m.pricing.output,
            cache: { read: m.pricing.cacheRead, write: 0 },
          },
          limit: { context: m.contextWindow, output: m.maxTokens },
          ...(Array.isArray(old?.variants) ? { variants: old.variants } : {}),
        };
      }
      doc.providers.verloc = {
        name: existing.name || 'verloc',
        package: existing.package || '@opencode/ai/providers/openai-compatible',
        settings: {
          ...(existing.settings || {}),
          baseURL: existing.settings?.baseURL || `${baseUrl}/v1`,
          ...(existing.settings?.apiKey ? {} : apiKey ? { apiKey } : {}),
        },
        models: next,
      };
      if (doc.provider?.verloc) {
        delete doc.provider.verloc;
        if (Object.keys(doc.provider).length === 0) delete doc.provider;
      }
      const first = `verloc/${Object.keys(next)[0]}`;
      if (!doc.model || !String(doc.model).startsWith('verloc/') || !next[String(doc.model).slice('verloc/'.length)]) {
        doc.model = first;
      }
      if (doc.small_model && String(doc.small_model).startsWith('verloc/') && !next[String(doc.small_model).slice('verloc/'.length)]) {
        doc.small_model = first;
      }
      return json(doc);
    },
    afterWrite: () => {
      const file = path.join(path.dirname(paths.opencode), 'opencode.json');
      if (!fs.existsSync(file)) return;
      const doc = readJson(file);
      let changed = false;
      for (const key of ['provider', 'providers']) {
        if (doc[key] && typeof doc[key] === 'object' && Object.keys(doc[key]).length === 0) {
          delete doc[key];
          changed = true;
        }
      }
      if (changed) {
        backup(file);
        writeAtomic(file, json(doc));
      }
    },
  },
  goose: {
    label: 'Goose',
    file: paths.goose,
    load: () => readJson(paths.goose),
    previousIds: (doc) => (doc?.models || []).map((m) => m.name),
    apply: (doc, models) => {
      doc.models = models.map((m) => ({
        name: m.id,
        context_limit: m.contextWindow,
        max_tokens: m.maxTokens,
        supports_tools: true,
      }));
      return json(doc);
    },
  },
  zero: {
    label: 'Zero',
    file: paths.zero,
    load: () => readJson(paths.zero),
    previousIds: (doc) => (doc?.providers || []).filter((p) => p.catalogID === 'custom-openai-compatible').map((p) => p.model),
    apply: (doc, models) => {
      const keep = (doc.providers || []).filter((p) => p.catalogID !== 'custom-openai-compatible' && !String(p.name || '').startsWith('verloc'));
      const next = models.map((m) => ({
        name: `verloc-${slug(m.id)}`,
        provider_kind: 'openai-compatible',
        catalogID: 'custom-openai-compatible',
        baseURL: `${baseUrl}/v1`,
        apiKeyEnv: 'CUSTOM_VERLOC_API_KEY',
        apiFormat: 'chat-completions',
        model: m.id,
      }));
      doc.providers = [...keep, ...next];
      if (!doc.providers.some((p) => p.name === doc.activeProvider)) {
        doc.activeProvider = doc.providers[0]?.name;
      }
      return json(doc);
    },
  },
  claurst: {
    label: 'Claurst',
    file: paths.claurst,
    load: () => readJson(paths.claurst),
    previousIds: (doc) => Object.keys(doc?.modelOverrides || {}).filter((k) => k.startsWith('custom-openai/')).map((k) => k.slice('custom-openai/'.length)),
    apply: (doc, models, apiKey) => {
      doc.providers ||= {};
      const existing = doc.providers['custom-openai'] || {};
      doc.providers['custom-openai'] = {
        ...existing,
        api_base: existing.api_base || `${baseUrl}/v1`,
        enabled: true,
        ...(existing.api_key ? {} : apiKey ? { api_key: apiKey } : {}),
        models_whitelist: models.map((m) => m.id),
        models_blacklist: [],
        options: existing.options || {},
      };
      doc.modelOverrides ||= {};
      for (const key of Object.keys(doc.modelOverrides)) {
        if (key.startsWith('custom-openai/')) delete doc.modelOverrides[key];
      }
      for (const m of models) {
        doc.modelOverrides[`custom-openai/${m.id}`] = {
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxTokens,
          name: m.name,
        };
      }
      return json(doc);
    },
  },
  crush: {
    label: 'Crush',
    file: paths.crush,
    load: () => readJson(paths.crush),
    previousIds: (doc) => (doc?.providers?.verloc?.models || []).map((m) => m.id),
    apply: (doc, models, apiKey) => {
      doc.providers ||= {};
      const existing = doc.providers.verloc || {};
      doc.providers.verloc = {
        ...existing,
        type: 'openai-compat',
        base_url: existing.base_url || `${baseUrl}/v1`,
        ...(existing.api_key ? {} : apiKey ? { api_key: apiKey } : {}),
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          context_window: m.contextWindow,
          max_output_tokens: m.maxTokens,
          can_reason: m.reasoning,
          attachments: m.attachment,
          cost_per_1m_in: m.pricing.input,
          cost_per_1m_out: m.pricing.output,
          cost_per_1m_in_cached: m.pricing.cacheRead,
        })),
      };
      return json(doc);
    },
  },
  droid: {
    label: 'Droid',
    file: paths.droid,
    load: () => readJson(paths.droid),
    previousIds: (doc) => (doc?.customModels || []).filter((m) => m.baseUrl === `${baseUrl}/v1`).map((m) => m.model),
    apply: (doc, models, apiKey) => {
      const keep = (doc.customModels || []).filter((m) => m.baseUrl !== `${baseUrl}/v1`);
      const next = models.map((m, index) => ({
        model: m.id,
        id: `custom:${slug(m.id)}--${index}`,
        index,
        baseUrl: `${baseUrl}/v1`,
        apiKey,
        provider: 'generic-chat-completion-api',
        displayName: m.name,
        maxContextLimit: m.contextWindow,
        maxOutputTokens: m.maxTokens,
        noImageSupport: !m.attachment,
      }));
      doc.customModels = [...keep, ...next];
      return json(doc);
    },
  },
  zed: {
    label: 'Zed',
    file: paths.zed,
    load: () => readJsonc(paths.zed),
    previousIds: (doc) => (doc?.language_models?.openai_compatible?.verloc?.available_models || []).map((m) => m.name),
    apply: (doc, models) => {
      const text = readText(paths.zed);
      const value = {
        api_url: `${baseUrl}/v1`,
        available_models: models.map((m) => ({
          name: m.id,
          display_name: m.name,
          max_tokens: m.contextWindow,
          max_output_tokens: m.maxTokens,
          capabilities: { tools: true, images: m.attachment },
        })),
      };
      if (doc.language_models?.openai_compatible?.verloc) {
        doc.language_models.openai_compatible.verloc = value;
        return json(doc);
      }
      const close = text.lastIndexOf('}');
      if (close < 0) throw new Error('invalid Zed settings JSON');
      const before = text.slice(0, close).replace(/\s*$/, '').replace(/,$/, '');
      const after = text.slice(close);
      const block = `${before},\n  "language_models": {\n    "openai_compatible": {\n      "verloc": ${JSON.stringify(value, null, 2).replace(/\n/g, '\n      ')}\n    }\n  }\n${after}`;
      return block;
    },
  },
  codex: {
    label: 'Codex',
    file: paths.codex,
    load: () => readText(paths.codex),
    previousIds: () => {
      const dir = path.dirname(paths.codex);
      return fs
        .readdirSync(dir)
        .filter((f) => /^verloc-.*\.config\.toml$/.test(f))
        .map((f) => {
          const text = readText(path.join(dir, f));
          const match = text.match(/^model\s*=\s*"([^"]+)"/m);
          return match ? match[1] : null;
        })
        .filter(Boolean);
    },
    apply: (doc, models) => {
      const text = String(doc);
      const marker = '[model_providers.verloc]';
      if (!text.includes(marker)) {
        const block = `\n# BEGIN verloc agent sync\n${marker}\nname = "Verloc"\nbase_url = "${baseUrl}/v1"\nenv_key = "VERLOC_API_KEY"\nwire_api = "responses"\n# END verloc agent sync\n`;
        return text.replace(/\s*$/, '') + block;
      }
      return text;
    },
    afterWrite: (models) => {
      const dir = path.dirname(paths.codex);
      const wanted = new Set(models.map((m) => `verloc-${slug(m.id)}.config.toml`));
      for (const file of fs.readdirSync(dir)) {
        if (/^verloc-.*\.config\.toml$/.test(file) && !wanted.has(file)) {
          fs.unlinkSync(path.join(dir, file));
        }
      }
      for (const m of models) {
        const file = path.join(dir, `verloc-${slug(m.id)}.config.toml`);
        const body = `model = ${JSON.stringify(m.id)}\nmodel_provider = "verloc"\n`;
        if (!fs.existsSync(file) || readText(file) !== body) fs.writeFileSync(file, body, { mode: 0o600 });
      }
    },
  },
};

async function main() {
  const apiKey = process.env.VERLOC_API_KEY || keyFromExisting();
  const models = await loadCatalog(apiKey);
  const selected = Object.entries(adapters).filter(([name]) => !only || only.has(name));
  const results = [];
  for (const [name, adapter] of selected) {
    try {
      if (!fs.existsSync(adapter.file)) {
        results.push({ name: adapter.label, status: 'missing', file: adapter.file });
        continue;
      }
      const doc = adapter.load();
      const previous = adapter.previousIds(doc);
      const counts = diffCounts(previous, models);
      const output = adapter.apply(doc, models, apiKey);
      if (!dryRun) {
        backup(adapter.file);
        writeAtomic(adapter.file, output);
        adapter.afterWrite?.(models);
      }
      results.push({ name: adapter.label, status: dryRun ? 'dry-run' : 'synced', models: models.length, ...counts, file: adapter.file });
    } catch (error) {
      results.push({ name: adapter.label, status: 'error', error: String(error.message || error).slice(0, 160), file: adapter.file });
    }
  }
  console.log(JSON.stringify({ catalog: catalogUrl, excluded: 'Clef/systemone', models: models.length, results }, null, 2));
  if (results.some((r) => r.status === 'error')) process.exitCode = 1;
}

main().catch((error) => {
  console.error(String(error.message || error).slice(0, 200));
  process.exit(1);
});
