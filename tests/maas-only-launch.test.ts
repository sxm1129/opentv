import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { createServer } from './fixtures/server.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import { installDesktopNetwork } from '../server/desktop-proxy.ts';
import { createFreefallCommandStream, listAvailableVisionModels } from '../server/freefall-engine.ts';
import { isFakeIpV4, isIpBlocked } from '../server/net/public-ip.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { MissingProviderCredentialsError } from '../server/providers/errors.ts';
import { generateAiapbotImage, generateAiapbotVideo } from '../server/providers/aiapbot.ts';
import { configureCompatibleProxy, proxyOptions } from '../server/providers/compatible-proxy.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { reviewKeyframes } from '../server/remake/keyframe-review.ts';
import { buildEffectiveRuntimeConfig } from '../server/routes/maas-guards.ts';
import { payloadSchema } from '../server/signed-config/verifier.ts';
import { AIAPBOT_BASE_URL, AIAPBOT_DEFAULT_TEXT_MODEL } from '../shared/aiapbot-models.ts';
import {
  isAllowedModelInMaasOnly,
  isAllowedProviderInMaasOnly,
  isLoopbackProviderBaseUrl,
  isMaasOnlyMode,
  maasOnlyAccountDisabledMessage,
} from '../shared/maas-mode.ts';
import { getVideoAudioCapability } from '../shared/model-presentation.ts';
import { initialRuntimeConfig } from '../shared/runtime-config.ts';
import type { AccountStatus, CanvasDocument, ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import { evaluateCanvasNodeAvailability, nodeUsesOpenDesignAccount } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { reconcileVideoAudioPatch, resolveNodeModeSwitchPatch } from '../web/src/components/canvas/nodeModeSelection.ts';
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

  // Aiapbot video models without supportsAudioOutput stay 'unsupported'; models with native audio report 'always-on' (no mute wire flag yet).
  assert.equal(getVideoAudioCapability({ id: 'lf/minimax-h3', name: 'MiniMax H3', displayName: 'MiniMax H3', modality: 'video', providerKind: 'aiapbot' }), 'unsupported');
  assert.equal(getVideoAudioCapability({ id: 'lf/minimax-h3', name: 'MiniMax H3', displayName: 'MiniMax H3', modality: 'video', providerKind: 'aiapbot', supportsAudioOutput: true }), 'always-on');
  assert.equal(getVideoAudioCapability({ id: 'lf/happywan', name: 'HappyWan', displayName: 'HappyWan', modality: 'video', providerKind: 'aiapbot', supportsAudioOutput: true }), 'always-on');
  assert.equal(getVideoAudioCapability({ id: 'h3-developer-t2v', name: 'MiniMax H3', displayName: 'MiniMax H3', modality: 'video', providerKind: 'atlascloud' }), 'toggle');
  // Switching from always-on Aiapbot video model (after mode switch sets generateAudio: true) to an unsupported Aiapbot video model clears generateAudio.
  const h3AudioModel: ModelDescriptor = { id: 'lf/minimax-h3', name: 'MiniMax H3', displayName: 'MiniMax H3', providerId: 'aiapbot', providerKind: 'aiapbot', modality: 'video', categories: [], costTier: 'standard', available: true, supportsAudioOutput: true, supportedModes: ['text-to-video', 'image-to-video'] };
  const klingNoAudioModel: ModelDescriptor = { id: 'lf/kling-4.5-preview', name: 'Kling', displayName: 'Kling', providerId: 'aiapbot', providerKind: 'aiapbot', modality: 'video', categories: [], costTier: 'standard', available: true, supportedModes: ['image-to-video'] };
  const atlasToggleModel: ModelDescriptor = { id: 'h3-developer-t2v', name: 'MiniMax H3', displayName: 'MiniMax H3', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'video', categories: [], costTier: 'standard', available: true };
  const h3ModePatch = resolveNodeModeSwitchPatch({
    maasOnly: true, nodeType: 'video', nodeData: { label: 'V', nodeType: 'video', status: 'idle', mode: 'text-to-video', model: 'lf/minimax-h3', providerId: 'aiapbot' },
    modeId: 'image-to-video', models: [h3AudioModel, klingNoAudioModel], providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL }], accountStatus: null,
  });
  assert.equal(h3ModePatch.generateAudio, true);
  assert.deepEqual(reconcileVideoAudioPatch(klingNoAudioModel), { generateAudio: false });
  assert.deepEqual(reconcileVideoAudioPatch(h3AudioModel), { generateAudio: true });
  assert.deepEqual(reconcileVideoAudioPatch(atlasToggleModel), {});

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
          { id: 'lf/happywan', output_modality: 'video', input_modality: 'text,image' },
          { id: 'lf/kling-4.5-preview', output_modality: 'video', input_modality: 'text,image' },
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

  // 6) Live-verified H3 & HappyWan declare supportsAudioOutput; models lacking it still reject generateAudio: true
  const listedModels = await providers.listModels({ modality: 'video' });
  assert.equal(listedModels.find((m) => m.id === 'lf/minimax-h3')?.supportsAudioOutput, true);
  assert.equal(listedModels.find((m) => m.id === 'lf/happywan')?.supportsAudioOutput, true);
  assert.notEqual(listedModels.find((m) => m.id === 'lf/kling-4.5-preview')?.supportsAudioOutput, true);
  await assert.rejects(
    () => providers.generateVideo({ model: 'lf/kling-4.5-preview', prompt: 'hello', generateAudio: true }),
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

test('maasOnly closes residual runtime, freefall, checkRun, canvas availability, mode selection, and desktop payload branches', async (t) => {
  const { dir, configPath, providers } = await setupMaasOnly(t, {
    providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, baseUrl: AIAPBOT_BASE_URL, apiKey: 'test-aiapbot-key' }],
  });
  const srv = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath,
    enableWatcher: false,
    writeRuntimeState: false,
    prismCatalog: { env: 'off' },
    tracking: { spmA: null },
  });
  t.after(() => srv.close());

  // 1) AgentRuntime.buildChannelModelGuidance never advertises OpenDesign/AtlasCloud in maasOnly (empty or populated)
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    data: [
      { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text,image', availability: 'available', status: 'active' },
      { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image,video,audio', availability: 'available', status: 'active' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  const nativeFull = await srv.agentRuntime.buildChannelModelGuidance('native', true);
  assert.match(nativeFull, /Aiapbot \(MaaS-only\)/);
  assert.doesNotMatch(nativeFull, /OpenDesign|AtlasCloud|opendesign:/i);
  const nativeShort = await srv.agentRuntime.buildChannelModelGuidance('native', false);
  assert.match(nativeShort, /Aiapbot \(MaaS\)/);
  assert.doesNotMatch(nativeShort, /OpenDesign/);

  // 2) Freefall skips OpenDesign group & blocks empty/amr/opendesign specs in maasOnly
  const visionModels = await listAvailableVisionModels(true, providers, 'zh-CN');
  assert.equal(visionModels.some((m) => m.group === 'opendesign' || m.spec.includes('opendesign')), false);
  let amrCalled = false;
  fetchMock.mock.mockImplementation(async (url: string | URL | Request) => {
    if (String(url).includes('amr.example.com')) amrCalled = true;
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  for (const spec of ['', 'amr:deepseek-v4-flash-vision-exp', 'deepseek-v4-flash-vision-exp', 'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp', 'provider:volcengine-ark:doubao-1.5']) {
    const stream = createFreefallCommandStream({
      transcript: 'hello', jpegBase64: 'AAAA', elements: [], mode: 'guide', modelSpec: spec,
      history: [], round: 1, previousSteps: [], dexterReady: false, amrEndpoint: 'https://amr.example.com/v1/chat/completions', amrApiKey: 'amr-test-key', providers, locale: 'zh-CN',
    });
    const text = await new Response(stream).text();
    assert.match(text, /"type":"error"/, `expected error event for spec "${spec}"`);
    assert.doesNotMatch(text, /"type":"meta"/, `must not dispatch spec "${spec}"`);
    assert.match(text, /disabled in MaaS-only mode|not configured|API key is missing|未配置/, `unexpected error for spec "${spec}": ${text}`);
  }
  assert.equal(amrCalled, false, 'maasOnly must never call external AMR endpoint');

  // 3) Empty-catalog guidance in maasOnly avoids OpenDesign sign-in copy
  fetchMock.mock.mockImplementation(async () => { throw new Error('catalog offline'); });
  srv.providers.clearModelCatalogCache();
  const emptyGuidance = await srv.agentRuntime.buildChannelModelGuidance('mcp', true);
  assert.match(emptyGuidance, /Aiapbot API key or local provider/);
  assert.doesNotMatch(emptyGuidance, /OpenDesign/);

  // 4) checkRun (/run-review) blocks Aiapbot / lf/* and auto-bound draft media nodes when Aiapbot catalog fails
  const projRes = await srv.app.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'MaaS CheckRun' }) });
  assert.equal(projRes.status, 201);
  const { project: proj, canvas: initialCanvas } = (await projRes.json()) as { project: { id: string }; canvas: { id: string } };
  const cid = initialCanvas.id;
  const saveCanvas = async (nodes: CanvasDocument['nodes']) => {
    const res = await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Main', nodes, edges: [] }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text) as { canvas: { revision: string } };
  };
  fetchMock.mock.mockImplementation(async () => new Response(JSON.stringify({
    data: [
      { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text,image', availability: 'available', status: 'active' },
      { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image,video,audio', availability: 'available', status: 'active' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  srv.providers.clearModelCatalogCache();
  const savedExplicit = await saveCanvas([
    { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { label: 'V', nodeType: 'video', status: 'idle', model: 'lf/minimax-h3', providerId: 'aiapbot' } },
  ]);
  fetchMock.mock.mockImplementation(async () => { throw new Error('catalog offline'); });
  srv.providers.clearModelCatalogCache();
  const revExplicit = await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}/run-review`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: savedExplicit.canvas.revision, all: true }),
  });
  assert.equal(revExplicit.status, 400);
  assert.match(await revExplicit.text(), /Refresh the model list/);

  const savedAuto = await saveCanvas([
    { id: 'i1', type: 'image', position: { x: 0, y: 0 }, data: { label: 'I', nodeType: 'image', status: 'idle' } },
  ]);
  const revAuto = await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}/run-review`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: savedAuto.canvas.revision, all: true }),
  });
  assert.equal(revAuto.status, 400);
  assert.match(await revAuto.text(), /Refresh the model list/);

  // Unpinned LLM text node also blocked on Aiapbot catalog failure in checkRun
  const savedLlm = await saveCanvas([
    { id: 't1', type: 'text', position: { x: 0, y: 0 }, data: { label: 'T', nodeType: 'text', status: 'idle', mode: 'llm' } },
  ]);
  const revLlm = await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}/run-review`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: savedLlm.canvas.revision, all: true }),
  });
  assert.equal(revLlm.status, 400);
  assert.match(await revLlm.text(), /Refresh the model list/);

  // Legacy aliased node (saved directly on disk to simulate pre-upgrade canvas) also blocked in checkRun
  const projDirs = await readdir(path.join(dir, 'projects'));
  const canvasJsonPath = path.join(dir, 'projects', projDirs[0]!, 'canvases', `${cid}.canvas.json`);
  const rawCanvas = JSON.parse(await readFile(canvasJsonPath, 'utf8')) as CanvasDocument;
  rawCanvas.nodes = [{ id: 'leg1', type: 'video', position: { x: 0, y: 0 }, data: { label: 'L', nodeType: 'video', status: 'idle', model: 'alibaba/happywan/image-to-video' } }];
  await writeFile(canvasJsonPath, JSON.stringify(rawCanvas, null, 2));
  const reloaded = (await (await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}`)).json()) as { canvas: { revision: string } };
  const revAlias = await srv.app.request(`/api/projects/${proj.id}/canvases/${cid}/run-review`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: reloaded.canvas.revision, all: true }),
  });
  assert.equal(revAlias.status, 400);
  assert.match(await revAlias.text(), /Refresh the model list/);

  // 5) nodeModelAvailability & nodeModeSelection respect maasOnly (explicit & implicit Aiapbot-only)
  const aiapbotOnly: ProviderConfig[] = [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL }];
  const signedIn: AccountStatus = { signedIn: true, mode: 'opendesign', connectorInstalled: true, checkedAt: '' };
  assert.equal(nodeUsesOpenDesignAccount({ id: 'v', type: 'video', position: { x: 0, y: 0 }, data: { label: 'V', nodeType: 'video', status: 'idle', model: 'opendesign:happywan', providerId: 'opendesign-account' } }, signedIn, aiapbotOnly, true), false);
  const blockedAvail = evaluateCanvasNodeAvailability({
    node: { id: 'v', type: 'video', position: { x: 0, y: 0 }, data: { label: 'V', nodeType: 'video', status: 'idle', model: 'opendesign:happywan', providerId: 'opendesign-account' } },
    models: [], providers: aiapbotOnly, accountStatus: signedIn, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(blockedAvail.ready, false);
  assert.match(blockedAvail.reason, /disabled in MaaS-only mode/);
  const catalogPending = evaluateCanvasNodeAvailability({
    forExecution: true,
    node: { id: 'v', type: 'video', position: { x: 0, y: 0 }, data: { label: 'V', nodeType: 'video', status: 'idle', model: 'lf/minimax-h3', providerId: 'aiapbot' } },
    models: [], providers: aiapbotOnly, accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [{ providerId: 'aiapbot', code: 'provider_catalog_failed', message: 'down' }], isZh: false, maasOnly: true,
  });
  assert.equal(catalogPending.ready, false);
  assert.equal(catalogPending.catalogState, 'error');
  assert.equal(catalogPending.kind, 'catalog_pending');

  const staleOdModel: ModelDescriptor = {
    id: 'opendesign:happywan', name: 'HappyWan', displayName: 'HappyWan', providerId: 'opendesign-account',
    providerKind: 'opendesign-account', modality: 'video', categories: [], costTier: 'standard', available: true, supportedModes: ['video-extend'],
  };
  const upscalePatch = resolveNodeModeSwitchPatch({
    nodeType: 'image', nodeData: { label: 'I', nodeType: 'image', status: 'idle', mode: 'text-to-image' },
    modeId: 'upscale', models: [staleOdModel], providers: aiapbotOnly, accountStatus: signedIn,
  });
  assert.equal(upscalePatch.model, undefined);
  assert.equal(upscalePatch.providerId, undefined);
  const extendPatch = resolveNodeModeSwitchPatch({
    nodeType: 'video', nodeData: { label: 'V', nodeType: 'video', status: 'idle', mode: 'text-to-video' },
    modeId: 'video-extend', models: [staleOdModel], providers: aiapbotOnly, accountStatus: signedIn, maasOnly: true,
  });
  assert.equal(extendPatch.model, undefined);
  assert.equal(extendPatch.providerId, undefined);

  // R1 regressions: explicit maasOnly=false with [aiapbot, fal], maasOnly=true with [], voiceSource clearing, LF/ case, unpinned LLM, local-agent
  const falProvider: ProviderConfig = { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: true, hasApiKey: true };
  const falModel: ModelDescriptor = { id: 'fal:kling', name: 'Kling', displayName: 'Kling', providerId: 'fal', providerKind: 'fal', modality: 'video', categories: [], costTier: 'standard', available: true, supportedModes: ['image-to-video'] };
  const multiAvail = evaluateCanvasNodeAvailability({
    maasOnly: false, providers: [...aiapbotOnly, falProvider], models: [falModel], accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
    node: { id: 'vf', type: 'video', position: { x: 0, y: 0 }, data: { label: 'VF', nodeType: 'video', status: 'idle', model: 'fal:kling', providerId: 'fal', mode: 'image-to-video' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(multiAvail.ready, true);
  const multiMode = resolveNodeModeSwitchPatch({
    maasOnly: false, nodeType: 'video', nodeData: { label: 'VF', nodeType: 'video', status: 'idle', model: 'fal:kling', providerId: 'fal', mode: 'image-to-video' },
    modeId: 'image-to-video', models: [falModel], providers: [...aiapbotOnly, falProvider], accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
  });
  assert.equal(multiMode.model, undefined);
  const emptyProvBlock = evaluateCanvasNodeAvailability({
    maasOnly: true, providers: [], models: [], accountStatus: null,
    node: { id: 'vb', type: 'video', position: { x: 0, y: 0 }, data: { label: 'VB', nodeType: 'video', status: 'idle', model: 'fal:flux', providerId: 'fal' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(emptyProvBlock.ready, false);
  const emptyProvMode = resolveNodeModeSwitchPatch({
    maasOnly: true, nodeType: 'image', nodeData: { label: 'IB', nodeType: 'image', status: 'idle', mode: 'text-to-image' },
    modeId: 'upscale', models: [], providers: [], accountStatus: null,
  });
  assert.equal(emptyProvMode.providerId, undefined);
  assert.equal(emptyProvMode.model, undefined);
  const audioPatch = resolveNodeModeSwitchPatch({
    maasOnly: true, nodeType: 'audio',
    nodeData: { label: 'A', nodeType: 'audio', status: 'idle', mode: 'text-to-speech', model: 'opendesign:tts', providerId: 'opendesign-account', voiceId: 'Zephyr', speakerVoice: 'Zephyr', voiceSource: 'selected' },
    modeId: 'text-to-speech', models: [], providers: aiapbotOnly, accountStatus: null,
  });
  assert.equal(audioPatch.voiceId, undefined);
  assert.equal(audioPatch.speakerVoice, undefined);
  assert.equal(audioPatch.voiceSource, undefined);
  const upperLfPending = evaluateCanvasNodeAvailability({
    forExecution: true, maasOnly: true, providers: aiapbotOnly, models: [], accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
    node: { id: 'vl', type: 'video', position: { x: 0, y: 0 }, data: { label: 'VL', nodeType: 'video', status: 'idle', model: ' LF/minimax-h3 ' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [{ providerId: 'aiapbot', code: 'provider_catalog_failed', message: 'down' }], isZh: false,
  });
  assert.equal(upperLfPending.ready, false);
  assert.equal(upperLfPending.kind, 'catalog_pending');
  const llmPending = evaluateCanvasNodeAvailability({
    forExecution: true, maasOnly: true, providers: aiapbotOnly, models: [], accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
    node: { id: 'tl', type: 'text', position: { x: 0, y: 0 }, data: { label: 'TL', nodeType: 'text', status: 'idle', mode: 'llm' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [{ providerId: 'aiapbot', code: 'provider_catalog_failed', message: 'down' }], isZh: false,
  });
  assert.equal(llmPending.ready, false);
  assert.equal(llmPending.kind, 'catalog_pending');
  const localAgentAvail = evaluateCanvasNodeAvailability({
    maasOnly: true, providers: aiapbotOnly,
    models: [{ id: 'local-agent/codex', name: 'Codex', displayName: 'Codex', providerId: 'local-agent', providerKind: 'local-agent', modality: 'text', categories: [], costTier: 'standard', available: true }],
    localAgents: [{ id: 'codex', label: 'Codex', bin: 'codex', installed: true, models: [], supportsMcp: true }],
    accountStatus: null,
    node: { id: 'la', type: 'text', position: { x: 0, y: 0 }, data: { label: 'LA', nodeType: 'text', status: 'idle', mode: 'llm', model: 'local-agent/codex', providerId: 'local-agent' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(localAgentAvail.ready, true);

  // 6) Static desktop runtime-config payloads stay aligned with defaultRuntimeConfig and are overridden fail-closed in maasOnly
  for (const name of ['stable.payload.json', 'test.payload.json']) {
    const raw = JSON.parse(await readFile(path.resolve('desktop/config/runtime-config', name), 'utf8'));
    const parsed = payloadSchema.parse(raw);
    const effective = buildEffectiveRuntimeConfig({
      featureFlags: { pricingPageEnabled: parsed.featureFlags?.pricingPageEnabled ?? true, communityContentReady: parsed.featureFlags?.communityContentReady ?? false, hostedSkillsCatalogEnabled: parsed.featureFlags?.hostedSkillsCatalogEnabled ?? true },
      notices: [],
    }, true);
    assert.equal(effective.featureFlags.maasOnly, true, name);
    assert.equal(effective.featureFlags.pricingPageEnabled, false, name);
  }
});

test('Aiapbot preflight blocks TUN Fake-IP (198.18.0.0/15) before billing unless env proxy is enabled', async (t) => {
  assert.equal(isFakeIpV4('198.18.0.46'), true);
  assert.equal(isFakeIpV4('198.19.255.254'), true);
  assert.equal(isFakeIpV4('93.184.216.34'), false);
  assert.equal(isFakeIpV4('127.0.0.1'), false);
  assert.equal(isIpBlocked('198.18.0.1'), true);

  const fakeDns = async () => [{ address: '198.18.0.46', family: 4 }];
  let imgSubmitted = false;
  let imgDispatched = false;
  const imgManifest = [{ id: 'lf/test-img', modality: 'image' as const, displayName: 'Test', supportedModes: ['text-to-image'], pollBudgetMs: 1_000, aliases: [] }];
  await assert.rejects(
    () => generateAiapbotImage({
      model: 'lf/test-img', apiKey: 'test-key', prompt: 'hello',
      beforeDispatch: async () => { imgDispatched = true; },
    }, {
      manifest: imgManifest, env: {}, resolve: fakeDns,
      request: async () => { imgSubmitted = true; return Response.json({ status: 'succeeded', data: [] }); },
    }),
    /TUN Fake-IP address \(198\.18\.0\.0\/15\)/,
  );
  assert.equal(imgDispatched, false);
  assert.equal(imgSubmitted, false);

  let vidSubmitted = false;
  let vidDispatched = false;
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/minimax-h3', apiKey: 'test-key', prompt: 'hello', aspectRatio: '16:9',
      beforeDispatch: async () => { vidDispatched = true; },
    }, new Map(), {
      env: {}, resolve: fakeDns,
      request: async () => { vidSubmitted = true; return Response.json({ id: 'v1', status: 'processing' }, { status: 201 }); },
    }),
    /TUN Fake-IP address \(198\.18\.0\.0\/15\)/,
  );
  assert.equal(vidDispatched, false);
  assert.equal(vidSubmitted, false);

  // Explicit env proxy bypasses local Fake-IP preflight AND is forwarded to downloadResult -> safeDownload (skipping local DNS).
  const dnsMock = t.mock.method(dns, 'lookup', async () => [{ address: '198.18.0.46', family: 4 }]);
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let proxiedSubmit = false;
  let proxiedUrlFetched = false;
  const imgResult = await generateAiapbotImage({
    model: 'lf/test-img', apiKey: 'test-key', prompt: 'hello',
  }, {
    manifest: imgManifest,
    env: { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890' },
    resolve: fakeDns,
    request: async (url) => {
      if (String(url).startsWith('https://cdn.example.com/')) {
        proxiedUrlFetched = true;
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      proxiedSubmit = true;
      return Response.json({ status: 'succeeded', data: [{ url: 'https://cdn.example.com/out.png' }] });
    },
  });
  assert.equal(proxiedSubmit, true);
  assert.equal(proxiedUrlFetched, true);
  assert.equal(imgResult.outputs.length, 1);
  dnsMock.mock.restore();
});

test('Opt cleanups: desktop-proxy populates proxyOptions on early env-proxy return and uppercase AIAPBOT catalog gate works', () => {
  try {
    const readProxy = () => proxyOptions;
    configureCompatibleProxy({});
    assert.equal(readProxy(), undefined);
    const fakeParent = {
      connected: true,
      platform: process.platform,
      env: { OPENTV_DESKTOP_APP: '1', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      on: () => {},
      send: () => {},
    } as unknown as NodeJS.Process;
    installDesktopNetwork(fakeParent);
    assert.equal(readProxy()?.httpsProxy, 'http://127.0.0.1:7890');
  } finally {
    configureCompatibleProxy({});
  }

  const aiapbotOnly: ProviderConfig[] = [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL }];
  const upperPidPending = evaluateCanvasNodeAvailability({
    forExecution: true, maasOnly: true, providers: aiapbotOnly, models: [],
    accountStatus: { signedIn: false, mode: 'byok', connectorInstalled: false, checkedAt: '' },
    node: { id: 'vu', type: 'video', position: { x: 0, y: 0 }, data: { label: 'VU', nodeType: 'video', status: 'idle', providerId: ' AIAPBOT ' } },
    modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [{ providerId: 'aiapbot', code: 'provider_catalog_failed', message: 'down' }], isZh: false,
  });
  assert.equal(upperPidPending.ready, false);
  assert.equal(upperPidPending.kind, 'catalog_pending');
});

test('desktop-proxy covers !setGlobalProxyFromEnv fallback and OPENTV_INSTALL_ENV_PROXY repeat IPC', async (t) => {
  await t.test('falls back to configureCompatibleProxy when setGlobalProxyFromEnv is absent', () => {
    const descriptor = Object.getOwnPropertyDescriptor(http, 'setGlobalProxyFromEnv');
    if (descriptor) Reflect.deleteProperty(http, 'setGlobalProxyFromEnv');
    try {
      configureCompatibleProxy({});
      const readProxy = () => proxyOptions;
      let listenerCount = 0;
      let sent = false;
      const fakeParent = {
        connected: true,
        platform: process.platform,
        env: { OPENTV_DESKTOP_APP: '1', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:7891' },
        on: () => { listenerCount += 1; },
        send: () => { sent = true; },
      } as unknown as NodeJS.Process;
      installDesktopNetwork(fakeParent);
      assert.equal(readProxy()?.httpsProxy, 'http://127.0.0.1:7891');
      assert.equal(listenerCount, 0);
      assert.equal(sent, false);
    } finally {
      if (descriptor) Object.defineProperty(http, 'setGlobalProxyFromEnv', descriptor);
      configureCompatibleProxy({});
    }
  });

  await t.test('OPENTV_INSTALL_ENV_PROXY initial install populates proxyOptions and identical repeat IPC skips reinstall', {
    skip: !('setGlobalProxyFromEnv' in http),
  }, (st) => {
    const api = http as typeof http & { setGlobalProxyFromEnv: (value: NodeJS.ProcessEnv) => () => void };
    let installCalls = 0;
    let restoreCalls = 0;
    st.mock.method(api, 'setGlobalProxyFromEnv', () => {
      installCalls += 1;
      return () => { restoreCalls += 1; };
    });
    try {
      configureCompatibleProxy({});
      const readProxy = () => proxyOptions;
      const env: NodeJS.ProcessEnv = {
        OPENTV_DESKTOP_APP: '1',
        OPENTV_INSTALL_ENV_PROXY: '1',
        HTTPS_PROXY: 'http://127.0.0.1:7892',
        NO_PROXY: 'localhost',
      };
      const fakeParent = Object.assign(new EventEmitter(), {
        connected: true,
        platform: process.platform,
        env,
        send: () => {},
      });
      installDesktopNetwork(fakeParent as unknown as NodeJS.Process);
      assert.equal(env.OPENTV_INSTALL_ENV_PROXY, undefined);
      assert.equal(env.NODE_USE_ENV_PROXY, '1');
      assert.equal(installCalls, 1);
      assert.equal(readProxy()?.httpsProxy, 'http://127.0.0.1:7892');

      fakeParent.emit('message', {
        type: 'opentv:proxy',
        HTTPS_PROXY: 'http://127.0.0.1:7892',
        NO_PROXY: 'localhost',
      });
      assert.equal(installCalls, 1);
      assert.equal(restoreCalls, 0);
      assert.equal(readProxy()?.httpsProxy, 'http://127.0.0.1:7892');
    } finally {
      configureCompatibleProxy({});
    }
  });
});

test('nodeModelAvailability forwards effectiveMaasOnly into videoSpec reconciliation', () => {
  const providers: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true, hasApiKey: true },
    { id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: false, baseUrl: AIAPBOT_BASE_URL },
  ];
  const odVideo: ModelDescriptor = {
    id: 'opendesign:test-video',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'video',
    name: 'Test OD Video',
    displayName: 'Test OD Video',
    categories: ['video'],
    costTier: 'standard',
    supportedModes: ['text-to-video'],
    capabilities: { durations: [8, 12], resolutions: ['1080p'], defaultDuration: 8, defaultResolution: '1080p' },
  };
  const signedIn: AccountStatus = { signedIn: true, mode: 'opendesign', connectorInstalled: true, checkedAt: '' };
  const node = {
    id: 'vspec',
    type: 'video' as const,
    position: { x: 0, y: 0 },
    data: { label: 'V', nodeType: 'video' as const, status: 'idle' as const, mode: 'text-to-video', durationSec: 5, resolution: '720p' },
  };
  const multiAvail = evaluateCanvasNodeAvailability({
    forExecution: true, maasOnly: false, providers, models: [odVideo], accountStatus: signedIn,
    node, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(multiAvail.ready, true);
  assert.deepEqual(multiAvail.videoSpec, { durationSec: 8, resolution: '1080p' });

  const maasAvail = evaluateCanvasNodeAvailability({
    forExecution: true, maasOnly: true, providers, models: [odVideo], accountStatus: signedIn,
    node, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.equal(maasAvail.ready, true);
  assert.deepEqual(maasAvail.videoSpec, { durationSec: 5, resolution: '720p' });
});

test('DockSpecControls clears stale generateAudio on unsupported without redundant writes', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { VideoSpecPopoverContent, resolveVideoAudioOffPatch } = await vite.ssrLoadModule('/src/components/canvas/DockSpecControls.tsx');

  assert.deepEqual(resolveVideoAudioOffPatch('toggle', true), { generateAudio: false });
  assert.deepEqual(resolveVideoAudioOffPatch('toggle', false), { generateAudio: false });
  assert.deepEqual(resolveVideoAudioOffPatch('unsupported', true), { generateAudio: false });
  assert.equal(resolveVideoAudioOffPatch('unsupported', false), undefined);
  assert.equal(resolveVideoAudioOffPatch('unsupported', undefined), undefined);
  assert.equal(resolveVideoAudioOffPatch('always-on', true), undefined);
  assert.equal(resolveVideoAudioOffPatch('always-on', false), undefined);

  const mkModel = (id: string, supportsAudioOutput?: boolean): ModelDescriptor => ({
    id,
    providerId: 'aiapbot',
    providerKind: 'aiapbot',
    modality: 'video',
    name: id,
    displayName: id,
    categories: ['video'],
    costTier: 'standard',
    supportedModes: ['text-to-video'],
    supportsAudioOutput,
  });
  const renderDock = (model: ModelDescriptor, generateAudio?: boolean) => renderToStaticMarkup(
    React.createElement(VideoSpecPopoverContent, {
      isZh: false,
      node: {
        id: 'vdock',
        type: 'video',
        position: { x: 0, y: 0 },
        data: { label: 'V', nodeType: 'video', status: 'idle', generateAudio },
      },
      effectiveModel: model,
      takes: [],
      currentTake: 0,
      isRunning: false,
      onSelectTake: () => {},
      allowedAspectRatios: ['16:9'],
      allowedResolutions: ['720p'],
      invalidUpscale: false,
      allowedDurations: [5],
      onUpdateNode: () => {},
      onSelectAspectRatio: () => {},
    }),
  );

  const unsupportedHtml = renderDock(mkModel('lf/silent-video', false), true);
  assert.match(unsupportedHtml, /<button[^>]*disabled=""[^>]*>On<\/button>/);
  assert.match(unsupportedHtml, /<button(?![^>]*disabled=)[^>]*>Off<\/button>/);

  const alwaysOnHtml = renderDock(mkModel('lf/minimax-h3', true), false);
  assert.match(alwaysOnHtml, /<button(?![^>]*disabled=)[^>]*>On<\/button>/);
  assert.match(alwaysOnHtml, /<button[^>]*disabled=""[^>]*>Off<\/button>/);
});

test('showAccountAction hides sign-in in maasOnly and MCP opentv_account_login preserves MaaS rejection without OpenDesign hint', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { showAccountAction } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  assert.equal(showAccountAction({ runtimeConfig: { featureFlags: { maasOnly: true } }, accountStatus: { signedIn: false }, canLogin: true, canLogout: true }), false);
  assert.equal(showAccountAction({ runtimeConfig: { featureFlags: { maasOnly: false } }, accountStatus: { signedIn: false }, canLogin: true, canLogout: false }), true);
  assert.equal(showAccountAction({ runtimeConfig: { featureFlags: { maasOnly: true } }, accountStatus: { signedIn: true }, canLogin: false, canLogout: true }), true);

  for (const locale of ['en-US', 'zh-CN'] as const) {
    const res = await callOpenTvMcpTool('opentv_account_login', {}, {
      locale,
      skipToolCallTracking: true,
      providers: {
        startAccountLogin: async () => { throw new MissingProviderCredentialsError(maasOnlyAccountDisabledMessage()); },
        listProviderDiagnostics: async () => [],
      },
    } as never);
    assert.equal(res.isError, true);
    const text = res.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
    assert.equal(text, maasOnlyAccountDisabledMessage());
    assert.doesNotMatch(text, /opentv_account_login|OpenDesign/);
  }
  const fallbackRes = await callOpenTvMcpTool('opentv_account_login', {}, {
    locale: 'en-US',
    skipToolCallTracking: true,
    providers: {
      startAccountLogin: async () => { throw new Error('boom'); },
      listProviderDiagnostics: async () => [],
    },
  } as never);
  assert.equal(fallbackRes.isError, true);
  assert.match(fallbackRes.content.map(c => (c.type === 'text' ? c.text : '')).join('\n'), /Local OpenDesign account service unavailable/);
});
