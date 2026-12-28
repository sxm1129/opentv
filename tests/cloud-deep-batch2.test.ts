import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { JobSchedulerAdapter, CloudUploadLimiter } from '../server/cloud-contracts.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { clearAiapbotImageSizeCache, loadAiapbotImageSizes } from '../server/providers/aiapbot-image-size.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { registerRemakeRoutes } from '../server/remake/routes.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { HttpJobs } from '../server/workflows/http-jobs.ts';

test('http-jobs calls scheduler.failAccepted when executor.submitJob throws after accept', async () => {
  const executor = {
    submitJob() { throw new Error('local queue exploded'); },
  } as unknown as WorkflowExecutor;
  let failedJobId: string | undefined;
  let failedStatus: string | undefined;
  const scheduler: JobSchedulerAdapter = {
    async hasQueueCapacity() { return true; },
    async accept(_scope, job) { return { snapshot: { job }, created: true }; },
    async enqueueAndAcquire() { throw new Error('unused'); },
    async finish() { return true; },
    async failAccepted(_scope, jobId, snapshot) {
      failedJobId = jobId;
      failedStatus = snapshot.job.status;
      return true;
    },
    async lookupPersistedJob() { return undefined; },
    async cancel(_scope, jobId) { throw new Error(jobId); },
  };
  const jobs = new HttpJobs(executor, {
    scheduler,
    getJobScope: () => ({ tenantWorkspaceId: 'ws1', userId: 'u1', projectId: 'p1' }),
  });
  const app = new Hono();
  app.post('/run', (c) => jobs.run(c, { kind: 'workflow', projectId: 'p1', message: 'go' }, async () => ({ ok: true })));
  const res = await app.request('http://127.0.0.1/run', { method: 'POST' });
  assert.equal(res.status, 500);
  assert.ok(failedJobId);
  assert.equal(failedStatus, 'error');
});

test('loadAiapbotImageSizes partitions cache by API key hash, skips empty sizes, and clears with ProviderService', async (t) => {
  clearAiapbotImageSizeCache();
  t.after(() => clearAiapbotImageSizeCache());
  let calls = 0;
  const request: typeof fetch = async (_url, init) => {
    calls += 1;
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    if (auth.includes('key-empty')) {
      return new Response(JSON.stringify({ data: { parameters: { size: { enum: [] } } } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    const enumSizes = auth.includes('key-a') ? ['1024x1024'] : ['768x1344'];
    return new Response(JSON.stringify({ data: { parameters: { size: { enum: enumSizes } } } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };

  assert.deepEqual(await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-a', modelId: 'm1', request }), ['1024x1024']);
  assert.deepEqual(await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-a', modelId: 'm1', request }), ['1024x1024']);
  assert.equal(calls, 1);
  // Different API key MUST NOT reuse key-a's cached sizes
  assert.deepEqual(await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-b', modelId: 'm1', request }), ['768x1344']);
  assert.equal(calls, 2);
  // Empty sizes MUST NOT be cached
  assert.deepEqual(await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-empty', modelId: 'm1', request }), []);
  assert.deepEqual(await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-empty', modelId: 'm1', request }), []);
  assert.equal(calls, 4);
  // ProviderService.clearModelCatalogCache clears image size cache too
  const providers = new ProviderService(path.join(tmpdir(), 'unused-opentv-cfg.json'));
  providers.clearModelCatalogCache();
  await loadAiapbotImageSizes({ baseUrl: 'https://maas.example/v1', apiKey: 'key-a', modelId: 'm1', request });
  assert.equal(calls, 5);
});

test('AdaptService commits cloud project creation and cleans up cast upload temp file with allowlisted extension', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-deep-b2-adapt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const committed: string[] = [];
  const store = new ProjectStore(root, {
    cloudHooks: {
      async commitCreation(projectId) { committed.push(projectId); },
      async abortCreation() {},
    },
  });
  const service = new AdaptService(
    store,
    {} as ProviderService,
    { capabilities: async () => ({ audioModel: 'opendesign:byteplus-tts-2' }) } as RemakeService,
  );
  const analysisId = 'ana-b2-test';
  service.getAnalysis = async () => ({
    id: analysisId, sourceKind: 'story', sourceTitle: 'test', aspectRatio: '16:9',
    modelUsed: 'mock', logline: '', characters: [], relationships: [], beats: [], suggestions: [],
    viralFormula: { openingHook: '', coreConflict: '', turningPoint: '', pacingNote: '' }, createdAt: '',
  });
  const wf = await service.buildWorkflow({
    analysisId,
    draft: {
      analysisId, adaptedTitle: 'Committed Adapt', logline: 'test', modelUsed: 'mock', aspectRatio: '16:9',
      visualStyle: '', genreTag: '', recommendedKind: 'short-drama', recommendedVideoModel: 'mock',
      characters: [{ id: 'c1', name: '甲', role: '主角', description: '', visualPrompt: '', voiceStyle: '女声' }],
      scenes: [{ id: 's1', name: '室内', description: '', visualPrompt: '' }],
      shots: [{ index: 0, speakerName: '甲', dialogue: 'hi', characterIds: ['c1'], sceneId: 's1', title: 's0', durationSec: 5, camera: '', visualPrompt: '', motionPrompt: '' }],
    },
  });
  assert.deepEqual(committed, [wf.projectId]);

  // Pre-snapshot failure after createProject MUST run deleteProject (not leave invisible billed project in aborted state)
  const deletedProjects: string[] = [];
  const storeFail = new ProjectStore(path.join(root, 'fail-adapt'), {
    cloudHooks: {
      async commitCreation() {},
      async abortCreation() {},
      async onProjectDeleted(projectId) { deletedProjects.push(projectId); },
    },
  });
  const origMutateCanvas = storeFail.mutateCanvas.bind(storeFail);
  storeFail.mutateCanvas = async () => { throw new Error('canvas write failed'); };
  const svcFail = new AdaptService(
    storeFail,
    {} as ProviderService,
    { capabilities: async () => ({ audioModel: 'opendesign:byteplus-tts-2' }) } as RemakeService,
  );
  svcFail.getAnalysis = service.getAnalysis;
  await assert.rejects(() => svcFail.buildWorkflow({
    analysisId,
    draft: {
      analysisId, adaptedTitle: 'Rollback Adapt', logline: 'test', modelUsed: 'mock', aspectRatio: '16:9',
      visualStyle: '', genreTag: '', recommendedKind: 'short-drama', recommendedVideoModel: 'mock',
      characters: [{ id: 'c1', name: '甲', role: '主角', description: '', visualPrompt: '', voiceStyle: '女声' }],
      scenes: [{ id: 's1', name: '室内', description: '', visualPrompt: '' }],
      shots: [{ index: 0, speakerName: '甲', dialogue: 'hi', characterIds: ['c1'], sceneId: 's1', title: 's0', durationSec: 5, camera: '', visualPrompt: '', motionPrompt: '' }],
    },
  }), /canvas write failed/);
  storeFail.mutateCanvas = origMutateCanvas;
  assert.equal(deletedProjects.length, 1);

  // uploadCastImage rejects bogus image AND deletes temporary upload file (never leaving .html)
  const adaptDir = path.join(root, '.remake', 'adapt', analysisId);
  await mkdir(adaptDir, { recursive: true });
  await assert.rejects(
    () => service.uploadCastImage(analysisId, { filename: 'evil.html', buffer: Buffer.from('<script>alert(1)</script>') }),
    /有效的|无法解析/,
  );
  const leftovers = existsSync(adaptDir) ? await readdir(adaptDir) : [];
  assert.deepEqual(leftovers, []);
});

test('remake routes add nosniff headers on media streams and apply uploadLimiter only to multipart uploads', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-deep-b2-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaFile = path.join(root, 'sample.mp4');
  await writeFile(mediaFile, Buffer.from('0123456789abcdef'));
  let active = 0;
  let acquires = 0;
  const uploadLimiter: CloudUploadLimiter = {
    async acquire() {
      acquires += 1;
      if (active >= 1) throw Object.assign(new Error('Upload saturated'), { status: 429 });
      active += 1;
      return () => { active -= 1; };
    },
  };
  const app = new Hono();
  const fakeService = {
    capabilities: async () => ({}),
    listSamples: () => [],
    resolveSampleMediaPath: () => ({ absPath: mediaFile, mimeType: 'video/mp4' }),
    listLibrary: async () => [],
    libraryImage: async () => mediaFile,
  } as unknown as RemakeService;
  const fakeAdapt = {
    listSessions: async () => [],
    analyzeReference: async () => ({ reused: false, analysis: { id: 'a1' } }),
    uploadCastImage: async () => { throw new Error('boom'); },
  } as unknown as AdaptService;
  registerRemakeRoutes(app, {
    hosted: true,
    store: new ProjectStore(path.join(root, 'projects')),
    providers: {} as ProviderService,
    remakeService: fakeService,
    adaptService: fakeAdapt,
    uploadLimiter,
  });

  // 200 and 206 media streams carry nosniff
  const full = await app.request('http://127.0.0.1/api/remake/sample-media/s1/video');
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  const range = await app.request('http://127.0.0.1/api/remake/sample-media/s1/video', { headers: { range: 'bytes=0-3' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('x-content-type-options'), 'nosniff');

  // JSON analyze does NOT consume uploadLimiter
  const jsonRes = await app.request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ storyText: 'hi' }),
  });
  assert.equal(jsonRes.status, 201);
  assert.equal(acquires, 0);

  // Multipart upload-cast acquires & releases even on error, and returns 429 when saturated
  const fd = new FormData();
  fd.set('file', new Blob(['fake'], { type: 'image/png' }), 'a.png');
  const errRes = await app.request('http://127.0.0.1/api/remake/adapt/a1/upload-cast', { method: 'POST', body: fd });
  assert.equal(errRes.status, 500);
  assert.equal(acquires, 1);
  assert.equal(active, 0);

  active = 1;
  const fd2 = new FormData();
  fd2.set('file', new Blob(['fake'], { type: 'image/png' }), 'b.png');
  const limited = await app.request('http://127.0.0.1/api/remake/adapt/a1/upload-cast', { method: 'POST', body: fd2 });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '2');
  assert.equal(((await limited.json()) as { code?: string }).code, 'upload_capacity_reached');
});
