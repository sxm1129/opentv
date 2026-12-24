import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../server/projects/store.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

test('guarded image batchCount > 1 keeps the receipt when take 2 is cancelled after dispatch', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-receipt-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'ImageBatchReceipt' });
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [{
      id: 'img-batch',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        nodeType: 'image',
        label: 'Batch',
        status: 'idle',
        prompt: 'draw',
        batchCount: 2,
      },
    }],
    edges: [],
  });

  let calls = 0;
  const take2Dispatched = Promise.withResolvers<void>();
  const holdTake2 = Promise.withResolvers<void>();
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
  const gateway: ProviderGatewayLike = {
    checksDispatch: true,
    generateText: unexpected,
    generateVideo: unexpected,
    generateAudio: unexpected,
    generateImage: async (input) => {
      await input.beforeDispatch?.();
      calls += 1;
      if (calls === 1) {
        return { outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }], model: 'test-image' };
      }
      take2Dispatched.resolve();
      await holdTake2.promise;
      input.signal?.throwIfAborted();
      return { outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }], model: 'test-image' };
    },
  };
  const executor = new WorkflowExecutor(store, gateway);
  const jobId = 'job-img-batch-receipt';
  const batchPromise = executor.runNode(project.id, canvas.id, 'img-batch', {
    guarded: true,
    jobId,
    idempotencyKey: 'img-batch-guarded-1',
  });
  await take2Dispatched.promise;
  assert.equal(executor.cancelJob(jobId), true);
  holdTake2.resolve();
  await assert.rejects(batchPromise, /cancelled|取消|aborted/i);
  assert.equal(calls, 2, 'take 2 must dispatch before the cancel');
  assert.ok(
    await new ExecutionReceipt(project.rootDir, canvas.id, 'img-batch', 'img-batch-guarded-1').pendingJob(),
    'take 2 dispatch must keep the guarded receipt',
  );

  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-batch', {
      guarded: true,
      idempotencyKey: 'img-batch-guarded-1',
    }),
    /unknown|Check job and provider status/i,
  );
  assert.equal(calls, 2, 'retry must not dispatch another image take');
});
