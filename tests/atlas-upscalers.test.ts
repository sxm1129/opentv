import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, mock, test } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { ProjectStore } from '../server/projects/store.ts';
import {
  clearAtlasCloudCaches,
  fetchAtlasCloudModels,
  generateAtlasImage,
  generateAtlasVideo,
} from '../server/providers/atlascloud.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { atlasUpscalerForNode, findCuratedModel } from '../shared/model-presets.ts';
import { validateCanvasWorkflowInputs, validateResolvedNodeInputs } from '../shared/node-validation.ts';

const image = 'atlascloud/image-upscaler';
const video = 'atlascloud/video-upscaler';
const request = { apiKey: 'offline', prompt: '', pollIntervalMs: 1 };
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearAtlasCloudCaches();
});

function mockAtlas(outscale = { minimum: 1, maximum: 4 }, targets = ['1080p', '2k'], offline = false) {
  const submissions: Record<string, unknown>[] = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/models')) {
      return Response.json({ data: [{ model: image, type: 'image' }, { model: video, type: 'video' }] });
    }
    if (path.includes('/schema/')) {
      if (offline) return new Response(null, { status: 503 });
      const properties = path.includes('image-upscaler')
        ? { image: {}, outscale }
        : { video: {}, target_resolution: { enum: targets } };
      return Response.json({ components: { schemas: { Input: { properties } } } });
    }
    if (init?.method === 'POST') submissions.push(JSON.parse(String(init.body)));
    return Response.json({ data: { id: 'test', status: 'completed', outputs: ['mock'] } });
  };
  return submissions;
}

for (const offline of [false, true]) {
  test(`OPEND-7200/7201 submit selected scale and target without generic parameters (offline=${offline})`, async () => {
    const submissions = mockAtlas(undefined, undefined, offline);
    for (const outscale of [2, 3, 4]) {
      await generateAtlasImage({ ...request, model: image, referenceImages: ['https://example.org/input'], outscale });
      assert.deepEqual(submissions.pop(), { model: image, image: 'https://example.org/input', outscale });
    }
    for (const resolution of ['1080p', '2K']) {
      await generateAtlasVideo({ ...request, model: video, resolution, video: 'https://example.org/input', duration: 5 });
      assert.deepEqual(submissions.pop(), { model: video, video: 'https://example.org/input', target_resolution: resolution.toLowerCase() });
    }
    for (const resolution of ['2K', '4k']) {
      await assert.rejects(generateAtlasImage({ ...request, model: image, resolution }), /重新选择/);
    }
    for (const resolution of ['480p', '720P']) {
      await assert.rejects(generateAtlasVideo({ ...request, model: video, resolution }), /重新选择/);
    }
    assert.equal(submissions.length, 0);
  });
}

test('OPEND-7200/7201 the dock and provider honor stricter live schema limits', async () => {
  const submissions = mockAtlas({ minimum: 2, maximum: 3 }, ['2k']);
  const models = await fetchAtlasCloudModels(request);
  assert.deepEqual(models.find(model => model.id === image)?.capabilities?.outscales, [2, 3]);
  assert.deepEqual(models.find(model => model.id === video)?.capabilities?.resolutions, ['2k']);
  await assert.rejects(generateAtlasImage({ ...request, model: image, extraParams: { outscale: 4 } }), /重新选择/);
  await assert.rejects(generateAtlasVideo({ ...request, model: video, resolution: '1080p' }), /重新选择/);
  assert.equal(submissions.length, 0);
});

test('OPEND-7200/7201 preserve unsupported saved values and reject them before execution', () => {
  for (const [model, resolution] of [[image, '2K'], ['upscale-image', '4K'], [video, '720p'], ['upscale-video', '480p']]) {
    const type = model.includes('image') ? 'image' : 'video';
    const data = { label: type, nodeType: type, status: 'idle', mode: 'upscale', model, resolution } as const;
    const preset = findCuratedModel(model)!;
    const mapped = { ...preset, providerKind: 'opendesign-account' as const };
    const selected = atlasUpscalerForNode(type, data, [mapped]);
    assert.equal(selected, preset);
    assert.equal(selected, atlasUpscalerForNode(type, { ...data, model: preset.id }));
    assert.deepEqual(reconcileNodeParamsForModel(type, data, selected), {});
    const issue = validateResolvedNodeInputs({
      node: { id: type, type, position: { x: 0, y: 0 }, data },
      combinedPrompt: '', directImageCount: 1, directVideoCount: 1, directAudioCount: 0,
      hasDirectFirstFrame: false, hasDirectLastFrame: false,
    });
    assert.match(issue?.message ?? '', /重新选择/);
  }
});

test('OPEND-7200/7201 implicit models and restricted schemas block the entire workflow before upstream generation', async context => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const submissions = mockAtlas();
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: request.apiKey });
  await service.listModels({ providerId: 'atlascloud' });
  const refreshed = mockAtlas({ minimum: 2, maximum: 3 }, ['2k']);
  const models = await service.listModels({ providerId: 'atlascloud', refresh: true });
  const store = new ProjectStore(root);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  for (const type of ['image', 'video'] as const) {
    const { project, canvas } = await store.createProject({ name: type });
    const source = await store.addNode(project.id, canvas.id, {
      type, data: { prompt: 'grid', mode: `text-to-${type}` },
    });
    const target = await store.addNode(project.id, canvas.id, {
      type, data: { providerId: 'atlascloud', mode: 'upscale', resolution: type === 'image' ? '2K' : '720p' },
    });
    await store.connectNodes(project.id, canvas.id, { source: source.node.id, target: target.node.id });
    const run = () => executor.runWorkflow(project.id, canvas.id, { all: true });
    await assert.rejects(run(), /重新选择/);
    const data = type === 'image' ? { model: image, outscale: 4, resolution: undefined } : { model: video, resolution: '1080p' };
    const updated = await store.updateNode(project.id, canvas.id, target.node.id, { data });
    assert.equal(validateCanvasWorkflowInputs(updated.canvas, undefined, 'zh-CN', [], models)?.code, 'upscale_invalid_spec');
    await assert.rejects(run(), /重新选择/);
  }
  assert.deepEqual([...submissions, ...refreshed], []);
  await service.upsertProvider({ id: 'atlascloud', apiKey: '' });
  for (const model of ['upscale-image', 'upscale-video']) {
    const nodeType = model === 'upscale-image' ? 'image' : 'video';
    const binding = await service.resolveNodeModelBinding({ nodeType, model, mode: 'upscale', resolution: '720p' });
    assert.deepEqual(binding, { model, providerId: 'atlascloud' });
  }
});
