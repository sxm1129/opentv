import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AIAPBOT_DEFAULT_IMAGE_MODEL } from '../shared/aiapbot-models.ts';
import type { ImageOrder } from '../shared/image-order.ts';
import { NodeValidationError } from '../shared/node-validation.ts';
import type { CanvasNode } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { OpenDesignMediaError } from '../server/providers/opendesign.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { assertOpenImageOrderCompatible, buildImageOrderPlan, imageOrderInputKey } from '../server/workflows/image-orders.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const ALT_MODEL = 'lf/flux-3-dev';
const ACCOUNT_HASH = 'a'.repeat(64);

async function makeFixture(t: TestContext, opts?: {
  onGenerateImage?: ProviderGatewayLike['generateImage'];
  onRecoverImage?: ProviderGatewayLike['recoverImage'];
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-b1a-img-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(path.join(dir, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'B1aImageGuard' });
  const generateCalls: Array<Parameters<ProviderGatewayLike['generateImage']>[0]> = [];
  const providers: ProviderGatewayLike = {
    generateText: async () => { throw new Error('unused'); },
    generateImage: async (input) => {
      generateCalls.push(input);
      if (opts?.onGenerateImage) return opts.onGenerateImage(input);
      return {
        outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }],
        model: input.model ?? AIAPBOT_DEFAULT_IMAGE_MODEL,
        providerId: input.providerId ?? 'aiapbot',
        costUsd: 0.01,
      };
    },
    generateVideo: async () => { throw new Error('unused'); },
    generateAudio: async () => { throw new Error('unused'); },
    recoverImage: opts?.onRecoverImage ?? (async () => [{ buffer: TINY_PNG, mimeType: 'image/png' }]),
  };
  const executor = new WorkflowExecutor(store, providers);
  return { dir, store, executor, project, canvas, generateCalls };
}

function makeImageNode(id: string, data: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      nodeType: 'image',
      label: 'Img',
      status: 'idle',
      prompt: 'sunset over mountains',
      providerId: 'aiapbot',
      model: AIAPBOT_DEFAULT_IMAGE_MODEL,
      aspectRatio: '16:9',
      ...data,
    },
  };
}

function nodeExecKey(projectId: string, canvasId: string, nodeId: string): string {
  return `${projectId}:${canvasId}:${nodeId}`;
}

async function seedOpenOrder(
  store: ProjectStore,
  projectId: string,
  canvasId: string,
  node: CanvasNode,
  opts: {
    id?: string;
    jobId?: string;
    taskId?: string;
    status: 'pending' | 'succeeded';
    waitTimedOut?: boolean;
    batchIdx?: number;
  },
): Promise<ImageOrder> {
  const project = await store.getProject(projectId);
  const baseKey = nodeExecKey(projectId, canvasId, node.id);
  const batchIdx = opts.batchIdx ?? 0;
  const plan = buildImageOrderPlan({
    node,
    combinedPrompt: node.data.prompt ?? '',
    aspectRatio: node.data.aspectRatio ?? '16:9',
    nodeExecKey: baseKey,
  });
  const now = new Date().toISOString();
  const order: ImageOrder = {
    id: opts.id ?? 'ord-a',
    jobId: opts.jobId ?? 'job-order-a',
    taskId: opts.taskId ?? 'task-order-a',
    canvasId,
    nodeId: node.id,
    providerId: 'aiapbot',
    modelId: node.data.model ?? AIAPBOT_DEFAULT_IMAGE_MODEL,
    accountHash: ACCOUNT_HASH,
    inputKey: plan.inputKeyForBatch(batchIdx),
    prompt: node.data.prompt ?? '',
    aspectRatio: node.data.aspectRatio ?? '16:9',
    mode: plan.mode,
    batchIdx,
    status: opts.status,
    ...(opts.waitTimedOut ? { waitTimedOut: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const updated = await store.recordImageOrder(projectId, order);
  const receipt = new ExecutionReceipt(project.rootDir, canvasId, node.id);
  await receipt.claim(order.jobId!);
  return updated.imageOrders!.find(o => o.id === order.id)!;
}

for (const statusCase of [
  { label: 'pending + waitTimedOut', status: 'pending' as const, waitTimedOut: true },
  { label: 'succeeded', status: 'succeeded' as const, waitTimedOut: undefined },
]) {
  test(`P0-3: rejects changed prompt, changed model, and switched provider for open (${statusCase.label}) imageOrder without double spend`, async (t) => {
    const mutations: Array<{ name: string; patch: Partial<CanvasNode['data']>; requiredProviderId?: string; guarded: boolean }> = [
      { name: 'changed prompt (guarded)', patch: { prompt: 'ocean storm at night' }, guarded: true },
      { name: 'changed model (guarded)', patch: { model: ALT_MODEL }, guarded: true },
      { name: 'switched provider fal (guarded)', patch: { providerId: 'fal' }, guarded: true },
      { name: 'requiredProviderId fal (guarded)', patch: {}, requiredProviderId: 'fal', guarded: true },
      { name: 'changed prompt (unguarded)', patch: { prompt: 'ocean storm at night' }, guarded: false },
      { name: 'switched provider fal (unguarded)', patch: { providerId: 'fal' }, guarded: false },
    ];

    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i]!;
      const { store, executor, project, canvas, generateCalls } = await makeFixture(t);
      const nodeId = `img-${i}`;
      const originalNode = makeImageNode(nodeId);
      await store.updateCanvas(project.id, canvas.id, { nodes: [originalNode], edges: [] });
      const orderA = await seedOpenOrder(store, project.id, canvas.id, originalNode, {
        id: `ord-a-${i}`,
        jobId: `job-order-a-${i}`,
        taskId: `task-order-a-${i}`,
        status: statusCase.status,
        waitTimedOut: statusCase.waitTimedOut,
      });

      const changedNode = makeImageNode(nodeId, m.patch);
      await store.updateCanvas(project.id, canvas.id, { nodes: [changedNode], edges: [] });

      await assert.rejects(
        () => executor.runNode(project.id, canvas.id, nodeId, {
          guarded: m.guarded,
          ...(m.requiredProviderId ? { requiredProviderId: m.requiredProviderId } : {}),
        }),
        (err: unknown) => err instanceof NodeValidationError && err.message.includes(orderA.taskId),
        `expected NodeValidationError for ${statusCase.label} / ${m.name}`,
      );

      assert.equal(generateCalls.length, 0, `generateImage must not be called for ${m.name}`);
      const receipt = new ExecutionReceipt(project.rootDir, canvas.id, nodeId);
      assert.equal(await receipt.pendingJob(), orderA.jobId, `.pending must remain owned by ${orderA.jobId}`);
      const storedOrder = (await store.getProject(project.id)).imageOrders?.find(o => o.id === orderA.id);
      assert.deepEqual(storedOrder, orderA, 'open imageOrder must stay intact');
    }
  });
}

test('P0-3: rejects runtime override prompt/provider mismatch and batchCount shrink without touching .pending', async (t) => {
  const { store, executor, project, canvas, generateCalls } = await makeFixture(t);
  const node = makeImageNode('img-batch', { batchCount: 2 });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  const orderA = await seedOpenOrder(store, project.id, canvas.id, node, {
    id: 'ord-b1',
    jobId: 'job-b1',
    taskId: 'task-b1',
    status: 'pending',
    waitTimedOut: true,
    batchIdx: 1,
  });

  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-batch', { guarded: true, overrides: { prompt: 'different' } }),
    (err: unknown) => err instanceof NodeValidationError && err.message.includes(orderA.taskId),
  );
  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-batch', { guarded: true, overrides: { model: ALT_MODEL } }),
    (err: unknown) => err instanceof NodeValidationError && err.message.includes(orderA.taskId),
  );
  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-batch', { guarded: true, requiredProviderId: 'fal' }),
    (err: unknown) => err instanceof NodeValidationError && err.message.includes(orderA.taskId),
  );
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [makeImageNode('img-batch', { batchCount: 1 })],
    edges: [],
  });
  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-batch', { guarded: true }),
    (err: unknown) => err instanceof NodeValidationError && err.message.includes(orderA.taskId),
  );

  assert.equal(generateCalls.length, 0);
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-batch').pendingJob(), 'job-b1');
  assert.deepEqual((await store.getProject(project.id)).imageOrders?.[0], orderA);
});

test('P0-3: matching-input guarded retry still recovers open orderA via resumeImageOrder and clears .pending', async (t) => {
  const { store, executor, project, canvas, generateCalls } = await makeFixture(t, {
    onGenerateImage: async (input) => {
      assert.deepEqual(input.resumeImageOrder, { taskId: 'task-match-1', accountHash: ACCOUNT_HASH });
      await input.onImageReceipt?.({
        taskId: 'task-match-1',
        accountHash: ACCOUNT_HASH,
        modelId: input.model ?? AIAPBOT_DEFAULT_IMAGE_MODEL,
        status: 'succeeded',
      });
      return {
        outputs: [{ buffer: TINY_PNG, mimeType: 'image/png' }],
        model: input.model ?? AIAPBOT_DEFAULT_IMAGE_MODEL,
        providerId: 'aiapbot',
        costUsd: 0.01,
      };
    },
  });
  const node = makeImageNode('img-match');
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  await seedOpenOrder(store, project.id, canvas.id, node, {
    id: 'ord-match-1',
    jobId: 'job-match-1',
    taskId: 'task-match-1',
    status: 'pending',
    waitTimedOut: true,
  });

  const res = await executor.runNode(project.id, canvas.id, 'img-match', { guarded: true });
  assert.equal(generateCalls.length, 1);
  assert.deepEqual(generateCalls[0]?.resumeImageOrder, { taskId: 'task-match-1', accountHash: ACCOUNT_HASH });
  assert.equal(res.node.data.outputAssets?.length, 1);
  assert.equal((await store.getProject(project.id)).imageOrders?.[0]?.status, 'saved');
  assert.equal(await new ExecutionReceipt(project.rootDir, canvas.id, 'img-match').pendingJob(), undefined);
});

test('P0-3: batch 0 HTTP 400 on matching retry preserves .pending and keeps adopted batch 1 order recoverable', async (t) => {
  const { store, executor, project, canvas, generateCalls } = await makeFixture(t, {
    onGenerateImage: async () => {
      throw new OpenDesignMediaError('image', 400, 'bad request');
    },
  });
  const node = makeImageNode('img-b0-400', { batchCount: 2 });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  await seedOpenOrder(store, project.id, canvas.id, node, {
    id: 'ord-b1-400',
    jobId: 'job-b1-old',
    taskId: 'task-b1-400',
    status: 'pending',
    waitTimedOut: true,
    batchIdx: 1,
  });

  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-b0-400', { guarded: true, idempotencyKey: 'k-b0-400' }),
    /bad request/,
  );
  assert.equal(generateCalls.length, 1);
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'img-b0-400');
  const pendingJob = await receipt.pendingJob();
  assert.ok(pendingJob, '.pending must not be deleted when batch 1 order is still open');
  assert.notEqual(pendingJob, 'job-b1-old');
  const adopted = (await store.getProject(project.id)).imageOrders?.find(o => o.id === 'ord-b1-400');
  assert.equal(adopted?.jobId, pendingJob);
  assert.ok(adopted?.completionDigest);

  const recovered = await executor.recoverImageOrder(project.id, 'ord-b1-400');
  assert.equal(recovered.status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined);
});

test('P0-3: foreign .pending owner fails before mutating receipt, and assertOpenImageOrderCompatible blocks batch 0 tail reuse', async (t) => {
  const { store, executor, project, canvas, generateCalls } = await makeFixture(t);
  const node = makeImageNode('img-foreign');
  await store.updateCanvas(project.id, canvas.id, { nodes: [node], edges: [] });
  const now = new Date().toISOString();
  const baseKey = nodeExecKey(project.id, canvas.id, 'img-foreign');
  const plan = buildImageOrderPlan({ node, combinedPrompt: node.data.prompt ?? '', aspectRatio: '16:9', nodeExecKey: baseKey });
  await store.recordImageOrder(project.id, {
    id: 'ord-foreign',
    jobId: 'job-ord-owner',
    taskId: 'task-foreign',
    canvasId: canvas.id,
    nodeId: 'img-foreign',
    providerId: 'aiapbot',
    modelId: AIAPBOT_DEFAULT_IMAGE_MODEL,
    accountHash: ACCOUNT_HASH,
    inputKey: imageOrderInputKey({
      resumeScope: baseKey,
      model: node.data.model,
      prompt: plan.imagePrompt,
      mode: plan.mode,
      aspectRatio: '16:9',
    }),
    status: 'pending',
    waitTimedOut: true,
    createdAt: now,
    updatedAt: now,
  });
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, 'img-foreign');
  await receipt.claim('job-foreign-live');

  await assert.rejects(
    () => executor.runNode(project.id, canvas.id, 'img-foreign', { guarded: true, overrides: { prompt: 'changed' } }),
    /job-foreign-live/,
  );
  assert.equal(generateCalls.length, 0);
  assert.equal(await receipt.pendingJob(), 'job-foreign-live');

  const tailOrderId = 'task-tail';
  assert.throws(
    () => assertOpenImageOrderCompatible({
      order: {
        id: 'ord-tail', taskId: tailOrderId, canvasId: canvas.id, nodeId: 'n',
        providerId: 'aiapbot', modelId: AIAPBOT_DEFAULT_IMAGE_MODEL, accountHash: ACCOUNT_HASH,
        inputKey: plan.inputKeyForBatch(0), batchIdx: 0, status: 'pending', waitTimedOut: true,
        createdAt: now, updatedAt: now,
      },
      providerId: 'aiapbot',
      plan,
      usesTailAtBatch0: true,
      validationError: (msg) => new NodeValidationError(msg),
    }),
    (err: unknown) => err instanceof NodeValidationError && err.message.includes(tailOrderId),
  );
});
