import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { QuotaError, QuotaLedger } from '../billing/ledger.ts';
import { quoteOperation } from '../billing/quote.ts';
import { computeTextActualMicroFromUsage } from '../gateway-helpers.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { PgJobScheduler } from '../queue/pg-job-scheduler.ts';
import { createIsolatedPg } from './pg-fixture.ts';

test('mid-day daily limit reduction immediately blocks reserve and syncs quota_days.limit_micro', async (t) => {
  const db = await createIsolatedPg(t);
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  await keys.importKeys(['sk-batch2-quota-key-0001']);

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_b2q', 'b2q@example.com', 'h', 'B2Q')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_b2q', 'ws_b2q', 'B2Q', 'u_b2q')`);
  const key = (await keys.claim('ws_b2q'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_b2q', 0, 0, 20000000)`);
  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, submission_key, request_digest, job_json)
     VALUES ('job_b2q', 'ws_b2q', 'u_b2q', 'p1', 'node', 'sk_b2q', 'd_b2q', '{}'::jsonb)`,
  );

  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  await ledger.grant({ workspaceId: 'ws_b2q', amountMicro: 20_000_000n, idempotencyKey: 'init:ws_b2q', reason: 'seed' });

  const now = new Date('2026-12-28T06:00:00Z');
  const q1 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '1' });
  const q2 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '2' });
  const q3 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '3' });

  // Materialize quota_days row at the initial 20M limit.
  await ledger.reserve({
    workspaceId: 'ws_b2q', opId: 'b2q:op1', jobId: 'job_b2q', callIdx: 0,
    keyId: key.id, requestDigest: 'r1', upstreamIdempotencyKey: 'u1', quote: q1, now,
  });
  await ledger.release({ workspaceId: 'ws_b2q', opId: 'b2q:op1', reason: 'warmup' });

  const before = await db.appPool.query<{ limit_micro: string }>(
    `SELECT limit_micro::text FROM quota_days WHERE workspace_id = 'ws_b2q' AND business_date = '2026-12-28'`,
  );
  assert.equal(before.rows[0]?.limit_micro, '20000000');

  // Lower workspace_quotas.daily_limit_micro mid-day from 20M -> 2M.
  await db.appPool.query(`UPDATE workspace_quotas SET daily_limit_micro = 2000000 WHERE workspace_id = 'ws_b2q'`);

  await assert.rejects(
    () => ledger.reserve({
      workspaceId: 'ws_b2q', opId: 'b2q:op3', jobId: 'job_b2q', callIdx: 0,
      keyId: key.id, requestDigest: 'r3', upstreamIdempotencyKey: 'u3', quote: q3, now,
    }),
    (err: unknown) => err instanceof QuotaError && err.status === 402 && err.code === 'DAILY_QUOTA_EXCEEDED',
  );

  const after = await db.appPool.query<{ limit_micro: string }>(
    `SELECT limit_micro::text FROM quota_days WHERE workspace_id = 'ws_b2q' AND business_date = '2026-12-28'`,
  );
  assert.equal(after.rows[0]?.limit_micro, '2000000');
  const snap = await ledger.getQuotaSnapshot('ws_b2q', now);
  assert.equal(snap.dailyLimitMicro, '2000000');
  assert.equal(snap.dailyRemainingMicro, '2000000');

  // A 2M reserve still fits cleanly within the synced 2M limit.
  const ok = await ledger.reserve({
    workspaceId: 'ws_b2q', opId: 'b2q:op2', jobId: 'job_b2q', callIdx: 0,
    keyId: key.id, requestDigest: 'r2', upstreamIdempotencyKey: 'u2', quote: q2, now,
  });
  assert.equal(ok.created, true);

  const audit = await ledger.auditInvariant('ws_b2q');
  assert.equal(audit.ok, true, JSON.stringify(audit));
});

test('direct jobs get finite leases, settle/release atomically finalize them, and recoverOrphans recovers expired direct jobs', async (t) => {
  const db = await createIsolatedPg(t);
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  await keys.importKeys(['sk-batch2-direct-key-0001']);

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_b2d', 'b2d@example.com', 'h', 'B2D')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_b2d', 'ws_b2d', 'B2D', 'u_b2d')`);
  const key = (await keys.claim('ws_b2d'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_b2d', 0, 0, 20000000)`);

  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  const scheduler = new PgJobScheduler({ pool: db.appPool });
  await ledger.grant({ workspaceId: 'ws_b2d', amountMicro: 20_000_000n, idempotencyKey: 'init:ws_b2d', reason: 'seed' });

  const q1 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '1' });

  // 1. Direct job created with finite lease and finalized atomically by settle().
  await ledger.reserve({
    workspaceId: 'ws_b2d', opId: 'direct:op-settle', jobId: 'direct:job-settle', callIdx: 0,
    keyId: key.id, requestDigest: 'ds1', upstreamIdempotencyKey: 'uds1', quote: q1,
    ensureDirectJob: { userId: 'u_b2d', projectId: 'direct' },
  });
  const createdSettle = await db.appPool.query<{
    job_kind: string;
    status: string;
    lease_until: Date | null;
    future_lease: boolean;
    finite_lease: boolean;
  }>(
    `SELECT job_kind, status, lease_until,
            (lease_until > clock_timestamp()) AS future_lease,
            (lease_until <= clock_timestamp() + interval '16 minutes') AS finite_lease
     FROM cloud_jobs WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-settle'`,
  );
  assert.equal(createdSettle.rows[0]?.job_kind, 'direct');
  assert.equal(createdSettle.rows[0]?.status, 'running');
  assert.ok(createdSettle.rows[0]?.lease_until);
  assert.equal(createdSettle.rows[0]?.future_lease, true);
  assert.equal(createdSettle.rows[0]?.finite_lease, true);

  await ledger.settle({ workspaceId: 'ws_b2d', opId: 'direct:op-settle', actualMicro: 500_000n, taskId: 't-settle' });
  const afterSettle = await db.appPool.query<{ status: string; finished_at: Date | null; lease_until: Date | null }>(
    `SELECT status, finished_at, lease_until FROM cloud_jobs WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-settle'`,
  );
  assert.equal(afterSettle.rows[0]?.status, 'completed');
  assert.ok(afterSettle.rows[0]?.finished_at);
  assert.equal(afterSettle.rows[0]?.lease_until, null);

  // 2. Second direct job finalized atomically to 'error' by release().
  await ledger.reserve({
    workspaceId: 'ws_b2d', opId: 'direct:op-release', jobId: 'direct:job-release', callIdx: 0,
    keyId: key.id, requestDigest: 'dr1', upstreamIdempotencyKey: 'udr1', quote: q1,
    ensureDirectJob: { userId: 'u_b2d', projectId: 'direct' },
  });
  await ledger.release({ workspaceId: 'ws_b2d', opId: 'direct:op-release', reason: 'http_400' });
  const afterRelease = await db.appPool.query<{ status: string; finished_at: Date | null; lease_until: Date | null }>(
    `SELECT status, finished_at, lease_until FROM cloud_jobs WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-release'`,
  );
  assert.equal(afterRelease.rows[0]?.status, 'error');
  assert.ok(afterRelease.rows[0]?.finished_at);
  assert.equal(afterRelease.rows[0]?.lease_until, null);

  // 3. Expired direct job is recovered by recoverOrphans(), then later settle() finishes it cleanly.
  await ledger.reserve({
    workspaceId: 'ws_b2d', opId: 'direct:op-orphan', jobId: 'direct:job-orphan', callIdx: 0,
    keyId: key.id, requestDigest: 'do1', upstreamIdempotencyKey: 'udo1', quote: q1,
    ensureDirectJob: { userId: 'u_b2d', projectId: 'direct' },
  });
  await ledger.markPendingOrUnknown('ws_b2d', 'direct:op-orphan', 'pending', 't-orphan');
  await db.appPool.query(
    `UPDATE cloud_jobs SET lease_until = clock_timestamp() - interval '10 seconds'
     WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-orphan'`,
  );
  const recovery = await scheduler.recoverOrphans();
  assert.equal(recovery.expiredJobs, 1);
  assert.equal(recovery.unverifiedCharges, 1);

  const afterRecover = await db.appPool.query<{ status: string; lease_until: Date | null }>(
    `SELECT status, lease_until FROM cloud_jobs WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-orphan'`,
  );
  assert.equal(afterRecover.rows[0]?.status, 'waiting');
  assert.equal(afterRecover.rows[0]?.lease_until, null);

  const opRow = await db.appPool.query<{ state: string }>(
    `SELECT state FROM charge_operations WHERE workspace_id = 'ws_b2d' AND op_id = 'direct:op-orphan'`,
  );
  assert.equal(opRow.rows[0]?.state, 'pending');

  await ledger.settle({ workspaceId: 'ws_b2d', opId: 'direct:op-orphan', actualMicro: 400_000n, taskId: 't-orphan' });
  const afterOrphanSettle = await db.appPool.query<{ status: string; finished_at: Date | null; lease_until: Date | null }>(
    `SELECT status, finished_at, lease_until FROM cloud_jobs WHERE workspace_id = 'ws_b2d' AND id = 'direct:job-orphan'`,
  );
  assert.equal(afterOrphanSettle.rows[0]?.status, 'completed');
  assert.ok(afterOrphanSettle.rows[0]?.finished_at);
  assert.equal(afterOrphanSettle.rows[0]?.lease_until, null);

  const audit = await ledger.auditInvariant('ws_b2d');
  assert.equal(audit.ok, true, JSON.stringify(audit));
});

test('computeTextActualMicroFromUsage returns 0n for explicit zero tokens and rejects invalid usage fields', () => {
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: 0, completionTokens: 0 } }), 0n);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: 0 } }), 0n);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { completionTokens: 0 } }), 0n);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: -1, completionTokens: 0 } }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: 0, completionTokens: -1 } }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: Number.NaN, completionTokens: 0 } }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: Number.POSITIVE_INFINITY, completionTokens: 0 } }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: {} }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'image', { usage: { promptTokens: 0, completionTokens: 0 } }), undefined);
  assert.equal(computeTextActualMicroFromUsage('lf/deepseek-v4-flash', 'text', { usage: { promptTokens: 100, completionTokens: 50 } }), 1000n);
});
