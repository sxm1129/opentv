import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {
  buildSessionCookie,
  CloudAuthError,
  CloudAuthService,
  hashInviteCode,
  readSessionTokenFromCookie,
  verifyCsrfToken,
} from '../auth/service.ts';
import { assertSchemaCurrent, migrateDatabase, MigrationError } from '../db.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeMasterRing() {
  return { currentVersion: 1, keys: new Map<number, Buffer>([[1, randomBytes(32)]]) };
}

test('migrations are idempotent, detect checksum drift, enforce append-only quota_ledger for opentv, and break users/workspaces FK cycle', async (t) => {
  const db = await createIsolatedPg(t);
  const rerun = await migrateDatabase(db.bootstrapPool);
  assert.deepEqual(rerun.applied, []);
  assert.ok(rerun.skipped.includes('001_init.sql'));
  assert.ok(rerun.skipped.includes('002_pg_project_repo.sql'));
  assert.ok(rerun.skipped.includes('003_batch2_hardening.sql'));
  assert.ok(rerun.skipped.includes('004_phase1_indexes_and_audit.sql'));
  assert.equal(await assertSchemaCurrent(db.bootstrapPool), '006_phase2_integration_and_phase3_studio.sql');

  // Tampering schema_migrations checksum must fail closed
  await db.bootstrapPool.query(`UPDATE schema_migrations SET checksum = 'bad' WHERE version = '001_init.sql'`);
  await assert.rejects(() => migrateDatabase(db.bootstrapPool), (err: unknown) => err instanceof MigrationError);
  await assert.rejects(() => assertSchemaCurrent(db.bootstrapPool), (err: unknown) => err instanceof MigrationError);

  // Runtime role `opentv` must NOT be able to UPDATE, DELETE, or CREATE DDL
  await assert.rejects(
    () => db.appPool.query(`CREATE TABLE illegal_table (id INT)`),
    /permission denied/,
  );
  await assert.rejects(
    () => db.appPool.query(`UPDATE quota_ledger SET delta_balance = 0`),
    /permission denied/,
  );
  await assert.rejects(
    () => db.appPool.query(`DELETE FROM quota_ledger`),
    /permission denied/,
  );

  // users.default_ws_id has ON DELETE SET NULL so deleting a workspace does not trip FK cycle
  await db.bootstrapPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_fk', 'fk@example.com', 'h', 'FK')`);
  await db.bootstrapPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_fk', 'ws_fk', 'FK', 'u_fk')`);
  await db.bootstrapPool.query(`UPDATE users SET default_ws_id = 'ws_fk' WHERE id = 'u_fk'`);
  await db.bootstrapPool.query(`DELETE FROM workspaces WHERE id = 'ws_fk'`);
  const u = await db.bootstrapPool.query<{ default_ws_id: string | null }>(`SELECT default_ws_id FROM users WHERE id = 'u_fk'`);
  assert.equal(u.rows[0]?.default_ws_id, null);
});

test('OTP enforces cooldown, IP rate limit, independent committed failed-attempt counter, and email normalization', async (t) => {
  const db = await createIsolatedPg(t);
  const sentCodes: Array<{ to: string; code: string }> = [];
  const auth = new CloudAuthService({
    pool: db.appPool,
    otpPepper: 'test-pepper',
    publicOrigin: 'https://cloud.example.com',
    sendEmail: async (msg) => {
      const match = /\d{6}/.exec(msg.text);
      assert.ok(match);
      sentCodes.push({ to: msg.to, code: match[0] });
    },
  });

  // Seed a valid multi-use invite code for OTP gate testing (4:A) and verify missing/bad invite blocks email sending.
  await db.appPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
     VALUES ($1, 'OTV-OTP1', 50000000, 20000000, 20, 0)`,
    [hashInviteCode('OTV-OTP-VALID')],
  );
  await assert.rejects(
    () => auth.requestOtp({ email: 'noinvite@example.com', purpose: 'signup', requesterIp: '198.51.100.1' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 400 && err.code === 'INVITE_INVALID',
  );
  await assert.rejects(
    () => auth.requestOtp({ email: 'badinvite@example.com', purpose: 'signup', inviteCode: 'OTV-BOGUS', requesterIp: '198.51.100.1' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 400 && err.code === 'INVITE_INVALID',
  );
  // Invite bound to target_ws_id must also be rejected by signup requestOtp (matching signupWithInvite)
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u-tgt', 'tgt@example.com', 'h', 'T')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws-tgt', 'ws-tgt', 'T', 'u-tgt')`);
  await db.appPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count, target_ws_id)
     VALUES ($1, 'OTV-TGT1', 50000000, 20000000, 1, 0, 'ws-tgt')`,
    [hashInviteCode('OTV-TGT-ONLY')],
  );
  await assert.rejects(
    () => auth.requestOtp({ email: 'tgt2@example.com', purpose: 'signup', inviteCode: 'OTV-TGT-ONLY', requesterIp: '198.51.100.1' }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 400 && err.code === 'INVITE_INVALID',
  );
  assert.equal(sentCodes.length, 0, 'Must send 0 emails without a valid invite code');

  // Concurrent requestOtp burst for the same email/IP must serialize to strictly 1 sent email
  const burstOtp = await Promise.allSettled(
    Array.from({ length: 5 }, () => auth.requestOtp({ email: 'burst@example.com', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '198.51.100.1' })),
  );
  assert.equal(burstOtp.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(burstOtp.filter((r) => r.status === 'rejected' && (r.reason as CloudAuthError).code === 'OTP_COOLDOWN').length, 4);

  // Concurrent wrong OTP guesses must lock strictly at 5 attempts (no TOCTOU bypass)
  const burstReal = sentCodes.find((s) => s.to === 'burst@example.com')!.code;
  const guessWrong = burstReal === '222222' ? '333333' : '222222';
  await Promise.allSettled(
    Array.from({ length: 12 }, () => auth.signupWithInvite({
      email: 'burst@example.com',
      password: 'StrongPassword123',
      displayName: 'Burst',
      inviteCode: 'OTV-UNUSED',
      otpCode: guessWrong,
    })),
  );
  const lockedRow = await db.appPool.query<{ attempts: number; consumed_at: Date | null }>(
    `SELECT attempts, consumed_at FROM email_verifications WHERE email = 'burst@example.com' ORDER BY id DESC LIMIT 1`,
  );
  assert.equal(lockedRow.rows[0]?.attempts, 5);
  assert.ok(lockedRow.rows[0]?.consumed_at !== null);

  await auth.requestOtp({ email: '  Alice@Example.COM ', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '203.0.113.10' });
  assert.equal(sentCodes.at(-1)?.to, 'alice@example.com');

  // 60s email cooldown
  await assert.rejects(
    () => auth.requestOtp({ email: 'alice@example.com', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '203.0.113.10' }),
    (err: unknown) => err instanceof CloudAuthError && err.code === 'OTP_COOLDOWN',
  );

  // IP 3/min rate limit
  await auth.requestOtp({ email: 'b@example.com', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '203.0.113.10' });
  await auth.requestOtp({ email: 'c@example.com', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '203.0.113.10' });
  await assert.rejects(
    () => auth.requestOtp({ email: 'd@example.com', purpose: 'signup', inviteCode: 'OTV-OTP-VALID', requesterIp: '203.0.113.10' }),
    (err: unknown) => err instanceof CloudAuthError && err.code === 'OTP_RATE_LIMIT',
  );

  // 5 wrong OTP attempts lock out even the real code afterwards (independent committed counter)
  const realCode = sentCodes.find((s) => s.to === 'alice@example.com')!.code;
  for (let i = 0; i < 5; i += 1) {
    const wrong = realCode === '000000' ? '111111' : '000000';
    await assert.rejects(
      () => auth.signupWithInvite({
        email: 'alice@example.com',
        password: 'StrongPassword123',
        displayName: 'Alice',
        inviteCode: 'OTV-UNUSED',
        otpCode: wrong,
      }),
      (err: unknown) => err instanceof CloudAuthError && err.code === 'INVALID_OTP',
    );
  }
  await assert.rejects(
    () => auth.signupWithInvite({
      email: 'alice@example.com',
      password: 'StrongPassword123',
      displayName: 'Alice',
      inviteCode: 'OTV-UNUSED',
      otpCode: realCode,
    }),
    (err: unknown) => err instanceof CloudAuthError && err.code === 'INVALID_OTP',
  );
});

test('invite signup enforces concurrent single-use race, 503 INVITE_KEY_POOL_EMPTY rollback, HTTPS __Host cookie, CSRF, and suspend NOTIFY', async (t) => {
  const db = await createIsolatedPg(t);
  const ring = makeMasterRing();
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  const codes = new Map<string, string>();
  const auth = new CloudAuthService({
    pool: db.appPool,
    otpPepper: 'test-pepper',
    publicOrigin: 'https://cloud.example.com',
    sendEmail: async (msg) => {
      const match = /\d{6}/.exec(msg.text);
      if (match) codes.set(msg.to, match[0]);
    },
  });

  // Insert one single-use invite code and ZERO keys first -> must roll back with 503 and preserve invite!
  await db.appPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
     VALUES ($1, 'OTV-RACE', 50000000, 20000000, 1, 0)`,
    [hashInviteCode('OTV-RACE-0001')],
  );
  await auth.requestOtp({ email: 'empty@example.com', purpose: 'signup', inviteCode: 'OTV-RACE-0001' });
  await assert.rejects(
    () => auth.signupWithInvite({
      email: 'empty@example.com',
      password: 'StrongPassword123',
      displayName: 'Empty',
      inviteCode: 'OTV-RACE-0001',
      otpCode: codes.get('empty@example.com')!,
    }),
    (err: unknown) => err instanceof CloudAuthError && err.status === 503 && err.code === 'INVITE_KEY_POOL_EMPTY',
  );
  const invCheck = await db.appPool.query<{ used_count: number }>(`SELECT used_count FROM invite_codes WHERE code_hint = 'OTV-RACE'`);
  assert.equal(invCheck.rows[0]?.used_count, 0, 'Key pool exhaustion must roll back invite consumption');

  // Seed 2 keys, race 2 different users for the same single-use invite -> strictly 1 wins!
  await keys.importKeys(['sk-sub-one-aaaaaaaaaaaa', 'sk-sub-two-bbbbbbbbbbbb']);
  await auth.requestOtp({ email: 'u1@example.com', purpose: 'signup', inviteCode: 'OTV-RACE-0001' });
  await auth.requestOtp({ email: 'u2@example.com', purpose: 'signup', inviteCode: 'OTV-RACE-0001' });
  const results = await Promise.allSettled([
    auth.signupWithInvite({
      email: 'u1@example.com',
      password: 'StrongPassword123',
      displayName: 'U1',
      inviteCode: 'OTV-RACE-0001',
      otpCode: codes.get('u1@example.com')!,
    }),
    auth.signupWithInvite({
      email: 'u2@example.com',
      password: 'StrongPassword123',
      displayName: 'U2',
      inviteCode: 'OTV-RACE-0001',
      otpCode: codes.get('u2@example.com')!,
    }),
  ]);
  const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<CloudAuthService['signupWithInvite']>>> => r.status === 'fulfilled');
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((rejected[0].reason as CloudAuthError).code, 'INVITE_INVALID');

  const winner = fulfilled[0].value;
  assert.match(winner.cookie, /^__Host-opentv_sid=/);
  assert.match(winner.cookie, /HttpOnly; Secure; SameSite=Lax; Path=\//);
  assert.equal(readSessionTokenFromCookie(winner.cookie, 'https://cloud.example.com'), winner.rawToken);
  assert.equal(verifyCsrfToken(winner.session.csrfToken, winner.session.csrfToken), true);
  assert.equal(verifyCsrfToken(winner.session.csrfToken, 'wrong-csrf'), false);
  assert.ok((await auth.getSessionByToken(winner.rawToken))?.userId === winner.session.userId);
  assert.match(buildSessionCookie('tok', 'https://cloud.example.com'), /^__Host-opentv_sid=tok;/);

  // Login works, logout revokes session
  const loginRes = await auth.login({ email: winner.session.email, password: 'StrongPassword123' });
  await auth.logout(loginRes.rawToken);
  assert.equal(await auth.getSessionByToken(loginRes.rawToken), undefined);

  // suspendUser must handle >350 sessions cleanly via chunked pg_notify (<8000 bytes per notify)
  for (let i = 0; i < 360; i += 1) {
    await db.appPool.query(
      `INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, expires_at)
       VALUES ($1, $2, $3, $4, 'csrf', now() + interval '1 day')`,
      [`sid_bulk_${i}`, randomBytes(32).toString('hex'), winner.session.userId, winner.session.workspaceId],
    );
  }
  const listener = new pg.Client({ connectionString: db.appUrl });
  await listener.connect();
  try {
    // Seed one queued and one running job + queued work_unit to verify suspendUser cancels jobs and notifies cloud_job_freed.
    await db.appPool.query(
      `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json)
       VALUES
         ('j-susp-q', $1, $2, 'p1', 'node', 'queued', 'sk-q', 'dq', '{"id":"j-susp-q","status":"queued"}'::jsonb),
         ('j-susp-r', $1, $2, 'p1', 'node', 'running', 'sk-r', 'dr', '{"id":"j-susp-r","status":"running"}'::jsonb)`,
      [winner.session.workspaceId, winner.session.userId],
    );
    await db.appPool.query(
      `INSERT INTO work_units (id, workspace_id, job_id, resource_class, status)
       VALUES ('u-susp-q', $1, 'j-susp-q', 'remote', 'queued')`,
      [winner.session.workspaceId],
    );
    const payloads: Array<{ userId: string; sessionIds: string[] }> = [];
    const freed: string[] = [];
    listener.on('notification', (msg) => {
      if (msg.channel === 'cloud_session_revoked' && msg.payload) payloads.push(JSON.parse(msg.payload) as { userId: string; sessionIds: string[] });
      if (msg.channel === 'cloud_job_freed' && msg.payload) freed.push(msg.payload);
    });
    await listener.query('LISTEN cloud_session_revoked');
    await listener.query('LISTEN cloud_job_freed');
    const suspended = await auth.suspendUser(winner.session.email);
    assert.equal(suspended?.revokedSessions, 361);
    await new Promise((r) => setTimeout(r, 50));
    const receivedIds = payloads.flatMap((p) => p.sessionIds);
    assert.equal(receivedIds.length, 361);
    assert.ok(receivedIds.includes(winner.session.sessionId));
    assert.ok(payloads.every((p) => p.userId === winner.session.userId));
    assert.ok(payloads.length >= 2, 'Expected chunked pg_notify across 361 sessions');
    assert.ok(freed.includes('remote'), 'Expected cloud_job_freed notify on suspendUser');
    const jobsAfter = await db.appPool.query<{ id: string; status: string; cancel_requested_at: Date | null }>(
      `SELECT id, status, cancel_requested_at FROM cloud_jobs WHERE user_id = $1 ORDER BY id`,
      [winner.session.userId],
    );
    assert.equal(jobsAfter.rows.find((r) => r.id === 'j-susp-q')?.status, 'cancelled');
    assert.ok(jobsAfter.rows.find((r) => r.id === 'j-susp-r')?.cancel_requested_at);
    const unitAfter = await db.appPool.query<{ status: string }>(`SELECT status FROM work_units WHERE id = 'u-susp-q'`);
    assert.equal(unitAfter.rows[0]?.status, 'cancelled');
    assert.equal(await auth.getSessionByToken(winner.rawToken), undefined);
  } finally {
    await listener.end();
  }
});
