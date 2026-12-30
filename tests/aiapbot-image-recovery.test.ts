import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { createServer } from '../server/index.ts';
import { parseProjectFile } from '../server/projects/schema.ts';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { aiapbotAccountHash, generateAiapbotImage } from '../server/providers/aiapbot.ts';
import { AIAPBOT_IMAGE_RECOVER_TIMEOUT_MS, recoverAiapbotImage } from '../server/providers/aiapbot-images.ts';
import { VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { AIAPBOT_BASE_URL, AIAPBOT_DEFAULT_IMAGE_MODEL } from '../shared/aiapbot-models.ts';
import { outstandingImageOrder } from '../shared/image-order.ts';
import type { CanvasNode } from '../shared/types.ts';

const KEY = 'test-s04-image-key';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function createFastClock() {
  let now = 0;
  return { now: () => now, wait: async (ms: number) => { now += ms; } };
}

async function makeFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-s04-img-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  const projectsRoot = path.join(dir, 'projects');
  const clock = createFastClock();
  const service = new ProviderService(configPath, undefined, clock);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const store = new ProjectStore(projectsRoot);
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const { project, canvas } = await store.createProject({ name: 'S04Image' });
  return { dir, configPath, projectsRoot, service, store, executor, project, canvas, clock };
}

test('legacy project.json without imageOrders loads, clientProject strips secrets, and archive drops imageOrders', async (t) => {
  const { store, project } = await makeFixture(t);
  const metaPath = path.join(project.rootDir, 'project.json');
  const legacyRaw = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
  delete legacyRaw.imageOrders;
  const parsed = parseProjectFile('project', JSON.stringify(legacyRaw));
  assert.equal(parsed.imageOrders, undefined);

  const now = new Date().toISOString();
  await store.recordImageOrder(project.id, {
    id: 'ord-sec', jobId: 'job-sec', taskId: 'img-sec', canvasId: project.activeCanvasId, nodeId: 'n1',
    providerId: 'aiapbot', modelId: AIAPBOT_DEFAULT_IMAGE_MODEL, accountHash: aiapbotAccountHash(KEY),
    completionDigest: 'a'.repeat(64), inputKey: 'k1', prompt: 'private prompt',
    status: 'pending', waitTimedOut: true, createdAt: now, updatedAt: now,
  });
  const stored = await store.getProject(project.id);
  const safe = clientProject(stored);
  assert.equal(safe.imageOrders?.length, 1);
  assert.equal('accountHash' in safe.imageOrders![0], false);
  assert.equal('completionDigest' in safe.imageOrders![0], false);
  assert.equal('prompt' in safe.imageOrders![0], false);
  assert.equal(safe.imageOrders![0].taskId, 'img-sec');

  const exported = await exportProjectZip(store, project.id);
  const imported = await importProjectZip(store, exported.buffer);
  assert.equal((await store.getProject(imported.project.id)).imageOrders, undefined);
});

test('simulated restart recovers accepted Aiapbot image order via route & executor without duplicate POST, even when disabled', async (t) => {
  const { configPath, projectsRoot, store, executor, project, canvas } = await makeFixture(t);
  const node: CanvasNode = {
    id: 'img-1', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Img', status: 'idle', prompt: 'sunset', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL },
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });

  let posts = 0;
  let polls = 0;
  let failPoll = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      posts += 1;
      return Response.json({ id: 'img-restart-1', status: 'processing' });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/jobs/img-restart-1`) {
      polls += 1;
      if (failPoll) return new Response('upstream unavailable', { status: 503 });
      return Response.json({ status: 'succeeded', data: [{ url: 'https://cdn.example/img-restart-1.png' }] });
    }
    if (url === 'https://cdn.example/img-restart-1.png') {
      return new Response(new Uint8Array(TINY_PNG), { headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`unexpected ${url}`);
  });

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-1', { guarded: true }), /still billing/);
  assert.equal(executor.listJobs(project.id).find(j => j.nodeId === 'img-1')?.errorCode, 'provider_billing_open');
  assert.equal(posts, 1);
  const persisted = (await store.getProject(project.id)).imageOrders?.[0];
  assert.equal(persisted?.taskId, 'img-restart-1');
  assert.equal(persisted?.status, 'pending');
  assert.equal(persisted?.waitTimedOut, true);
  assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-1').pendingJob());

  // Simulated process restart: fresh server instance (with aiapbot disabled!), fresh store & executor.
  const handle = await createServer({ projectsDir: projectsRoot, configPath });
  t.after(() => handle.close());
  await handle.providers.upsertProvider({ id: 'aiapbot', enabled: false, apiKey: KEY });

  failPoll = false;
  const reqUrl = `http://127.0.0.1/api/projects/${encodeURIComponent(project.id)}/image-orders/${encodeURIComponent(persisted!.id)}/recover`;
  const reqInit = { method: 'POST', headers: { 'content-type': 'application/json', host: '127.0.0.1', origin: 'http://127.0.0.1' }, body: '{}' };
  const localEnv = { incoming: { socket: { remoteAddress: '127.0.0.1', localPort: 80 } } };
  // Unauthenticated cross-origin request must be blocked by guardApiRequests.
  const denied = await handle.app.request(reqUrl, { method: 'POST', headers: { 'content-type': 'application/json', host: '127.0.0.1', origin: 'https://evil.example' }, body: '{}' }, localEnv);
  assert.equal(denied.status, 403);
  const res = await handle.app.request(reqUrl, reqInit, localEnv);
  assert.equal(res.status, 200);
  const body = await res.json() as { status: string; canvas?: { nodes: CanvasNode[] } };
  assert.equal(body.status, 'saved');
  assert.equal(posts, 1);
  assert.ok(polls >= 1);
  assert.equal(body.canvas?.nodes.find(n => n.id === 'img-1')?.data.outputAssets?.length, 1);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-1').pendingJob(), undefined);
  assert.equal((await handle.store.getProject(project.id)).imageOrders?.[0].status, 'saved');

  // Double recover is idempotent (no duplicate takeHistory).
  const res2 = await handle.app.request(reqUrl, reqInit, localEnv);
  assert.equal(res2.status, 200);
  assert.equal((await handle.store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'img-1')?.data.takeHistory?.length, 1);
});

test('simulated restart runNode retry resumes matching persisted imageOrder without POST and ignores changed inputs', async (t) => {
  const { configPath, projectsRoot, store, executor, project, canvas } = await makeFixture(t);
  const node: CanvasNode = {
    id: 'img-retry', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Retry', status: 'idle', prompt: 'mountain', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL },
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });

  let posts = 0;
  let failPoll = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      posts += 1;
      return Response.json({ id: `img-r-${posts}`, status: 'processing' });
    }
    if (url.startsWith(`${AIAPBOT_BASE_URL}/images/jobs/`)) {
      if (failPoll) return new Response('unavailable', { status: 503 });
      return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  });

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-retry'), /still billing/);
  assert.equal(posts, 1);

  const service2 = new ProviderService(configPath, undefined, createFastClock());
  const store2 = new ProjectStore(projectsRoot);
  const executor2 = new WorkflowExecutor(store2, createWorkflowProviderAdapter(service2));
  failPoll = false;
  const resumed = await executor2.runNode(project.id, canvas.id, 'img-retry');
  assert.equal(posts, 1);
  assert.equal(resumed.node.data.outputAssets?.length, 1);
  assert.equal((await store2.getProject(project.id)).imageOrders?.[0].status, 'saved');

  // Changed prompt does not reuse the old saved/open imageOrder.
  await store2.updateCanvas(project.id, canvas.id, {
    nodes: [{ ...node, data: { ...node.data, prompt: 'ocean' } }], edges: [],
  });
  await executor2.runNode(project.id, canvas.id, 'img-retry');
  assert.equal(posts, 2);
});

test('recoverAiapbotImage enforces 401/403 access checks and never downgrades succeeded orders on 503', async () => {
  const order = { taskId: 'img-ok', providerId: 'aiapbot' as const, accountHash: aiapbotAccountHash(KEY), status: 'succeeded' as const };
  await assert.rejects(() => recoverAiapbotImage(order, undefined, async () => {}), (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 401);
  await assert.rejects(() => recoverAiapbotImage(order, 'wrong-key', async () => {}), (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 403);
  const updates: string[] = [];
  const res = await recoverAiapbotImage(order, KEY, async (s) => { updates.push(s); }, {
    request: async () => new Response('down', { status: 503 }),
  });
  assert.equal(res, undefined);
  assert.deepEqual(updates, []);
});

test('image recover timeout leaves a pending order recoverable instead of throwing', async () => {
  assert.equal(AIAPBOT_IMAGE_RECOVER_TIMEOUT_MS, 240_000);
  const updates: string[] = [];
  const order = { taskId: 'img-slow', providerId: 'aiapbot' as const, accountHash: aiapbotAccountHash(KEY), status: 'pending' as const };
  const result = await recoverAiapbotImage(order, KEY, async (status) => { updates.push(status); }, {
    signal: AbortSignal.timeout(20),
    request: async (_url, init) => {
      await new Promise((_, reject) => {
        const abort = () => reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener('abort', abort, { once: true });
      });
      return new Response();
    },
  });
  assert.equal(result, undefined);
  assert.deepEqual(updates, ['pending']);
});

test('S04 R1: terminal failed clears pending, poll 402 sets waitTimedOut, jobId preserved across retry, stale propagation, batch commit, and provider switch guard', async (t) => {
  const { store, service, executor, project, canvas } = await makeFixture(t);
  const now = new Date().toISOString();

  // 1. outstandingImageOrder filters waitTimedOut / succeeded inside findLast (never shadowed by newer non-timed-out pending).
  const shadowed = outstandingImageOrder({
    imageOrders: [
      { id: 'old', taskId: 't-old', canvasId: canvas.id, nodeId: 'n', providerId: 'aiapbot', modelId: AIAPBOT_DEFAULT_IMAGE_MODEL, accountHash: 'h', inputKey: 'k1', status: 'pending', waitTimedOut: true, createdAt: now, updatedAt: now },
      { id: 'new', taskId: 't-new', canvasId: canvas.id, nodeId: 'n', providerId: 'aiapbot', modelId: AIAPBOT_DEFAULT_IMAGE_MODEL, accountHash: 'h', inputKey: 'k2', status: 'pending', createdAt: now, updatedAt: now },
    ],
  }, canvas.id, 'n');
  assert.equal(shadowed?.id, 'old');

  // 2. resumeImageOrder forget() never awaits unrelated unsettled video submit promises in shared tasks map.
  const sharedTasks = new Map<string, Promise<string>>();
  sharedTasks.set('unrelated-video', new Promise<string>(() => {}));
  const resumedImg = await generateAiapbotImage(
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'fast', resumeImageOrder: { taskId: 'img-fast', accountHash: aiapbotAccountHash(KEY) } },
    { tasks: sharedTasks, clock: { now: () => 0, wait: async () => {} }, request: async () => Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] }) },
  );
  assert.equal(resumedImg.predictionId, 'img-fast');
  assert.equal(sharedTasks.has('unrelated-video'), true);

  // 3. Poll HTTP 402 marks waitTimedOut: true; detached submit abort persists waitTimedOut: true when POST resolves.
  const receipts402: Array<{ status?: string; waitTimedOut?: boolean }> = [];
  let p402 = 0;
  await assert.rejects(() => generateAiapbotImage(
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'p402', onImageReceipt: async (r) => { receipts402.push(r); } },
    { clock: { now: () => 0, wait: async () => {} }, request: async () => (++p402 === 1 ? Response.json({ id: 'img-402', status: 'processing' }) : new Response('top up', { status: 402 })) },
  ), /MaaS Portal/);
  assert.equal(receipts402.at(-1)?.waitTimedOut, true);

  const detTasks = new Map<string, Promise<string>>();
  const detStarted = Promise.withResolvers<void>();
  const detPost = Promise.withResolvers<Response>();
  const detAc = new AbortController();
  const detReceipts: Array<{ taskId?: string; waitTimedOut?: boolean }> = [];
  const detRun = generateAiapbotImage(
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'det', idempotencyKey: 'det-k', signal: detAc.signal, onImageReceipt: async (r) => { detReceipts.push(r); } },
    { tasks: detTasks, clock: { now: () => 0, wait: async () => {} }, request: async () => { detStarted.resolve(); return detPost.promise; } },
  );
  await detStarted.promise;
  detAc.abort(new DOMException('abort', 'AbortError'));
  await assert.rejects(() => detRun, /abort|AbortError/);
  detPost.resolve(Response.json({ id: 'img-det-late', status: 'processing' }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(detReceipts.at(-1)?.taskId, 'img-det-late');
  assert.equal(detReceipts.at(-1)?.waitTimedOut, true);

  // 4. Inline terminal failed clears .pending; first recover terminal failed clears .pending; downstream stale; jobId preserved across unguarded retry.
  const imgFail: CanvasNode = { id: 'img-fail', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'F', status: 'idle', prompt: 'fail', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL } };
  const imgRec: CanvasNode = { id: 'img-rec', type: 'image', position: { x: 0, y: 120 }, data: { nodeType: 'image', label: 'R', status: 'idle', prompt: 'rec', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL } };
  const imgBatch: CanvasNode = { id: 'img-batch', type: 'image', position: { x: 0, y: 240 }, data: { nodeType: 'image', label: 'B', status: 'idle', prompt: 'batch', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL, batchCount: 2 } };
  const imgOpen: CanvasNode = { id: 'img-open', type: 'image', position: { x: 0, y: 360 }, data: { nodeType: 'image', label: 'O', status: 'idle', prompt: 'unpinned' } };
  const imgRecFail: CanvasNode = { id: 'img-rec-fail', type: 'image', position: { x: 0, y: 480 }, data: { nodeType: 'image', label: 'RF', status: 'idle', prompt: 'rf' } };
  const downVid: CanvasNode = { id: 'down-vid', type: 'video', position: { x: 300, y: 120 }, data: { nodeType: 'video', label: 'DV', status: 'completed', prompt: 'vid' } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [imgFail, imgRec, imgBatch, imgOpen, imgRecFail, downVid], edges: [{ id: 'e-stale', source: 'img-rec', target: 'down-vid' }] });

  let batchPosts = 0;
  let recState: 'processing' | 'failed' | 'succeeded' = 'processing';
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      batchPosts += 1;
      if (batchPosts === 1) return Response.json({ id: 'ord-fail-inline', status: 'processing' });
      if (batchPosts === 2) return Response.json({ id: 'ord-jobid', status: 'processing' });
      if (batchPosts === 3) return Response.json({ id: 'ord-b0', status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
      if (batchPosts === 4) return Response.json({ id: 'ord-b1', status: 'processing' });
      if (batchPosts === 5) return Response.json({ id: 'ord-unpinned', status: 'processing' });
      return Response.json({ id: `ord-extra-${batchPosts}`, status: 'processing' });
    }
    if (url.endsWith('/ord-fail-inline')) return Response.json({ status: 'failed' });
    if (url.endsWith('/ord-jobid')) return recState === 'succeeded'
      ? Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] })
      : recState === 'failed' ? Response.json({ status: 'failed' }) : new Response('down', { status: 503 });
    if (url.endsWith('/ord-b1')) return new Response('down', { status: 503 });
    if (url.endsWith('/ord-unpinned')) return new Response('down', { status: 503 });
    throw new Error(`unexpected ${url}`);
  });

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-fail', { guarded: true }), /did not complete/);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-fail').pendingJob(), undefined);

  // Guarded run -> unguarded retry preserves original jobId; recover propagates stale downstream & clears original .pending.
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-rec', { guarded: true }), /still billing/);
  const origJobId = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-jobid')?.jobId;
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-rec'), /still billing/);
  const afterRetryOrder = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-jobid');
  assert.equal(afterRetryOrder?.jobId, origJobId);
  recState = 'succeeded';
  const recOut = await executor.recoverImageOrder(project.id, afterRetryOrder!.id);
  assert.equal(recOut.status, 'saved');
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-rec').pendingJob(), undefined);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'down-vid')?.data.stale, true);

  // batchCount=2 commits batch 0 before batch 1 times out, and retry resumes ord-b1 without re-POSTing it.
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-batch'), /still billing/);
  assert.equal((await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === 'img-batch')?.data.takeHistory?.length, 1);
  const b1Order = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-b1');
  assert.equal(b1Order?.status, 'pending');
  assert.equal(b1Order?.waitTimedOut, true);
  assert.equal((await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-b0')?.status, 'saved');

  // First /recover seeing terminal failed clears .pending immediately.
  const recFailReceipt = new ExecutionReceipt(project.rootDir, canvas.id, 'img-rec-fail');
  await recFailReceipt.claim('job-rec-fail');
  await store.recordImageOrder(project.id, {
    id: 'ord-rec-fail', jobId: 'job-rec-fail', taskId: 'ord-jobid', canvasId: canvas.id, nodeId: 'img-rec-fail',
    providerId: 'aiapbot', modelId: AIAPBOT_DEFAULT_IMAGE_MODEL, accountHash: aiapbotAccountHash(KEY),
    inputKey: 'kf', status: 'pending', waitTimedOut: true, createdAt: now, updatedAt: now,
  });
  recState = 'failed';
  const failedRec = await executor.recoverImageOrder(project.id, 'ord-rec-fail');
  assert.equal(failedRec.status, 'failed');
  assert.equal(await recFailReceipt.pendingJob(), undefined);

  // Open Aiapbot imageOrder fails closed if default provider resolves away from Aiapbot.
  await service.upsertProvider({ id: 'aiapbot', enabled: false, apiKey: KEY });
  await service.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: 'atlas-test-key' });
  await assert.rejects(
    () => service.generateImage({ prompt: 'unpinned', resumeImageOrder: { taskId: 'ord-unpinned', accountHash: aiapbotAccountHash(KEY) } }),
    /still pending/,
  );
});

test('S04 R2: unguarded->guarded retry adopts active .pending owner, final take ID matches order.id, and receipt error never poisons waiters', async (t) => {
  const { store, executor, project, canvas } = await makeFixture(t);
  const nodeUG: CanvasNode = { id: 'img-ug', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'UG', status: 'idle', prompt: 'ug', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL } };
  const nodeTake: CanvasNode = { id: 'img-take', type: 'image', position: { x: 0, y: 120 }, data: { nodeType: 'image', label: 'TK', status: 'idle', prompt: 'tk', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [nodeUG, nodeTake], edges: [] });
  let ugState: 'down' | 'failed' = 'down';
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      posts += 1;
      if (posts === 1) return Response.json({ id: 'ord-ug', status: 'processing' });
      return Response.json({ id: 'ord-take', status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    if (url.endsWith('/ord-ug')) return ugState === 'failed' ? Response.json({ status: 'failed' }) : new Response('down', { status: 503 });
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-ug'), /still billing/);
  ugState = 'failed';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-ug', { guarded: true, idempotencyKey: 'k-ug' }), /did not complete/);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-ug').pendingJob(), undefined);
  const doneTake = await executor.runNode(project.id, canvas.id, 'img-take');
  const takeOrder = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-take');
  assert.equal(doneTake.node.data.takeHistory?.[0]?.id, `take-${takeOrder!.id}`);

  // Caller 1 receipt rejection must not poison Caller 2 sharing the same inflight submit.
  const tasks = new Map<string, Promise<string>>();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  const c2Receipts: string[] = [];
  const c1 = generateAiapbotImage(
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'iso', idempotencyKey: 'iso-k', onImageReceipt: async () => { throw new Error('disk full'); } },
    { tasks, clock: { now: () => 0, wait: async () => {} }, request: async (url) => String(url).endsWith('/generations') ? (started.resolve(), finish.promise) : Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] }) },
  );
  await started.promise;
  const c2 = generateAiapbotImage(
    { model: AIAPBOT_DEFAULT_IMAGE_MODEL, apiKey: KEY, prompt: 'iso', idempotencyKey: 'iso-k', onImageReceipt: async (r) => { c2Receipts.push(r.status); } },
    { tasks, clock: { now: () => 0, wait: async () => {} }, request: async () => Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] }) },
  );
  finish.resolve(Response.json({ id: 'img-iso', status: 'processing' }));
  await assert.rejects(() => c1, /disk full/);
  assert.equal((await c2).predictionId, 'img-iso');
  assert.deepEqual(c2Receipts, ['pending', 'succeeded']);
});

test('S04 R3: unguarded succeeded order adopts guarded .pending owner without downgrading status so recover clears receipt', async (t) => {
  const { store, executor, project, canvas } = await makeFixture(t);
  const node: CanvasNode = { id: 'img-suc-own', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'SO', status: 'idle', prompt: 'so', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  let mode: 'corrupt' | 'down' | 'ok' = 'corrupt';
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      posts += 1;
      return Response.json({ id: 'ord-suc-own', status: 'succeeded', data: [{ b64_json: Buffer.from('not-png').toString('base64') }] });
    }
    if (url.endsWith('/ord-suc-own')) {
      if (mode === 'down') return new Response('down', { status: 503 });
      return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-suc-own'), /unrecognized data instead of an image/);
  const initialOrder = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-suc-own');
  assert.equal(initialOrder?.status, 'succeeded');
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'img-suc-own');
  assert.equal(await receipt.pendingJob(), undefined);
  mode = 'down';
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-suc-own', { guarded: true, idempotencyKey: 'k-suc-own' }), /still billing/);
  const pendingJob = await receipt.pendingJob();
  assert.ok(pendingJob);
  const adoptedOrder = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-suc-own');
  assert.equal(adoptedOrder?.status, 'succeeded');
  assert.equal(adoptedOrder?.jobId, pendingJob);
  assert.ok(adoptedOrder?.completionDigest);
  mode = 'ok';
  const recovered = await executor.recoverImageOrder(project.id, initialOrder!.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(posts, 1);
  assert.equal(await receipt.pendingJob(), undefined);
});

test('S04 P2: batchIdx > 0 unguarded->guarded retry adopts .pending owner before GET throw so recover clears receipt', async (t) => {
  const { store, executor, project, canvas } = await makeFixture(t);
  const node: CanvasNode = { id: 'img-batch-own', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'BO', status: 'idle', prompt: 'bo', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL, batchCount: 2 } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  let posts = 0;
  let b1Mode: 'down' | 'throw' | 'ok' = 'down';
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      posts += 1;
      if (posts === 1) return Response.json({ id: 'ord-bo-0', status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
      if (posts === 2) return Response.json({ id: 'ord-bo-1', status: 'processing' });
      return Response.json({ id: 'ord-bo-0-r2', status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    if (url.endsWith('/ord-bo-1')) {
      if (b1Mode === 'throw') throw new TypeError('network reset');
      if (b1Mode === 'down') return new Response('down', { status: 503 });
      return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  });

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-batch-own'), /still billing/);
  const b1Order = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-bo-1');
  assert.equal(b1Order?.batchIdx, 1);
  assert.equal(b1Order?.status, 'pending');
  assert.equal(posts, 2);

  b1Mode = 'throw';
  // P1-18 retries transient network errors up to POLL_5XX_LIMIT and marks waitTimedOut: true before surfacing billing open.
  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-batch-own', { guarded: true, idempotencyKey: 'k-bo' }), /still billing/);
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'img-batch-own');
  const pendingJob = await receipt.pendingJob();
  assert.ok(pendingJob);
  const adopted = (await store.getProject(project.id)).imageOrders?.find(o => o.taskId === 'ord-bo-1');
  assert.equal(adopted?.jobId, pendingJob);
  assert.equal(adopted?.waitTimedOut, true);
  assert.ok(adopted?.completionDigest);

  b1Mode = 'ok';
  const recovered = await executor.recoverImageOrder(project.id, b1Order!.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(posts, 3);
  assert.equal(await receipt.pendingJob(), undefined);
});

test('guarded retry resumes a timed-out image order without a second POST', async (t) => {
  const { store, executor, project, canvas } = await makeFixture(t);
  const node: CanvasNode = {
    id: 'img-guard-retry', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Guard', status: 'idle', prompt: 'retry', providerId: 'aiapbot', model: AIAPBOT_DEFAULT_IMAGE_MODEL },
  };
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  let posts = 0;
  let failPoll = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [{ id: AIAPBOT_DEFAULT_IMAGE_MODEL, output_modality: 'image', input_modality: 'text,image' }] });
    }
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) {
      assert.equal(init?.method, 'POST');
      posts += 1;
      return Response.json({ id: 'img-guard-1', status: 'processing' });
    }
    if (url.startsWith(`${AIAPBOT_BASE_URL}/images/jobs/`)) {
      if (failPoll) return new Response('unavailable', { status: 503 });
      return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  });

  await assert.rejects(() => executor.runNode(project.id, canvas.id, 'img-guard-retry', { guarded: true }), /still billing/);
  assert.equal(posts, 1);
  failPoll = false;
  const resumed = await executor.runNode(project.id, canvas.id, 'img-guard-retry', { guarded: true });
  assert.equal(posts, 1);
  assert.equal(resumed.node.data.outputAssets?.length, 1);
  assert.equal((await store.getProject(project.id)).imageOrders?.[0].status, 'saved');
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-guard-retry').pendingJob(), undefined);
});
