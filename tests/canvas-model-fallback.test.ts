import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FALLBACK_IMAGE_EDIT_MODEL_PRESET,
  FALLBACK_IMAGE_MODEL_PRESET,
  FALLBACK_VIDEO_MODEL_PRESET,
  FALLBACK_VIDEO_T2V_MODEL_PRESET,
  resolveUnsupportedMediaFallback,
} from '../shared/account-models.ts';
import { pickPreferredOpenDesignModel } from '../shared/model-capabilities.ts';
import { speechVoiceState } from '../shared/speech-voices.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import type { CanvasNode, ModelDescriptor, ProviderConfig } from '../shared/types.ts';
import { loadGraphModels } from '../server/projects/account-models.ts';
import type { ProviderService } from '../server/providers/store.ts';

const OD_PROVIDER: ProviderConfig = {
  id: 'opendesign-account',
  name: 'OpenDesign',
  kind: 'opendesign-account',
  enabled: true,
  hasApiKey: false,
};

const ATLAS_NO_KEY: ProviderConfig = {
  id: 'atlascloud',
  name: 'AtlasCloud',
  kind: 'atlascloud',
  enabled: true,
  hasApiKey: false,
};

const OD_MODELS: ModelDescriptor[] = [
  {
    id: 'opendesign:gpt-image-2',
    name: 'GPT Image 2.0',
    displayName: 'GPT Image 2.0',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'image',
    costTier: 'standard',
    categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE'],
  },
  {
    id: 'opendesign:gpt-image-2.6-flare',
    name: 'GPT Image 2.6 Flare',
    displayName: 'GPT Image 2.6 Flare',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'image',
    costTier: 'standard',
    categories: ['TEXT-TO-IMAGE', 'IMAGE-TO-IMAGE'],
  },
  {
    id: 'opendesign:seedream-5.0-pro',
    name: 'Seedream 5.0 Pro',
    displayName: 'Seedream 5.0 Pro',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'image',
    costTier: 'standard',
    categories: ['TEXT-TO-IMAGE'],
  },
  {
    id: 'opendesign:happywan',
    name: 'HappyWan',
    displayName: 'HappyWan',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'video',
    costTier: 'standard',
    categories: ['IMAGE-TO-VIDEO', 'TEXT-TO-VIDEO'],
  },
  {
    id: 'opendesign:magi-2',
    name: 'Magi-2',
    displayName: 'Magi-2',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account',
    modality: 'video',
    costTier: 'standard',
    categories: ['IMAGE-TO-VIDEO', 'TEXT-TO-VIDEO'],
  },
];

test('pickPreferredOpenDesignModel prefers GPT Image 2.6 Flare for images and HappyWan for videos', () => {
  const img = pickPreferredOpenDesignModel(
    'image',
    OD_MODELS.filter((m) => m.modality === 'image'),
  );
  assert.equal(img?.id, 'opendesign:gpt-image-2.6-flare');

  const vid = pickPreferredOpenDesignModel(
    'video',
    OD_MODELS.filter((m) => m.modality === 'video'),
  );
  assert.equal(vid?.id, 'opendesign:happywan');
});

test('resolveUnsupportedMediaFallback maps unsupported image models to GPT Image 2.6 and video models to HappyWan when signed in', () => {
  const opts = { models: OD_MODELS, providers: [OD_PROVIDER, ATLAS_NO_KEY], signedIn: true };

  // External LibTV / unsupported template image models -> GPT Image 2.6 Flare
  for (const model of ['nebula-ultra', 'lib-image-2.5-s', 'libtv/image', 'google/nano-banana-3/text-to-image']) {
    const patch = resolveUnsupportedMediaFallback('image', { model }, opts);
    assert.equal(patch?.model, 'opendesign:gpt-image-2.6-flare', `expected image fallback for ${model}`);
    assert.equal(patch?.providerId, 'opendesign-account');
  }

  // Supported template image model -> stays untouched
  assert.equal(
    resolveUnsupportedMediaFallback('image', { model: 'doubao-seedream-5-0-pro' }, opts),
    undefined,
  );

  // External LibTV / unsupported template video models -> HappyWan
  for (const model of ['star-video2.5', 'wanx3.0', 'star-video2.5-draft']) {
    const patch = resolveUnsupportedMediaFallback('video', { model }, opts);
    assert.equal(patch?.model, 'opendesign:happywan', `expected video fallback for ${model}`);
    assert.equal(patch?.providerId, 'opendesign-account');
  }

  // Explicitly pinned opendesign:* / BYOK / specialized modes stay untouched
  assert.equal(
    resolveUnsupportedMediaFallback('video', { model: 'opendesign:kling-4.5-preview' }, opts),
    undefined,
  );
  assert.equal(
    resolveUnsupportedMediaFallback('image', { model: 'google/nano-banana-3/text-to-image', providerId: 'atlascloud' }, opts),
    undefined,
  );
  assert.equal(
    resolveUnsupportedMediaFallback('video', { model: 'veed/lipsync', mode: 'lipsync' }, opts),
    undefined,
  );
});

test('resolveUnsupportedMediaFallback maps unrecognized external models to GPT Image 2.6 / HappyWan presets when signed out', () => {
  const opts = { models: [], providers: [ATLAS_NO_KEY], signedIn: false };

  assert.equal(
    resolveUnsupportedMediaFallback('image', { model: 'libtv/image' }, opts)?.model,
    FALLBACK_IMAGE_MODEL_PRESET,
  );
  const editFallback = resolveUnsupportedMediaFallback('image', { model: 'libtv/image', mode: 'image-to-image' }, opts);
  assert.equal(editFallback?.model, FALLBACK_IMAGE_EDIT_MODEL_PRESET);
  const editCurated = findCuratedModel(FALLBACK_IMAGE_EDIT_MODEL_PRESET);
  assert.ok(editCurated, 'image-to-image fallback preset must exist in CURATED_MODELS');
  assert.ok(editCurated.supportedModes?.includes('image-to-image'));

  assert.equal(
    resolveUnsupportedMediaFallback('video', { model: 'star-video2.5' }, opts)?.model,
    FALLBACK_VIDEO_MODEL_PRESET,
  );
  assert.equal(
    resolveUnsupportedMediaFallback('video', { model: 'wanx3.0', mode: 'text-to-video' }, opts)?.model,
    FALLBACK_VIDEO_T2V_MODEL_PRESET,
  );
  // Video-to-video must not rebind to an I2V-only preset when no V2V target exists in catalog
  assert.equal(
    resolveUnsupportedMediaFallback('video', { model: 'star-video2.5', mode: 'video-to-video' }, opts),
    undefined,
  );
  // Known curated AtlasCloud models remain untouched when signed out
  assert.equal(
    resolveUnsupportedMediaFallback('image', { model: 'google/nano-banana-3/text-to-image' }, opts),
    undefined,
  );
});

test('resolveUnsupportedMediaFallback preserves enabled BYOK compatible models even when signed into OpenDesign', () => {
  const customProvider: ProviderConfig = {
    id: 'custom-compat',
    name: 'Custom Studio',
    kind: 'openai-compatible',
    enabled: true,
    hasApiKey: true,
    baseUrl: 'https://api.example.com/v1',
  };
  const customImageModel: ModelDescriptor = {
    id: 'custom-flux-pro',
    name: 'Custom Flux Pro',
    displayName: 'Custom Flux Pro',
    providerId: 'custom-compat',
    providerKind: 'openai-compatible',
    modality: 'image',
    costTier: 'standard',
    categories: ['TEXT-TO-IMAGE'],
  };
  const patch = resolveUnsupportedMediaFallback(
    'image',
    { model: 'custom-flux-pro' },
    { models: [...OD_MODELS, customImageModel], providers: [OD_PROVIDER, ATLAS_NO_KEY, customProvider], signedIn: true },
  );
  assert.equal(patch, undefined);
});

test('resolveUnsupportedMediaFallback preserves all documented local H3 model aliases', () => {
  const localAliases = ['local/h3', 'local-h3', 'local-h3-ref', 'local-h3-image', 'minimax-h3-local'];
  for (const signedIn of [true, false]) {
    const opts = {
      models: signedIn ? OD_MODELS : [],
      providers: signedIn ? [OD_PROVIDER, ATLAS_NO_KEY] : [ATLAS_NO_KEY],
      signedIn,
    };
    for (const model of localAliases) {
      assert.equal(
        resolveUnsupportedMediaFallback('video', { model }, opts),
        undefined,
        `expected local video alias ${model} to remain untouched (signedIn=${signedIn})`,
      );
      assert.equal(
        resolveUnsupportedMediaFallback('image', { model }, opts),
        undefined,
        `expected local image alias ${model} to remain untouched (signedIn=${signedIn})`,
      );
    }
  }
});

test('loadGraphModels skips signed-in template substitution when media_catalog_failed warning is active', async () => {
  const fakeService = {
    listProviders: async () => [OD_PROVIDER, ATLAS_NO_KEY],
    getAccountStatus: async () => ({ signedIn: true }),
    listModelsWithWarnings: async () => ({
      models: OD_MODELS,
      warnings: [
        {
          providerId: 'opendesign-account',
          code: 'media_catalog_failed',
          message: 'Upstream media catalog unavailable',
        },
      ],
    }),
    mediaCatalog: async () => () => ({ model: '', providerId: undefined, entry: undefined, conflict: false }),
    getUserSettings: async () => ({ defaultModels: {} }),
  } as unknown as ProviderService;

  const graph = await loadGraphModels(fakeService, [], { allowFallbackOnly: true });
  assert.ok(graph);

  const imageData = { model: 'libtv/image' };
  graph.bind('image', imageData, true, true);
  assert.equal(imageData.model, 'libtv/image', 'must not rebind image node when media_catalog_failed');

  const videoData = { model: 'star-video2.5' };
  graph.bind('video', videoData, true, true);
  assert.equal(videoData.model, 'star-video2.5', 'must not rebind video node when media_catalog_failed');
});

test('loadGraphModels preserves local H3 aliases during signed-in template binding', async () => {
  const fakeService = {
    listProviders: async () => [OD_PROVIDER, ATLAS_NO_KEY],
    getAccountStatus: async () => ({ signedIn: true }),
    listModelsWithWarnings: async () => ({ models: OD_MODELS, warnings: [] }),
    mediaCatalog: async () => () => ({ model: '', providerId: undefined, entry: undefined, conflict: false }),
    getUserSettings: async () => ({ defaultModels: {} }),
  } as unknown as ProviderService;

  const graph = await loadGraphModels(fakeService, [], { allowFallbackOnly: true });
  assert.ok(graph);

  const localVideo: { model: string; providerId?: string } = { model: 'local-h3' };
  graph.bind('video', localVideo, true, true);
  assert.equal(localVideo.model, 'local-h3');
  assert.equal(localVideo.providerId, undefined);

  const localAlias: { model: string; providerId?: string } = { model: 'minimax-h3-local' };
  graph.bind('video', localAlias, true, true);
  assert.equal(localAlias.model, 'minimax-h3-local');
  assert.equal(localAlias.providerId, undefined);

  const localImage: { model: string; providerId?: string } = { model: 'local-h3-image' };
  graph.bind('image', localImage, true, true);
  assert.equal(localImage.model, 'local-h3-image');
  assert.equal(localImage.providerId, undefined);
});

test('OPEND-7524: unsupported audio respects task, voice history and provider pins', () => {
  const speech: ModelDescriptor = { ...OD_MODELS[0], id: 'opendesign:tts', modality: 'audio',
    categories: ['TEXT-TO-SPEECH'], capabilities: { voices: ['Alice'], defaultVoice: 'Alice' } };
  const bgm = { ...speech, id: 'opendesign:music', categories: ['TEXT-TO-MUSIC'], capabilities: {} };
  const opts = { models: [bgm, speech], providers: [OD_PROVIDER], signedIn: true };
  const data = { model: 'libtv/audio' };
  const patch = resolveUnsupportedMediaFallback('audio', data, opts);
  assert.equal(patch?.model, speech.id);
  assert.equal(patch?.voiceId, 'Alice');
  assert.equal(patch?.speakerVoice, 'Alice');
  assert.equal(resolveUnsupportedMediaFallback('audio', { ...data, audioTrackKind: 'bgm' }, opts)?.model, bgm.id);
  const old = { ...data, voiceId: 'existing' };
  const unknown = { ...speech, capabilities: {} };
  const migrated = resolveUnsupportedMediaFallback('audio', old, { ...opts, models: [unknown] });
  assert.equal(migrated?.voiceId, 'existing');
  assert.ok(speechVoiceState(unknown, { ...old, ...migrated }).blocked);
  assert.equal(resolveUnsupportedMediaFallback('audio', { ...data, providerId: 'custom' }, opts), undefined);
  assert.equal(resolveUnsupportedMediaFallback('audio', data, { ...opts, signedIn: false }), undefined);
});

test('OPEND-7524: template preserves custom audio routes and resolves account aliases', async () => {
  const studio: ProviderConfig = { ...ATLAS_NO_KEY, kind: 'openai-compatible', id: 'studio', hasApiKey: true };
  const tts: ModelDescriptor = { ...OD_MODELS[0], id: 'opendesign:byteplus-tts-2', modality: 'audio', categories: ['TEXT-TO-SPEECH'] };
  const custom = { ...tts, id: 'private-dubber', providerId: studio.id, providerKind: studio.kind };
  const graph = await loadGraphModels({
    listProviders: async () => [OD_PROVIDER, studio], getAccountStatus: async () => ({ signedIn: true }),
    listModelsWithWarnings: async (opts?: { providerId?: string }) => ({ models: opts?.providerId ? [tts] : [tts, custom], warnings: [] }),
    mediaCatalog: async () => () => ({}), getUserSettings: async () => ({}),
  } as unknown as ProviderService, [], { allowFallbackOnly: true });
  const nodes = [custom.id, 'studio/private-dubber', 'libtv-tts'].map((model): CanvasNode => ({
    id: model, type: 'audio', position: { x: 0, y: 0 }, data: { label: model, nodeType: 'audio', status: 'idle', model },
  }));
  graph!.bindTemplate({ nodes, edges: [] });
  assert.deepEqual(nodes.map(n => n.data.model), [custom.id, 'studio/private-dubber', tts.id]);
});

test('OPEND-7499: template routes mixed legacy and frame inputs by actual reference capacity', async () => {
  const models = OD_MODELS.map(m => m.modality === 'video' ? { ...m,
    supportedModes: ['reference-to-video'], capabilities: { maxInputImages: m.id.endsWith('happywan') ? 1 : 4 },
  } : m);
  const graph = await loadGraphModels({
    listProviders: async () => [OD_PROVIDER], getAccountStatus: async () => ({ signedIn: true }),
    listModelsWithWarnings: async () => ({ models, warnings: [] }),
    mediaCatalog: async () => () => ({}), getUserSettings: async () => ({}),
  } as unknown as ProviderService, [], { allowFallbackOnly: true });
  assert.ok(graph);
  const nodes = ['a', 'b', 'v'].map((id): CanvasNode => ({
    id, type: id === 'v' ? 'video' : 'image', position: { x: 0, y: 0 },
    data: { label: id, nodeType: id === 'v' ? 'video' : 'image', status: 'idle', model: id === 'v' ? 'star-video2' : 'libtv/image', prompt: 'shot' },
  }));
  for (const handles of [['in', 'in'], ['first_frame', 'ref_image'], ['ref_image', 'ref_image']]) {
    const canvas = { nodes: structuredClone(nodes), edges: handles.map((targetHandle, i) =>
      ({ id: String(i), source: nodes[i].id, target: 'v', targetHandle })) };
    graph.bindTemplate(canvas);
    assert.equal(canvas.nodes[2].data.mode, 'reference-to-video');
    assert.equal(canvas.nodes[2].data.model, 'opendesign:magi-2');
    assert.equal(canvas.edges.length, 2);
  }
  const both = models.map(m => ({ ...m, capabilities: { maxInputImages: 4 } }));
  assert.equal(resolveUnsupportedMediaFallback('video', { model: 'magi-2' }, {
    signedIn: true, models: both, providers: [OD_PROVIDER], referenceCount: 2,
  })?.model, 'opendesign:magi-2');
  const still = structuredClone(nodes[0]);
  Object.assign(still.data, { status: 'completed', prompt: '', outputAssets: ['a.png', 'b.png'].map(relativePath => ({ kind: 'image', relativePath })) });
  const clip = structuredClone(nodes[2]);
  graph.bindTemplate({ nodes: [still, clip], edges: [{ id: 'both', source: still.id, target: clip.id }] });
  assert.equal(clip.data.mode, 'reference-to-video');
  nodes[2].data.mode = 'image-to-video';
  graph.bindTemplate({ nodes, edges: nodes.slice(0, 2).map(n => ({ id: n.id, source: n.id, target: 'v' })) });
  assert.equal(nodes[2].data.mode, 'image-to-video');
});
