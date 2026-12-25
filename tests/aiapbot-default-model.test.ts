import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { AgentRuntime } from '../server/agents/runtime.ts';
import { bindNewNodeModel, reconcileAiapbotImageAspect } from '../server/projects/account-models.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { createWorkflowProviderAdapter, ModelUnavailableError, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { installRunNodeErrorPersistence } from '../server/workflows/preflight-node-error.ts';
import {
  AIAPBOT_BASE_URL,
  AIAPBOT_DEFAULT_AUDIO_MODEL,
  AIAPBOT_DEFAULT_IMAGE_MODEL,
  AIAPBOT_DEFAULT_TEXT_MODEL,
} from '../shared/aiapbot-models.ts';
import type { CanvasNodeData } from '../shared/types.ts';

const KEY = 'test-aiapbot-default-key';

async function serviceWithCatalog(t: TestContext, rows: Array<Record<string, string>>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-default-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(path.join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: rows });
    if (url.includes('/models/')) return Response.json({ data: { capabilities: {} } });
    throw new Error(`unexpected ${url}`);
  });
  return service;
}

test('omitted Aiapbot image and audio models resolve to live catalog defaults', async (t) => {
  const service = await serviceWithCatalog(t, [
    { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text' },
    { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', input_modality: 'text' },
    { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text' },
  ]);
  const image = await service.resolveModel(undefined, 'image', 'aiapbot');
  assert.equal(image.provider.id, 'aiapbot');
  assert.equal(image.model.id, AIAPBOT_DEFAULT_IMAGE_MODEL);
  const audio = await service.resolveModel(undefined, 'audio', 'aiapbot');
  assert.equal(audio.provider.id, 'aiapbot');
  assert.equal(audio.model.id, 'lf/cosyvoice-v3.5-flash');
});

test('omitted image aspect becomes auto when the Aiapbot model only supports auto', async (t) => {
  const service = await serviceWithCatalog(t, [
    { id: 'lf/gpt-image-2', output_modality: 'image', input_modality: 'text' },
    { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text' },
  ]);
  const autoOnly: Partial<CanvasNodeData> = { model: 'lf/gpt-image-2', providerId: 'aiapbot' };
  await bindNewNodeModel(service, 'image', autoOnly, {});
  assert.equal(autoOnly.aspectRatio, 'auto');
  const portrait: Partial<CanvasNodeData> = { model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot' };
  await bindNewNodeModel(service, 'image', portrait, {});
  assert.equal(portrait.aspectRatio, undefined);
  const explicit: Partial<CanvasNodeData> = { model: 'lf/gpt-image-2', providerId: 'aiapbot', aspectRatio: '9:16' };
  await bindNewNodeModel(service, 'image', explicit, {});
  assert.equal(explicit.aspectRatio, '9:16');
  const switched: Partial<CanvasNodeData> = { model: 'lf/gpt-image-2', providerId: 'aiapbot' };
  await reconcileAiapbotImageAspect(service, { model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot', aspectRatio: '9:16' }, switched, false);
  assert.equal(switched.aspectRatio, 'auto');
  const kept: Partial<CanvasNodeData> = { model: 'lf/gpt-image-2', providerId: 'aiapbot', aspectRatio: '9:16' };
  await reconcileAiapbotImageAspect(service, { model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot', aspectRatio: '9:16' }, kept, true);
  assert.equal(kept.aspectRatio, '9:16');
});

test('batch_build_workflow sets auto aspect for Aiapbot image models that only support auto', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({
    projectsRoot: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    transport: 'stdio',
  });
  await deps.providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await deps.providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/gpt-image-2', output_modality: 'image', input_modality: 'text' },
        { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text' },
      ] });
    }
    if (url.includes('/models/')) return Response.json({ data: { capabilities: {} } });
    throw new Error(`unexpected ${url}`);
  });
  const created = await callOpenTvMcpTool('opentv_create_project', { name: 'BatchAspect', aspectRatio: '9:16' }, deps);
  const projectId = (created.structuredContent as { project: { id: string } }).project.id;
  const built = await callOpenTvMcpTool('opentv_batch_build_workflow', {
    projectId,
    nodes: [
      { id: 'auto-only', type: 'image', prompt: 'draw', model: 'lf/gpt-image-2', providerId: 'aiapbot' },
      { id: 'portrait', type: 'image', prompt: 'draw', model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot' },
      { id: 'explicit', type: 'image', prompt: 'draw', model: 'lf/gpt-image-2', providerId: 'aiapbot', aspectRatio: '9:16' },
    ],
  }, deps);
  const nodes = ((built.structuredContent as { canvas: { nodes: Array<{ id: string; data: CanvasNodeData }> } }).canvas.nodes);
  assert.equal(nodes.find((node) => node.id === 'auto-only')?.data.aspectRatio, 'auto');
  assert.equal(nodes.find((node) => node.id === 'portrait')?.data.aspectRatio, undefined);
  assert.equal(nodes.find((node) => node.id === 'explicit')?.data.aspectRatio, '9:16');
});

test('agent canvas tools persist auto aspect for auto-only Aiapbot image models', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-agent-aspect-'));
  t.mock.property(process, 'env', {
    HOME: home, USERPROFILE: home, OPENTV_TELEMETRY: '0', OPENTV_PI_AGENT: '0',
  });
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(home, 'projects'));
  const providers = new ProviderService(path.join(home, 'config.json'));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/gpt-image-2', output_modality: 'image', input_modality: 'text' },
        { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text' },
      ] });
    }
    if (url.includes('/models/')) return Response.json({ data: { capabilities: {} } });
    throw new Error(`unexpected ${url}`);
  });
  const { project } = await store.createProject({ name: 'AgentAspect', aspectRatio: '9:16' });
  const runtime = new AgentRuntime({ projectStore: store, providers });
  const session = await runtime.createSession(project.id);
  const created = await runtime.executeNativeTool(session, 'create_canvas_node', {
    type: 'image', title: 'AutoOnly', model: 'lf/gpt-image-2', providerId: 'aiapbot', prompt: 'draw',
  }) as { nodeId: string };
  const added = await runtime.executeNativeTool(session, 'add_node', {
    type: 'image', label: 'Added', model: 'lf/gpt-image-2', providerId: 'aiapbot', prompt: 'draw',
  }) as { addedNode: { id: string } };
  const explicit = await runtime.executeNativeTool(session, 'create_canvas_node', {
    type: 'image', title: 'Portrait', model: 'lf/gpt-image-2', providerId: 'aiapbot', prompt: 'draw', aspectRatio: '9:16',
  }) as { nodeId: string };
  const portrait = await runtime.executeNativeTool(session, 'create_canvas_node', {
    type: 'image', title: 'H3', model: AIAPBOT_DEFAULT_IMAGE_MODEL, providerId: 'aiapbot', prompt: 'draw',
  }) as { nodeId: string };
  await runtime.executeNativeTool(session, 'batch_build_workflow', {
    nodes: [{ id: 'batch-auto', type: 'image', prompt: 'draw', model: 'lf/gpt-image-2', providerId: 'aiapbot' }],
  });
  await runtime.executeNativeTool(session, 'update_canvas_node', {
    nodeId: portrait.nodeId, model: 'lf/gpt-image-2', providerId: 'aiapbot',
  });
  const nodes = (await store.getCanvas(project.id)).nodes;
  assert.equal(nodes.find((node) => node.id === created.nodeId)?.data.aspectRatio, 'auto');
  assert.equal(nodes.find((node) => node.id === added.addedNode.id)?.data.aspectRatio, 'auto');
  assert.equal(nodes.find((node) => node.id === explicit.nodeId)?.data.aspectRatio, '9:16');
  assert.equal(nodes.find((node) => node.id === portrait.nodeId)?.data.aspectRatio, 'auto');
  assert.equal(nodes.find((node) => node.id === 'batch-auto')?.data.aspectRatio, 'auto');
});

test('add_node rejects an Aiapbot model that the live catalog does not list', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-missing-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = createDefaultMcpDeps({
    projectsRoot: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    transport: 'stdio',
  });
  await deps.providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await deps.providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', input_modality: 'text' },
      ] });
    }
    throw new Error(`unexpected ${url}`);
  });
  const created = await callOpenTvMcpTool('opentv_create_project', { name: 'MissingAudio', aspectRatio: '9:16' }, deps);
  const projectId = (created.structuredContent as { project: { id: string } }).project.id;
  const added = await callOpenTvMcpTool('opentv_add_node', {
    projectId, type: 'audio', prompt: 'hi', model: 'lf/voxcpm2', providerId: 'aiapbot',
  }, deps);
  assert.equal(added.isError, true);
  assert.equal(added.content[0]?.text, 'Aiapbot model lf/voxcpm2 is not available. Choose an available Aiapbot model.');
  assert.equal(added.structuredContent?.code, 'model_unavailable');
  assert.equal(added.structuredContent?.modelId, 'lf/voxcpm2');
  const canvas = await deps.projectStore.getCanvas(projectId);
  assert.equal(canvas.nodes.length, 0);
  const fallback = await callOpenTvMcpTool('opentv_add_node', {
    projectId, type: 'audio', prompt: 'hi',
  }, deps);
  assert.equal(fallback.isError, undefined);
  assert.equal((fallback.structuredContent as { node: { data: { model: string } } }).node.data.model, 'lf/cosyvoice-v3.5-flash');
  const nodeId = (fallback.structuredContent as { node: { id: string } }).node.id;
  const updated = await callOpenTvMcpTool('opentv_update_node', {
    projectId, nodeId, model: 'lf/voxcpm2', providerId: 'aiapbot',
  }, deps);
  assert.equal(updated.isError, true);
  assert.equal(updated.content[0]?.text, 'Aiapbot model lf/voxcpm2 is not available. Choose an available Aiapbot model.');
  assert.equal(updated.structuredContent?.code, 'model_unavailable');
  assert.equal((await deps.projectStore.getCanvas(projectId)).nodes[0]?.data.model, 'lf/cosyvoice-v3.5-flash');
  const batched = await callOpenTvMcpTool('opentv_batch_build_workflow', {
    projectId,
    nodes: [{ id: 'missing-audio', type: 'audio', prompt: 'hi', model: 'lf/voxcpm2', providerId: 'aiapbot' }],
  }, deps);
  assert.equal(batched.isError, true);
  assert.equal(batched.structuredContent?.code, 'model_unavailable');
  assert.equal((await deps.projectStore.getCanvas(projectId)).nodes.some((node) => node.id === 'missing-audio'), false);
  const saved = await deps.projectStore.getCanvas(projectId);
  const pinned = saved.nodes.map((node) => node.id === nodeId
    ? { ...node, data: { ...node.data, model: 'lf/voxcpm2', providerId: 'aiapbot' } }
    : node);
  await assert.rejects(
    () => deps.projectStore.mutateCanvas(projectId, saved.id, () => ({ patch: { nodes: pinned }, meta: undefined })),
    (error: unknown) => error instanceof ModelUnavailableError && error.modelId === 'lf/voxcpm2',
  );
  assert.equal((await deps.projectStore.getCanvas(projectId)).nodes[0]?.data.model, 'lf/cosyvoice-v3.5-flash');
  await deps.projectStore.mutateCanvas(projectId, saved.id, () => ({ patch: { nodes: saved.nodes }, meta: undefined }));
  await assert.rejects(
    () => deps.projectStore.createCanvas(projectId, {
      name: 'Missing',
      nodes: [{
        id: 'missing-audio', type: 'audio', position: { x: 0, y: 0 },
        data: { label: 'A', nodeType: 'audio', status: 'idle', prompt: 'hi', model: 'lf/voxcpm2', providerId: 'aiapbot' },
      }],
    }),
    (error: unknown) => error instanceof ModelUnavailableError && error.modelId === 'lf/voxcpm2',
  );
});

test('failed preflight marks a saved unavailable Aiapbot node as error', async (t) => {
  installRunNodeErrorPersistence();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-preflight-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(dir, 'projects'));
  const providers = new ProviderService(path.join(dir, 'config.json'));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', input_modality: 'text' },
      ] });
    }
    throw new Error(`unexpected ${url}`);
  });
  const { project, canvas } = await store.createProject({ name: 'PreflightError', aspectRatio: '9:16' });
  await store.addNode(project.id, canvas.id, {
    id: 'voice', type: 'audio', data: { prompt: 'hi', model: 'lf/voxcpm2', providerId: 'aiapbot' },
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(providers));
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'voice'), /catalog does not list this model|not available/);
  const node = (await store.getCanvas(project.id, canvas.id)).nodes.find((item) => item.id === 'voice');
  assert.equal(node?.data.status, 'error');
  assert.match(node?.data.errorMessage ?? '', /catalog does not list this model|not available/);
});

test('Aiapbot-ready template instantiate rebinds unavailable curated models', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-template-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(dir, 'projects'));
  const providers = new ProviderService(path.join(dir, 'config.json'));
  await providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await providers.upsertProvider({ id: 'atlascloud', enabled: true });
  await providers.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: AIAPBOT_DEFAULT_TEXT_MODEL, output_modality: 'text', input_modality: 'text' },
        { id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text' },
        { id: 'lf/minimax-h3', output_modality: 'video', input_modality: 'text' },
        { id: 'lf/happywan', output_modality: 'video', input_modality: 'text' },
        { id: AIAPBOT_DEFAULT_AUDIO_MODEL, output_modality: 'audio', input_modality: 'text' },
      ] });
    }
    if (url.includes('/models/')) return Response.json({ data: { capabilities: {} } });
    throw new Error(`unexpected ${url}`);
  });
  const templates = new TemplateStore(path.join(dir, 'templates.json'), { env: 'off' });
  const { canvas } = await templates.instantiateProject(store, 'tpl-short-drama-9x16', { providers });
  const byType = Object.fromEntries(canvas.nodes.map((node) => [node.type, node]));
  assert.equal(byType.director?.data.model, AIAPBOT_DEFAULT_TEXT_MODEL);
  assert.equal(byType.director?.data.providerId, 'aiapbot');
  assert.equal(byType.image?.data.model, AIAPBOT_DEFAULT_IMAGE_MODEL);
  assert.equal(byType.image?.data.providerId, 'aiapbot');
  assert.equal(byType.video?.data.model, 'lf/minimax-h3');
  assert.equal(byType.video?.data.providerId, 'aiapbot');
  assert.notEqual(byType.video?.data.resolution?.toLowerCase(), '720p');
  assert.equal(byType.audio?.data.model, AIAPBOT_DEFAULT_AUDIO_MODEL);
  assert.equal(byType.audio?.data.providerId, 'aiapbot');
  assert.notEqual(byType.audio?.data.voiceId, 'Fenrir');
  await providers.resolveModel(byType.director?.data.model, 'text', byType.director?.data.providerId);
  await providers.resolveModel(byType.image?.data.model, 'image', byType.image?.data.providerId);
  await providers.resolveModel(byType.video?.data.model, 'video', byType.video?.data.providerId, undefined, { mode: 'image-to-video' });
  await providers.resolveModel(byType.audio?.data.model, 'audio', byType.audio?.data.providerId, undefined, {
    mode: 'text-to-speech', audioTrackKind: 'voiceover',
  });
  const lipsync = await templates.instantiateProject(store, 'tpl-digital-human-lipsync', { providers, name: 'LipsyncKeep' });
  const lip = lipsync.canvas.nodes.find((node) => node.data.mode === 'lipsync');
  assert.equal(lip?.data.model, 'lf/happywan');
  assert.equal(lip?.data.providerId, 'aiapbot');
});
