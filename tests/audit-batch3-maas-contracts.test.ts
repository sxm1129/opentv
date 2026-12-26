import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { generateAiapbotVideo } from '../server/providers/aiapbot.ts';
import { ProviderService } from '../server/providers/store.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { rebindUnavailableTemplateModels, reconcileAudioNodeModelUpdate } from '../server/projects/account-models.ts';
import { productionSequence } from '../server/remake/production-review.ts';
import { AIAPBOT_BASE_URL, modelsFromCatalogRows } from '../shared/aiapbot-models.ts';
import { atlasUpscalerForNode } from '../shared/model-presets.ts';
import { normalizeImageMode, normalizeVideoMode } from '../shared/node-validation.ts';
import type { CanvasDocument, CanvasNodeData, ModelDescriptor } from '../shared/types.ts';

test('A-7: generateAiapbotVideo persists detached receipt when caller aborts during POST /video/generations', async () => {
  let resolveSubmit!: (res: Response) => void;
  const submitPending = new Promise<Response>((resolve) => { resolveSubmit = resolve; });
  const receipts: Array<{ taskId: string; status: string; waitTimedOut?: boolean | 'needs_reconciliation' }> = [];
  const abortController = new AbortController();

  const runPromise = generateAiapbotVideo(
    {
      baseUrl: AIAPBOT_BASE_URL,
      apiKey: 'test-key-123',
      model: 'lf/minimax-h3',
      mode: 'text-to-video',
      prompt: 'rainy street',
      aspectRatio: '16:9',
      duration: 5,
      resolution: '768P',
      signal: abortController.signal,
      onReceipt: async (r) => { receipts.push({ taskId: r.taskId, status: r.status, waitTimedOut: r.waitTimedOut }); },
    },
    new Map(),
    {
      request: async () => submitPending,
      clock: { now: () => 0, wait: async () => {} },
    },
  );

  await new Promise((r) => setTimeout(r, 10));
  abortController.abort();
  await assert.rejects(() => runPromise, /AbortError|aborted/i);

  resolveSubmit(new Response(JSON.stringify({ id: 'vid-detached-99', status: 'queued' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].taskId, 'vid-detached-99');
  assert.equal(receipts[0].status, 'pending');
  assert.equal(receipts[0].waitTimedOut, true);
});

test('A-5: applyAudioModelSwitchPatch switches mode & clears stale TTS voices when switching to lf/doubao-seed-audio-1.5', () => {
  const models = modelsFromCatalogRows([
    { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', voices: ['longanyang'] },
    { id: 'lf/doubao-seed-audio-1.5', output_modality: 'audio' },
  ]);
  const current: CanvasNodeData = {
    label: 'Audio',
    nodeType: 'audio',
    status: 'idle',
    model: 'lf/cosyvoice-v3.5-flash',
    providerId: 'aiapbot',
    mode: 'text-to-speech',
    audioTrackKind: 'voiceover',
    voiceId: 'longanyang',
    speakerVoice: 'longanyang',
    voiceSource: 'selected',
  };
  const patch: Partial<CanvasNodeData> = { model: 'lf/doubao-seed-audio-1.5' };
  reconcileAudioNodeModelUpdate(current, patch, models);
  assert.equal(patch.mode, 'text-to-music');
  assert.equal(patch.audioTrackKind, 'bgm');
  assert.equal(patch.voiceId, undefined);
  assert.equal(patch.speakerVoice, undefined);
  assert.equal(patch.voiceSource, undefined);
});

test('A-5 R2: rebindUnavailableTemplateModels clears stale voiceSource/previousVoice and sets default voiceSource', async () => {
  const aiapbotModels = modelsFromCatalogRows([
    { id: 'lf/cosyvoice-v3.5-flash', output_modality: 'audio', voices: ['longanyang'] },
  ]);
  const node: any = {
    id: 'n-tts',
    type: 'audio',
    position: { x: 0, y: 0 },
    data: {
      label: 'TTS',
      nodeType: 'audio',
      status: 'idle',
      model: 'opendesign:elevenlabs-v3',
      providerId: 'opendesign-account',
      mode: 'text-to-speech',
      voiceId: 'old-voice',
      speakerVoice: 'old-voice',
      voiceSource: 'selected',
      previousVoice: 'old-voice',
    },
  };
  const fakeService: any = {
    listProviders: async () => [{ id: 'aiapbot', kind: 'aiapbot', enabled: true, hasApiKey: true }],
    resolveNodeModelBinding: async () => ({ model: 'lf/cosyvoice-v3.5-flash', providerId: 'aiapbot' }),
    resolveModel: async (id: string) => {
      if (id.startsWith('opendesign:')) {
        const { MissingProviderCredentialsError } = await import('../server/providers/errors.ts');
        throw new MissingProviderCredentialsError('disabled');
      }
      return { model: aiapbotModels[0], provider: { id: 'aiapbot', kind: 'aiapbot' } };
    },
    listModels: async () => aiapbotModels,
  };
  const changed = await rebindUnavailableTemplateModels(fakeService, [node]);
  assert.equal(changed, true);
  assert.equal(node.data.model, 'lf/cosyvoice-v3.5-flash');
  assert.equal(node.data.voiceId, 'longanyang');
  assert.equal(node.data.speakerVoice, 'longanyang');
  assert.equal(node.data.voiceSource, 'default');
  assert.equal(node.data.previousVoice, undefined);
});

test('A-4: atlasUpscalerForNode skips MaaS-only unpinned upscale nodes and normalize*Mode recognizes Aiapbot upscale IDs', () => {
  const aiapbotOnly: ModelDescriptor[] = modelsFromCatalogRows([
    { id: 'lf/lens-vida-nnsr', output_modality: 'image', input_modality: 'image' },
    { id: 'lf/volcengine-enhance-video-standard', output_modality: 'video', model_role: 'video_enhance' },
  ]);
  assert.equal(atlasUpscalerForNode('image', { mode: 'upscale' }, aiapbotOnly), undefined);
  assert.equal(atlasUpscalerForNode('video', { mode: 'upscale' }, aiapbotOnly), undefined);
  assert.equal(normalizeImageMode('text-to-image', 'lf/lens-vida-nnsr'), 'upscale');
  assert.equal(normalizeImageMode(undefined, 'lf/lens-nnsr2-pic-common'), 'upscale');
  assert.equal(normalizeVideoMode('text-to-video', 'lf/volcengine-enhance-video-standard'), 'upscale');
});

test('A-2: productionSequence recognizes Aiapbot lf/* nodes when allowAiapbot=true and rejects when false', () => {
  const canvas: CanvasDocument = {
    id: 'c1',
    projectId: 'p1',
    name: 'Adapt',
    revision: '1',
    createdAt: '',
    updatedAt: '',
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      { id: 'adapt-editor', type: 'editor', position: { x: 0, y: 0 }, data: { label: 'Ed', nodeType: 'editor', status: 'idle', adaptProduction: { autoFilmReview: true, directVideo: true } as any } },
      { id: 'adapt-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Sc', nodeType: 'script', status: 'idle', scriptShots: [{ index: 1, title: 'S1', scene: 'Room', videoNodeId: 'adapt-shot-1-vid', durationSec: 5 }] as any } },
      { id: 'adapt-shot-1-vid', type: 'video', position: { x: 0, y: 0 }, data: { label: 'V1', nodeType: 'video', status: 'idle', mode: 'text-to-video', model: 'lf/minimax-h3', providerId: 'aiapbot' } },
    ],
    edges: [],
  };
  assert.equal(productionSequence(canvas, false), undefined);
  const seq = productionSequence(canvas, true);
  assert.ok(seq);
  assert.equal(seq.entries.size, 1);
});

test('B-08: MCP opentv_doctor suppresses OpenDesign login hint in maasOnly mode', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b08-'));
  const env = { HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROVIDER_MODE: 'maas-only', OPENTV_TELEMETRY: '0' };
  t.mock.property(process, 'env', env);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const providers = new ProviderService(path.join(dir, 'config.json'), undefined, undefined, env);
  const res = await callOpenTvMcpTool('opentv_doctor', {}, {
    locale: 'en-US',
    skipToolCallTracking: true,
    providers,
    projectStore: { listProjects: async () => [], projectsDir: path.join(dir, 'projects') },
    skillStore: { list: async () => [] },
    executor: {},
  } as never);
  const text = JSON.stringify(res);
  assert.doesNotMatch(text, /opentv_account_login/);
  assert.match(text, /Aiapbot API key/);
});
