import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countStagedKeys,
  describePricingStatus,
  emptyMeta,
  fillMetaGaps,
  fillModelDraftGaps,
  findCatalogMatch,
  formatModelKindLabel,
  isSupportedModelKind,
  metaFromMatch,
  parseAPIFormat,
  PROVIDER_PRESETS,
  replaceModelIdPrefix,
  uniquePrefix,
} from '../src/components/admin/shared.ts';

test('catalog lookup fills gaps without replacing manual values', () => {
  const hint = { ...emptyMeta('model'), dn: 'Catalog', pi: '2', po: '4', pc: '1', piImage: '0.01', piChars: '15', piSecond: '0.006', ctx: '32000', kind: 'images', ops: ['images'], attachment: true, modalities: { input: ['image'], output: ['image'] } };
  const draft = { name: 'Manual', pricing_input: '0', pricing_per_million_chars: '0', context_window: '1234', tags_text: 'my-tag', attachment: false, operations: [], modalities: { input: ['text'] }, image_prices: { provider_cost: false } };
  const out = fillModelDraftGaps(draft, hint);
  assert.equal(out.name, 'Manual');
  assert.equal(out.pricing_input, '0');
  assert.equal(out.pricing_per_million_chars, '0');
  assert.equal(out.pricing_per_audio_second, '0.006');
  assert.equal(out.context_window, '1234');
  assert.equal(out.attachment, false);
  assert.equal(out.tags_text, 'my-tag');
  assert.deepEqual(out.operations, []);
  assert.deepEqual(out.modalities, { input: ['text'], output: ['image'] });
  assert.deepEqual(out.image_prices, { provider_cost: false });
  assert.equal(out.pricing_image, '0.01');
  assert.equal(out.pricing_output, '4');
});

test('wizard enrichment preserves local zero prices and explicit false', () => {
  const local = { ...emptyMeta('model'), pi: '0', piChars: '0', attachment: false, kind: 'embeddings', ops: ['embeddings'] };
  const remote = { ...emptyMeta('model'), pi: '2', piChars: '15', piSecond: '0.006', attachment: true };
  const out = fillMetaGaps('model', local, remote);
  assert.equal(out.pi, '0');
  assert.equal(out.piChars, '0');
  assert.equal(out.piSecond, '0.006');
  assert.equal(out.attachment, false);
  assert.equal(out.kind, 'embeddings');
});

test('input-only and partial prices do not become fabricated output prices', () => {
  const model = { name: 'Embed', upstream: 'model', pricing_known: true, pricing_input: 0, pricing_output: 0, pricing_cache: 0, pricing_fields: ['input', 'cache_read'], operations: ['embeddings'] };
  const meta = metaFromMatch('model', model);
  assert.equal(meta.pi, '0');
  assert.equal(meta.pc, '0');
  assert.equal(meta.po, '');
});

test('voice catalog pricing maps cleanly and detects alias conflicts', () => {
  const speech = {
    backend: 'fish',
    upstream: 's1',
    name: 'Fish S1',
    pricing_known: false,
    pricing_input: 0,
    pricing_output: 0,
    pricing_cache: 0,
    pricing_per_million_chars: 15,
    kind: 'speech',
    operations: ['speech'],
    context_window: 0,
    max_tokens: 0,
  };
  const meta = metaFromMatch('s1', speech);
  assert.equal(meta.piChars, '15');
  assert.equal(meta.piSecond, '');
  assert.equal(meta.kind, 'speech');
  assert.equal(findCatalogMatch('s1', [speech], 'fish')?.name, 'Fish S1');
  assert.equal(
    findCatalogMatch('s1', [speech, { ...speech, pricing_per_million_chars: 20 }], 'fish'),
    null,
  );
  const stt = { ...speech, upstream: 'scribe_v1', pricing_per_million_chars: null, pricing_per_audio_second: 0.006, kind: 'transcription', operations: ['transcription'] };
  assert.equal(
    findCatalogMatch('scribe_v1', [stt, { ...stt, pricing_per_audio_second: 0.01 }], 'fish'),
    null,
  );
});

test('conflicting image variants and free variants are not catalog aliases', () => {
  const base = { backend: 'a', upstream: 'model:free', image_prices: { variants: [{ size: '1024x1024', quality: '', price: '0' }] } };
  assert.equal(findCatalogMatch('model', [base], 'a'), null);
  assert.equal(findCatalogMatch('model:free', [base, { ...base, image_prices: { variants: [{ size: '1024x1024', quality: '', price: '1' }] } }], 'a'), null);
});

test('provider presets supply valid endpoints and protocol flags including voice adapters', () => {
  assert.ok(PROVIDER_PRESETS.length >= 12);
  const ids = new Set();
  for (const preset of PROVIDER_PRESETS) {
    assert.ok(preset.id && !ids.has(preset.id));
    ids.add(preset.id);
    assert.ok(preset.base_url.startsWith('https://') || preset.base_url.startsWith('http://'));
    assert.ok(['openai', 'systemone', 'fish', 'elevenlabs'].includes(preset.api_format));
    assert.ok(['frontier', 'inference', 'gateway', 'voice', 'local'].includes(preset.category));
  }
  const ts = PROVIDER_PRESETS.find((p) => p.id === 'typesafe');
  assert.equal(ts?.api_format, 'systemone');
  const fish = PROVIDER_PRESETS.find((p) => p.id === 'fish');
  assert.equal(fish?.api_format, 'fish');
  assert.equal(fish?.base_url, 'https://api.fish.audio');
  const el = PROVIDER_PRESETS.find((p) => p.id === 'elevenlabs');
  assert.equal(el?.api_format, 'elevenlabs');
  assert.equal(el?.base_url, 'https://api.elevenlabs.io');
  const oc = PROVIDER_PRESETS.find((p) => p.id === 'opencode');
  assert.equal(oc?.no_auth, true);
  assert.equal(oc?.synthesize_cli_headers, true);
});

test('parseAPIFormat and model kind helpers support voice formats and kinds', () => {
  assert.equal(parseAPIFormat('fish'), 'fish');
  assert.equal(parseAPIFormat('elevenlabs'), 'elevenlabs');
  assert.equal(parseAPIFormat('systemone'), 'systemone');
  assert.equal(parseAPIFormat('openai'), 'openai');
  assert.equal(parseAPIFormat('unknown'), 'openai');
  assert.equal(parseAPIFormat(undefined), 'openai');

  assert.equal(isSupportedModelKind('speech'), true);
  assert.equal(isSupportedModelKind('transcription'), true);
  assert.equal(isSupportedModelKind('video'), false);
  assert.equal(formatModelKindLabel('speech', 'short'), 'speech');
  assert.equal(formatModelKindLabel('speech', 'detail'), 'speech (TTS)');
  assert.equal(formatModelKindLabel('transcription', 'short'), 'transcription');
  assert.equal(formatModelKindLabel('transcription', 'detail'), 'transcription (STT)');
  assert.equal(formatModelKindLabel('systemone', 'short'), 'System One');
  assert.equal(formatModelKindLabel('video', 'short'), 'unsupported / video');
  assert.equal(formatModelKindLabel('', 'short'), 'kind unknown');
  assert.equal(formatModelKindLabel('', 'detail'), 'kind not detected');
});

test('uniquePrefix reuses an existing provider prefix when adding more models to that provider', () => {
  const providers = [{ name: 'nvidia' }, { name: 'novita' }];
  const models = [
    { id: 'nv/deepseek-ai/deepseek-v4', backend: 'nvidia' },
    { id: 'no/meta-llama/llama-3', backend: 'novita' },
  ];
  assert.equal(uniquePrefix('nvidia', providers, models), 'nv');
  assert.equal(uniquePrefix('novita', providers, models), 'no');
  assert.equal(uniquePrefix('newprov', providers, models), 'ne');
});

test('replaceModelIdPrefix, countStagedKeys, and describePricingStatus preserve Verloc invariants', () => {
  assert.equal(replaceModelIdPrefix('oa/gpt-4o', 'gpt-4o', 'prod'), 'prod/gpt-4o');
  assert.equal(replaceModelIdPrefix('nv/org/model-v1', 'org/model-v1', '/fast/'), 'fast/org/model-v1');
  assert.equal(replaceModelIdPrefix('', 'org/model-v1', 'acme'), 'acme/org/model-v1');

  assert.deepEqual(countStagedKeys(''), { total: 0, withAccount: 0 });
  assert.deepEqual(countStagedKeys('sk-123\n\nacc_abc:token_xyz\nsk-456'), { total: 3, withAccount: 1 });

  assert.equal(describePricingStatus({}).tone, 'unknown');
  assert.equal(describePricingStatus({ pi: '0', po: '0' }).tone, 'free');
  assert.equal(describePricingStatus({ pi: '0.5', po: '1.5' }).tone, 'priced');
  assert.equal(describePricingStatus({ imagePrices: { unsupported_conditions: true } }).tone, 'warning');
});
