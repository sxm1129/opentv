import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type { WorkflowJob } from '../../shared/types.ts';
import { runAdminCli } from '../admin-cli.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { IdempotencyConflictError, PgJobScheduler, QueueCapacityError } from '../queue/pg-job-scheduler.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeJob(id: string, projectId: string, kind: WorkflowJob['kind'] = 'node'): WorkflowJob {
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

test('PgJobScheduler prevents concurrent slot oversell, decouples detached waiting orders from slots, enforces private ownership, rejects stale epoch, and recovers orphans without auto-refunding charges', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1'), ('u2', 'u2@example.com', 'h', 'U2')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id, max_concurrent, max_ffmpeg_slots) VALUES ('wsA', 'wsA', 'A', 'u1', 2, 1), ('wsB', 'wsB', 'B', 'u2', 2, 1)`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('wsA', 'u1', 'owner'), ('wsA', 'u2', 'editor')`);
  // Set global remote limit to 1 temporarily to verify dual-caller zero oversell on last slot
  await db.bootstrapPool.query(`UPDATE resource_limits SET capacity = 2 WHERE resource_class = 'remote'`);

  const scheduler = new PgJobScheduler({
    pool: db.appPool,
    workerId: 'w-test-1',
    globalQueueLimit: 256,
    workspaceQueueLimit: 32,
    leaseDurationSec: 10,
    leaseRenewMs: 5000,
    pollIntervalMs: 60,
  });
  t.after(() => scheduler.close());

  const scopeA1 = { tenantWorkspaceId: 'wsA', userId: 'u1', projectId: 'pA' };
  const scopeA2 = { tenantWorkspaceId: 'wsA', userId: 'u2', projectId: 'pA' };
  const scopeB = { tenantWorkspaceId: 'wsB', userId: 'u2', projectId: 'pB' };

  // Idempotency replay + 409 digest conflict
  const j1 = makeJob('job-1', 'pA');
  const first = await scheduler.accept(scopeA1, j1, 'idem-1', 'digest-1', { step: 1 });
  assert.equal(first.created, true);
  const replay = await scheduler.accept(scopeA1, makeJob('job-1-dup', 'pA'), 'idem-1', 'digest-1', { step: 1 });
  assert.equal(replay.created, false);
  assert.equal(replay.snapshot.job.id, 'job-1');
  await assert.rejects(
    () => scheduler.accept(scopeA1, makeJob('job-1-bad', 'pA'), 'idem-1', 'digest-OTHER', { step: 2 }),
    (err: unknown) => err instanceof IdempotencyConflictError,
  );

  // Private import job visible ONLY to submitting userId within the same workspace
  const imp = makeJob('job-import-1', 'rand-scope', 'import');
  await scheduler.accept(scopeA1, imp, 'idem-imp', 'd-imp', {});
  assert.ok(await scheduler.lookupPersistedJob(scopeA1, 'job-import-1'));
  assert.equal(await scheduler.lookupPersistedJob(scopeA2, 'job-import-1'), undefined);
  assert.equal(await scheduler.lookupPersistedJob(scopeB, 'job-import-1'), undefined);
  await assert.rejects(() => scheduler.cancel(scopeA2, 'job-import-1'), /Job not found/);
  const cancelledImp = await scheduler.cancel(scopeA1, 'job-import-1');
  assert.equal(cancelledImp.ok, true);
  assert.equal(cancelledImp.job.status, 'cancelled');

  // 2 VideoPendingError detached jobs release slots immediately so wsA can run a 3rd job!
  const j2 = makeJob('job-2', 'pA');
  await scheduler.accept(scopeA1, j2, 'idem-2', 'd2', {});
  const lease1 = await scheduler.enqueueAndAcquire({
    scope: scopeA1, job: j1, unitId: 'u-1', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  });
  const lease2 = await scheduler.enqueueAndAcquire({
    scope: scopeA1, job: j2, unitId: 'u-2', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  });
  // Insert frozen charge_operation for job-1 simulating pending video order
  const kp = new PooledSubKeyProvisioner(db.appPool, { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) });
  await kp.importKeys(['sk-sched-key-00000001']);
  const key = (await kp.claim('wsA'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('wsA', 1000000, 1000000, 5000000)`);
  await db.appPool.query(`INSERT INTO quota_days (workspace_id, business_date, limit_micro, held_micro, charged_micro) VALUES ('wsA', '2026-12-28', 5000000, 1000000, 0)`);
  await db.appPool.query(
    `INSERT INTO charge_operations (workspace_id, op_id, job_id, call_idx, key_id, request_digest, upstream_idempotency_key, business_date, quote_json, estimate_micro, state)
     VALUES ('wsA', 'op-pend', 'job-1', 0, $1, 'rd', 'uk', '2026-12-28', '{}'::jsonb, 1000000, 'pending')`,
    [key.id],
  );
  // Both detach cleanly (simulating 2 timed-out video polls entering 'waiting')
  await lease1.releaseDetached();
  await lease2.releaseDetached();
  const j3 = makeJob('job-3', 'pA');
  await scheduler.accept(scopeA1, j3, 'idem-3', 'd3', {});
  const lease3 = await scheduler.enqueueAndAcquire({
    scope: scopeA1, job: j3, unitId: 'u-3', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  });
  assert.ok(lease3.epoch);
  assert.equal(await scheduler.finish(scopeA1, lease3.epoch, { job: { ...j3, status: 'completed', progress: 100 }, result: { ok: true } }), true);
  // Stale epoch is rejected
  assert.equal(await scheduler.finish(scopeA1, '999', { job: { ...j3, status: 'error' } }), false);
  await lease3.releaseCompleted();

  // Parent workflow job uses finishAccepted (no work_units lease)
  const wf = makeJob('job-wf', 'pA', 'workflow');
  await scheduler.accept(scopeA1, wf, 'idem-wf', 'dwf', {});
  assert.equal(await scheduler.finishAccepted(scopeA1, 'job-wf', { job: { ...wf, status: 'completed', progress: 100 } }), true);
  assert.equal((await scheduler.lookupPersistedJob(scopeA1, 'job-wf'))?.job.status, 'completed');

  // wsA has 2 active (job-1, job-2) + 30 queued = 32 (workspaceQueueLimit). Fresh 33rd key throws 429,
  // while idempotent replay succeeds and wsB stays unblocked.
  for (let i = 0; i < 30; i += 1) {
    await scheduler.accept(scopeA1, makeJob(`job-q-${i}`, 'pA'), `idem-q-${i}`, `dq-${i}`, {});
  }
  await assert.rejects(
    () => scheduler.accept(scopeA1, makeJob('job-q-overflow', 'pA'), 'idem-q-overflow', 'dq-ov', {}),
    (err: unknown) => err instanceof QueueCapacityError && err.status === 429,
  );
  // Replay of existing key still succeeds even at full capacity
  const capReplay = await scheduler.accept(scopeA1, makeJob('job-q-0-dup', 'pA'), 'idem-q-0', 'dq-0', {});
  assert.equal(capReplay.created, false);
  assert.equal(await scheduler.hasQueueCapacity(scopeB), true);

  // Dual-caller race at capacity=1: only 1 acquires immediately while the 2nd waits for release.
  await db.bootstrapPool.query(`UPDATE resource_limits SET capacity = 1 WHERE resource_class = 'remote'`);
  const jR1 = makeJob('job-r1', 'pB');
  const jR2 = makeJob('job-r2', 'pB');
  await scheduler.accept(scopeB, jR1, 'idem-r1', 'dr1', {});
  await scheduler.accept(scopeB, jR2, 'idem-r2', 'dr2', {});
  const order: string[] = [];
  const pR1 = scheduler.enqueueAndAcquire({
    scope: scopeB, job: jR1, unitId: 'u-r1', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  }).then(async (lease) => {
    order.push('r1-start');
    await new Promise((r) => setTimeout(r, 80));
    order.push('r1-end');
    await lease.releaseCompleted();
  });
  const pR2 = scheduler.enqueueAndAcquire({
    scope: scopeB, job: jR2, unitId: 'u-r2', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  }).then(async (lease) => {
    order.push('r2-start');
    await lease.releaseCompleted();
  });
  await Promise.all([pR1, pR2]);
  assert.equal(order[1] === 'r1-end' || order[0] === 'r2-start', true);
  assert.ok(order.indexOf('r1-start') < order.indexOf('r1-end'));
  assert.equal(order.length, 3);
  await db.bootstrapPool.query(`UPDATE resource_limits SET capacity = 2 WHERE resource_class = 'remote'`);

  // Expired lease recovery detaches work_units, bumps run_epoch, updates job_json, and leaves pending charge untouched!
  const jExp = makeJob('job-exp', 'pB');
  await scheduler.accept(scopeB, jExp, 'idem-exp', 'dexp', {});
  await scheduler.enqueueAndAcquire({
    scope: scopeB, job: jExp, unitId: 'u-exp', resourceClass: 'remote',
    signal: new AbortController().signal, onQueuePosition: () => {},
  });
  await db.appPool.query(`UPDATE work_units SET lease_until = clock_timestamp() - interval '10 seconds' WHERE id = 'u-exp'`);
  await db.appPool.query(`UPDATE cloud_jobs SET lease_until = clock_timestamp() - interval '10 seconds' WHERE id = 'job-exp'`);
  const recRes = await runAdminCli(['jobs', 'recover-orphans'], { DATABASE_URL: db.appUrl });
  assert.equal(recRes.exitCode, 0);
  const rec = JSON.parse(recRes.output) as { detachedUnits: number; expiredJobs: number; unverifiedCharges: number };
  assert.equal(rec.detachedUnits, 1);
  assert.ok(rec.expiredJobs >= 1);
  assert.equal(rec.unverifiedCharges, 1);
  // lookupPersistedJob MUST reflect authoritative recovered status ('waiting'), NOT stale job_json ('queued')!
  assert.equal((await scheduler.lookupPersistedJob(scopeB, 'job-exp'))?.job.status, 'waiting');
  const chargeRow = await db.appPool.query<{ state: string }>(`SELECT state FROM charge_operations WHERE workspace_id = 'wsA' AND op_id = 'op-pend'`);
  assert.equal(chargeRow.rows[0]?.state, 'pending', 'recoverOrphans must never auto-refund unverified charges');

  // Concurrent fresh accept() calls MUST NOT bypass workspaceQueueLimit (serialized via pg_advisory_xact_lock)
  await db.appPool.query(`DELETE FROM work_units WHERE workspace_id = 'wsB'; DELETE FROM cloud_jobs WHERE workspace_id = 'wsB'`);
  const wsRace = new PgJobScheduler({ pool: db.appPool, workerId: 'w-cap', globalQueueLimit: 100, workspaceQueueLimit: 2, pollIntervalMs: 50 });
  const raceAccepted = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => wsRace.accept(scopeB, makeJob(`job-race-cap-${i}`, 'pB'), `idem-cap-${i}`, `dcap-${i}`, {})),
  );
  assert.equal(raceAccepted.filter((r) => r.status === 'fulfilled').length, 2);
  assert.equal(raceAccepted.filter((r) => r.status === 'rejected' && r.reason instanceof QueueCapacityError).length, 4);

  // Suspended user's queued unit MUST NOT be acquired by tryAcquireUnit
  await db.appPool.query(`DELETE FROM work_units WHERE workspace_id = 'wsB'; DELETE FROM cloud_jobs WHERE workspace_id = 'wsB'`);
  await db.appPool.query(`UPDATE users SET status = 'suspended' WHERE id = 'u2'`);
  const jSusp = makeJob('job-susp-u', 'pB');
  await wsRace.accept(scopeB, jSusp, 'idem-susp-u', 'dsusp', {});
  const suspAc = new AbortController();
  const suspWait = wsRace.enqueueAndAcquire({
    scope: scopeB, job: jSusp, unitId: 'u-susp', resourceClass: 'remote',
    signal: suspAc.signal, onQueuePosition: () => {},
  });
  await new Promise((r) => setTimeout(r, 120));
  suspAc.abort();
  await assert.rejects(() => suspWait);
  const unitState = await db.appPool.query<{ status: string }>(`SELECT status FROM work_units WHERE id = 'u-susp'`);
  assert.notEqual(unitState.rows[0]?.status, 'running');
  await db.appPool.query(`UPDATE users SET status = 'active' WHERE id = 'u2'`);
  wsRace.close();
});
