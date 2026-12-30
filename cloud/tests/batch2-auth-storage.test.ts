import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CloudAuthError, CloudAuthService, hashInviteCode } from '../auth/service.ts';
import { SlidingWindowLimiter } from '../gateway-auth.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { S3Client } from '../storage/s3-client.ts';
import { PgWorkspaceRegistry } from '../storage/workspace-registry.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeMasterRing() {
  return { currentVersion: 1, keys: new Map<number, Buffer>([[1, randomBytes(32)]]) };
}

class FaultyDeletePrefixS3 extends S3Client {
  private readonly failingPrefixes = new Set<string>();

  failPrefix(prefix: string, enabled: boolean): void {
    if (enabled) this.failingPrefixes.add(prefix);
    else this.failingPrefixes.delete(prefix);
  }

  override async deletePrefix(prefix: string, signal?: AbortSignal): Promise<number> {
    if (this.failingPrefixes.has(prefix)) {
      throw new Error(`Injected S3 deletePrefix failure for ${prefix}`);
    }
    return super.deletePrefix(prefix, signal);
  }
}

test('SlidingWindowLimiter prunes expired buckets before evicting and protects hot active buckets via LRU order', () => {
  // 1) Expired key is pruned before evicting an active bucket under maxKeys pressure
  const pruneFirst = new SlidingWindowLimiter(2);
  assert.equal(pruneFirst.allow('expired-ip', 1, 1_000, 0), true);
  assert.equal(pruneFirst.allow('active-ip', 1, 10_000, 500), true);
  assert.equal(pruneFirst.allow('new-ip', 1, 1_000, 2_000), true);
  // active-ip must still be tracked and blocked, proving expired-ip was pruned instead of evicting active-ip
  assert.equal(pruneFirst.allow('active-ip', 1, 10_000, 2_100), false);
  // expired-ip was pruned and allowed fresh window
  assert.equal(pruneFirst.allow('expired-ip', 1, 1_000, 2_200), true);

  // 2) Hot active/rate-limited bucket stays protected over least-recently-seen bucket when no bucket is expired
  const lru = new SlidingWindowLimiter(2);
  assert.equal(lru.allow('hot', 1, 10_000, 100), true);
  assert.equal(lru.allow('idle', 1, 10_000, 200), true);
  // Denied hit on 'hot' refreshes its LRU recency so 'idle' becomes the eviction candidate
  assert.equal(lru.allow('hot', 1, 10_000, 300), false);
  assert.equal(lru.allow('third', 1, 10_000, 400), true);
  assert.equal(lru.allow('hot', 1, 10_000, 500), false, 'Hot rate-limited key must survive capacity pressure');
  assert.equal(lru.allow('idle', 1, 10_000, 500), true, 'Least-recently-seen bucket must be evicted first');

  // 3) Mixed windows: short-window hit must not prune still-active longer-window bucket
  const mixed = new SlidingWindowLimiter(2);
  assert.equal(mixed.allow('li15m:victim', 1, 900_000, 1_000), true);
  assert.equal(mixed.allow('li1m:short', 1, 1_000, 1_000), true);
  assert.equal(mixed.allow('li1m:other', 1, 1_000, 5_000), true);
  assert.equal(mixed.allow('li15m:victim', 1, 900_000, 5_100), false);

  // 4) limit <= 0 rejects without evicting live buckets
  const zeroLimit = new SlidingWindowLimiter(1);
  assert.equal(zeroLimit.allow('live', 1, 10_000, 1_000), true);
  assert.equal(zeroLimit.allow('blocked', 0, 10_000, 1_100), false);
  assert.equal(zeroLimit.allow('live', 1, 10_000, 1_200), false);
});

test('CloudAuthService.login enforces PG-backed per-email lockout across IP rotation and restarts without enumeration leak', async (t) => {
  const db = await createIsolatedPg(t);
  const keys = new PooledSubKeyProvisioner(db.appPool, makeMasterRing());
  await keys.importKeys(['sk-sub-lock-aaaaaaaaaaaa']);
  await db.appPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
     VALUES ($1, 'OTV-LOCK', 50000000, 20000000, 5, 0)`,
    [hashInviteCode('OTV-LOCK-0001')],
  );
  const codes = new Map<string, string>();
  const makeAuth = () => new CloudAuthService({
    pool: db.appPool,
    otpPepper: 'test-pepper',
    publicOrigin: 'https://cloud.example.com',
    sendEmail: async (msg) => {
      const match = /\d{6}/.exec(msg.text);
      if (match) codes.set(msg.to, match[0]);
    },
  });
  const auth = makeAuth();
  await auth.requestOtp({ email: 'victim@example.com', purpose: 'signup', inviteCode: 'OTV-LOCK-0001' });
  await auth.signupWithInvite({
    email: 'victim@example.com',
    password: 'CorrectPassword123',
    displayName: 'Victim',
    inviteCode: 'OTV-LOCK-0001',
    otpCode: codes.get('victim@example.com')!,
  });

  // Failures 1..4 across rotating IPs return 401 INVALID_CREDENTIALS
  const failureMsgs401 = new Set<string>();
  for (let i = 1; i <= 4; i += 1) {
    await assert.rejects(
      () => makeAuth().login({ email: 'victim@example.com', password: `WrongPass-${i}`, ipAddress: `198.51.100.${i}` }),
      (err: unknown) => {
        assert.ok(err instanceof CloudAuthError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'INVALID_CREDENTIALS');
        failureMsgs401.add(err.message);
        return true;
      },
    );
  }

  // Failure 5 from a fresh instance (simulating restart) and new IP locks the email with 429 RATE_LIMITED
  let lockedMsg = '';
  await assert.rejects(
    () => makeAuth().login({ email: 'Victim@Example.COM', password: 'WrongPass-5', ipAddress: '198.51.100.5' }),
    (err: unknown) => {
      assert.ok(err instanceof CloudAuthError);
      assert.equal(err.status, 429);
      assert.equal(err.code, 'RATE_LIMITED');
      lockedMsg = err.message;
      return true;
    },
  );
  const firstLock = await db.appPool.query<{ failures: number; locked_sec: number }>(
    `SELECT failures, EXTRACT(EPOCH FROM (locked_until - now()))::float8 AS locked_sec
     FROM auth_login_attempts WHERE email = 'victim@example.com'`,
  );
  assert.equal(firstLock.rows[0]?.failures, 5);
  assert.ok((firstLock.rows[0]?.locked_sec ?? 0) > 15 && (firstLock.rows[0]?.locked_sec ?? 0) <= 45);

  // Valid password MUST still be rejected with 429 while locked_until > now()
  await assert.rejects(
    () => makeAuth().login({ email: 'victim@example.com', password: 'CorrectPassword123', ipAddress: '198.51.100.6' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 429 && err.code === 'RATE_LIMITED',
  );

  // Backdate lockout expiry -> 6th failure doubles backoff to ~60s; failures >= 10 cap at 900s
  await db.appPool.query(`UPDATE auth_login_attempts SET locked_until = now() - interval '1 second' WHERE email = 'victim@example.com'`);
  await assert.rejects(
    () => makeAuth().login({ email: 'victim@example.com', password: 'WrongPass-6', ipAddress: '198.51.100.7' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 429 && err.code === 'RATE_LIMITED',
  );
  const secondLock = await db.appPool.query<{ failures: number; locked_sec: number }>(
    `SELECT failures, EXTRACT(EPOCH FROM (locked_until - now()))::float8 AS locked_sec
     FROM auth_login_attempts WHERE email = 'victim@example.com'`,
  );
  assert.equal(secondLock.rows[0]?.failures, 6);
  assert.ok((secondLock.rows[0]?.locked_sec ?? 0) > 45 && (secondLock.rows[0]?.locked_sec ?? 0) <= 75);

  await db.appPool.query(
    `UPDATE auth_login_attempts SET failures = 12, locked_until = now() - interval '1 second' WHERE email = 'victim@example.com'`,
  );
  await assert.rejects(
    () => makeAuth().login({ email: 'victim@example.com', password: 'WrongPass-13', ipAddress: '198.51.100.8' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 429 && err.code === 'RATE_LIMITED',
  );
  const cappedLock = await db.appPool.query<{ failures: number; locked_sec: number }>(
    `SELECT failures, EXTRACT(EPOCH FROM (locked_until - now()))::float8 AS locked_sec
     FROM auth_login_attempts WHERE email = 'victim@example.com'`,
  );
  assert.equal(cappedLock.rows[0]?.failures, 13);
  assert.ok((cappedLock.rows[0]?.locked_sec ?? 0) > 880 && (cappedLock.rows[0]?.locked_sec ?? 0) <= 915);

  // Backdate lockout expiry -> valid login succeeds and deletes auth_login_attempts row
  await db.appPool.query(`UPDATE auth_login_attempts SET locked_until = now() - interval '1 second' WHERE email = 'victim@example.com'`);
  const loginRes = await makeAuth().login({ email: 'victim@example.com', password: 'CorrectPassword123', ipAddress: '198.51.100.9' });
  assert.equal(loginRes.session.email, 'victim@example.com');
  const cleared = await db.appPool.query(`SELECT 1 FROM auth_login_attempts WHERE email = 'victim@example.com'`);
  assert.equal(cleared.rowCount, 0);

  // Unknown email follows identical status, code, message, and DB tracking (no enumeration leak)
  for (let i = 1; i <= 4; i += 1) {
    await assert.rejects(
      () => makeAuth().login({ email: 'ghost@example.com', password: 'AnyPassword123', ipAddress: `203.0.113.${i}` }),
      (err: unknown) => {
        assert.ok(err instanceof CloudAuthError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'INVALID_CREDENTIALS');
        assert.ok(failureMsgs401.has(err.message));
        return true;
      },
    );
  }
  await assert.rejects(
    () => makeAuth().login({ email: 'ghost@example.com', password: 'AnyPassword123', ipAddress: '203.0.113.5' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 429 && err.code === 'RATE_LIMITED' && err.message === lockedMsg,
  );
  const ghostRow = await db.appPool.query<{ failures: number }>(
    `SELECT failures FROM auth_login_attempts WHERE email = 'ghost@example.com'`,
  );
  assert.equal(ghostRow.rows[0]?.failures, 5);
});

test('CloudAuthService.requestOtp excludes failed SMTP deliveries from cooldown and IP rate limits', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
     VALUES ($1, 'OTV-SMTP', 50000000, 20000000, 10, 0)`,
    [hashInviteCode('OTV-SMTP-0001')],
  );
  let remainingFailures = 3;
  const sent: string[] = [];
  const auth = new CloudAuthService({
    pool: db.appPool,
    otpPepper: 'test-pepper',
    publicOrigin: 'https://cloud.example.com',
    sendEmail: async (msg) => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error('SMTP 550 temporary failure');
      }
      sent.push(msg.to);
    },
  });

  // 3 consecutive SMTP failures rethrow original error and mark delivery_failed=TRUE, consumed_at IS NOT NULL
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => auth.requestOtp({ email: 'alice@example.com', purpose: 'signup', inviteCode: 'OTV-SMTP-0001', requesterIp: '203.0.113.50' }),
      /SMTP 550 temporary failure/,
    );
  }
  const failedRows = await db.appPool.query<{ delivery_failed: boolean; consumed_at: Date | null }>(
    `SELECT delivery_failed, consumed_at FROM email_verifications WHERE email = 'alice@example.com' ORDER BY id ASC`,
  );
  assert.equal(failedRows.rows.length, 3);
  assert.ok(failedRows.rows.every((r) => r.delivery_failed === true && r.consumed_at !== null));

  // 4th attempt after SMTP recovers succeeds immediately without burning cooldown or IP quota
  await auth.requestOtp({ email: 'alice@example.com', purpose: 'signup', inviteCode: 'OTV-SMTP-0001', requesterIp: '203.0.113.50' });
  await auth.requestOtp({ email: 'bob@example.com', purpose: 'signup', inviteCode: 'OTV-SMTP-0001', requesterIp: '203.0.113.50' });
  await auth.requestOtp({ email: 'carol@example.com', purpose: 'signup', inviteCode: 'OTV-SMTP-0001', requesterIp: '203.0.113.50' });
  assert.deepEqual(sent, ['alice@example.com', 'bob@example.com', 'carol@example.com']);

  // Only the 3 successful sends count toward the 3/min IP limit
  await assert.rejects(
    () => auth.requestOtp({ email: 'dave@example.com', purpose: 'signup', inviteCode: 'OTV-SMTP-0001', requesterIp: '203.0.113.50' }),
    (err: unknown) => err instanceof CloudAuthError && err.code === 'OTP_RATE_LIMIT',
  );

  // Unknown email reset_password preserves anti-enumeration: delivery_failed=FALSE, no SMTP send, cooldown enforced
  const sentBefore = sent.length;
  await auth.requestOtp({ email: 'missing@example.com', purpose: 'reset_password', requesterIp: '203.0.113.99' });
  assert.equal(sent.length, sentBefore);
  const ghostOtp = await db.appPool.query<{ delivery_failed: boolean; consumed_at: Date | null }>(
    `SELECT delivery_failed, consumed_at FROM email_verifications WHERE email = 'missing@example.com'`,
  );
  assert.equal(ghostOtp.rows[0]?.delivery_failed, false);
  assert.ok(ghostOtp.rows[0]?.consumed_at !== null);
  await assert.rejects(
    () => auth.requestOtp({ email: 'missing@example.com', purpose: 'reset_password', requesterIp: '203.0.113.99' }),
    (err: unknown) => err instanceof CloudAuthError && err.code === 'OTP_COOLDOWN',
  );
});

test('PgWorkspaceRegistry tracks s3_deleted_at strictly after S3 deletePrefix succeeds and reapPendingProjectDeletions retries orphans', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t);
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-b2-s3-'));
  t.after(() => { void rm(tmpRoot, { recursive: true, force: true }); });

  await db.bootstrapPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.bootstrapPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'WS1', 'u1')`);
  await db.bootstrapPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws1', 'u1', 'owner')`);

  const s3 = new FaultyDeletePrefixS3({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });
  const registry = new PgWorkspaceRegistry({
    pool: db.appPool,
    baseProjectsRoot: tmpRoot,
    s3,
    redirectReadsEnabled: () => false,
  });
  const hooks = registry.buildProjectHooks('ws1', 'u1');
  const now = new Date().toISOString();

  for (const id of ['proj-fail', 'proj-recover', 'proj-ok']) {
    const rootDir = path.join(registry.managedProjectsRoot('ws1'), id);
    await hooks.onProjectReserved!(id, rootDir);
    await hooks.commitCreation!(id, {
      id, name: id, kind: 'short-drama',
      rootDir,
      aspectRatio: '16:9', activeCanvasId: 'c1', canvases: [], totalCostUsd: 0, createdAt: now, updatedAt: now,
    });
    await s3.putObjectStream(`workspaces/ws1/projects/${id}/assets/files/blob.bin`, Buffer.from(id), id.length, 'application/octet-stream');
  }

  // Successful deletePrefix sets s3_deleted_at and clears S3 object
  await hooks.onProjectDeleted!('proj-ok');
  const okRow = await db.appPool.query<{ publication: string; s3_deleted_at: Date | null }>(
    `SELECT publication, s3_deleted_at FROM projects_index WHERE project_id = 'proj-ok'`,
  );
  assert.equal(okRow.rows[0]?.publication, 'deleting');
  assert.ok(okRow.rows[0]?.s3_deleted_at !== null);
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-ok/assets/files/blob.bin')).exists, false);

  // Failing deletePrefix leaves s3_deleted_at NULL and object orphaned
  s3.failPrefix('workspaces/ws1/projects/proj-fail/', true);
  s3.failPrefix('workspaces/ws1/projects/proj-recover/', true);
  await assert.rejects(() => hooks.onProjectDeleted!('proj-fail'), /Injected S3 deletePrefix failure/);
  await assert.rejects(() => hooks.onProjectDeleted!('proj-recover'), /Injected S3 deletePrefix failure/);

  const failRow = await db.appPool.query<{ publication: string; deleted_at: Date | null; s3_deleted_at: Date | null }>(
    `SELECT publication, deleted_at, s3_deleted_at FROM projects_index WHERE project_id = 'proj-fail'`,
  );
  assert.equal(failRow.rows[0]?.publication, 'deleting');
  assert.ok(failRow.rows[0]?.deleted_at !== null);
  assert.equal(failRow.rows[0]?.s3_deleted_at, null);
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-fail/assets/files/blob.bin')).exists, true);

  // Partial failure in reaper: proj-fail stays pending, proj-recover completes cleanly
  s3.failPrefix('workspaces/ws1/projects/proj-recover/', false);
  const partial = await registry.reapPendingProjectDeletions(50);
  assert.deepEqual(partial, { attempted: 2, completed: 1, failed: 1 });
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-recover/assets/files/blob.bin')).exists, false);
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-fail/assets/files/blob.bin')).exists, true);
  const afterPartial = await db.appPool.query<{ project_id: string; s3_deleted_at: Date | null }>(
    `SELECT project_id, s3_deleted_at FROM projects_index WHERE project_id IN ('proj-fail', 'proj-recover') ORDER BY project_id`,
  );
  assert.equal(afterPartial.rows[0]?.project_id, 'proj-fail');
  assert.equal(afterPartial.rows[0]?.s3_deleted_at, null);
  assert.equal(afterPartial.rows[1]?.project_id, 'proj-recover');
  assert.ok(afterPartial.rows[1]?.s3_deleted_at !== null);

  // Once S3 recovers, reaper deletes the remaining orphan and stamps s3_deleted_at
  s3.failPrefix('workspaces/ws1/projects/proj-fail/', false);
  const healed = await registry.reapPendingProjectDeletions(50);
  assert.deepEqual(healed, { attempted: 1, completed: 1, failed: 0 });
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-fail/assets/files/blob.bin')).exists, false);
  const healedRow = await db.appPool.query<{ s3_deleted_at: Date | null }>(
    `SELECT s3_deleted_at FROM projects_index WHERE project_id = 'proj-fail'`,
  );
  assert.ok(healedRow.rows[0]?.s3_deleted_at !== null);

  // Next pass sees no pending deletions
  assert.deepEqual(await registry.reapPendingProjectDeletions(50), { attempted: 0, completed: 0, failed: 0 });
});
