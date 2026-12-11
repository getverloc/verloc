import assert from 'node:assert/strict';
import test from 'node:test';
import {
  primeLogoCatalog,
  resetLogoCatalogForTest,
  resolveModelLogoCandidates,
  resolveProviderLogoCandidates,
} from '../src/components/logoCatalog.ts';

test('resolves model logos from configured provider first', () => {
  resetLogoCatalogForTest();
  primeLogoCatalog(
    [
      {
        name: 'subq-main',
        base_url: 'https://api.subq.ai/v1',
        api_format: 'openai',
        keys: [],
        model_count: 2,
      },
      {
        name: 'el-voice',
        base_url: 'https://api.elevenlabs.io/v1',
        api_format: 'elevenlabs',
        keys: [],
        model_count: 2,
      },
    ],
    [
      {
        id: 'su/subq-savant-1.4',
        name: 'SubQ Savant',
        backend: 'subq-main',
        upstream: 'subq-savant-1.4',
      },
      {
        id: 'el/eleven_v4',
        name: 'Eleven v4',
        backend: 'el-voice',
        upstream: 'eleven_v4',
      },
    ],
  );

  const subq = resolveModelLogoCandidates({ id: 'su/subq-savant-1.4' });
  assert.deepEqual(subq.candidates[0], { kind: 'provider', slug: 'subq' });

  const el = resolveModelLogoCandidates({ id: 'el/eleven_v4' });
  assert.deepEqual(el.candidates[0], { kind: 'provider', slug: 'elevenlabs' });

  // Historical model sharing the same configured prefix also resolves to provider.
  const elHist = resolveModelLogoCandidates({ id: 'el/scribe_v3' });
  assert.deepEqual(elHist.candidates[0], { kind: 'provider', slug: 'elevenlabs' });
});

test('prefers routed provider over model lab when a model is served via an aggregator', () => {
  resetLogoCatalogForTest();
  primeLogoCatalog(
    [
      {
        name: 'openrouter',
        base_url: 'https://openrouter.ai/api/v1',
        api_format: 'openai',
        keys: [],
        model_count: 1,
      },
    ],
    [
      {
        id: 'or/claude-3.7-sonnet',
        name: 'Claude 3.7 Sonnet',
        backend: 'openrouter',
        upstream: 'anthropic/claude-3.7-sonnet',
        owned_by: 'anthropic',
      },
    ],
  );

  const res = resolveModelLogoCandidates({ id: 'or/claude-3.7-sonnet' });
  assert.deepEqual(res.candidates[0], { kind: 'provider', slug: 'openrouter' });
  // Lab fallback remains available if provider logo ever fails.
  assert.ok(res.candidates.some((c) => c.kind === 'lab' && c.slug === 'anthropic'));
});

test('infers provider logos from prefix aliases even before catalog loads', () => {
  resetLogoCatalogForTest();
  assert.deepEqual(resolveModelLogoCandidates({ id: 'su/subq-savant-1.4' }).candidates[0], {
    kind: 'provider',
    slug: 'subq',
  });
  assert.deepEqual(resolveModelLogoCandidates({ id: 'el/eleven_flash_v2_5' }).candidates[0], {
    kind: 'provider',
    slug: 'elevenlabs',
  });
  assert.deepEqual(resolveModelLogoCandidates({ id: 'zai-org/GLM-5.3-Flash' }).candidates[0], {
    kind: 'provider',
    slug: 'zai',
  });
  assert.deepEqual(resolveProviderLogoCandidates('custom-subq', 'https://api.subq.ai/v1')[0], {
    kind: 'provider',
    slug: 'subq',
  });
});
