import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import test from 'node:test';
import { QuotaLedger } from '../billing/ledger.ts';
import {
  computeMonthlyRolloverMicro,
  creditPaymentOrder,
  createStripeWebhookAdapter,
  debitDualWalletBuckets,
  PaymentError,
  verifyStripeWebhookSignature,
} from '../billing/payments.ts';
import { DEFAULT_TARIFF_TABLE } from '../billing/quote.ts';
import {
  applyPlatformMarkupMicro,
  loadActiveTariffs,
  quoteOperationWithMarkup,
} from '../billing/tariffs-db.ts';
import { assertSchemaCurrent, migrateDatabase, withTransaction } from '../db.ts';
import { KeyPoolError, PooledSubKeyProvisioner } from '../keys/pool.ts';
import {
  MASTER_POOL_KEY_ID,
  MasterKeyPoolProvisioner,
  wrapPooledKeyProvisioner,
} from '../keys/provisioner.ts';
import {
  HourlyBurnRateBreaker,
  ProviderCircuitBreaker,
} from '../../server/providers/circuit-breaker.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function signStripeHeader(payload: string | Buffer, timestamp: number, secret: string, extraV1: string[] = []): string {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const mac = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), payloadBuf]))
    .digest('hex');
  const sigs = [...extraV1, mac].map((sig) => `v1=${sig}`);
  return [`t=${timestamp}`, ...sigs].join(',');
}

async function seedWorkspace(
  pool: import('../db.ts').PgPool,
  ids: { userId?: string; workspaceId?: string; initialBalanceMicro?: bigint } = {},
) {
  const userId = ids.userId ?? `u_${randomBytes(4).toString('hex')}`;
  const workspaceId = ids.workspaceId ?? `ws_${randomBytes(4).toString('hex')}`;
  const initialBalanceMicro = ids.initialBalanceMicro ?? 0n;
  await pool.query(
    `INSERT INTO users (id, email, password_hash, display_name)
     VALUES ($1, $2, 'hash', 'Test User')`,
    [userId, `${userId}@example.com`],
  );
  await pool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id)
     VALUES ($1, $1, 'Test WS', $2)`,
    [workspaceId, userId],
  );
  await pool.query(
    `INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro)
     VALUES ($1, $2, 0, 100000000)`,
    [workspaceId, initialBalanceMicro.toString()],
  );
  return { userId, workspaceId };
}

test('migration 005 creates Phase 2 tables idempotently and enforces append-only content_moderation_logs for opentv', async (t) => {
  const db = await createIsolatedPg(t);
  assert.equal(await assertSchemaCurrent(db.bootstrapPool), '006_phase2_integration_and_phase3_studio.sql');

  const rerun = await migrateDatabase(db.bootstrapPool);
  assert.deepEqual(rerun.applied, []);
  assert.ok(rerun.skipped.includes('005_phase2_commerce_compliance_mcp.sql'));

  const tables = await db.bootstrapPool.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name ASC`,
    [[
      'billing_tariffs',
      'compliance_consents',
      'content_moderation_logs',
      'payment_orders',
      'wallet_buckets',
      'workspace_pat_tokens',
    ]],
  );
  assert.deepEqual(
    tables.rows.map((r) => r.table_name),
    [
      'billing_tariffs',
      'compliance_consents',
      'content_moderation_logs',
      'payment_orders',
      'wallet_buckets',
      'workspace_pat_tokens',
    ],
  );

  // Runtime role opentv can INSERT and SELECT moderation logs, but cannot UPDATE/DELETE/TRUNCATE.
  await db.appPool.query(
    `INSERT INTO content_moderation_logs (workspace_id, user_id, stage, provider, decision, category, request_id)
     VALUES ('ws_mod', 'u_mod', 'pre_submit', 'mock-provider', 'block', 'policy', 'req_1')`,
  );
  const readBack = await db.appPool.query<{ decision: string }>(
    `SELECT decision FROM content_moderation_logs WHERE request_id = 'req_1'`,
  );
  assert.equal(readBack.rows[0]?.decision, 'block');

  await assert.rejects(
    () => db.appPool.query(`UPDATE content_moderation_logs SET decision = 'allow' WHERE request_id = 'req_1'`),
    /permission denied/,
  );
  await assert.rejects(
    () => db.appPool.query(`DELETE FROM content_moderation_logs WHERE request_id = 'req_1'`),
    /permission denied/,
  );
  await assert.rejects(
    () => db.appPool.query(`TRUNCATE content_moderation_logs`),
    /permission denied/,
  );
});

test('applyPlatformMarkupMicro uses exact BigInt ceil math and loadActiveTariffs falls back safely to tariffs.json', async (t) => {
  assert.equal(applyPlatformMarkupMicro(0n, 1500), 0n);
  assert.equal(applyPlatformMarkupMicro(1000n, 0), 1000n);
  assert.equal(applyPlatformMarkupMicro(1000n, 1500), 1150n);
  // 1 * 10001 / 10000 = 1.0001 -> ceil to 2
  assert.equal(applyPlatformMarkupMicro(1n, 1), 2n);
  // Large micro value beyond JS Number.MAX_SAFE_INTEGER stays exact
  const huge = 90_000_000_000_000_001n;
  assert.equal(applyPlatformMarkupMicro(huge, 1), (huge * 10_001n + 9_999n) / 10_000n);
  assert.throws(() => applyPlatformMarkupMicro(-1n, 100));
  assert.throws(() => applyPlatformMarkupMicro(100n, -1));
  assert.throws(() => applyPlatformMarkupMicro(100n, 10_001));
  assert.throws(() => applyPlatformMarkupMicro(100n, 12.5));

  const db = await createIsolatedPg(t);
  // Empty DB table falls back to tariffs.json
  const fallbackLoaded = await loadActiveTariffs(db.appPool);
  assert.equal(fallbackLoaded.source, 'fallback');
  assert.equal(fallbackLoaded.version, DEFAULT_TARIFF_TABLE.version);
  assert.ok(fallbackLoaded.models['lf/happywan']);

  // Seed multiple tariff versions (past active, newer active, future active, inactive)
  await db.appPool.query(
    `INSERT INTO billing_tariffs (
       version, model_id, modality, unit, base_cny_per_unit, resolution_multipliers, platform_markup_bps, effective_from, active
     ) VALUES
       ('2026-12-01.v1', 'lf/happywan', 'video', 'second', 0.200000, '{"480P":"1","720P":"1.5"}'::jsonb, 500, '2026-12-01T00:00:00Z', true),
       ('2026-12-20.v2', 'lf/happywan', 'video', 'second', 0.300000, '{"480P":"1","720P":"2"}'::jsonb, 1000, '2026-12-20T00:00:00Z', true),
       ('2027-01-15.v3', 'lf/happywan', 'video', 'second', 0.990000, '{"480P":"1"}'::jsonb, 2000, '2027-01-15T00:00:00Z', true),
       ('2026-12-25.off', 'lf/happywan', 'video', 'second', 0.500000, '{}'::jsonb, 0, '2026-12-25T00:00:00Z', false)`,
  );
  const loaded = await loadActiveTariffs(db.appPool, { now: new Date('2026-12-31T00:00:00Z') });
  assert.equal(loaded.source, 'db');
  assert.equal(loaded.version, '2026-12-20.v2');
  assert.equal(loaded.models['lf/happywan']?.baseCnyPerUnit, '0.3');
  assert.equal(loaded.markupBpsByModel['lf/happywan'], 1000);

  // 0.3 CNY/s * 2 (720P) * 5s = 3.0 CNY = 3_000_000 micro, +10% (1000 bps) = 3_300_000 micro
  const quoted = quoteOperationWithMarkup(
    { modelId: 'lf/happywan', modality: 'video', resolution: '720P', durationSec: 5 },
    loaded,
  );
  assert.equal(quoted.estimateMicro, 3_300_000n);

  // Broken query falls back safely to tariffs.json
  const brokenLoaded = await loadActiveTariffs({
    query: async () => {
      throw Object.assign(new Error('relation missing'), { code: '42P01' });
    },
  });
  assert.equal(brokenLoaded.source, 'fallback');
  assert.equal(brokenLoaded.version, DEFAULT_TARIFF_TABLE.version);
});

test('verifyStripeWebhookSignature handles valid, tampered, expired, and multi-v1 rotation headers', () => {
  const secret = 'whsec_test_only_not_real_0123456789';
  const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const nowSec = 1_798_700_000;

  const validHeader = signStripeHeader(payload, nowSec - 10, secret);
  assert.equal(verifyStripeWebhookSignature(payload, validHeader, secret, nowSec), true);
  assert.equal(verifyStripeWebhookSignature(Buffer.from(payload, 'utf8'), validHeader, secret, nowSec), true);

  // Tampered payload
  assert.equal(verifyStripeWebhookSignature(payload + ' ', validHeader, secret, nowSec), false);
  // Wrong secret
  assert.equal(verifyStripeWebhookSignature(payload, validHeader, 'whsec_wrong', nowSec), false);
  // Expired timestamp beyond toleranceSec=300
  const expiredHeader = signStripeHeader(payload, nowSec - 301, secret);
  assert.equal(verifyStripeWebhookSignature(payload, expiredHeader, secret, nowSec, 300), false);
  // Future timestamp beyond toleranceSec=300
  const futureHeader = signStripeHeader(payload, nowSec + 301, secret);
  assert.equal(verifyStripeWebhookSignature(payload, futureHeader, secret, nowSec, 300), false);
  // Multiple v1 signatures (secret rotation): old invalid + new valid succeeds
  const staleSig = 'a'.repeat(64);
  const rotatedHeader = signStripeHeader(payload, nowSec, secret, [staleSig]);
  assert.equal(verifyStripeWebhookSignature(payload, rotatedHeader, secret, nowSec), true);
  // Malformed / missing headers
  assert.equal(verifyStripeWebhookSignature(payload, undefined, secret, nowSec), false);
  assert.equal(verifyStripeWebhookSignature(payload, 't=abc,v1=' + staleSig, secret, nowSec), false);
  assert.equal(verifyStripeWebhookSignature(payload, `t=${nowSec},v1=deadbeef`, secret, nowSec), false);
  assert.equal(verifyStripeWebhookSignature(payload, validHeader, '', nowSec), false);

  const adapter = createStripeWebhookAdapter({
    webhookSecret: secret,
    parseEvent: () => ({
      provider: 'stripe',
      externalEventId: 'evt_1',
      orderId: 'ord_1',
      workspaceId: 'ws_1',
      userId: 'u_1',
      currency: 'USD',
      amountMinor: 1000n,
      creditMicro: 10_000_000n,
      bucketKind: 'topup_nonexpiring',
      status: 'paid',
    }),
  });
  assert.equal(adapter.verifyAndParseWebhook({ rawBody: payload, headers: { 'stripe-signature': expiredHeader }, nowSec }), undefined);
  assert.equal(adapter.verifyAndParseWebhook({ rawBody: payload, headers: { 'stripe-signature': validHeader }, nowSec })?.externalEventId, 'evt_1');
});

test('creditPaymentOrder is concurrently idempotent and keeps ledger and wallet_buckets in sync', async (t) => {
  const db = await createIsolatedPg(t);
  const ledger = new QuotaLedger(db.appPool);
  const { userId, workspaceId } = await seedWorkspace(db.appPool);

  const input = {
    orderId: 'ord_topup_1',
    workspaceId,
    userId,
    provider: 'stripe' as const,
    externalOrderId: 'cs_test_1',
    externalEventId: 'evt_test_1',
    currency: 'CNY' as const,
    amountMinor: 5000n,
    creditMicro: 50_000_000n,
    bucketKind: 'topup_nonexpiring' as const,
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, () => creditPaymentOrder(db.appPool, ledger, input)),
  );
  const appliedCount = results.filter((r) => r.applied).length;
  assert.equal(appliedCount, 1);
  assert.equal(results.filter((r) => r.alreadyCredited).length, 5);

  // Sequential replay with same event ID is an idempotent no-op
  const replay = await creditPaymentOrder(db.appPool, ledger, input);
  assert.equal(replay.applied, false);
  assert.equal(replay.alreadyCredited, true);
  assert.equal(replay.balanceAfterMicro, '50000000');

  // Conflicting event reuse must fail with 409
  await assert.rejects(
    () => creditPaymentOrder(db.appPool, ledger, { ...input, creditMicro: 60_000_000n }),
    (err: unknown) => err instanceof PaymentError && err.status === 409,
  );

  const snap = await ledger.getQuotaSnapshot(workspaceId);
  assert.equal(snap.balanceMicro, '50000000');
  const audit = await ledger.auditInvariant(workspaceId);
  assert.equal(audit.ok, true);

  const buckets = await db.appPool.query<{ bucket_kind: string; balance_micro: string }>(
    `SELECT bucket_kind, balance_micro::text FROM wallet_buckets WHERE workspace_id = $1`,
    [workspaceId],
  );
  assert.equal(buckets.rows.length, 1);
  assert.equal(buckets.rows[0]?.bucket_kind, 'topup_nonexpiring');
  assert.equal(buckets.rows[0]?.balance_micro, '50000000');
});

test('dual-wallet 1x capped rollover and promo_trial -> monthly_included -> topup_nonexpiring spend priority', async (t) => {
  // Pure rollover math
  assert.equal(computeMonthlyRolloverMicro(0n, 100n, 100n), 100n);
  assert.equal(computeMonthlyRolloverMicro(40n, 100n, 100n), 140n);
  assert.equal(computeMonthlyRolloverMicro(100n, 100n, 100n), 200n);
  // Excess beyond 1x prevGrant is capped
  assert.equal(computeMonthlyRolloverMicro(260n, 100n, 100n), 200n);
  assert.throws(() => computeMonthlyRolloverMicro(-1n, 100n, 100n));

  const db = await createIsolatedPg(t);
  const ledger = new QuotaLedger(db.appPool);
  const { userId, workspaceId } = await seedWorkspace(db.appPool);

  // Month 1 grant: 100_000
  await creditPaymentOrder(db.appPool, ledger, {
    orderId: 'ord_m1',
    workspaceId,
    userId,
    provider: 'alipay',
    externalEventId: 'evt_m1',
    currency: 'CNY',
    amountMinor: 100n,
    creditMicro: 100_000n,
    bucketKind: 'monthly_included',
    periodKey: '2026-10',
    monthlyGrantMicro: 100_000n,
  });
  // Month 2 rollover: prevBalance=100_000, prevGrant=100_000, nextGrant=100_000 => 200_000
  const m2 = await creditPaymentOrder(db.appPool, ledger, {
    orderId: 'ord_m2',
    workspaceId,
    userId,
    provider: 'alipay',
    externalEventId: 'evt_m2',
    currency: 'CNY',
    amountMinor: 100n,
    creditMicro: 100_000n,
    bucketKind: 'monthly_included',
    periodKey: '2026-11',
    monthlyGrantMicro: 100_000n,
  });
  assert.equal(m2.bucketBalanceAfterMicro, '200000');
  assert.equal(m2.forfeitedRolloverMicro, '0');
  // Month 3 rollover: prevBalance=200_000 > prevGrant=100_000 => carries 100_000, forfeits 100_000, new balance = 200_000
  const m3 = await creditPaymentOrder(db.appPool, ledger, {
    orderId: 'ord_m3',
    workspaceId,
    userId,
    provider: 'alipay',
    externalEventId: 'evt_m3',
    currency: 'CNY',
    amountMinor: 100n,
    creditMicro: 100_000n,
    bucketKind: 'monthly_included',
    periodKey: '2026-12',
    monthlyGrantMicro: 100_000n,
  });
  assert.equal(m3.bucketBalanceAfterMicro, '200000');
  assert.equal(m3.forfeitedRolloverMicro, '100000');
  assert.equal(m3.balanceAfterMicro, '200000');
  const snapAfterRollover = await ledger.getQuotaSnapshot(workspaceId);
  assert.equal(snapAfterRollover.balanceMicro, '200000');

  // Seed separate workspace for spend-priority testing
  const ws2 = await seedWorkspace(db.appPool);
  const now = new Date('2026-12-31T12:00:00Z');
  await db.appPool.query(
    `INSERT INTO wallet_buckets (id, workspace_id, bucket_kind, balance_micro, expires_at) VALUES
       ('wb_expired', $1, 'promo_trial', 99999, '2026-12-01T00:00:00Z'),
       ('wb_promo', $1, 'promo_trial', 100, '2027-01-10T00:00:00Z'),
       ('wb_monthly', $1, 'monthly_included', 250, '2027-01-31T00:00:00Z'),
       ('wb_topup', $1, 'topup_nonexpiring', 500, NULL)`,
    [ws2.workspaceId],
  );

  // Debit 420 -> 100 from promo_trial, 250 from monthly_included, 70 from topup_nonexpiring (expired ignored)
  const debit = await withTransaction(db.appPool, (client) =>
    debitDualWalletBuckets(client, ws2.workspaceId, 420n, now),
  );
  assert.equal(debit.totalDebitedMicro, 420n);
  assert.deepEqual(
    debit.deductions.map((d) => ({ id: d.bucketId, kind: d.bucketKind, debited: d.debitedMicro, after: d.balanceAfterMicro })),
    [
      { id: 'wb_promo', kind: 'promo_trial', debited: 100n, after: 0n },
      { id: 'wb_monthly', kind: 'monthly_included', debited: 250n, after: 0n },
      { id: 'wb_topup', kind: 'topup_nonexpiring', debited: 70n, after: 430n },
    ],
  );

  // Over-debit fails with 402 without modifying remaining topup balance
  await assert.rejects(
    () => withTransaction(db.appPool, (client) => debitDualWalletBuckets(client, ws2.workspaceId, 431n, now)),
    (err: unknown) => err instanceof PaymentError && err.status === 402,
  );
  const topupRow = await db.appPool.query<{ balance_micro: string }>(
    `SELECT balance_micro::text FROM wallet_buckets WHERE id = 'wb_topup'`,
  );
  assert.equal(topupRow.rows[0]?.balance_micro, '430');
});

test('MasterKeyPoolProvisioner never hits KEY_POOL_EMPTY and wrapPooledKeyProvisioner preserves pooled behavior', async (t) => {
  assert.throws(
    () => new MasterKeyPoolProvisioner({ apiKey: '   ' }),
    (err: unknown) => err instanceof KeyPoolError && err.status === 503 && err.code === 'MASTER_KEY_NOT_CONFIGURED',
  );

  const master = new MasterKeyPoolProvisioner({
    apiKey: 'sk-test-enterprise-master-key-0001',
    keyVersion: 2,
    now: () => new Date('2026-12-31T08:00:00Z'),
  });
  assert.equal(master.mode, 'master');
  const claimedA = await master.claim('ws_a');
  const claimedB = await master.claim('ws_b');
  assert.equal(claimedA.id, MASTER_POOL_KEY_ID);
  assert.equal(claimedB.id, MASTER_POOL_KEY_ID);
  assert.equal(claimedA.status, 'assigned');
  assert.equal(claimedA.keyVersion, 2);

  const cred = await master.getCredential('ws_a');
  assert.equal(cred.keyId, MASTER_POOL_KEY_ID);
  assert.equal(cred.apiKey, 'sk-test-enterprise-master-key-0001');
  const rec = await master.getRecoveryCredential('ws_b', 'any-old-hash');
  assert.equal(rec.keyId, MASTER_POOL_KEY_ID);
  const rotated = await master.rotate('ws_a');
  assert.equal(rotated.oldKeyId, MASTER_POOL_KEY_ID);
  assert.equal(rotated.newKey.id, MASTER_POOL_KEY_ID);
  assert.equal(await master.disable(MASTER_POOL_KEY_ID, 'test'), false);
  assert.ok((await master.stats()).available >= 1);

  const db = await createIsolatedPg(t);
  const pooled = new PooledSubKeyProvisioner(db.appPool, {
    currentVersion: 1,
    keys: new Map([[1, randomBytes(32)]]),
  });
  const wrapped = wrapPooledKeyProvisioner(pooled);
  assert.equal(wrapped.mode, 'pooled');
  assert.equal(await wrapped.claim('ws_empty'), undefined);
});

test('ProviderCircuitBreaker and HourlyBurnRateBreaker enforce state transitions and rolling spend caps', () => {
  let clockMs = 1_000_000;
  const breaker = new ProviderCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 10_000,
    halfOpenMaxProbes: 1,
    now: () => clockMs,
  });

  assert.equal(breaker.canExecute('aiapbot', 'lf/happywan').allowed, true);
  assert.equal(breaker.recordFailure('aiapbot', 'lf/happywan'), 'closed');
  assert.equal(breaker.recordFailure('aiapbot', 'lf/happywan'), 'closed');
  assert.equal(breaker.recordFailure('aiapbot', 'lf/happywan'), 'open');
  // Other models stay closed
  assert.equal(breaker.canExecute('aiapbot', 'lf/minimax-h3').allowed, true);

  const blocked = breaker.canExecute('aiapbot', 'lf/happywan');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.state, 'open');
  assert.equal(blocked.retryAfterMs, 10_000);

  // Advance past cooldown -> half_open allows single probe
  clockMs += 10_000;
  const probe = breaker.canExecute('aiapbot', 'lf/happywan');
  assert.equal(probe.allowed, true);
  assert.equal(probe.state, 'half_open');
  assert.equal(breaker.canExecute('aiapbot', 'lf/happywan').allowed, false);

  // Probe failure re-opens circuit
  assert.equal(breaker.recordFailure('aiapbot', 'lf/happywan'), 'open');
  clockMs += 10_000;
  assert.equal(breaker.canExecute('aiapbot', 'lf/happywan').allowed, true);
  // Probe success closes circuit
  assert.equal(breaker.recordSuccess('aiapbot', 'lf/happywan'), 'closed');
  assert.equal(breaker.canExecute('aiapbot', 'lf/happywan').allowed, true);

  // Hourly burn-rate breaker
  let burnClock = 10_000_000;
  const burn = new HourlyBurnRateBreaker({
    maxHourlyMicro: 1_000_000n,
    avgHourlyMicro: 200_000n,
    baselineMultiplier: 3, // baseline limit = 600_000
    now: () => burnClock,
  });

  const s1 = burn.recordSpend(400_000n);
  assert.equal(s1.tripped, false);
  assert.equal(s1.rollingTotalMicro, 400_000n);

  // Exceeds 3x baseline (600_000) while still under maxHourlyMicro (1_000_000)
  const spike = burn.recordSpend(250_000n);
  assert.equal(spike.tripped, true);
  assert.equal(spike.reason, 'baseline_spike');

  // Exceeds hard ceiling
  const hard = burn.check(400_000n);
  assert.equal(hard.tripped, true);
  assert.equal(hard.reason, 'max_hourly_exceeded');

  // Advance 61 minutes -> old spend drops out of rolling window
  burnClock += 61 * 60 * 1000;
  const recovered = burn.check(0n);
  assert.equal(recovered.tripped, false);
  assert.equal(recovered.rollingTotalMicro, 0n);
});
