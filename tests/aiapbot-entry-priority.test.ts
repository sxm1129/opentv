import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_DEFAULT_AUDIO_MODEL,
  AIAPBOT_DEFAULT_IMAGE_MODEL,
  AIAPBOT_DEFAULT_TEXT_MODEL,
  AIAPBOT_PRODUCTION_MODELS,
  aiapbotModelDescriptor,
  defaultAiapbotVideoModelId,
} from '../shared/aiapbot-models.ts';
import { selectMediaModel } from '../shared/model-capabilities.ts';
import type { AccountStatus, CanvasNode, ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import {
  evaluateNodeModelAvailability,
  nodeUsesOpenDesignAccount,
  resolveMappedOpenDesignModel,
} from '../web/src/components/canvas/nodeModelAvailability.ts';
import { resolveNodeModeSwitchPatch } from '../web/src/components/canvas/nodeModeSelection.ts';
import { modelDefaults, modelKey, selectTextModels } from '../web/src/platform/models.ts';
import { pickVideoNodeModel } from '../web/src/store/video-node-model.ts';
import {
  needsProviderSetupForAgent,
  needsProviderSetupForNode,
  setupProvider,
} from '../web/src/utils/providerReadiness.ts';

const SIGNED_OUT: AccountStatus = { signedIn: false, mode: 'opendesign', connectorInstalled: false, checkedAt: '2026-01-01T00:00:00.000Z' };
const SIGNED_IN: AccountStatus = { signedIn: true, userId: 'u-1', mode: 'opendesign', connectorInstalled: false, checkedAt: '2026-01-01T00:00:00.000Z' };

const OD_ON: ProviderConfig = { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true };
const OD_OFF: ProviderConfig = { ...OD_ON, enabled: false };
const AIAPBOT_KEYED: ProviderConfig = { id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: true, baseUrl: AIAPBOT_BASE_URL };
const AIAPBOT_KEYLESS: ProviderConfig = { id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, hasApiKey: false, baseUrl: AIAPBOT_BASE_URL };
const ATLAS_KEYED: ProviderConfig = { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, hasApiKey: true };

const mkModel = (overrides: Partial<ModelDescriptor>): ModelDescriptor => ({
  id: 'm',
  name: 'M',
  displayName: 'M',
  providerId: 'aiapbot',
  providerKind: 'aiapbot',
  modality: 'text',
  categories: [],
  costTier: 'standard',
  available: true,
  ...overrides,
});

const CATALOG: ModelDescriptor[] = [
  mkModel({ id: AIAPBOT_DEFAULT_TEXT_MODEL, displayName: 'DeepSeek V4 Flash', modality: 'text' }),
  mkModel({ id: 'atlas-llm', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'text', isDefault: true }),
  mkModel({ id: 'opendesign:director', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'text', isDefault: true }),
  mkModel({ id: AIAPBOT_DEFAULT_IMAGE_MODEL, modality: 'image', categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE'], supportedModes: ['text-to-image', 'image-to-image'] }),
  mkModel({ id: 'atlas-img', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'image', categories: ['TEXT-TO-IMAGE'], supportedModes: ['text-to-image', 'image-to-image'] }),
  mkModel({ id: 'opendesign:img', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'image', categories: ['TEXT-TO-IMAGE'], supportedModes: ['text-to-image', 'image-to-image'], isDefault: true }),
  mkModel({ id: 'lf/minimax-h3', modality: 'video', categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO', 'FIRST-LAST-FRAME'], supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'] }),
  mkModel({ id: 'lf/happywan', modality: 'video', categories: ['TEXT-TO-VIDEO', 'IMAGE-TO-VIDEO', 'REFERENCE-TO-VIDEO', 'VIDEO-TO-VIDEO', 'LIPSYNC'], supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame', 'reference-to-video', 'video-to-video', 'lipsync'] }),
  mkModel({ id: 'atlas-vid', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'video', categories: ['TEXT-TO-VIDEO'], supportedModes: ['text-to-video', 'image-to-video', 'reference-to-video'] }),
  mkModel({ id: 'opendesign:happywan', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'video', categories: ['TEXT-TO-VIDEO'], supportedModes: ['text-to-video', 'image-to-video'], isDefault: true }),
  mkModel({ id: AIAPBOT_DEFAULT_AUDIO_MODEL, modality: 'audio', categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'] }),
  mkModel({ id: 'atlas-aud', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'audio', categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'] }),
  mkModel({ id: 'opendesign:aud', providerId: 'opendesign-account', providerKind: 'opendesign-account', modality: 'audio', categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'], isDefault: true }),
];

const mkNode = (type: CanvasNode['type'], data: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id: 'n-1',
  type,
  position: { x: 0, y: 0 },
  data: { nodeType: type, label: 'N', status: 'idle', ...data },
});

test('S05: needsProviderSetupForAgent unlocks signed-out Aiapbot only with live text model', () => {
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, [OD_OFF, AIAPBOT_KEYED], true, CATALOG), false);
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, [OD_OFF, AIAPBOT_KEYED], true, []), true);
  assert.equal(needsProviderSetupForAgent('opentv-native', SIGNED_OUT, [OD_OFF, AIAPBOT_KEYLESS], true, CATALOG), true);
  assert.equal(
    needsProviderSetupForAgent('opentv-native', SIGNED_OUT, [OD_OFF, AIAPBOT_KEYED], true, [{ ...CATALOG[0]!, available: false }]),
    true,
  );
});

test('S05: unpinned lf/* routes to Aiapbot and never silently falls back to OpenDesign', () => {
  const lfVideo = mkNode('video', { model: 'lf/minimax-h3' });
  const missingProviders = [OD_ON, AIAPBOT_KEYLESS];
  assert.equal(setupProvider(lfVideo, missingProviders), 'Aiapbot');
  assert.equal(needsProviderSetupForNode(lfVideo, SIGNED_IN, missingProviders, true, CATALOG), true);
  assert.equal(
    resolveMappedOpenDesignModel({
      node: lfVideo,
      nodeModality: 'video',
      modelId: 'lf/minimax-h3',
      currentModel: undefined,
      odModelsForModality: CATALOG.filter((m) => m.providerKind === 'opendesign-account' && m.modality === 'video'),
      providers: missingProviders,
      accountStatus: SIGNED_IN,
    }),
    undefined,
  );
  const avail = evaluateNodeModelAvailability({
    node: lfVideo,
    nodeModality: 'video',
    accountStatus: SIGNED_IN,
    providers: missingProviders,
    models: CATALOG.map((m) => m.providerKind === 'aiapbot' ? { ...m, available: false } : m),
    modelsLoaded: true,
    modelsStatus: 'ready',
    modelWarnings: [],
    isZh: false,
  });
  assert.equal(avail.ready, false);
  assert.equal(avail.kind, 'byok_model_unavailable');
  assert.match(avail.reason, /Aiapbot/);

  // Ready Aiapbot overrides OpenDesign for unpinned nodes, while explicit opendesign: stays on OD.
  const readyProviders = [OD_ON, AIAPBOT_KEYED];
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video'), SIGNED_IN, readyProviders), false);
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video', { model: 'opendesign:happywan' }), SIGNED_IN, readyProviders), true);
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video', { providerId: 'opendesign-account' }), SIGNED_IN, readyProviders), true);
});

test('S05: priority is preferred > Aiapbot > AtlasCloud > OpenDesign across all 4 modalities and hostDefaults', () => {
  const allReady = [OD_ON, ATLAS_KEYED, AIAPBOT_KEYED];

  // Text selection (standalone & mounted hostDefaults)
  assert.equal(selectTextModels(CATALOG, allReady, true).selectedModelId, AIAPBOT_DEFAULT_TEXT_MODEL);
  assert.equal(
    selectTextModels(CATALOG, allReady, true, undefined, undefined, undefined, {
      hostDefaults: { text: 'opendesign-account:opendesign:director' },
    }).selectedModelId,
    AIAPBOT_DEFAULT_TEXT_MODEL,
  );
  assert.equal(
    selectTextModels(CATALOG, allReady, true, 'atlas-llm', undefined, undefined, {
      hostDefaults: { text: 'opendesign-account:opendesign:director' },
    }).selectedModelId,
    'atlas-llm',
  );
  assert.equal(
    selectTextModels(CATALOG, [OD_ON], true, undefined, undefined, undefined, {
      hostDefaults: { text: 'opendesign-account:opendesign:director' },
    }).selectedModelId,
    'opendesign:director',
  );

  // modelDefaults across all 4 modalities
  assert.deepEqual(modelDefaults(CATALOG, {}, allReady), {
    text: modelKey(CATALOG[0]!),
    image: modelKey(CATALOG[3]!),
    video: modelKey(CATALOG[6]!),
    audio: modelKey(CATALOG[10]!),
  });
  assert.deepEqual(modelDefaults(CATALOG.filter((m) => m.providerKind !== 'aiapbot'), {}, [OD_ON, ATLAS_KEYED]), {
    text: 'atlascloud:atlas-llm',
    image: 'atlascloud:atlas-img',
    video: 'atlascloud:atlas-vid',
    audio: 'atlascloud:atlas-aud',
  });

  // Video defaults: H3 for t2v/i2v/flf, HappyWan for ref2v/v2v/lipsync, undefined for video-extend
  assert.equal(defaultAiapbotVideoModelId('text-to-video'), 'lf/minimax-h3');
  assert.equal(defaultAiapbotVideoModelId('reference-to-video'), 'lf/happywan');
  assert.equal(defaultAiapbotVideoModelId('video-to-video'), 'lf/happywan');
  assert.equal(defaultAiapbotVideoModelId('lipsync'), 'lf/happywan');
  assert.equal(defaultAiapbotVideoModelId('video-extend'), undefined);
  assert.equal(selectMediaModel(CATALOG, allReady, true, 'image', undefined, 'text-to-image')?.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(selectMediaModel(CATALOG, allReady, true, 'video', undefined, 'text-to-video')?.id, 'lf/minimax-h3');
  assert.equal(selectMediaModel(CATALOG, allReady, true, 'video', undefined, 'reference-to-video')?.id, 'lf/happywan');
  assert.equal(selectMediaModel(CATALOG, allReady, true, 'audio', undefined, 'text-to-speech')?.id, AIAPBOT_DEFAULT_AUDIO_MODEL);

  // Mode switch keeps Aiapbot ahead of OpenDesign when signed in
  const switched = resolveNodeModeSwitchPatch({
    nodeType: 'video',
    nodeData: { nodeType: 'video', label: 'V', status: 'idle', mode: 'text-to-video' },
    modeId: 'reference-to-video',
    models: CATALOG,
    providers: [OD_ON, AIAPBOT_KEYED],
    accountStatus: SIGNED_IN,
  });
  assert.equal(switched.providerId, 'aiapbot');
  assert.equal(switched.model, 'lf/happywan');

  // Never fabricate synthetic video descriptor when catalog is empty
  assert.equal(pickVideoNodeModel([], [AIAPBOT_KEYED], false, undefined, 'image-to-video'), undefined);
});

test('S05 R1: regressions for preferred Aiapbot media, keyed unavailable Aiapbot, lf/ casing, OD modality gate, hostDefaults, and server routing', async (t) => {
  // 1. selectMediaModel preserves explicitly preferred ready Aiapbot models & falls back on incompatible mode
  assert.equal(selectMediaModel(CATALOG, [OD_ON, AIAPBOT_KEYED], true, 'video', 'lf/happywan', 'text-to-video')?.id, 'lf/happywan');
  assert.equal(selectMediaModel(CATALOG, [OD_ON, AIAPBOT_KEYED], true, 'image', AIAPBOT_DEFAULT_IMAGE_MODEL, 'text-to-image')?.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(selectMediaModel(CATALOG, [OD_ON, AIAPBOT_KEYED], true, 'audio', AIAPBOT_DEFAULT_AUDIO_MODEL, 'text-to-speech')?.id, AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(selectMediaModel(CATALOG, [OD_ON, AIAPBOT_KEYED], true, 'video', 'opendesign:happywan', 'text-to-video')?.id, 'opendesign:happywan');
  assert.equal(
    resolveNodeModeSwitchPatch({
      nodeType: 'video',
      nodeData: { nodeType: 'video', label: 'V', status: 'idle', mode: 'text-to-video' },
      modeId: 'reference-to-video',
      models: CATALOG,
      providers: [OD_ON, AIAPBOT_KEYED],
      accountStatus: SIGNED_IN,
      defaultModels: { video: 'lf/minimax-h3' },
    }).model,
    'lf/happywan',
  );

  // 2. Keyed Aiapbot with catalog-unavailable model surfaces model_disabled (not ready: true)
  const unavailH3 = { ...CATALOG.find((m) => m.id === 'lf/minimax-h3')!, available: false, disabledReason: 'Aiapbot catalog request failed.' };
  const unavail = evaluateNodeModelAvailability({
    node: mkNode('video', { model: 'lf/minimax-h3', providerId: 'aiapbot' }),
    nodeModality: 'video',
    currentModel: unavailH3,
    accountStatus: SIGNED_OUT,
    providers: [OD_OFF, AIAPBOT_KEYED],
    models: CATALOG.map((m) => m.id === 'lf/minimax-h3' ? unavailH3 : m),
    modelsLoaded: true,
    modelsStatus: 'ready',
    modelWarnings: [],
    isZh: false,
  });
  assert.equal(unavail.ready, false);
  assert.equal(unavail.kind, 'model_disabled');
  assert.match(unavail.reason, /catalog request failed/i);

  // 3. Ready Aiapbot bypasses OpenDesign missing-modality gate; keyless/uppercase LF/* stays on Aiapbot
  const odTextOnly = CATALOG.filter((m) => !(m.providerKind === 'opendesign-account' && m.modality === 'video'));
  const unpinnedVideo = evaluateNodeModelAvailability({
    node: mkNode('video'),
    nodeModality: 'video',
    accountStatus: SIGNED_IN,
    providers: [OD_ON, AIAPBOT_KEYED],
    models: odTextOnly,
    modelsLoaded: true,
    modelsStatus: 'ready',
    modelWarnings: [],
    isZh: false,
  });
  assert.equal(unpinnedVideo.ready, true);
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video', { model: 'lf/minimax-h3' }), SIGNED_IN, [OD_ON, AIAPBOT_KEYLESS]), false);
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video', { model: 'LF/minimax-h3' }), SIGNED_IN, [OD_ON, AIAPBOT_KEYLESS]), false);
  assert.equal(nodeUsesOpenDesignAccount(mkNode('video', { mode: 'video-extend' }), SIGNED_IN, [OD_ON, AIAPBOT_KEYED]), true);
  assert.equal(setupProvider(mkNode('video', { model: 'LF/minimax-h3' }), [OD_ON, AIAPBOT_KEYLESS]), 'Aiapbot');

  // 4. Mounted selectTextModels keeps hostDefaults disambiguation & stale fallback, while ready Atlas overrides hostDefaults
  const dupA = mkModel({ id: 'model-x', providerId: 'backup-gw', providerKind: 'openai-compatible' });
  const dupB = mkModel({ id: 'model-x', providerId: 'corp-gw', providerKind: 'openai-compatible' });
  assert.equal(
    selectTextModels([dupA, dupB], [], true, 'model-x', undefined, undefined, { hostDefaults: { text: 'corp-gw:model-x' } }).selectedKey,
    'corp-gw:model-x',
  );
  assert.equal(
    selectTextModels(CATALOG, [OD_ON, ATLAS_KEYED], true, undefined, undefined, undefined, { hostDefaults: { text: 'opendesign-account:opendesign:director' } }).selectedModelId,
    'atlas-llm',
  );

  // 5. Server resolveNodeModelBinding & resolveModel respect lf/ case-insensitively and unpinned Aiapbot priority
  const { mkdtemp, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderService } = await import('../server/providers/store.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-s05-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url) === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({
        data: [
          { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
          { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' },
          { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text,image' },
          { id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text' },
        ],
      });
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  });
  const svc = new ProviderService(path.join(dir, 'config.json'));
  await svc.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'atlas-test-key' });
  await svc.upsertProvider({ id: 'aiapbot', enabled: false, apiKey: 'aiapbot-test-key' });
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'text', model: 'lf/deepseek-v4-flash' }),
    { model: 'lf/deepseek-v4-flash', providerId: 'aiapbot' },
  );
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'text', model: 'LF/deepseek-v4-flash' }),
    { model: 'LF/deepseek-v4-flash', providerId: 'aiapbot' },
  );
  await svc.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: 'aiapbot-test-key' });
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'image', model: '' }),
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot' },
  );
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'text', model: '', mode: 'llm' }),
    { model: AIAPBOT_DEFAULT_TEXT_MODEL, providerId: 'aiapbot' },
  );
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'text', model: '' }),
    {},
  );
  assert.equal((await svc.resolveModel('', 'image')).provider.id, 'aiapbot');
  assert.equal((await svc.resolveModel('', 'text')).provider.id, 'aiapbot');
});

test('S05 R2: real Aiapbot aliases never hijack explicit OD/Atlas preferred, aiapbotSkipOd checks mode coverage, and unpinned lf/* media bypasses mediaRequest', async (t) => {
  // 1. Real catalog descriptors carrying HAPPYWAN_ALIASES / H3_ALIASES must not hijack explicit opendesign: or Atlas preferred IDs
  const realHappywan = aiapbotModelDescriptor(AIAPBOT_PRODUCTION_MODELS[0]!, true);
  const realH3 = aiapbotModelDescriptor(AIAPBOT_PRODUCTION_MODELS[1]!, true);
  const atlasHappywan = mkModel({ id: 'alibaba/happywan', providerId: 'atlascloud', providerKind: 'atlascloud', modality: 'video', supportedModes: ['text-to-video', 'image-to-video'] });
  const realCatalog = [realHappywan, realH3, atlasHappywan, ...CATALOG.filter((m) => m.providerKind === 'opendesign-account')];
  assert.equal(selectMediaModel(realCatalog, [OD_ON, AIAPBOT_KEYED], true, 'video', 'opendesign:happywan', 'text-to-video')?.id, 'opendesign:happywan');
  assert.equal(selectMediaModel(realCatalog, [OD_ON, ATLAS_KEYED, AIAPBOT_KEYED], true, 'video', 'alibaba/happywan', 'text-to-video')?.providerId, 'atlascloud');
  assert.equal(selectMediaModel(realCatalog, [OD_ON, AIAPBOT_KEYED], true, 'video', 'lf/happywan', 'text-to-video')?.id, 'lf/happywan');

  // 2. aiapbotSkipOd must NOT hide missing OD modality/mode when Aiapbot lacks a matching available model
  const odNoAudio = CATALOG.filter((m) => !(m.providerKind === 'opendesign-account' && m.modality === 'audio'));
  const sfxMissing = evaluateNodeModelAvailability({
    node: mkNode('audio', { mode: 'text-to-sfx', audioTrackKind: 'sfx' }),
    nodeModality: 'audio',
    accountStatus: SIGNED_IN,
    providers: [OD_ON, AIAPBOT_KEYED],
    models: odNoAudio,
    modelsLoaded: true,
    modelsStatus: 'ready',
    modelWarnings: [],
    isZh: false,
  });
  assert.equal(sfxMissing.ready, false);
  assert.equal(sfxMissing.kind, 'missing_account_modality');

  // 3. Unpinned lf/* media IDs bypass mediaRequest and return { model, providerId: 'aiapbot' } even when Aiapbot is disabled
  const { mkdtemp, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ProviderService } = await import('../server/providers/store.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-s05-r2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const svc = new ProviderService(path.join(dir, 'config.json'));
  await svc.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'atlas-test-key' });
  await svc.upsertProvider({ id: 'aiapbot', enabled: false, apiKey: 'aiapbot-test-key' });
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'video', model: 'LF/minimax-h3' }),
    { model: 'LF/minimax-h3', providerId: 'aiapbot' },
  );
  assert.deepEqual(
    await svc.resolveNodeModelBinding({ nodeType: 'image', model: 'lf/minimax-h3-image-pro' }),
    { model: 'lf/minimax-h3-image-pro', providerId: 'aiapbot' },
  );
});
