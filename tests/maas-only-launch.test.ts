import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { createServer } from './fixtures/server.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { reviewKeyframes } from '../server/remake/keyframe-review.ts';
import { AIAPBOT_BASE_URL, AIAPBOT_DEFAULT_TEXT_MODEL } from '../shared/aiapbot-models.ts';
import {
  isAllowedModelInMaasOnly,
  isAllowedProviderInMaasOnly,
  isLoopbackProviderBaseUrl,
  isMaasOnlyMode,
} from '../shared/maas-mode.ts';
import { getVideoAudioCapability } from '../shared/model-presentation.ts';
import { initialRuntimeConfig } from '../shared/runtime-config.ts';
import type { CanvasDocument } from '../shared/types.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';

async function setupMaasOnly(t: TestContext, configSeed?: Record<string, unknown>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-maas-only-'));
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    AMR_HOME: path.join(dir, '.amr'),
    OPENTV_HOME: path.join(dir, '.opentv'),
    OPENTV_TELEMETRY: '0',
    OPENTV_PROVIDER_MODE: 'maas-only',
    ATLASCLOUD_API_KEY: 'should-be-ignored-atlas-key',
    FAL_API_KEY: 'should-be-ignored-fal-key',
    OPENROUTER_API_KEY: 'should-be-ignored-or-key',
  };
  t.mock.property(process, 'env', env);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  if (configSeed) await writeFile(configPath, JSON.stringify(configSeed, null, 2));
  const providers = new ProviderService(configPath, undefined, undefined, env);
  return { dir, configPath, providers, env };
}

test('isMaasOnlyMode defaults strictly to true for real launches and respects test/explicit overrides', () => {
  assert.equal(isMaasOnlyMode({}), true);
  assert.equal(isMaasOnlyMode({ CI: 'true' }), true);
  assert.equal(isMaasOnlyMode({ OPENTV_DESKTOP_APP: '1' }), true);
  assert.equal(isMaasOnlyMode({ OPENTV_TEST_MODE: '1' }), false);
  assert.equal(isMaasOnlyMode({ NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(isMaasOnlyMode({ NODE_ENV: 'test' }), false);
  assert.equal(isMaasOnlyMode({}, ['--test']), false);
  assert.equal(isMaasOnlyMode({ NODE_TEST_CONTEXT: '0' }), true);
  assert.equal(isMaasOnlyMode({ OPENTV_TEST_MODE: '1', OPENTV_PROVIDER_MODE: 'maas-only' }), true);
  assert.equal(isMaasOnlyMode({ OPENTV_PROVIDER_MODE: 'multi' }), false);

  assert.equal(isLoopbackProviderBaseUrl('http://127.0.0.1:8188'), true);
  assert.equal(isLoopbackProviderBaseUrl('http://localhost:11434/v1'), true);
  assert.equal(isLoopbackProviderBaseUrl('http://[::1]:8000/v1'), true);
  assert.equal(isLoopbackProviderBaseUrl('https://openrouter.ai/api/v1'), false);
  assert.equal(isLoopbackProviderBaseUrl('http://user:pass@127.0.0.1:8188'), false);
  assert.equal(isLoopbackProviderBaseUrl('http://127.0.0.1.evil.test:8188'), false);
  assert.equal(isLoopbackProviderBaseUrl('file:///etc/passwd'), false);

  assert.equal(isAllowedProviderInMaasOnly({ id: 'aiapbot', kind: 'aiapbot', baseUrl: AIAPBOT_BASE_URL }), true);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'local-minimax-h3', kind: 'local-video', baseUrl: 'http://127.0.0.1:8000' }), true);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'comfyui', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8188' }), true);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'atlascloud', kind: 'atlascloud' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'opendesign-account', kind: 'opendesign-account' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'aiapbot', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'aiapbot', kind: 'aiapbot', baseUrl: 'https://evil.example.com/v1' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'new-api', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:3000' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'volcengine-ark', kind: 'openai-compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'ark-cn', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000' }), false);
  assert.equal(isAllowedProviderInMaasOnly({ id: 'custom-cloud', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }), false);

  assert.equal(isAllowedModelInMaasOnly({ id: 'lf/deepseek-v4-flash', providerId: 'aiapbot', providerKind: 'aiapbot' }), true);
  assert.equal(isAllowedModelInMaasOnly({ id: 'gpt-4o', providerId: 'aiapbot', providerKind: 'openai-compatible' }), false);
  assert.equal(isAllowedModelInMaasOnly({ id: 'gpt-4o', providerId: 'new-api', providerKind: 'openai-compatible' }), false);
  assert.equal(isAllowedModelInMaasOnly({ id: 'volcengine-ark/doubao-seedance-2-0', providerId: '', providerKind: 'openai-compatible' }), false);
  assert.equal(isAllowedModelInMaasOnly({ id: 'opendesign:happywan', providerId: 'opendesign-account', providerKind: 'opendesign-account' }), false);
  assert.equal(isAllowedModelInMaasOnly({ id: 'fal:flux', providerId: 'fal', providerKind: 'fal' }), false);

  // Aiapbot video models without supportsAudioOutput must NOT infer audio toggle from name regexes.
  assert.equal(getVideoAudioCapability({ id: 'lf/minimax-h3', name: 'MiniMax H3', displayName: 'MiniMax H3', modality: 'video', providerKind: 'aiapbot' }), 'unsupported');
  assert.equal(getVideoAudioCapability({ id: 'lf/happywan', name: 'HappyWan', displayName: 'HappyWan', modality: 'video', providerKind: 'aiapbot', supportsAudioOutput: true }), 'toggle');
  assert.equal(getVideoAudioCapability({ id: 'h3-developer-t2v', name: 'MiniMax H3', displayName: 'MiniMax H3', modality: 'video', providerKind: 'atlascloud' }), 'toggle');

  // Corrupt SSR data-runtime-config must fail closed to MaaS-only.
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { documentElement: { dataset: { runtimeConfig: '%7Bbroken' } } };
  try {
    const corrupt = initialRuntimeConfig();
    assert.equal(corrupt.featureFlags.maasOnly, true);
    assert.equal(corrupt.featureFlags.pricingPageEnabled, false);
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test('ProviderService in MaaS-only mode exposes only aiapbot + local, preserves legacy config, and blocks external cloud calls', async (t) => {
  const legacyConfig = {
    providers: [
      { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, apiKey: 'legacy-atlas-key', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'relay-cloud', kind: 'openai-compatible', name: 'Relay', enabled: true, baseUrl: 'https://relay.example.com/v1', apiKey: 'legacy-relay-key', updatedAt: '2026-01-01T00:00:00Z' },
    ],
  };
  const { dir, configPath, providers, env } = await setupMaasOnly(t, legacyConfig);

  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({
        data: [
          { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
          { id: 'lf/vision-check', output_modality: 'text', input_modality: 'text,image' },
          { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
        ],
      });
    }
    if (url === `${AIAPBOT_BASE_URL}/chat/completions`) {
      return Response.json({ choices: [{ message: { content: '{"cuts":[]}' }, finish_reason: 'stop' }] });
    }
    throw new Error(`Unexpected outbound URL in MaaS-only mode: ${url}`);
  });

  // 1) Visible providers exclude all external cloud platforms even if configured in config.json or env
  const listed = await providers.listProviders();
  assert.deepEqual(listed.map((p) => p.id).sort(), ['aiapbot', 'comfyui']);

  // 2) Saving Aiapbot key works AND preserves legacy external provider records on disk intact
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: 'maas-test-key' });
  const rawDisk = JSON.parse(await readFile(configPath, 'utf8')) as { providers: Array<{ id: string }> };
  assert.ok(rawDisk.providers.some((p) => p.id === 'atlascloud'));
  assert.ok(rawDisk.providers.some((p) => p.id === 'relay-cloud'));

  // 3) External cloud saves and tests are rejected; loopback + local-video remain allowed
  for (const blocked of [
    { id: 'atlascloud', kind: 'atlascloud' as const, name: 'AtlasCloud', apiKey: 'x' },
    { id: 'fal', kind: 'fal' as const, name: 'Fal', apiKey: 'x' },
    { id: 'opendesign-account', kind: 'opendesign-account' as const, name: 'OD' },
    { id: 'aiapbot', kind: 'openai-compatible' as const, name: 'Spoofed', baseUrl: 'https://api.openai.com/v1', apiKey: 'x' },
    { id: 'new-api', kind: 'openai-compatible' as const, name: 'New API', baseUrl: 'http://127.0.0.1:3000', apiKey: 'x' },
    { id: 'cloud-relay', kind: 'openai-compatible' as const, name: 'Cloud Relay', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'x' },
  ]) {
    await assert.rejects(() => providers.upsertProvider(blocked), /disabled in MaaS-only mode/);
  }
  const testRes = await providers.testProvider('atlascloud');
  assert.equal(testRes.ok, false);
  assert.match(testRes.message, /disabled in MaaS-only mode/);

  // Fresh install config.json never persists blocked external default providers.
  const freshDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-maas-fresh-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const freshConfigPath = path.join(freshDir, 'config.json');
  const freshProviders = new ProviderService(freshConfigPath, undefined, undefined, env);
  await freshProviders.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: 'fresh-key' });
  const freshDisk = JSON.parse(await readFile(freshConfigPath, 'utf8')) as { providers: Array<{ id: string }> };
  assert.deepEqual(freshDisk.providers.map((p) => p.id).sort(), ['aiapbot', 'comfyui']);
  await assert.rejects(
    () => freshProviders.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', createOnly: true, apiKey: 'x' }),
    /disabled in MaaS-only mode/,
  );

  const localComfy = await providers.upsertProvider({
    id: 'local-relay', kind: 'openai-compatible', name: 'Local Relay', enabled: false, baseUrl: 'http://127.0.0.1:11434/v1',
  });
  assert.equal(localComfy.id, 'local-relay');

  // 4) Account routes stay disabled without touching Vela CLI
  const acct = await providers.getAccountStatus(true);
  assert.equal(acct.signedIn, false);
  assert.equal(await providers.getAccountBalanceUsd(), null);
  assert.equal(await providers.getAgentLinkProfile('turn'), null);
  await assert.rejects(() => providers.startAccountLogin(), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.setActiveOpenDesignWorkspace('ws-1'), /disabled in MaaS-only mode/);

  // 5) resolveModel blocks external prefixes, blocked providers, and unsupported MaaS capabilities with zero fallback
  await assert.rejects(() => providers.resolveModel('opendesign:happywan', 'video'), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveModel('fal:flux', 'image'), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveModel('wavespeed:wan', 'video'), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { mode: 'text-to-music' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { mode: 'music' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { mode: 'bgm' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { mode: 'sfx' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { mode: 'text-to-sound-effects' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'audio', undefined, undefined, { audioTrackKind: 'sfx' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'image', undefined, undefined, { mode: 'upscale' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'image', undefined, undefined, { mode: 'image-upscale' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'video', undefined, undefined, { mode: 'video-extend' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'video', undefined, undefined, { mode: 'extend' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveModel('', 'video', undefined, undefined, { mode: 'video-upscale' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.generateAudio({ prompt: 'orchestral theme', mode: 'music' }), /not yet available on the MaaS platform/);
  await assert.rejects(() => providers.resolveNodeModelBinding({ nodeType: 'video', model: 'opendesign:happywan' }), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveNodeModelBinding({ nodeType: 'image', model: 'atlascloud/image-upscaler', mode: 'upscale' }), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveNodeModelBinding({ nodeType: 'audio', model: 'tts-1', providerId: 'relay-cloud' }), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveNodeModelBinding({ nodeType: 'video', model: 'v1', providerId: 'relay-cloud' }), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveModel('tts-1', 'audio', 'relay-cloud'), /disabled in MaaS-only mode/);
  await assert.rejects(() => providers.resolveModel('doubao-seedance-2-0', 'video', 'volcengine-ark'), /disabled in MaaS-only mode/);
  await assert.rejects(
    () => providers.resolveNodeModelBinding({
      nodeType: 'audio',
      model: 'doubao-seed-audio-1',
      providerId: 'volcengine-ark',
      graphMedia: () => ({ entry: undefined, model: 'doubao-seed-audio-1', providerId: 'volcengine-ark', conflict: false }),
    }),
    /disabled in MaaS-only mode/,
  );
  await assert.rejects(
    () => providers.resolveNodeModelBinding({
      nodeType: 'video',
      model: 'volcengine-ark/doubao-seedance-2-0',
      providerId: '',
      graphMedia: () => ({ entry: undefined, model: 'volcengine-ark/doubao-seedance-2-0', providerId: 'volcengine-ark', conflict: false }),
    }),
    /disabled in MaaS-only mode/,
  );
  await assert.rejects(
    () => providers.resolveNodeModelBinding({
      nodeType: 'video',
      model: 'local-relay/happywan',
      providerId: 'local-relay',
      graphMedia: () => ({
        model: 'opendesign:happywan',
        providerId: 'opendesign-account',
        conflict: false,
        entry: {
          id: 'opendesign:happywan',
          name: 'HappyWan',
          displayName: 'HappyWan',
          providerId: 'opendesign-account',
          providerKind: 'opendesign-account',
          modality: 'video',
          categories: [],
          costTier: 'standard',
          priceLabel: '',
        },
      }),
    }),
    /disabled in MaaS-only mode/,
  );

  // 6) generateVideo rejects generateAudio: true when Aiapbot model lacks supportsAudioOutput
  await assert.rejects(
    () => providers.generateVideo({ model: 'lf/minimax-h3', prompt: 'hello', generateAudio: true }),
    /Capability "generate_audio" is not yet available on the MaaS platform/,
  );

  // 7) Adaptation video-review stays disabled; text/image reviews route strictly to Aiapbot
  await assert.rejects(
    () => providers.generateAdaptationText({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:video/mp4;base64,AAAA' } }] }],
    }),
    /not yet available on the MaaS platform/,
  );
  const adapter = createWorkflowProviderAdapter(providers);
  assert.equal(await adapter.reviewVideo({ system: 's', prompt: 'p', video: 'data:video/mp4;base64,AAAA', signal: AbortSignal.timeout(5000) }), '');
  assert.equal(adapter.reviewFramesAllowAiapbot, true);
  await assert.rejects(
    () => adapter.preflightAdaptationMedia([{ id: 'n1', type: 'image', position: { x: 0, y: 0 }, data: { label: 'i', nodeType: 'image', status: 'idle', model: 'opendesign:nano-banana-3' } }]),
    /disabled in MaaS-only mode/,
  );

  // 8) keyframe-review accepts Aiapbot keyframes ONLY when allowAiapbot=true and routes to Aiapbot VISION model
  const canvas: CanvasDocument = {
    id: 'c1', projectId: 'p1', name: 'c1', createdAt: '', updatedAt: '',
    edges: [{ id: 'e1', source: 'img1', target: 'vid1' }],
    nodes: [
      { id: 'adapt-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 's', nodeType: 'script', status: 'completed', scriptShots: [
        { id: 's1', index: 1, title: '1', scene: 'roof', visualPrompt: 'a', dialogue: '', durationSec: 4, imageNodeId: 'img1', videoNodeId: 'vid1', characters: [] },
        { id: 's2', index: 2, title: '2', scene: 'roof', visualPrompt: 'b', dialogue: '', durationSec: 4, imageNodeId: 'img1', videoNodeId: 'vid1', characters: [] },
      ] } },
      { id: 'img1', type: 'image', position: { x: 0, y: 0 }, data: { label: 'i', nodeType: 'image', status: 'completed', model: 'lf/minimax-h3-image-pro', providerId: 'aiapbot', outputAssets: [{ id: 'a1', name: 'a.png', relativePath: 'assets/a.png', kind: 'image', mimeType: 'image/png', createdAt: '' }] } },
      { id: 'vid1', type: 'video', position: { x: 0, y: 0 }, data: { label: 'v', nodeType: 'video', status: 'idle', model: 'lf/minimax-h3', providerId: 'aiapbot', mode: 'image-to-video' } },
    ],
  };
  const validPng = path.join(dir, 'frame.png');
  await writeFile(validPng, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  let reviewerCalls = 0;
  await reviewKeyframes(canvas, new Set(['vid1']), async () => validPng, async () => { reviewerCalls++; return '{"cuts":[]}'; }, AbortSignal.timeout(5000), () => {}, { allowAiapbot: true });
  assert.equal(reviewerCalls, 1);
  let blockedCalls = 0;
  const noReview = await reviewKeyframes(canvas, new Set(['vid1']), async () => validPng, async () => { blockedCalls++; return '{"cuts":[]}'; }, AbortSignal.timeout(5000), () => {}, { allowAiapbot: false });
  assert.equal(noReview.size, 0);
  assert.equal(blockedCalls, 0);

  // 9) listModelsFast returns only unavailable Aiapbot placeholders (never AtlasCloud CURATED_MODELS) on outage
  providers.clearModelCatalogCache();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('network down'); });
  const fast = await providers.listModelsFast(100);
  assert.ok(fast.length > 0 && fast.every((m) => m.providerKind === 'aiapbot' && m.available === false));

  // 10) Localized error display maps MaaS-only errors cleanly in ZH and EN
  assert.match(formatUserError('External cloud provider "atlascloud" is disabled in MaaS-only mode. Use Aiapbot or a local provider.', 'zh-CN'), /MaaS-only/);
  assert.match(formatUserError('Capability "text-to-music" is not yet available on the MaaS platform.', 'zh-CN'), /text-to-music/);
  assert.match(formatUserError('External account sign-in is disabled in MaaS-only mode. Configure your Aiapbot API key in Settings.', 'en-US'), /External account sign-in/);
});

test('HTTP server enforces MaaS-only runtimeConfig, billing 503, pricing 503, and account login 403', async (t) => {
  const { dir, configPath } = await setupMaasOnly(t);
  const srv = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath,
    enableWatcher: false,
    writeRuntimeState: false,
    prismCatalog: { env: 'off' },
    tracking: { spmA: null },
  });
  t.after(() => srv.close());

  const rcRes = await srv.app.request('/api/runtime-config');
  assert.equal(rcRes.status, 200);
  const rc = (await rcRes.json()) as { featureFlags: { maasOnly?: boolean; pricingPageEnabled: boolean } };
  assert.equal(rc.featureFlags.maasOnly, true);
  assert.equal(rc.featureFlags.pricingPageEnabled, false);

  const loginRes = await srv.app.request('/api/account/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(loginRes.status, 403);
  assert.match(await loginRes.text(), /disabled in MaaS-only mode/);

  const cancelRes = await srv.app.request('/api/account/login/cancel', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(cancelRes.status, 403);

  const wsRes = await srv.app.request('/api/account/workspace', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(wsRes.status, 403);

  const pricingRes = await srv.app.request('/api/pricing/go');
  assert.equal(pricingRes.status, 503);

  const cfgRes = await srv.app.request('/api/pricing/config');
  assert.equal(cfgRes.status, 503);

  const billingRes = await srv.app.request('/api/billing/plans');
  assert.equal(billingRes.status, 503);
});
