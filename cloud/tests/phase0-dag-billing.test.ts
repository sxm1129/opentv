import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ImageOrder } from '../../shared/image-order.ts';
import type { CanvasDocument, VideoOrder, WorkflowJob } from '../../shared/types.ts';
import type { CloudProviderHooks } from '../../server/cloud-contracts.ts';
import { ProjectStore } from '../../server/projects/store.ts';
import {
  currentCloudBillingOpId,
  estimateMaxInputTokens,
  PreDispatchBillingError,
  settleOrReleaseRecoveredOrder,
  withCloudBilling,
} from '../../server/providers/cloud-billing.ts';
import { VideoPendingError } from '../../server/providers/errors.ts';
import { withCloudJobScheduler, withCloudNodeLease, withCloudResourceLease } from '../../server/workflows/cloud-lease.ts';
import type { ProviderGatewayLike } from '../../server/workflows/executor.ts';
import { recoverProjectImageOrder } from '../../server/workflows/image-orders.ts';
import { recoverProjectVideoOrder, type RecoverVideoContext } from '../../server/workflows/video-orders-recovery.ts';
import { createCloudBillingHook } from '../billing/gateway-hook.ts';
import { QuotaLedger } from '../billing/ledger.ts';
import { quoteOperation } from '../billing/quote.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { PgJobScheduler } from '../queue/pg-job-scheduler.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeJob(id: string, projectId: string, kind: WorkflowJob['kind'] = 'workflow'): WorkflowJob {
  return {
    id,
    projectId,
    canvasId: 'c1',
    kind,
    status: 'queued',
    progress: 0,
    message: 'queued',
    startedAt: new Date().toISOString(),
    cancellable: true,
  };
}

function makeTinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

test('U-P0-05: syncResourceLimits updates resource_limits, workflow heartbeat transitions queued->running and honors cancel_requested_at', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1'), ('u2', 'u2@example.com', 'h', 'U2')`,
  );
  await db.appPool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, max_concurrent, max_ffmpeg_slots)
     VALUES ('ws1', 'ws1', 'WS1', 'u1', 2, 1), ('ws2', 'ws2', 'WS2', 'u2', 2, 1)`,
  );

  const scheduler = new PgJobScheduler({
    pool: db.appPool,
    workerId: 'w-hb-1',
    leaseDurationSec: 10,
    leaseRenewMs: 120,
    pollIntervalMs: 50,
  });
  t.after(() => scheduler.close());

  await scheduler.syncResourceLimits({ ffmpeg: 3, remote: 7 });
  const limitsRes = await db.appPool.query<{ resource_class: string; capacity: number }>(
    `SELECT resource_class, capacity FROM resource_limits ORDER BY resource_class`,
  );
  assert.deepEqual(limitsRes.rows, [
    { resource_class: 'ffmpeg', capacity: 3 },
    { resource_class: 'remote', capacity: 7 },
  ]);

  const scope1 = { tenantWorkspaceId: 'ws1', userId: 'u1', projectId: 'p1' };
  const scope2 = { tenantWorkspaceId: 'ws2', userId: 'u2', projectId: 'p2' };
  const wfJob = makeJob('wf-hb-1', 'p1', 'workflow');
  const accepted = await scheduler.accept(scope1, wfJob, 'idem-wf-hb', 'digest-wf-hb', {});
  assert.equal(accepted.created, true);

  const ctrl = new AbortController();
  const unregister = scheduler.registerWorkflowCancel(wfJob.id, ctrl);
  t.after(unregister);

  // First heartbeat transitions queued -> running and keeps run_epoch = 0.
  await delay(200);
  const runningRow = await db.appPool.query<{ status: string; started_at: Date | null; run_epoch: string }>(
    `SELECT status, started_at, run_epoch::text FROM cloud_jobs WHERE workspace_id = 'ws1' AND id = $1`,
    [wfJob.id],
  );
  assert.equal(runningRow.rows[0]?.status, 'running');
  assert.ok(runningRow.rows[0]?.started_at);
  assert.equal(runningRow.rows[0]?.run_epoch, '0');

  // Cross-tenant cancel attempt must NOT abort ws1's workflow controller.
  await assert.rejects(() => scheduler.cancel(scope2, wfJob.id), /Job not found/);
  assert.equal(ctrl.signal.aborted, false);

  // External cancel (simulating another worker setting cancel_requested_at) aborts within 1 heartbeat.
  await db.appPool.query(
    `UPDATE cloud_jobs SET cancel_requested_at = now() WHERE workspace_id = 'ws1' AND id = $1`,
    [wfJob.id],
  );
  await delay(300);
  assert.equal(ctrl.signal.aborted, true);

  const finished = await scheduler.finishAccepted(scope1, wfJob.id, {
    job: { ...wfJob, status: 'cancelled', finishedAt: new Date().toISOString() },
  });
  assert.equal(finished, true);
});

test('U-P0-05: workflow DAG leaf leases enforce max_concurrent and ffmpeg caps without double-acquire, and VideoPendingError detaches slot', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`,
  );
  await db.appPool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, max_concurrent, max_ffmpeg_slots)
     VALUES ('ws1', 'ws1', 'WS1', 'u1', 2, 1)`,
  );

  const scheduler = new PgJobScheduler({
    pool: db.appPool,
    workerId: 'w-dag-1',
    leaseDurationSec: 15,
    leaseRenewMs: 5000,
    pollIntervalMs: 40,
  });
  t.after(() => scheduler.close());
  await scheduler.syncResourceLimits({ ffmpeg: 1, remote: 4 });

  const scope = { tenantWorkspaceId: 'ws1', userId: 'u1', projectId: 'p1' };
  const wfJob = makeJob('wf-dag-1', 'p1', 'workflow');
  await scheduler.accept(scope, wfJob, 'idem-wf-dag', 'digest-wf-dag', {});

  const wfCtrl = new AbortController();
  const unregister = scheduler.registerWorkflowCancel(wfJob.id, wfCtrl);
  t.after(unregister);

  let activeRemote = 0;
  let peakRemote = 0;
  let activeFfmpeg = 0;
  let peakFfmpeg = 0;
  let nestedCalled = false;

  await withCloudJobScheduler(
    { scheduler, scope, job: wfJob, signal: wfCtrl.signal, holdsLease: false },
    async () => {
      // 4 concurrent remote leaf nodes must obey max_concurrent = 2.
      const remoteTasks = ['n1', 'n2', 'n3', 'n4'].map((id) =>
        withCloudNodeLease(
          { type: 'image', data: { model: 'lf/test-img' } },
          false,
          `unit-${id}`,
          new AbortController(),
          async () => {
            activeRemote += 1;
            peakRemote = Math.max(peakRemote, activeRemote);
            try {
              // Nested call inside a held lease must NOT double-acquire or deadlock.
              await withCloudResourceLease('ffmpeg', `nested-${id}`, undefined, async () => {
                nestedCalled = true;
              });
              await delay(80);
            } finally {
              activeRemote -= 1;
            }
          },
        ),
      );
      // 2 concurrent editor nodes must obey max_ffmpeg_slots = 1.
      const ffmpegTasks = ['e1', 'e2'].map((id) =>
        withCloudNodeLease(
          { type: 'editor', data: {} },
          false,
          `unit-${id}`,
          new AbortController(),
          async () => {
            activeFfmpeg += 1;
            peakFfmpeg = Math.max(peakFfmpeg, activeFfmpeg);
            try {
              await delay(80);
            } finally {
              activeFfmpeg -= 1;
            }
          },
        ),
      );
      await Promise.all([...remoteTasks, ...ffmpegTasks]);

      // VideoPendingError releases the remote slot as 'detached' immediately.
      await assert.rejects(
        () => withCloudNodeLease(
          { type: 'video', data: { model: 'lf/test-vid' } },
          false,
          'unit-pending-vid',
          new AbortController(),
          async () => {
            throw new VideoPendingError('task-pend-1', true);
          },
        ),
        (err: unknown) => err instanceof VideoPendingError,
      );
    },
  );

  assert.equal(nestedCalled, true);
  assert.equal(peakRemote, 2);
  assert.equal(peakFfmpeg, 1);

  const unitRes = await db.appPool.query<{ id: string; status: string }>(
    `SELECT id, status FROM work_units WHERE job_id = $1 ORDER BY id`,
    [wfJob.id],
  );
  assert.equal(unitRes.rows.find((r) => r.id === 'unit-pending-vid')?.status, 'detached');
  assert.equal(unitRes.rows.some((r) => r.id.startsWith('nested-')), false);

  const parentAfter = await db.appPool.query<{ run_epoch: string; status: string }>(
    `SELECT run_epoch::text, status FROM cloud_jobs WHERE id = $1`,
    [wfJob.id],
  );
  assert.equal(parentAfter.rows[0]?.run_epoch, '0');
  const finished = await scheduler.finishAccepted(scope, wfJob.id, {
    job: { ...wfJob, status: 'completed', progress: 100, finishedAt: new Date().toISOString() },
  });
  assert.equal(finished, true);
});

test('U-P0-06: withCloudBilling transitions reserved->dispatching, estimates 80k-token prompts, and rejects failed markDispatching before upstream call', async (t) => {
  const db = await createIsolatedPg(t);
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  await keys.importKeys(['sk-p0-06-dispatch-key-001']);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'WS1', 'u1')`);
  const key = (await keys.claim('ws1'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws1', 0, 0, 50000000)`);
  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  await ledger.grant({ workspaceId: 'ws1', amountMicro: 50_000_000n, idempotencyKey: 'grant:ws1' });

  // 80k-token English & CJK prompts must not fall back to a small 8k default; base64 media must not inflate tokens.
  const en80k = estimateMaxInputTokens([{ content: 'a'.repeat(240_000) }]);
  const zh80k = estimateMaxInputTokens([{ content: '中'.repeat(80_000) }]);
  const mediaMsg = estimateMaxInputTokens([
    {
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(200_000)}` } },
        { type: 'video_url', video_url: { url: `data:video/mp4;base64,${'B'.repeat(200_000)}` } },
      ],
    },
  ]);
  assert.ok(en80k >= 80_000, `expected en80k >= 80000, got ${en80k}`);
  assert.ok(zh80k >= 80_000, `expected zh80k >= 80000, got ${zh80k}`);
  assert.ok(mediaMsg < 30_000, `expected base64 media estimate < 30000, got ${mediaMsg}`);

  let stateBeforeUpstream = '';
  let capturedOpId: string | undefined;
  const hooks: CloudProviderHooks = {
    billingHook: {
      reserve: async (input) => {
        const quote = quoteOperation({ modelId: input.modelId, modality: input.modality, upstreamPreflightCny: '1' });
        const reserved = await ledger.reserve({
          workspaceId: 'ws1', opId: input.opId, jobId: `direct-${input.opId}`, callIdx: input.callIdx,
          keyId: key.id, requestDigest: `d-${input.opId}`, upstreamIdempotencyKey: `u-${input.opId}`,
          quote, ensureDirectJob: { userId: 'u1', projectId: 'p1' },
        });
        return { opId: input.opId, upstreamIdempotencyKey: `u-${input.opId}`, estimateMicro: reserved.estimateMicro, created: reserved.created, state: reserved.state };
      },
      markDispatching: async ({ opId }) => {
        await ledger.markDispatching('ws1', opId);
      },
      settle: async ({ opId, taskId, metadata }) => {
        const row = await db.appPool.query<{ estimate_micro: string }>('SELECT estimate_micro::text FROM charge_operations WHERE workspace_id = $1 AND op_id = $2', ['ws1', opId]);
        await ledger.settle({ workspaceId: 'ws1', opId, taskId, actualMicro: BigInt(row.rows[0]!.estimate_micro), metadata });
      },
      release: async ({ opId, reason }) => {
        await ledger.release({ workspaceId: 'ws1', opId, reason });
      },
      markPendingOrUnknown: async ({ opId, state, taskId }) => {
        await ledger.markPendingOrUnknown('ws1', opId, state, taskId);
      },
    },
  };

  await withCloudBilling(hooks, { opId: 'op-disp-1', modality: 'text', modelId: 'lf/test-llm', providerId: 'aiapbot' }, async ({ markDispatched }) => {
    capturedOpId = currentCloudBillingOpId();
    await markDispatched();
    const res = await db.appPool.query<{ state: string }>('SELECT state FROM charge_operations WHERE workspace_id = $1 AND op_id = $2', ['ws1', 'op-disp-1']);
    stateBeforeUpstream = res.rows[0]?.state ?? '';
    return { ok: true };
  });
  assert.equal(capturedOpId, 'op-disp-1');
  assert.equal(stateBeforeUpstream, 'dispatching');

  // If markDispatching fails, upstream call must never execute and reserved hold must be released.
  let upstreamRan = false;
  const failingHooks: CloudProviderHooks = {
    billingHook: {
      ...hooks.billingHook,
      markDispatching: async () => { throw new Error('db_lost_before_dispatch'); },
    },
  };
  await assert.rejects(
    () => withCloudBilling(failingHooks, { opId: 'op-disp-fail', modality: 'text', modelId: 'lf/test-llm', providerId: 'aiapbot' }, async ({ markDispatched }) => {
      await markDispatched();
      upstreamRan = true;
      return { ok: true };
    }),
    /db_lost_before_dispatch/,
  );
  assert.equal(upstreamRan, false);

  const audit = await ledger.auditInvariant('ws1');
  assert.equal(audit.ok, true, JSON.stringify(audit));
  assert.equal(audit.reservedMicro, '0');
});

test('U-P0-06: recoverProjectVideoOrder and recoverProjectImageOrder settle/release charge_operations (with billingOpId and taskId fallback)', async (t) => {
  const db = await createIsolatedPg(t);
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-p0-rec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  await keys.importKeys(['sk-p0-06-recover-key-001']);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'WS1', 'u1')`);
  const key = (await keys.claim('ws1'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws1', 0, 0, 50000000)`);
  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  await ledger.grant({ workspaceId: 'ws1', amountMicro: 50_000_000n, idempotencyKey: 'grant:rec' });

  const seedPendingOp = async (opId: string, taskId: string, modality: 'video' | 'image') => {
    const quote = quoteOperation({ modelId: modality === 'video' ? 'lf/minimax-h3' : 'lf/minimax-h3-image-pro', modality, upstreamPreflightCny: '2' });
    await ledger.reserve({
      workspaceId: 'ws1', opId, jobId: `job-${opId}`, callIdx: 0, keyId: key.id,
      requestDigest: `d-${opId}`, upstreamIdempotencyKey: `u-${opId}`, quote, ensureDirectJob: { userId: 'u1', projectId: 'p1' },
    });
    await ledger.markDispatching('ws1', opId);
    await ledger.markPendingOrUnknown('ws1', opId, 'pending', taskId);
  };

  await seedPendingOp('op-vid-ok', 'task-vid-ok', 'video');
  await seedPendingOp('op-vid-legacy', 'task-vid-legacy', 'video');
  await seedPendingOp('op-vid-fail', 'task-vid-fail', 'video');
  await seedPendingOp('op-img-ok', 'task-img-ok', 'image');
  await seedPendingOp('op-img-fail', 'task-img-fail', 'image');

  const cloudHooks: CloudProviderHooks = {
    billingHook: {
      settle: async ({ opId, taskId, metadata }) => {
        await ledger.settle({ workspaceId: 'ws1', opId, taskId, actualMicro: 2_000_000n, metadata });
      },
      release: async ({ opId, reason }) => {
        await ledger.release({ workspaceId: 'ws1', opId, reason });
      },
      lookupOpByTaskId: async (taskId) => (await ledger.findOperationByTaskId('ws1', taskId))?.opId,
    },
  };

  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Recover Test', kind: 'short-drama', aspectRatio: '9:16' });
  await store.updateCanvas(project.id, canvas.id, {
    nodes: [
      { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'V1', status: 'waiting' } },
      { id: 'i1', type: 'image', position: { x: 100, y: 0 }, data: { nodeType: 'image', label: 'I1', status: 'waiting' } },
    ],
  });

  const makeVideoOrder = (id: string, taskId: string, billingOpId?: string): VideoOrder => ({
    id, taskId, workspaceId: 'aiapbot', accountHash: 'hash1', canvasId: canvas.id, nodeId: 'v1',
    status: 'pending', billingOpId, take: { id: `take-${id}`, createdAt: new Date().toISOString(), modelId: 'lf/minimax-h3', prompt: 'test prompt' },
  });
  const makeImageOrder = (id: string, taskId: string, billingOpId?: string): ImageOrder => ({
    id, taskId, canvasId: canvas.id, nodeId: 'i1', providerId: 'aiapbot', modelId: 'lf/minimax-h3-image-pro',
    accountHash: 'hash1', inputKey: `k-${id}`, status: 'pending', billingOpId,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });

  await store.addProjectCost(project.id, 0, makeVideoOrder('vo-ok', 'task-vid-ok', 'op-vid-ok'));
  await store.addProjectCost(project.id, 0, makeVideoOrder('vo-legacy', 'task-vid-legacy'));
  await store.addProjectCost(project.id, 0, makeVideoOrder('vo-fail', 'task-vid-fail', 'op-vid-fail'));
  await store.recordImageOrder(project.id, makeImageOrder('io-ok', 'task-img-ok', 'op-img-ok'));
  await store.recordImageOrder(project.id, makeImageOrder('io-fail', 'task-img-fail', 'op-img-fail'));

  const providers: ProviderGatewayLike = {
    listModels: async () => [],
    generateText: async () => ({ text: '', model: 'm' }),
    generateImage: async () => ({ outputs: [], model: 'm' }),
    generateVideo: async () => ({ outputs: [], model: 'm' }),
    generateAudio: async () => ({ outputs: [], model: 'm' }),
    recoverVideoOutput: async (order, update) => {
      if (order.id === 'vo-fail') { await update('failed'); return undefined; }
      await update('succeeded');
      return { buffer: Buffer.from('mp4'), mimeType: 'video/mp4' };
    },
    recoverImage: async (order, update) => {
      if (order.id === 'io-fail') { await update('failed'); return undefined; }
      await update('succeeded');
      return [{ buffer: makeTinyPng(), mimeType: 'image/png' }];
    },
    settleRecoveredOrder: (input) => settleOrReleaseRecoveredOrder(cloudHooks, input),
  };

  const vidCtx: RecoverVideoContext = {
    store, providers, activeNodeJobs: new Map(), nodeExecutionKey: (p, c, n) => `${p}:${c}:${n}`,
    saveVideoOutputs: async () => ({ outputAssets: [{ id: 'a1', kind: 'video', role: 'clip', name: 'v.mp4', relativePath: 'assets/videos/v.mp4', createdAt: new Date().toISOString() }] }),
    setNodeStatus: async () => store.getCanvas(project.id, canvas.id),
    propagateDownstreamStale: async (_p, c) => ({ canvas: c, staleIds: [] }),
    emitEvent: () => {},
    validationError: (m) => new Error(m),
    messages: { unavailable: 'u', busy: 'b', recoveryUnavailable: 'r', nodeUnavailable: 'n', staleUpstream: 's', taskFailed: (id) => id },
  };
  const imgCtx = {
    store, providers, activeNodeJobs: new Map(), nodeExecutionKey: (p: string, c: string, n: string) => `${p}:${c}:${n}`,
    setNodeStatus: async () => store.getCanvas(project.id, canvas.id),
    propagateDownstreamStale: async (_p: string, c: CanvasDocument) => ({ canvas: c, staleIds: [] }),
    emitEvent: () => {},
    validationError: (m: string) => new Error(m),
  };

  assert.equal((await recoverProjectVideoOrder(vidCtx, project.id, 'vo-ok')).status, 'saved');
  assert.equal((await recoverProjectVideoOrder(vidCtx, project.id, 'vo-legacy')).status, 'saved');
  assert.equal((await recoverProjectVideoOrder(vidCtx, project.id, 'vo-fail')).status, 'failed');
  assert.equal((await recoverProjectImageOrder(imgCtx, project.id, 'io-ok')).status, 'saved');
  assert.equal((await recoverProjectImageOrder(imgCtx, project.id, 'io-fail')).status, 'failed');

  // Re-invoking settle on a released op must rethrow (never swallow real corruption).
  await assert.rejects(
    () => settleOrReleaseRecoveredOrder(cloudHooks, { opId: 'op-vid-fail', taskId: 'task-vid-fail', status: 'saved' }),
    (err: unknown) => (err as { code?: string }).code === 'OPERATION_ALREADY_RELEASED',
  );

  const states = await db.appPool.query<{ op_id: string; state: string }>(
    `SELECT op_id, state FROM charge_operations WHERE workspace_id = 'ws1' ORDER BY op_id`,
  );
  assert.deepEqual(states.rows, [
    { op_id: 'op-img-fail', state: 'released' },
    { op_id: 'op-img-ok', state: 'settled' },
    { op_id: 'op-vid-fail', state: 'released' },
    { op_id: 'op-vid-legacy', state: 'settled' },
    { op_id: 'op-vid-ok', state: 'settled' },
  ]);

  const audit = await ledger.auditInvariant('ws1');
  assert.equal(audit.ok, true, JSON.stringify(audit));
  assert.equal(audit.reservedMicro, '0');
});

test('R1 regressions: markDispatching false blocks upstream, PreDispatchBillingError wraps failure, releaseCompleted stays isolated, and checkWorkflowCancelled aborts without heartbeat', async (t) => {
  const db = await createIsolatedPg(t);
  await db.bootstrapPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'r1@example.com', 'h', 'R1')`);
  await db.bootstrapPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'WS1', 'u1')`);
  await db.bootstrapPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws1', 'u1', 'owner')`);
  await db.bootstrapPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws1', 100000000, 0, 100000000)`);
  const keys = new PooledSubKeyProvisioner(db.bootstrapPool, { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) });
  await keys.importKeys(['sk-r1-0001']);
  const claimedKey = (await keys.claim('ws1'))!;
  const ledger = new QuotaLedger(db.appPool);
  const hook = createCloudBillingHook({
    pool: db.appPool,
    ledger,
    requireTenant: () => ({ workspaceId: 'ws1', userId: 'u1' }),
    loadCredential: async () => ({ keyId: claimedKey.id }),
  });

  // 1. markDispatching returning false (released op) throws PreDispatchBillingError and blocks upstream dispatch.
  let upstreamRan = false;
  await assert.rejects(
    () => withCloudBilling(
      { billingHook: hook },
      { opId: 'op-r1-released', modality: 'text', modelId: 'lf/deepseek-v4-flash', providerId: 'aiapbot', maxInputTokens: 256, maxOutputTokens: 256 },
      async ({ markDispatched }) => {
        await ledger.release({ workspaceId: 'ws1', opId: 'op-r1-released', reason: 'admin_release' });
        await markDispatched();
        upstreamRan = true;
        return 'should-not-run';
      },
    ),
    (err: unknown) => err instanceof PreDispatchBillingError,
  );
  assert.equal(upstreamRan, false);

  // 2. withCloudResourceLease isolates releaseCompleted() failure and retries releaseDetached() without failing leaf result.
  let detachedCalled = 0;
  let failedCalled = 0;
  const leafResult = await withCloudJobScheduler(
    {
      scheduler: {
        hasQueueCapacity: async () => true,
        accept: async (_s, job) => ({ snapshot: { job }, created: true }),
        enqueueAndAcquire: async () => ({
          epoch: '1',
          signal: new AbortController().signal,
          releaseCompleted: async () => { throw new Error('transient-release-error'); },
          releaseDetached: async () => { detachedCalled += 1; },
          releaseFailed: async () => { failedCalled += 1; },
        }),
        finish: async () => true,
        lookupPersistedJob: async () => undefined,
        cancel: async (_s, jobId) => ({ ok: true, job: makeJob(jobId, 'p1', 'node') }),
      },
      scope: { tenantWorkspaceId: 'ws1', userId: 'u1', projectId: 'p1' },
      job: makeJob('wf-r1', 'p1', 'workflow'),
      signal: new AbortController().signal,
      holdsLease: false,
    },
    () => withCloudResourceLease('remote', 'unit-r1', undefined, async () => 'completed-asset'),
  );
  assert.equal(leafResult, 'completed-asset');
  assert.equal(failedCalled, 0);
  assert.equal(detachedCalled, 1);

  // 3. checkWorkflowCancelled aborts even when no active heartbeat entry exists.
  const scheduler = new PgJobScheduler({ pool: db.appPool, leaseRenewMs: 5000 });
  t.after(() => scheduler.close());
  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, resource_class, status, submission_key, request_digest, job_json, cancel_requested_at)
     VALUES ('wf-pre-cancelled', 'ws1', 'u1', 'p1', 'workflow', 'remote', 'queued', 'sk-pre-c', 'd-pre-c', '{}'::jsonb, now())`,
  );
  const ctrl = new AbortController();
  const aborted = await scheduler.checkWorkflowCancelled(
    { tenantWorkspaceId: 'ws1', userId: 'u1', projectId: 'p1' },
    'wf-pre-cancelled',
    ctrl,
  );
  assert.equal(aborted, true);
  assert.equal(ctrl.signal.aborted, true);
});
