import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AIAPBOT_ORDER_WORKSPACE, aiapbotAccountHash, AiapbotPortalError, generateAiapbotImage, generateAiapbotVideo, POLL_5XX_LIMIT, POLL_INTERVAL_MS, recoverAiapbotVideoOutput } from '../server/providers/aiapbot.ts';
import { recoverAiapbotImage } from '../server/providers/aiapbot-images.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import type { AiapbotManifestModel } from '../shared/aiapbot-models.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const KEY = 'test-batch2-aiapbot-key';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const IMAGE_MANIFEST: readonly AiapbotManifestModel[] = [{
  id: 'lf/fixture-image',
  displayName: 'Fixture Image',
  modality: 'image',
  supportedModes: ['text-to-image'],
  pollBudgetMs: 180_000,
  aliases: [],
}];

function fastClock() {
  let time = 0;
  const waits: number[] = [];
  return {
    get time() { return time; },
    waits,
    now: () => time,
    wait: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      waits.push(ms);
      time += ms;
    },
  };
}

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('video poll retries transient fetch error and succeeds on poll 2', async () => {
  const clock = fastClock();
  let polls = 0;
  const request = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/generations')) return Response.json({ id: 'vid-retry-1' });
    if (url.endsWith('/video/jobs/vid-retry-1')) {
      polls += 1;
      if (polls === 1) throw new TypeError('fetch failed');
      return Response.json({ id: 'vid-retry-1', status: 'succeeded' });
    }
    if (url.endsWith('/video/jobs/vid-retry-1/result')) {
      return new Response(new Uint8Array(VALID_MP4_BUFFER), { headers: { 'content-type': 'video/mp4' } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const result = await generateAiapbotVideo({
    model: 'lf/happywan',
    apiKey: KEY,
    prompt: 'ocean waves',
    aspectRatio: '16:9',
    mode: 'text-to-video',
  }, new Map(), { request, clock });
  assert.equal(result.predictionId, 'vid-retry-1');
  assert.equal(polls, 2);
  assert.deepEqual(clock.waits, [POLL_INTERVAL_MS]);
});

test('video poll persists waitTimedOut after POLL_5XX_LIMIT transient fetch errors or abort', async () => {
  const clock = fastClock();
  let polls = 0;
  const receipts: Array<{ status?: string; waitTimedOut?: boolean | 'needs_reconciliation' }> = [];
  const failing = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/generations')) return Response.json({ id: 'vid-err-3' });
    polls += 1;
    throw new TypeError('ECONNRESET');
  };
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan',
      apiKey: KEY,
      prompt: 'rain',
      aspectRatio: '16:9',
      mode: 'text-to-video',
      onReceipt: async (r) => { receipts.push(r); },
    }, new Map(), { request: failing, clock }),
    (err: unknown) => err instanceof VideoPendingError && err.taskId === 'vid-err-3' && err.timedOut === true,
  );
  assert.equal(polls, POLL_5XX_LIMIT);
  assert.equal(receipts.at(-1)?.status, 'pending');
  assert.equal(receipts.at(-1)?.waitTimedOut, true);
  assert.equal(clock.waits.length, POLL_5XX_LIMIT - 1);

  const ac = new AbortController();
  let abortPolls = 0;
  const abortReceipts: Array<{ status?: string; waitTimedOut?: boolean | 'needs_reconciliation' }> = [];
  const aborting = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/video/generations')) return Response.json({ id: 'vid-abort-err' });
    abortPolls += 1;
    ac.abort(new DOMException('cancelled', 'AbortError'));
    throw new TypeError('fetch failed');
  };
  await assert.rejects(
    () => generateAiapbotVideo({
      model: 'lf/happywan',
      apiKey: KEY,
      prompt: 'storm',
      aspectRatio: '16:9',
      mode: 'text-to-video',
      signal: ac.signal,
      onReceipt: async (r) => { abortReceipts.push(r); },
    }, new Map(), { request: aborting, clock: fastClock() }),
    (err: unknown) => err instanceof VideoPendingError && err.taskId === 'vid-abort-err' && err.timedOut === true,
  );
  assert.equal(abortPolls, 1);
  assert.equal(abortReceipts.at(-1)?.waitTimedOut, true);
});

test('image poll retries transient fetch error, succeeds on poll 2, and persists waitTimedOut after limit', async () => {
  const clock = fastClock();
  let posts = 0;
  let polls = 0;
  const request = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/images/generations')) {
      posts += 1;
      return Response.json({ id: 'img-retry-1', status: 'processing' });
    }
    if (url.endsWith('/images/jobs/img-retry-1')) {
      polls += 1;
      if (polls === 1) throw new TypeError('fetch failed');
      return Response.json({ status: 'succeeded', data: [{ b64_json: TINY_PNG.toString('base64') }] });
    }
    throw new Error(`unexpected ${url}`);
  };
  const ok = await generateAiapbotImage({
    model: 'lf/fixture-image',
    apiKey: KEY,
    prompt: 'meadow',
    idempotencyKey: 'img-retry-k1',
  }, { request, clock, manifest: IMAGE_MANIFEST, tasks: new Map() });
  assert.equal(ok.predictionId, 'img-retry-1');
  assert.equal(posts, 1);
  assert.equal(polls, 2);
  assert.deepEqual(clock.waits, [POLL_INTERVAL_MS, POLL_INTERVAL_MS]);

  const failClock = fastClock();
  let failPolls = 0;
  const receipts: Array<{ status?: string; waitTimedOut?: boolean }> = [];
  const failing = async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/images/generations')) return Response.json({ id: 'img-err-3', status: 'processing' });
    failPolls += 1;
    if (failPolls === 2) throw new TypeError('socket hang up');
    return new Response('unavailable', { status: 503 });
  };
  await assert.rejects(
    () => generateAiapbotImage({
      model: 'lf/fixture-image',
      apiKey: KEY,
      prompt: 'cliff',
      idempotencyKey: 'img-err-k1',
      onImageReceipt: async (r) => { receipts.push(r); },
    }, { request: failing, clock: failClock, manifest: IMAGE_MANIFEST, tasks: new Map() }),
    /still billing/,
  );
  assert.equal(failPolls, POLL_5XX_LIMIT);
  assert.equal(receipts.at(-1)?.status, 'pending');
  assert.equal(receipts.at(-1)?.waitTimedOut, true);
});

test('recoverAiapbotVideoOutput and recoverAiapbotImage surface 401/402/403/404 and keep 429/503 pending', async () => {
  const hash = aiapbotAccountHash(KEY);
  const videoOrder = { taskId: 'vid-rec-1', workspaceId: AIAPBOT_ORDER_WORKSPACE, accountHash: hash, status: 'pending' as const };
  const imageOrder = { taskId: 'img-rec-1', providerId: 'aiapbot' as const, accountHash: hash, status: 'pending' as const };

  for (const [label, run, taskId] of [
    ['video', (status: number, orderStatus: 'pending' | 'succeeded' = 'pending') => {
      const updates: string[] = [];
      return recoverAiapbotVideoOutput(
        { ...videoOrder, status: orderStatus },
        KEY,
        async (s) => { updates.push(s); },
        { request: async () => new Response('err', { status }) },
      ).then((res) => ({ res, updates }));
    }, videoOrder.taskId],
    ['image', (status: number, orderStatus: 'pending' | 'succeeded' = 'pending') => {
      const updates: string[] = [];
      return recoverAiapbotImage(
        { ...imageOrder, status: orderStatus },
        KEY,
        async (s) => { updates.push(s); },
        { request: async () => new Response('err', { status }) },
      ).then((res) => ({ res, updates }));
    }, imageOrder.taskId],
  ] as const) {
    await assert.rejects(
      () => run(402),
      (err: unknown) => err instanceof AiapbotPortalError && err.status === 402 && err.taskId === taskId,
      `${label} 402`,
    );
    await assert.rejects(
      () => run(401),
      (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 401,
      `${label} 401`,
    );
    await assert.rejects(
      () => run(403),
      (err: unknown) => err instanceof VideoRecoveryAccessError && err.status === 403,
      `${label} 403`,
    );
    await assert.rejects(
      () => run(404),
      new RegExp(`Aiapbot ${label} job ${taskId} not found \\(HTTP 404\\)`),
      `${label} 404`,
    );
    for (const transient of [429, 503]) {
      const pending = await run(transient, 'pending');
      assert.equal(pending.res, undefined, `${label} ${transient} pending result`);
      assert.deepEqual(pending.updates, ['pending'], `${label} ${transient} pending updates`);
      const done = await run(transient, 'succeeded');
      assert.equal(done.res, undefined, `${label} ${transient} succeeded result`);
      assert.deepEqual(done.updates, [], `${label} ${transient} succeeded updates`);
    }
  }
});

test('ExecutionReceipt.adopt checks completed first, replaces atomically, and protects foreign owners', async (t) => {
  const root = await tempDir(t, 'opentv-adopt-guard-');
  const execDir = path.join(root, '.opentv', 'executions');

  // 1. Existing .done rejects without touching .pending or leaving .tmp files.
  const doneReceipt = new ExecutionReceipt(root, 'canvas-1', 'node-done', 'op-1');
  const doneOwner = new ExecutionReceipt(root, 'canvas-1', 'node-done', 'op-1');
  await doneOwner.claim('job-original');
  await doneOwner.finish();
  await mkdir(execDir, { recursive: true });
  const pendingPath = (doneReceipt as unknown as { pending: string }).pending;
  await writeFile(pendingPath, 'job-recovering', { mode: 0o600 });

  await assert.rejects(() => doneReceipt.adopt('job-recovering', 'job-retry'), /already completed/);
  assert.equal(await doneReceipt.pendingJob(), 'job-recovering');
  assert.equal((await readdir(execDir)).some((name) => name.endsWith('.tmp')), false);

  // 2. Normal adopt replaces .pending atomically and leaves no .tmp files.
  const cleanReceipt = new ExecutionReceipt(root, 'canvas-1', 'node-clean', 'op-2');
  await cleanReceipt.claim('job-first');
  await cleanReceipt.adopt('job-first', 'job-second');
  assert.equal(await cleanReceipt.pendingJob(), 'job-second');
  assert.equal((await readdir(execDir)).some((name) => name.endsWith('.tmp')), false);

  // 3. Post-rename .done race never deletes a foreign owner's .pending.
  const raceReceipt = new ExecutionReceipt(root, 'canvas-1', 'node-race', 'op-3');
  await raceReceipt.claim('job-r1');
  const raceInternal = raceReceipt as unknown as {
    pending: string;
    completed: string;
    checkCompleted: () => Promise<void>;
  };
  const realCheckCompleted = raceInternal.checkCompleted.bind(raceReceipt);
  let checks = 0;
  raceInternal.checkCompleted = async () => {
    checks += 1;
    if (checks === 2) {
      await writeFile(raceInternal.completed, 'job-finished', { mode: 0o600 });
      await writeFile(raceInternal.pending, 'job-foreign', { mode: 0o600 });
    }
    return realCheckCompleted();
  };
  await assert.rejects(() => raceReceipt.adopt('job-r1', 'job-r2'), /already completed/);
  assert.equal(await readFile(raceInternal.pending, 'utf8'), 'job-foreign');
  assert.equal((await readdir(execDir)).some((name) => name.endsWith('.tmp')), false);

  // 4. Post-rename .done race still cleans up our own .pending.
  const ownRace = new ExecutionReceipt(root, 'canvas-1', 'node-own-race', 'op-4');
  await ownRace.claim('job-o1');
  const ownInternal = ownRace as unknown as {
    completed: string;
    checkCompleted: () => Promise<void>;
  };
  const realOwnCheck = ownInternal.checkCompleted.bind(ownRace);
  let ownChecks = 0;
  ownInternal.checkCompleted = async () => {
    ownChecks += 1;
    if (ownChecks === 2) {
      await writeFile(ownInternal.completed, 'job-o-done', { mode: 0o600 });
    }
    return realOwnCheck();
  };
  await assert.rejects(() => ownRace.adopt('job-o1', 'job-o2'), /already completed/);
  assert.equal(await ownRace.pendingJob(), undefined);
  assert.equal((await readdir(execDir)).some((name) => name.endsWith('.tmp')), false);

  // 5. Foreign owner already in .pending rejects without modifying it.
  const foreignReceipt = new ExecutionReceipt(root, 'canvas-1', 'node-foreign', 'op-5');
  await foreignReceipt.claim('job-other');
  await assert.rejects(() => foreignReceipt.adopt('job-mine', 'job-new'), /job-other/);
  assert.equal(await foreignReceipt.pendingJob(), 'job-other');
});
