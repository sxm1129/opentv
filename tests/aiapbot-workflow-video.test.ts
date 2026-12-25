import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';
mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { ProjectStore } from '../server/projects/store.ts';
import {
  AIAPBOT_ORDER_WORKSPACE,
  AiapbotPortalError,
  aiapbotAccountHash,
  generateAiapbotImage,
  generateAiapbotSpeech,
  generateAiapbotVideo,
  listAiapbotModels,
  recoverAiapbotVideo,
} from '../server/providers/aiapbot.ts';
import { SAFE_DOWNLOAD_LIMITS, SafeDownloadError } from '../server/providers/safe-download.ts';
import { ProviderService, createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { AIAPBOT_BASE_URL } from '../shared/aiapbot-models.ts';
import type { CanvasNode } from '../shared/types.ts';

const KEY = 'test-aiapbot-workflow-key';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

let cachedMp4: Buffer | undefined;
async function validMp4(): Promise<Buffer> {
  if (cachedMp4) return cachedMp4;
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg, 'FFmpeg is required for Aiapbot workflow video tests.');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-wf-mp4-'));
  const file = path.join(dir, 'sample.mp4');
  try {
    execFileSync(ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
    ], { stdio: 'ignore' });
    const { readFile } = await import('node:fs/promises');
    cachedMp4 = await readFile(file);
    return cachedMp4;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setupWorkflow(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-wf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(path.join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: true, apiKey: KEY });
  const store = new ProjectStore(path.join(dir, 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const { project, canvas } = await store.createProject({ name: 'AiapbotWorkflow' });
  return { dir, store, executor, project, canvas };
}

test('WorkflowExecutor runs Aiapbot image-to-video and first-last-frame without frame reference conflicts', async (t) => {
  const media = await validMp4();
  const { store, executor, project, canvas } = await setupWorkflow(t);
  const firstRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'first.png', mimeType: 'image/png', source: 'uploaded' });
  const lastRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'last.png', mimeType: 'image/png', source: 'uploaded' });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) {
      return Response.json({ data: [
        { id: 'lf/happywan', output_modality: 'video' },
        { id: 'lf/minimax-h3', output_modality: 'video' },
      ] });
    }
    if (url === `${AIAPBOT_BASE_URL}/video/generations`) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: `wf-${bodies.length}` });
    }
    if (url.startsWith(`${AIAPBOT_BASE_URL}/video/jobs/`)) {
      return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/wf.mp4' });
    }
    if (url === 'https://cdn.example/wf.mp4') {
      return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    }
    throw new Error(`unexpected ${url}`);
  });

  const frameA: CanvasNode = {
    id: 'img-a', type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'First', status: 'completed', outputAssets: [firstRef] },
  };
  const frameB: CanvasNode = {
    id: 'img-b', type: 'image', position: { x: 0, y: 100 },
    data: { nodeType: 'image', label: 'Last', status: 'completed', outputAssets: [lastRef] },
  };

  for (const [model, mode, edges] of [
    ['lf/happywan', 'image-to-video', [{ id: 'e1', source: 'img-a', target: 'vid' }]],
    ['lf/minimax-h3', 'image-to-video', [{ id: 'e1', source: 'img-a', target: 'vid' }]],
    ['lf/happywan', 'first-last-frame', [
      { id: 'e1', source: 'img-a', target: 'vid', targetHandle: 'first_frame' },
      { id: 'e2', source: 'img-b', target: 'vid', targetHandle: 'last_frame' },
    ]],
    ['lf/minimax-h3', 'first-last-frame', [
      { id: 'e1', source: 'img-a', target: 'vid', targetHandle: 'first_frame' },
      { id: 'e2', source: 'img-b', target: 'vid', targetHandle: 'last_frame' },
    ]],
  ] as const) {
    const vid: CanvasNode = {
      id: 'vid', type: 'video', position: { x: 300, y: 0 },
      data: { nodeType: 'video', label: 'Video', status: 'idle', prompt: 'pan', providerId: 'aiapbot', model, mode, durationSec: 5, resolution: model === 'lf/minimax-h3' ? '768P' : '480P' },
    };
    await store.updateCanvas(project.id, canvas.id, { nodes: [frameA, frameB, vid], edges: [...edges] });
    const result = await executor.runNode(project.id, canvas.id, 'vid');
    assert.equal(result.node.data.outputAssets?.length, 1);
    const body = bodies.at(-1)!;
    assert.equal(body.model, model);
    assert.equal(body.reference_images, undefined);
    assert.ok(typeof body.image_url === 'string');
    if (mode === 'first-last-frame') assert.ok(typeof body.last_frame === 'string');
  }
});

test('WorkflowExecutor runs HappyWan video-to-video with a style reference image while direct i2v still rejects distinct extras', async (t) => {
  const media = await validMp4();
  const { dir, store, executor, project, canvas } = await setupWorkflow(t);
  const videoRef = await store.saveAssetBuffer(project.id, { buffer: media, filename: 'src.mp4', mimeType: 'video/mp4', source: 'uploaded' });
  const styleRef = await store.saveAssetBuffer(project.id, { buffer: TINY_PNG, filename: 'style.png', mimeType: 'image/png', source: 'uploaded' });
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${AIAPBOT_BASE_URL}/models`) return Response.json({ data: [{ id: 'lf/happywan', output_modality: 'video' }] });
    if (url === `${AIAPBOT_BASE_URL}/video/generations`) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 'v2v-1' });
    }
    if (url === `${AIAPBOT_BASE_URL}/video/jobs/v2v-1`) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/v2v.mp4' });
    if (url === 'https://cdn.example/v2v.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const srcVid: CanvasNode = {
    id: 'src-vid', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Src', status: 'completed', outputAssets: [videoRef] },
  };
  const styleImg: CanvasNode = {
    id: 'style-img', type: 'image', position: { x: 0, y: 120 },
    data: { nodeType: 'image', label: 'Style', status: 'completed', outputAssets: [styleRef] },
  };
  const v2v: CanvasNode = {
    id: 'v2v', type: 'video', position: { x: 300, y: 0 },
    data: { nodeType: 'video', label: 'Edit', status: 'idle', prompt: 'restyle', providerId: 'aiapbot', model: 'lf/happywan', mode: 'video-to-video', aspectRatio: '16:9', durationSec: 5, resolution: '480P' },
  };
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [srcVid, styleImg, v2v],
    edges: [
      { id: 'ev', source: 'src-vid', target: 'v2v' },
      { id: 'es', source: 'style-img', target: 'v2v', sourceHandle: 'out_image' },
    ],
  });
  const result = await executor.runNode(project.id, canvas.id, 'v2v');
  assert.equal(result.node.data.outputAssets?.length, 1);
  assert.ok(typeof bodies[0]?.video_url === 'string');
  assert.ok(Array.isArray(bodies[0]?.reference_images) && bodies[0].reference_images.length === 1);

  const first = path.join(dir, 'first.png');
  const extra = path.join(dir, 'extra.png');
  await writeFile(first, TINY_PNG);
  await writeFile(extra, TINY_PNG);
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'image-to-video',
      image: first, referenceImages: [extra], duration: 5, resolution: '480P',
    }, new Map(), { request: () => { throw new Error('must not post'); } }),
    /does not accept reference images/,
  );
});

function cancelledStream(onCancel: () => void, chunks: Uint8Array[] = [new Uint8Array([1, 2, 3])]): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) controller.enqueue(chunks[idx++]);
      else controller.close();
    },
    cancel: onCancel,
  });
}

test('Aiapbot leaves safeDownload dispatcher active by default, bounds /result JSON, and cancels unread error bodies', async (t) => {
  const media = await validMp4();
  const seenDispatchers: Array<{ url: string; hasDispatcher: boolean }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit & { dispatcher?: unknown }) => {
    const url = String(input);
    if (url.startsWith('https://cdn.example/')) {
      seenDispatchers.push({ url, hasDispatcher: Boolean(init?.dispatcher) });
      const body = url.endsWith('.mp4') ? media : TINY_PNG;
      return new Response(new Uint8Array(body), { headers: { 'content-type': url.endsWith('.mp4') ? 'video/mp4' : 'image/png' } });
    }
    if (url === `${AIAPBOT_BASE_URL}/video/generations`) return Response.json({ id: 'pin-v1' });
    if (url === `${AIAPBOT_BASE_URL}/video/jobs/pin-v1`) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/pinned.mp4' });
    if (url === `${AIAPBOT_BASE_URL}/images/generations`) return Response.json({ data: [{ url: 'https://cdn.example/pinned.png' }] });
    throw new Error(`unexpected ${url}`);
  });
  await generateAiapbotVideo({ model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P' }, new Map());
  await generateAiapbotImage({ model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'cat' });
  assert.deepEqual(seenDispatchers, [
    { url: 'https://cdn.example/pinned.mp4', hasDispatcher: true },
    { url: 'https://cdn.example/pinned.png', hasDispatcher: true },
  ]);

  // Oversized /result JSON (streamed and Content-Length) must fail with MEDIA_TOO_LARGE and cancel the body.
  const order = { taskId: 'big-json', workspaceId: AIAPBOT_ORDER_WORKSPACE, accountHash: aiapbotAccountHash(KEY) };
  for (const mode of ['stream', 'header'] as const) {
    let cancelled = 0;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    let pulled = 0;
    const body = mode === 'stream'
      ? new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(chunk);
          },
          cancel() { cancelled += 1; },
        })
      : cancelledStream(() => { cancelled += 1; }, [chunk]);
    await assert.rejects(() => recoverAiapbotVideo(order, KEY, async () => {}, {
      request: async (input) => {
        if (String(input).endsWith('/result')) {
          return new Response(
            body,
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                ...(mode === 'header' ? { 'content-length': String(SAFE_DOWNLOAD_LIMITS.schema + 1) } : {}),
              },
            },
          );
        }
        return Response.json({ status: 'succeeded' });
      },
    }), (err: unknown) => err instanceof SafeDownloadError && err.code === 'MEDIA_TOO_LARGE' && err.status === 413);
    assert.equal(cancelled, 1, `expected /result ${mode} body to be cancelled`);
    if (mode === 'stream') assert.ok(pulled <= 6, `expected stream to stop pulling early, got ${pulled}`);
  }

  // Direct request() error paths must cancel their unread response bodies.
  const makeCancelTracker = () => {
    let count = 0;
    return { body: () => cancelledStream(() => { count += 1; }), count: () => count };
  };
  const cat402 = makeCancelTracker();
  await assert.rejects(() => listAiapbotModels({ apiKey: KEY, request: async () => new Response(cat402.body(), { status: 402 }) }), AiapbotPortalError);
  assert.equal(cat402.count(), 1);

  const cat503 = makeCancelTracker();
  const listed = await listAiapbotModels({ apiKey: KEY, request: async () => new Response(cat503.body(), { status: 503 }) });
  assert.equal(listed.failed, true);
  assert.equal(cat503.count(), 1);

  const rec503 = makeCancelTracker();
  assert.equal(await recoverAiapbotVideo(order, KEY, async () => {}, { request: async () => new Response(rec503.body(), { status: 503 }) }), undefined);
  assert.equal(rec503.count(), 1);

  const res402 = makeCancelTracker();
  await assert.rejects(() => recoverAiapbotVideo(order, KEY, async () => {}, {
    request: async (input) => String(input).endsWith('/result')
      ? new Response(res402.body(), { status: 402 })
      : Response.json({ status: 'succeeded' }),
  }), AiapbotPortalError);
  assert.equal(res402.count(), 1);

  const speech402 = makeCancelTracker();
  await assert.rejects(() => generateAiapbotSpeech(
    { model: 'lf/voxcpm2', apiKey: KEY, prompt: 'hello' },
    { request: async () => new Response(speech402.body(), { status: 402 }) },
  ), AiapbotPortalError);
  assert.equal(speech402.count(), 1);
});

test('S03: detached submit, beforeDispatch dedup, VideoPendingError parity, and readImages outside shared submit', async () => {
  const media = await validMp4();
  const fastClock = { now: () => 0, wait: async () => {} };

  // Video: Caller 1 aborts mid-POST; POST resolves in accepted; Caller 2 resumes without beforeDispatch or 2nd POST.
  const vidPostStarted = Promise.withResolvers<void>();
  const vidPostFinish = Promise.withResolvers<Response>();
  const vidAccepted = new Map<string, Promise<string>>();
  let vidPosts = 0;
  let vidDispatches = 0;
  const vidReq = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/generations')) {
      vidPosts += 1;
      vidPostStarted.resolve();
      return vidPostFinish.promise;
    }
    if (url.endsWith('/video/jobs/vid-det')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/vid-det.mp4' });
    if (url === 'https://cdn.example/vid-det.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  };
  const ac1 = new AbortController();
  const call1 = generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9',
    duration: 5, resolution: '480P', idempotencyKey: 'det-v1', signal: ac1.signal,
    beforeDispatch: async () => { vidDispatches += 1; },
  }, vidAccepted, { request: vidReq, clock: fastClock });
  await vidPostStarted.promise;
  ac1.abort(new DOMException('caller1 cancelled', 'AbortError'));
  await assert.rejects(() => call1, /AbortError|cancelled/);
  vidPostFinish.resolve(Response.json({ id: 'vid-det' }));
  await vidAccepted.values().next().value;
  const call2 = await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9',
    duration: 5, resolution: '480P', idempotencyKey: 'det-v1',
    beforeDispatch: async () => { vidDispatches += 1; },
  }, vidAccepted, { request: vidReq, clock: fastClock });
  assert.equal(call2.predictionId, 'vid-det');
  assert.equal(vidPosts, 1);
  assert.equal(vidDispatches, 1);

  // Video poll non-402 non-OK emits waitTimedOut: true and throws VideoPendingError; abort post-succeeded never downgrades.
  const receipts: Array<{ status?: string; waitTimedOut?: boolean | 'needs_reconciliation' }> = [];
  await assert.rejects(() => generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P',
    onReceipt: async (r) => { receipts.push(r); },
  }, new Map(), {
    clock: fastClock,
    request: async (input) => String(input).endsWith('/video/generations') ? Response.json({ id: 'vid-403' }) : new Response('denied', { status: 403 }),
  }), (err: unknown) => err instanceof VideoPendingError && err.taskId === 'vid-403' && err.timedOut === true);
  assert.deepEqual(receipts.map(r => [r.status, r.waitTimedOut]), [['pending', undefined], ['pending', true]]);

  const postAc = new AbortController();
  const postReceipts: Array<{ status?: string; waitTimedOut?: boolean | 'needs_reconciliation' }> = [];
  await assert.rejects(() => generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'pan', mode: 'text-to-video', aspectRatio: '16:9', duration: 5, resolution: '480P',
    signal: postAc.signal, onReceipt: async (r) => { postReceipts.push(r); },
  }, new Map(), {
    clock: fastClock,
    request: async (input) => {
      const url = String(input);
      if (url.endsWith('/video/generations')) return Response.json({ id: 'vid-dl-abort' });
      if (url.endsWith('/video/jobs/vid-dl-abort')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/abort.mp4' });
      postAc.abort(new DOMException('cancel download', 'AbortError'));
      throw new DOMException('aborted', 'AbortError');
    },
  }), (err: unknown) => err instanceof VideoPendingError && err.taskId === 'vid-dl-abort');
  assert.deepEqual(postReceipts.map(r => r.status), ['pending', 'succeeded']);

  // Image: Caller 1 aborts mid-POST while Caller 2 shares inflight; beforeDispatch runs once; sync readImages stays isolated.
  const imgTasks = new Map<string, Promise<string>>();
  const imgStarted = Promise.withResolvers<void>();
  const imgFinish = Promise.withResolvers<Response>();
  let imgPosts = 0;
  let imgDispatches = 0;
  const imgReq = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/images/generations')) {
      imgPosts += 1;
      imgStarted.resolve();
      return imgFinish.promise;
    }
    return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
  };
  const iac = new AbortController();
  const img1 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'cat', idempotencyKey: 'det-img', signal: iac.signal,
    beforeDispatch: async () => { imgDispatches += 1; },
  }, { tasks: imgTasks, request: imgReq, clock: fastClock });
  await imgStarted.promise;
  const img2 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'cat', idempotencyKey: 'det-img',
    beforeDispatch: async () => { imgDispatches += 1; },
  }, { tasks: imgTasks, request: imgReq, clock: fastClock });
  iac.abort(new DOMException('abort img1', 'AbortError'));
  await assert.rejects(() => img1, /AbortError|abort img1/);
  imgFinish.resolve(Response.json({ id: 'img-det', status: 'processing' }));
  const imgRes = await img2;
  assert.equal(imgRes.predictionId, 'img-det');
  assert.equal(imgPosts, 1);
  assert.equal(imgDispatches, 1);

  const syncTasks = new Map<string, Promise<string>>();
  const syncStarted = Promise.withResolvers<void>();
  const syncFinish = Promise.withResolvers<Response>();
  const syncAc = new AbortController();
  let dlCalls = 0;
  const syncReq = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/images/generations')) {
      syncStarted.resolve();
      return syncFinish.promise;
    }
    if (++dlCalls === 1) {
      syncAc.abort(new DOMException('abort dl', 'AbortError'));
      throw new DOMException('abort dl', 'AbortError');
    }
    return new Response(new Uint8Array(TINY_PNG), { headers: { 'content-type': 'image/png' } });
  };
  const s1 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'dog', idempotencyKey: 'sync-iso', signal: syncAc.signal,
  }, { tasks: syncTasks, request: syncReq, clock: fastClock });
  await syncStarted.promise;
  const s2 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'dog', idempotencyKey: 'sync-iso',
  }, { tasks: syncTasks, request: syncReq, clock: fastClock });
  syncFinish.resolve(Response.json({ data: [{ url: 'https://cdn.example/sync.png' }] }));
  await assert.rejects(() => s1, /abort dl|AbortError/);
  assert.equal((await s2).outputs.length, 1);
});

test('S03: disabled Aiapbot recovery, VideoRecoveryAccessError, no succeeded downgrade, jobId receipt, and actualCostUsd preservation', async (t) => {
  const media = await validMp4();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-s03-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(path.join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'aiapbot', enabled: false, apiKey: KEY });
  const store = new ProjectStore(path.join(dir, 'projects'));
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const { project, canvas } = await store.createProject({ name: 'S03Recover' });
  const vid: CanvasNode = { id: 'vid', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'V', status: 'error', prompt: 'pan' } };
  await store.updateCanvas(project.id, canvas.id, { nodes: [vid], edges: [] });

  const order = {
    id: 'job-batch-b1', jobId: 'job-batch', taskId: 'vid-disabled', taskUrl: `${AIAPBOT_BASE_URL}/video/jobs/vid-disabled`,
    canvasId: canvas.id, nodeId: 'vid', workspaceId: AIAPBOT_ORDER_WORKSPACE, accountHash: aiapbotAccountHash(KEY),
    status: 'succeeded' as const, actualCostUsd: 0.42,
    take: { id: 'take-1', createdAt: new Date().toISOString(), modelId: 'lf/happywan', prompt: 'pan', costUsd: 0.42 },
  };
  await store.addProjectCost(project.id, 0.42, order);
  await store.addProjectCost(project.id, 0, { ...order, actualCostUsd: undefined, take: { ...order.take, costUsd: undefined } });
  const afterMerge = (await store.getProject(project.id)).videoOrders?.[0];
  assert.equal(afterMerge?.actualCostUsd, 0.42);
  assert.equal(afterMerge?.take.costUsd, 0.42);

  // Missing key -> 401; wrong key -> 403; succeeded + 503 never calls update('pending').
  await assert.rejects(() => recoverAiapbotVideo(order, undefined, async () => {}), (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 401);
  await assert.rejects(() => recoverAiapbotVideo(order, 'wrong-key', async () => {}), (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 403);
  const statuses: string[] = [];
  await recoverAiapbotVideo(order, KEY, async (s) => { statuses.push(s); }, {
    request: async () => new Response('down', { status: 503 }),
  });
  assert.deepEqual(statuses, []);

  // Disabled Aiapbot provider with matching key recovers and clears pending receipt using order.jobId (not order.id).
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'vid');
  await receipt.claim('job-batch');
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/jobs/vid-disabled')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/disabled.mp4' });
    if (url === 'https://cdn.example/disabled.mp4') return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`unexpected ${url}`);
  });
  const recovered = await executor.recoverVideoOrder(project.id, order.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined);
  assert.equal((await store.getProject(project.id)).videoOrders?.[0].actualCostUsd, 0.42);

  // Already-saved order still clears pending receipt keyed by order.jobId (not order.id).
  await receipt.claim('job-batch');
  assert.equal((await executor.recoverVideoOrder(project.id, order.id)).status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined);
});

test('S03 R1: concurrent beforeDispatch TOCTOU, accepted-hit onQueueState, succeeded no-downgrade via executor, and download 401/402/429 pending guard', async (t) => {
  const media = await validMp4();
  const fastClock = { now: () => 0, wait: async () => {} };

  // Video concurrent TOCTOU across async beforeDispatch() + accepted-hit onQueueState.
  const vAccepted = new Map<string, Promise<string>>();
  const vGate = Promise.withResolvers<void>();
  let vDispatches = 0;
  let vPosts = 0;
  const vReq = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/generations')) { vPosts += 1; return Response.json({ id: 'v-race' }); }
    if (url.endsWith('/video/jobs/v-race')) return Response.json({ status: 'succeeded', video_url: 'https://cdn.example/vr.mp4' });
    return new Response(new Uint8Array(media), { headers: { 'content-type': 'video/mp4' } });
  };
  const v1 = generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'race', mode: 'text-to-video', aspectRatio: '16:9',
    duration: 5, resolution: '480P', idempotencyKey: 'v-toctou',
    beforeDispatch: async () => { vDispatches += 1; await vGate.promise; },
  }, vAccepted, { request: vReq, clock: fastClock });
  const v2 = generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'race', mode: 'text-to-video', aspectRatio: '16:9',
    duration: 5, resolution: '480P', idempotencyKey: 'v-toctou',
    beforeDispatch: async () => { vDispatches += 1; await vGate.promise; },
  }, vAccepted, { request: vReq, clock: fastClock });
  vGate.resolve();
  const [vr1, vr2] = await Promise.all([v1, v2]);
  assert.equal(vPosts, 1);
  assert.equal(vDispatches, 2);
  assert.equal(vr1.predictionId, 'v-race');
  assert.equal(vr2.predictionId, 'v-race');
  const queueStates: string[] = [];
  let retryDispatches = 0;
  await generateAiapbotVideo({
    model: 'lf/happywan', apiKey: KEY, prompt: 'race', mode: 'text-to-video', aspectRatio: '16:9',
    duration: 5, resolution: '480P', idempotencyKey: 'v-toctou',
    onQueueState: (s) => { queueStates.push(`${s.status}:${s.reason}`); },
    beforeDispatch: async () => { retryDispatches += 1; },
  }, vAccepted, { request: vReq, clock: fastClock });
  assert.deepEqual(queueStates, ['running:direct']);
  assert.equal(retryDispatches, 0);

  // Image concurrent TOCTOU across async beforeDispatch().
  const iTasks = new Map<string, Promise<string>>();
  const iGate = Promise.withResolvers<void>();
  let iPosts = 0;
  const iReq = async (input: string | URL) => {
    if (String(input).endsWith('/images/generations')) { iPosts += 1; return Response.json({ id: 'i-race', status: 'processing' }); }
    return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
  };
  const i1 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'race', idempotencyKey: 'i-toctou',
    beforeDispatch: async () => { await iGate.promise; },
  }, { tasks: iTasks, request: iReq, clock: fastClock });
  const i2 = generateAiapbotImage({
    model: 'lf/minimax-h3-image-pro', apiKey: KEY, prompt: 'race', idempotencyKey: 'i-toctou',
    beforeDispatch: async () => { await iGate.promise; },
  }, { tasks: iTasks, request: iReq, clock: fastClock });
  iGate.resolve();
  const [ir1, ir2] = await Promise.all([i1, i2]);
  assert.equal(iPosts, 1);
  assert.equal(ir1.predictionId, 'i-race');
  assert.equal(ir2.predictionId, 'i-race');

  // Executor restoreVideoOrder ignores update('pending') on already-succeeded order; download 401/402/429 keeps .pending.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-s03-r1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'S03R1' });
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [401, 402, 429, 0].map(code => ({
      id: `v-${code}`, type: 'video', position: { x: 0, y: 0 },
      data: { nodeType: 'video', label: `V${code}`, status: 'idle', prompt: 'pan', providerId: 'opendesign-account', model: 'opendesign:happywan' },
    })),
    edges: [],
  });
  let dlStatus = 401;
  const gateway: ProviderGatewayLike = {
    generateText: async () => { throw new Error('unused'); },
    generateImage: async () => { throw new Error('unused'); },
    generateAudio: async () => { throw new Error('unused'); },
    recoverVideo: async (_order, update) => { await update('pending'); return undefined; },
    generateVideo: async (input) => {
      await input.beforeDispatch?.();
      await input.onReceipt?.({
        taskId: `t-${dlStatus}`, taskUrl: `https://example.invalid/${dlStatus}`, status: 'succeeded',
        modelId: 'opendesign:happywan', providerId: 'opendesign-account', accountHash: 'acct', workspaceId: 'ws',
      });
      throw new OpenDesignMediaError('video', dlStatus, JSON.stringify({ error: { message: 'download failed' } }));
    },
  };
  const executor = new WorkflowExecutor(store, gateway);
  for (const code of [401, 402, 429] as const) {
    dlStatus = code;
    await assert.rejects(() => executor.runNode(project.id, canvas.id, `v-${code}`, { guarded: true }), OpenDesignMediaError);
    assert.ok(await new ExecutionReceipt(project.rootDir, canvas.id, `v-${code}`).pendingJob(), `expected .pending kept on HTTP ${code}`);
  }
  const existingOrder = {
    id: 'ord-ok', jobId: 'job-ok', taskId: 't-ok', taskUrl: 'https://example.invalid/ok', canvasId: canvas.id, nodeId: 'v-0',
    workspaceId: 'ws', accountHash: 'acct', status: 'succeeded' as const,
    take: { id: 'take-ok', createdAt: new Date().toISOString(), modelId: 'opendesign:happywan', prompt: 'pan', costUsd: 0.1 },
  };
  await store.addProjectCost(project.id, 0.1, existingOrder);
  const rec = await executor.recoverVideoOrder(project.id, 'ord-ok');
  assert.equal(rec.status, 'succeeded');
  assert.equal((await store.getProject(project.id)).videoOrders?.find(o => o.id === 'ord-ok')?.status, 'succeeded');
});

test('video recover timeout leaves a pending order recoverable instead of throwing', async () => {
  const { AIAPBOT_VIDEO_RECOVER_TIMEOUT_MS } = await import('../server/providers/aiapbot-video-recovery.ts');
  assert.equal(AIAPBOT_VIDEO_RECOVER_TIMEOUT_MS, 420_000);
  const updates: string[] = [];
  const order = {
    taskId: 'vid-slow', workspaceId: AIAPBOT_ORDER_WORKSPACE, accountHash: aiapbotAccountHash(KEY), status: 'pending' as const,
  };
  const result = await recoverAiapbotVideo(order, KEY, async (status) => { updates.push(status); }, {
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
