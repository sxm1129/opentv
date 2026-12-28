import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { aiapbotAccountHash } from '../../server/providers/aiapbot.ts';
import { deriveOpId, QuotaError, QuotaLedger } from '../billing/ledger.ts';
import { decimalCnyToMicroCeil, formatMicroCny, InvalidQuoteInputError, isModelPriced, ModelNotPricedError, quoteOperation } from '../billing/quote.ts';
import { decryptSubKey, encryptSubKey } from '../keys/crypto.ts';
import { canUseSourceJobId, PooledSubKeyProvisioner } from '../keys/pool.ts';
import { createIsolatedPg } from './pg-fixture.ts';

test('AES-256-GCM rejects AAD tampering, rotates master keys, and draining keeps in-flight order recovery working', async (t) => {
  const db = await createIsolatedPg(t);
  const ring1 = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const enc = encryptSubKey('sk-secret-value-1234', 'key_abc', ring1);
  assert.equal(decryptSubKey(enc, 'key_abc', ring1), 'sk-secret-value-1234');
  // AAD tamper (wrong keyId), short IV, and truncated GCM authTag must fail
  assert.throws(() => decryptSubKey(enc, 'key_other', ring1));
  assert.throws(() => decryptSubKey({ ...enc, ivB64: randomBytes(8).toString('base64') }, 'key_abc', ring1));
  assert.throws(() => decryptSubKey({ ...enc, authTagB64: randomBytes(4).toString('base64') }, 'key_abc', ring1));

  const pool = new PooledSubKeyProvisioner(db.appPool, ring1);
  const imp = await pool.importKeys([
    'sk-sub-alpha-11111111', 'sk-sub-beta-22222222', 'sk-sub-gamma-33333333', 'sk-sub-delta-44444444', 'sk-sub-alpha-11111111',
  ]);
  assert.deepEqual(imp, { imported: 4, skippedDuplicates: 1 });

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_k', 'k@example.com', 'h', 'K')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_k', 'ws_k', 'K', 'u_k')`);

  const first = await pool.claim('ws_k');
  assert.ok(first);
  const alphaHash = aiapbotAccountHash('sk-sub-alpha-11111111');
  assert.equal(first.keyFingerprint, alphaHash);
  assert.equal(canUseSourceJobId(first.keyFingerprint, alphaHash), true);

  // Rotate to second key -> first enters draining, second becomes assigned
  const rotated = await pool.rotate('ws_k');
  assert.equal(rotated.oldKeyId, first.id);
  const assigned = await pool.getAssignedCredential('ws_k');
  assert.equal(assigned?.apiKey, 'sk-sub-beta-22222222');
  // Scheme C: old order hash no longer matches active key -> must use presigned file upload branch
  assert.equal(canUseSourceJobId(assigned?.keyFingerprint, alphaHash), false);
  // In-flight order recovery still resolves draining original key by accountHash
  const recovery = await pool.getRecoveryCredential('ws_k', alphaHash);
  assert.equal(recovery?.apiKey, 'sk-sub-alpha-11111111');
  // Disabled key never returned
  await pool.disable(first.id, 'compromised');
  assert.equal(await pool.getRecoveryCredential('ws_k', alphaHash), undefined);

  // Concurrent rotate() for the same workspace must serialize without 23505
  const rotRace = await Promise.all([pool.rotate('ws_k'), pool.rotate('ws_k')]);
  assert.equal(rotRace.length, 2);
  // Master key rotation re-encrypts all 4 rows to v2 cleanly
  const ring2Key = randomBytes(32);
  const ring1And2 = { currentVersion: 2, keys: new Map([[1, ring1.keys.get(1)!], [2, ring2Key]]) };
  const reencrypted = await pool.reencryptAll(ring1And2);
  assert.equal(reencrypted, 4);
  const poolV2 = new PooledSubKeyProvisioner(db.appPool, { currentVersion: 2, keys: new Map([[2, ring2Key]]) });
  assert.ok((await poolV2.getAssignedCredential('ws_k'))?.apiKey);
  assert.deepEqual(await poolV2.stats(), { available: 0, assigned: 1, draining: 2, disabled: 1 });
});

test('dual-track CNY quote covers preflight + all modalities and rejects unpriced models', () => {
  assert.equal(decimalCnyToMicroCeil('0.385'), 385_000n);
  assert.equal(decimalCnyToMicroCeil('1.0000001'), 1_000_001n);
  assert.equal(formatMicroCny(385_000n), '0.385');

  const preflight = quoteOperation({ modelId: 'lf/new-upstream-video', modality: 'video', upstreamPreflightCny: '2.3456' });
  assert.equal(preflight.source, 'upstream_preflight');
  assert.equal(preflight.estimateMicro, 2_345_600n);

  assert.equal(isModelPriced('lf/minimax-h3'), true);
  assert.equal(isModelPriced('lf/unlisted-expensive'), false);
  const textQ = quoteOperation({ modelId: 'lf/deepseek-v4-flash', modality: 'text', maxInputTokens: 1000, maxOutputTokens: 1000 });
  assert.equal(textQ.estimateMicro, 16_000n);
  const imgQ = quoteOperation({ modelId: 'lf/minimax-h3-image-pro', modality: 'image', resolution: '2K', quantity: 2 });
  assert.equal(imgQ.estimateMicro, 1_050_000n);
  const vidQ = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', resolution: '768P', durationSec: 5 });
  assert.equal(vidQ.estimateMicro, 1_925_000n);
  const audQ = quoteOperation({ modelId: 'lf/cosyvoice-v3.5-flash', modality: 'audio', charCount: 500 });
  assert.equal(audQ.estimateMicro, 40_000n);

  assert.throws(
    () => quoteOperation({ modelId: 'lf/unlisted-expensive', modality: 'video', durationSec: 10 }),
    (err: unknown) => err instanceof ModelNotPricedError,
  );
  // Unmapped resolutions must fail closed (never fall back to 1x base price)
  assert.throws(
    () => quoteOperation({ modelId: 'lf/volcengine-enhance-video-standard', modality: 'video', resolution: '6K', durationSec: 5 }),
    (err: unknown) => err instanceof ModelNotPricedError,
  );
  assert.throws(
    () => quoteOperation({ modelId: 'lf/happywan', modality: 'video', resolution: '4K', durationSec: 5 }),
    (err: unknown) => err instanceof ModelNotPricedError,
  );
  // Non-finite inputs, zero token budgets, and BIGINT overflow reject explicitly
  assert.throws(
    () => quoteOperation({ modelId: 'lf/deepseek-v4-flash', modality: 'text', maxInputTokens: Number.NaN }),
    (err: unknown) => err instanceof InvalidQuoteInputError,
  );
  assert.throws(
    () => quoteOperation({ modelId: 'lf/deepseek-v4-flash', modality: 'text', maxInputTokens: 0, maxOutputTokens: 0 }),
    (err: unknown) => err instanceof InvalidQuoteInputError,
  );
  assert.throws(
    () => decimalCnyToMicroCeil('999999999999999'),
    (err: unknown) => err instanceof InvalidQuoteInputError,
  );
  // Post-multiply BIGINT overflow must also reject explicitly
  assert.throws(
    () => quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', resolution: '2K', durationSec: 1e14 }),
    (err: unknown) => err instanceof InvalidQuoteInputError,
  );
  assert.throws(
    () => quoteOperation({ modelId: 'lf/deepseek-v4-flash', modality: 'text', maxInputTokens: 1e19 }),
    (err: unknown) => err instanceof InvalidQuoteInputError,
  );
});

test('QuotaLedger enforces concurrent reserve races, D2=A overshoot clamping, mutual exclusion, midnight business-date reversal, and conservation audit', async (t) => {
  const db = await createIsolatedPg(t);
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.appPool, ring);
  await keys.importKeys(['sk-billing-test-key-0001']);

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_b', 'b@example.com', 'h', 'B')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_b', 'ws_b', 'B', 'u_b')`);
  const key = (await keys.claim('ws_b'))!;
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_b', 0, 0, 6000000)`);
  const alerts: Array<{ event?: string; wsId?: string; errorCategory?: string }> = [];
  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai', {
    info: () => {},
    warn: (fields) => alerts.push(fields),
    error: () => {},
  });
  await ledger.grant({ workspaceId: 'ws_b', amountMicro: 10_000_000n, idempotencyKey: 'init:ws_b', reason: 'seed' });
  // Duplicate grant idempotency key is a no-op with same workspace/amount, 409 on conflict
  const dupGrant = await ledger.grant({ workspaceId: 'ws_b', amountMicro: 10_000_000n, idempotencyKey: 'init:ws_b', reason: 'seed' });
  assert.equal(dupGrant.applied, false);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_other', 'o@example.com', 'h', 'O')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_other', 'ws_other', 'O', 'u_other')`);
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_other', 0, 0, 6000000)`);
  await assert.rejects(
    () => ledger.grant({ workspaceId: 'ws_other', amountMicro: 10_000_000n, idempotencyKey: 'init:ws_b', reason: 'collide' }),
    (err: unknown) => err instanceof QuotaError && err.code === 'IDEMPOTENCY_KEY_CONFLICT',
  );

  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, submission_key, request_digest, job_json)
     VALUES ('job_1', 'ws_b', 'u_b', 'p1', 'node', 'sk1', 'd1', '{}'::jsonb)`,
  );

  // Day D = 2026-12-27 23:55 Asia/Shanghai (15:55 UTC)
  const dayDTime = new Date('2026-12-27T15:55:00Z');
  const q4 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '4' });

  // Concurrent reserve race: daily limit = 6 CNY, two 4 CNY requests -> strictly 1 succeeds!
  const race = await Promise.allSettled([
    ledger.reserve({ workspaceId: 'ws_b', opId: deriveOpId({ jobId: 'job_1', nodeId: 'n1', callIdx: 0 }), jobId: 'job_1', nodeId: 'n1', callIdx: 0, keyId: key.id, requestDigest: 'r1', upstreamIdempotencyKey: 'u1', quote: q4, now: dayDTime }),
    ledger.reserve({ workspaceId: 'ws_b', opId: deriveOpId({ jobId: 'job_1', nodeId: 'n2', callIdx: 0 }), jobId: 'job_1', nodeId: 'n2', callIdx: 0, keyId: key.id, requestDigest: 'r2', upstreamIdempotencyKey: 'u2', quote: q4, now: dayDTime }),
  ]);
  const won = race.filter((r) => r.status === 'fulfilled');
  const lost = race.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal((lost[0].reason as QuotaError).code, 'DAILY_QUOTA_EXCEEDED');

  const op1Id = deriveOpId({ jobId: 'job_1', nodeId: won[0] === race[0] ? 'n1' : 'n2', callIdx: 0 });
  assert.equal(await ledger.markDispatching('ws_b', op1Id), true);
  assert.equal(await ledger.markPendingOrUnknown('ws_b', op1Id, 'unknown', 'task-u1'), true);

  // Day D+1 = 2026-12-28 00:05 Asia/Shanghai (16:05 UTC): release op1 -> must credit original Day D, NOT Day D+1!
  const dayD1Time = new Date('2026-12-27T16:05:00Z');
  const rel = await ledger.release({ workspaceId: 'ws_b', opId: op1Id, reason: 'confirmed_unbilled' });
  assert.equal(rel.alreadyReleased, false);
  assert.equal((await ledger.release({ workspaceId: 'ws_b', opId: op1Id })).alreadyReleased, true);
  // Mutual exclusion: cannot settle after release
  await assert.rejects(
    () => ledger.settle({ workspaceId: 'ws_b', opId: op1Id, actualMicro: 1_000_000n }),
    (err: unknown) => err instanceof QuotaError && err.code === 'OPERATION_ALREADY_RELEASED',
  );

  // Day D held is back to 0, Day D+1 has full 6 CNY remaining
  const snapD1 = await ledger.getQuotaSnapshot('ws_b', dayD1Time);
  assert.equal(snapD1.todayBusinessDate, '2026-12-28');
  assert.equal(snapD1.dailyRemainingMicro, '6000000');

  // Raise daily limit to 20 CNY to test D2=A overshoot clamping (balance=10, reserve=6, actual=12 -> charged=10, overshoot=2, balance=0)
  await db.appPool.query(`UPDATE workspace_quotas SET daily_limit_micro = 20000000 WHERE workspace_id = 'ws_b'`);
  await db.appPool.query(`DELETE FROM quota_days WHERE workspace_id = 'ws_b' AND business_date = '2026-12-28'`);
  const op2Id = deriveOpId({ sessionId: 's1', turnId: 't1', toolCallId: 'tc1', callIdx: 0 });
  const q6 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '6' });
  await ledger.reserve({ workspaceId: 'ws_b', opId: op2Id, jobId: 'job_1', callIdx: 0, keyId: key.id, requestDigest: 'r3', upstreamIdempotencyKey: 'u3', quote: q6, now: dayD1Time });
  const settled = await ledger.settle({ workspaceId: 'ws_b', opId: op2Id, actualMicro: 12_000_000n, taskId: 'task-o2' });
  assert.equal(settled.chargedMicro, '10000000');
  assert.equal(settled.overshootMicro, '2000000');
  assert.equal(alerts.some((a) => a.event === 'QUOTA_OVERSHOOT' && a.wsId === 'ws_b'), true);
  // Idempotent replay MUST return persisted overshootMicro ('2000000'), not '0'
  const replay = await ledger.settle({ workspaceId: 'ws_b', opId: op2Id, actualMicro: 12_000_000n });
  assert.equal(replay.alreadySettled, true);
  assert.equal(replay.overshootMicro, '2000000');
  // Mutual exclusion: cannot release after settle
  await assert.rejects(
    () => ledger.release({ workspaceId: 'ws_b', opId: op2Id }),
    (err: unknown) => err instanceof QuotaError && err.code === 'OPERATION_ALREADY_SETTLED',
  );

  // Conservation invariant holds exactly
  const audit = await ledger.auditInvariant('ws_b');
  assert.equal(audit.ok, true, JSON.stringify(audit));
  assert.equal(audit.balanceMicro, '0');
  assert.equal(audit.reservedMicro, '0');
  assert.equal(audit.ledgerBalanceMicro, '0');
  assert.deepEqual(audit.dayMismatches, []);

  // Atomic ensureDirectJob rollback: failed reserve (402 QUOTA_EXCEEDED) leaves 0 orphaned cloud_jobs rows!
  await assert.rejects(
    () => ledger.reserve({
      workspaceId: 'ws_b', opId: 'direct:roll-1', jobId: 'direct:hash-roll-1', callIdx: 0,
      keyId: key.id, requestDigest: 'r-roll', upstreamIdempotencyKey: 'u-roll', quote: q6,
      ensureDirectJob: { userId: 'u_b', projectId: 'direct' }, now: dayD1Time,
    }),
    (err: unknown) => err instanceof QuotaError && err.code === 'QUOTA_EXCEEDED',
  );
  const directRows = await db.appPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM cloud_jobs WHERE id = 'direct:hash-roll-1'`);
  assert.equal(directRows.rows[0]?.cnt, '0');
});
