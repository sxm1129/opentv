import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type PgClient, type PgPool, withTransaction } from '../db.ts';
import type { QuotaLedger } from './ledger.ts';

export type PaymentProvider = 'stripe' | 'alipay' | 'wechat';
export type WalletBucketKind = 'monthly_included' | 'topup_nonexpiring' | 'promo_trial';
export type PaymentOrderStatus = 'pending' | 'paid' | 'credited' | 'refunded' | 'failed';
export type PaymentCurrency = 'CNY' | 'USD';

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_ONLY_RE = /^\d+$/;
const DEFAULT_STRIPE_TOLERANCE_SEC = 300;
const VALID_PROVIDERS = new Set<PaymentProvider>(['stripe', 'alipay', 'wechat']);
const VALID_CURRENCIES = new Set<PaymentCurrency>(['CNY', 'USD']);
const VALID_BUCKET_KINDS = new Set<WalletBucketKind>(['monthly_included', 'topup_nonexpiring', 'promo_trial']);

export class PaymentError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PaymentError';
    this.status = status;
    this.code = code;
  }
}

export interface PaymentWebhookEvent {
  provider: PaymentProvider;
  externalEventId: string;
  externalOrderId?: string;
  orderId: string;
  workspaceId: string;
  userId: string;
  currency: PaymentCurrency;
  amountMinor: bigint;
  creditMicro: bigint;
  bucketKind: WalletBucketKind;
  status: 'paid' | 'refunded' | 'failed';
  periodKey?: string;
  expiresAt?: Date | null;
  monthlyGrantMicro?: bigint;
  metadata?: Record<string, unknown>;
}

export interface PaymentProviderAdapter {
  readonly provider: PaymentProvider;
  verifyAndParseWebhook(input: {
    rawBody: string | Buffer;
    headers: Record<string, string | undefined>;
    nowSec: number;
  }): PaymentWebhookEvent | undefined;
}

export interface CreditPaymentOrderInput {
  orderId: string;
  workspaceId: string;
  userId: string;
  provider: PaymentProvider;
  externalOrderId?: string;
  externalEventId: string;
  currency: PaymentCurrency;
  amountMinor: bigint;
  creditMicro: bigint;
  bucketKind: WalletBucketKind;
  periodKey?: string;
  expiresAt?: Date | null;
  monthlyGrantMicro?: bigint;
  metadata?: Record<string, unknown>;
}

export interface CreditPaymentOrderResult {
  applied: boolean;
  alreadyCredited: boolean;
  orderId: string;
  bucketId: string;
  balanceAfterMicro: string;
  bucketBalanceAfterMicro: string;
  forfeitedRolloverMicro: string;
  ledgerIdempotencyKey: string;
}

export interface WalletBucketDeduction {
  bucketId: string;
  bucketKind: WalletBucketKind;
  debitedMicro: bigint;
  balanceAfterMicro: bigint;
}

export interface DualWalletDebitResult {
  totalDebitedMicro: bigint;
  deductions: WalletBucketDeduction[];
}

/**
 * Verify a Stripe-Signature webhook header using HMAC-SHA256 and timingSafeEqual.
 * Supports multiple v1 signatures during secret rotation and rejects timestamps outside toleranceSec.
 */
export function verifyStripeWebhookSignature(
  payload: string | Buffer,
  header: string | null | undefined,
  secret: string,
  nowSec: number,
  toleranceSec = DEFAULT_STRIPE_TOLERANCE_SEC,
): boolean {
  if (!secret || !header) return false;
  if (!Number.isFinite(nowSec) || !Number.isFinite(toleranceSec) || toleranceSec < 0) return false;

  let timestampRaw: string | undefined;
  const candidateHexSigs: string[] = [];

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return false;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!val) continue;
    if (key === 't') {
      if (timestampRaw !== undefined && timestampRaw !== val) return false;
      timestampRaw = val;
    } else if (key === 'v1' && HEX_SHA256_RE.test(val)) {
      candidateHexSigs.push(val);
    }
  }

  if (!timestampRaw || !DIGITS_ONLY_RE.test(timestampRaw) || candidateHexSigs.length === 0) {
    return false;
  }
  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp)) return false;
  if (Math.abs(nowSec - timestamp) > toleranceSec) return false;

  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const signedPayload = Buffer.concat([Buffer.from(`${timestampRaw}.`, 'utf8'), payloadBuf]);
  const expected = createHmac('sha256', secret).update(signedPayload).digest();

  let matched = false;
  for (const hex of candidateHexSigs) {
    const provided = Buffer.from(hex, 'hex');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Create a Stripe webhook adapter that validates HMAC-SHA256 signatures before delegating payload parsing.
 * Caller must supply the configured webhook secret (never hardcoded).
 */
export function createStripeWebhookAdapter(options: {
  webhookSecret: string;
  toleranceSec?: number;
  parseEvent: (rawBody: string | Buffer) => PaymentWebhookEvent | undefined;
}): PaymentProviderAdapter {
  return {
    provider: 'stripe',
    verifyAndParseWebhook({ rawBody, headers, nowSec }) {
      const signature = headers['stripe-signature'] ?? headers['Stripe-Signature'];
      if (!verifyStripeWebhookSignature(rawBody, signature, options.webhookSecret, nowSec, options.toleranceSec)) {
        return undefined;
      }
      const event = options.parseEvent(rawBody);
      if (!event || event.provider !== 'stripe') return undefined;
      return event;
    },
  };
}

/**
 * Compute next cycle balance under 1x capped rollover:
 * carried = min(prevBalanceMicro, prevGrantMicro), result = carried + nextGrantMicro.
 */
export function computeMonthlyRolloverMicro(
  prevBalanceMicro: bigint,
  prevGrantMicro: bigint,
  nextGrantMicro: bigint,
): bigint {
  if (prevBalanceMicro < 0n || prevGrantMicro < 0n || nextGrantMicro < 0n) {
    throw new PaymentError(400, 'INVALID_AMOUNT', 'Rollover amounts must be non-negative');
  }
  const carried = prevBalanceMicro < prevGrantMicro ? prevBalanceMicro : prevGrantMicro;
  return carried + nextGrantMicro;
}

function validateCreditInput(input: CreditPaymentOrderInput): void {
  if (!input.orderId.trim() || !input.workspaceId.trim() || !input.userId.trim() || !input.externalEventId.trim()) {
    throw new PaymentError(400, 'INVALID_PAYMENT_ORDER', 'Order, workspace, user, and externalEventId are required');
  }
  if (!VALID_PROVIDERS.has(input.provider)) {
    throw new PaymentError(400, 'INVALID_PAYMENT_PROVIDER', `Unsupported payment provider: ${input.provider}`);
  }
  if (!VALID_CURRENCIES.has(input.currency)) {
    throw new PaymentError(400, 'INVALID_CURRENCY', `Unsupported payment currency: ${input.currency}`);
  }
  if (!VALID_BUCKET_KINDS.has(input.bucketKind)) {
    throw new PaymentError(400, 'INVALID_BUCKET_KIND', `Unsupported wallet bucket kind: ${input.bucketKind}`);
  }
  if (input.amountMinor <= 0n || input.creditMicro <= 0n) {
    throw new PaymentError(400, 'INVALID_AMOUNT', 'Payment amount and credit amount must be positive');
  }
  if (input.monthlyGrantMicro !== undefined && input.monthlyGrantMicro < 0n) {
    throw new PaymentError(400, 'INVALID_AMOUNT', 'monthlyGrantMicro cannot be negative');
  }
}

interface PaymentOrderRow {
  id: string;
  workspace_id: string;
  user_id: string;
  provider: PaymentProvider;
  external_order_id: string | null;
  external_event_id: string | null;
  currency: PaymentCurrency;
  amount_minor: string;
  credit_micro: string;
  bucket_kind: WalletBucketKind;
  status: PaymentOrderStatus;
  metadata_json: Record<string, unknown> | null;
}

function assertOrderMatchesInput(row: PaymentOrderRow, input: CreditPaymentOrderInput): void {
  if (
    row.workspace_id !== input.workspaceId ||
    row.provider !== input.provider ||
    row.currency !== input.currency ||
    row.bucket_kind !== input.bucketKind ||
    BigInt(row.amount_minor) !== input.amountMinor ||
    BigInt(row.credit_micro) !== input.creditMicro
  ) {
    throw new PaymentError(409, 'PAYMENT_EVENT_CONFLICT', 'Payment event reused with conflicting order details');
  }
}

async function applyWalletBucketCredit(
  client: PgClient,
  input: CreditPaymentOrderInput,
): Promise<{ bucketId: string; bucketBalanceAfter: bigint; forfeitedMicro: bigint }> {
  if (input.bucketKind === 'topup_nonexpiring') {
    const existing = await client.query<{ id: string; balance_micro: string }>(
      `SELECT id, balance_micro::text
       FROM wallet_buckets
       WHERE workspace_id = $1 AND bucket_kind = 'topup_nonexpiring'
       ORDER BY created_at ASC, id ASC
       LIMIT 1
       FOR UPDATE`,
      [input.workspaceId],
    );
    if (existing.rows[0]) {
      const updated = await client.query<{ balance_micro: string }>(
        `UPDATE wallet_buckets
         SET balance_micro = balance_micro + $2, updated_at = now()
         WHERE id = $1
         RETURNING balance_micro::text`,
        [existing.rows[0].id, input.creditMicro.toString()],
      );
      return {
        bucketId: existing.rows[0].id,
        bucketBalanceAfter: BigInt(updated.rows[0].balance_micro),
        forfeitedMicro: 0n,
      };
    }
    const bucketId = `wb_topup_${randomBytes(8).toString('hex')}`;
    await client.query(
      `INSERT INTO wallet_buckets (
         id, workspace_id, bucket_kind, balance_micro, monthly_grant_micro, period_key, expires_at
       ) VALUES ($1, $2, 'topup_nonexpiring', $3, 0, NULL, NULL)`,
      [bucketId, input.workspaceId, input.creditMicro.toString()],
    );
    return { bucketId, bucketBalanceAfter: input.creditMicro, forfeitedMicro: 0n };
  }

  if (input.bucketKind === 'monthly_included') {
    const grantMicro = input.monthlyGrantMicro ?? input.creditMicro;
    const existing = await client.query<{
      id: string;
      balance_micro: string;
      monthly_grant_micro: string;
      period_key: string | null;
    }>(
      `SELECT id, balance_micro::text, monthly_grant_micro::text, period_key
       FROM wallet_buckets
       WHERE workspace_id = $1 AND bucket_kind = 'monthly_included'
       ORDER BY created_at ASC, id ASC
       LIMIT 1
       FOR UPDATE`,
      [input.workspaceId],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      const prevBalance = BigInt(row.balance_micro);
      const prevGrant = BigInt(row.monthly_grant_micro);
      const isNewPeriod = Boolean(input.periodKey && row.period_key && row.period_key !== input.periodKey);
      const nextBalance = isNewPeriod
        ? computeMonthlyRolloverMicro(prevBalance, prevGrant, input.creditMicro)
        : prevBalance + input.creditMicro;
      const forfeitedMicro = isNewPeriod ? prevBalance + input.creditMicro - nextBalance : 0n;
      const nextPeriod = input.periodKey ?? row.period_key;
      const nextGrant = isNewPeriod ? grantMicro : prevGrant;
      await client.query(
        `UPDATE wallet_buckets
         SET balance_micro = $2,
             monthly_grant_micro = $3,
             period_key = $4,
             expires_at = COALESCE($5::timestamptz, expires_at),
             updated_at = now()
         WHERE id = $1`,
        [row.id, nextBalance.toString(), nextGrant.toString(), nextPeriod, input.expiresAt?.toISOString() ?? null],
      );
      return { bucketId: row.id, bucketBalanceAfter: nextBalance, forfeitedMicro };
    }
    const bucketId = `wb_monthly_${randomBytes(8).toString('hex')}`;
    await client.query(
      `INSERT INTO wallet_buckets (
         id, workspace_id, bucket_kind, balance_micro, monthly_grant_micro, period_key, expires_at
       ) VALUES ($1, $2, 'monthly_included', $3, $4, $5, $6::timestamptz)`,
      [
        bucketId,
        input.workspaceId,
        input.creditMicro.toString(),
        grantMicro.toString(),
        input.periodKey ?? null,
        input.expiresAt?.toISOString() ?? null,
      ],
    );
    return { bucketId, bucketBalanceAfter: input.creditMicro, forfeitedMicro: 0n };
  }

  const bucketId = `wb_promo_${randomBytes(8).toString('hex')}`;
  await client.query(
    `INSERT INTO wallet_buckets (
       id, workspace_id, bucket_kind, balance_micro, monthly_grant_micro, period_key, expires_at
     ) VALUES ($1, $2, 'promo_trial', $3, 0, $4, $5::timestamptz)`,
    [bucketId, input.workspaceId, input.creditMicro.toString(), input.periodKey ?? null, input.expiresAt?.toISOString() ?? null],
  );
  return { bucketId, bucketBalanceAfter: input.creditMicro, forfeitedMicro: 0n };
}

/**
 * Idempotently credit a payment order into both wallet_buckets and QuotaLedger.
 * Safe under concurrent duplicate webhook delivery and crash-recovery replays.
 */
export async function creditPaymentOrder(
  pool: PgPool,
  ledger: QuotaLedger,
  input: CreditPaymentOrderInput,
): Promise<CreditPaymentOrderResult> {
  validateCreditInput(input);
  const ledgerIdempotencyKey = `payment:${input.provider}:${input.externalEventId}`;
  const rolloverAdjustKey = `payment-rollover-expire:${input.provider}:${input.externalEventId}`;

  // Step 1: Claim or verify the payment order row under external_event_id uniqueness.
  const claim = await withTransaction(pool, async (client) => {
    const byEvent = await client.query<PaymentOrderRow>(
      `SELECT id, workspace_id, user_id, provider, external_order_id, external_event_id,
              currency, amount_minor::text, credit_micro::text, bucket_kind, status, metadata_json
       FROM payment_orders
       WHERE external_event_id = $1
       FOR UPDATE`,
      [input.externalEventId],
    );
    if (byEvent.rows[0]) {
      const row = byEvent.rows[0];
      assertOrderMatchesInput(row, input);
      if (row.status === 'credited') {
        const meta = row.metadata_json ?? {};
        return {
          alreadyCredited: true,
          orderId: row.id,
          bucketId: typeof meta.bucketId === 'string' ? meta.bucketId : '',
          balanceAfterMicro: typeof meta.balanceAfterMicro === 'string' ? meta.balanceAfterMicro : '0',
          bucketBalanceAfterMicro: typeof meta.bucketBalanceAfterMicro === 'string' ? meta.bucketBalanceAfterMicro : '0',
          forfeitedRolloverMicro: typeof meta.forfeitedRolloverMicro === 'string' ? meta.forfeitedRolloverMicro : '0',
        };
      }
      if (row.status !== 'paid') {
        throw new PaymentError(409, 'PAYMENT_ORDER_INVALID_STATE', `Cannot credit payment order in status ${row.status}`);
      }
      return { alreadyCredited: false, orderId: row.id };
    }

    const byId = await client.query<PaymentOrderRow>(
      `SELECT id, workspace_id, user_id, provider, external_order_id, external_event_id,
              currency, amount_minor::text, credit_micro::text, bucket_kind, status, metadata_json
       FROM payment_orders
       WHERE id = $1
       FOR UPDATE`,
      [input.orderId],
    );
    if (byId.rows[0]) {
      const row = byId.rows[0];
      assertOrderMatchesInput(row, input);
      if (row.external_event_id && row.external_event_id !== input.externalEventId) {
        throw new PaymentError(409, 'PAYMENT_ORDER_CONFLICT', 'Payment order already bound to another webhook event');
      }
      if (row.status === 'credited') {
        const meta = row.metadata_json ?? {};
        return {
          alreadyCredited: true,
          orderId: row.id,
          bucketId: typeof meta.bucketId === 'string' ? meta.bucketId : '',
          balanceAfterMicro: typeof meta.balanceAfterMicro === 'string' ? meta.balanceAfterMicro : '0',
          bucketBalanceAfterMicro: typeof meta.bucketBalanceAfterMicro === 'string' ? meta.bucketBalanceAfterMicro : '0',
          forfeitedRolloverMicro: typeof meta.forfeitedRolloverMicro === 'string' ? meta.forfeitedRolloverMicro : '0',
        };
      }
      if (row.status !== 'pending' && row.status !== 'paid') {
        throw new PaymentError(409, 'PAYMENT_ORDER_INVALID_STATE', `Cannot credit payment order in status ${row.status}`);
      }
      await client.query(
        `UPDATE payment_orders
         SET external_event_id = $2,
             external_order_id = COALESCE($3, external_order_id),
             status = 'paid',
             updated_at = now()
         WHERE id = $1`,
        [row.id, input.externalEventId, input.externalOrderId ?? null],
      );
      return { alreadyCredited: false, orderId: row.id };
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO payment_orders (
         id, workspace_id, user_id, provider, external_order_id, external_event_id,
         currency, amount_minor, credit_micro, bucket_kind, status, metadata_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'paid',$11::jsonb)
       ON CONFLICT (external_event_id) DO NOTHING
       RETURNING id`,
      [
        input.orderId,
        input.workspaceId,
        input.userId,
        input.provider,
        input.externalOrderId ?? null,
        input.externalEventId,
        input.currency,
        input.amountMinor.toString(),
        input.creditMicro.toString(),
        input.bucketKind,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    if (!inserted.rows[0]) {
      const winner = await client.query<PaymentOrderRow>(
        `SELECT id, workspace_id, user_id, provider, external_order_id, external_event_id,
                currency, amount_minor::text, credit_micro::text, bucket_kind, status, metadata_json
         FROM payment_orders WHERE external_event_id = $1 FOR UPDATE`,
        [input.externalEventId],
      );
      const row = winner.rows[0];
      if (!row) throw new PaymentError(409, 'PAYMENT_EVENT_CONFLICT', 'Concurrent payment event claim failed');
      assertOrderMatchesInput(row, input);
      if (row.status === 'credited') {
        const meta = row.metadata_json ?? {};
        return {
          alreadyCredited: true,
          orderId: row.id,
          bucketId: typeof meta.bucketId === 'string' ? meta.bucketId : '',
          balanceAfterMicro: typeof meta.balanceAfterMicro === 'string' ? meta.balanceAfterMicro : '0',
          bucketBalanceAfterMicro: typeof meta.bucketBalanceAfterMicro === 'string' ? meta.bucketBalanceAfterMicro : '0',
          forfeitedRolloverMicro: typeof meta.forfeitedRolloverMicro === 'string' ? meta.forfeitedRolloverMicro : '0',
        };
      }
      if (row.status !== 'paid') {
        throw new PaymentError(409, 'PAYMENT_ORDER_INVALID_STATE', `Cannot credit payment order in status ${row.status}`);
      }
      return { alreadyCredited: false, orderId: row.id };
    }
    return { alreadyCredited: false, orderId: inserted.rows[0].id };
  });

  if (claim.alreadyCredited) {
    const forfeited = BigInt(claim.forfeitedRolloverMicro ?? '0');
    let finalBalanceAfter = claim.balanceAfterMicro ?? '0';
    if (forfeited > 0n) {
      const adjusted = await ledger.grant({
        workspaceId: input.workspaceId,
        amountMicro: -forfeited,
        idempotencyKey: rolloverAdjustKey,
        entryType: 'ADJUST',
        reason: `monthly_rollover_cap:${claim.orderId}`,
      });
      finalBalanceAfter = adjusted.balanceAfterMicro;
    }
    return {
      applied: false,
      alreadyCredited: true,
      orderId: claim.orderId,
      bucketId: claim.bucketId ?? '',
      balanceAfterMicro: finalBalanceAfter,
      bucketBalanceAfterMicro: claim.bucketBalanceAfterMicro ?? '0',
      forfeitedRolloverMicro: claim.forfeitedRolloverMicro ?? '0',
      ledgerIdempotencyKey,
    };
  }

  // Step 2: Idempotently grant the credit into QuotaLedger (deterministic key guards duplicate grants).
  const grantResult = await ledger.grant({
    workspaceId: input.workspaceId,
    amountMicro: input.creditMicro,
    idempotencyKey: ledgerIdempotencyKey,
    entryType: 'GRANT',
    reason: `payment:${input.provider}:${input.bucketKind}:${claim.orderId}`,
  });

  // Step 3: Atomically transition order paid -> credited and update wallet_buckets once.
  const finalized = await withTransaction(pool, async (client) => {
    const lockedOrder = await client.query<PaymentOrderRow>(
      `SELECT id, workspace_id, user_id, provider, external_order_id, external_event_id,
              currency, amount_minor::text, credit_micro::text, bucket_kind, status, metadata_json
       FROM payment_orders
       WHERE id = $1
       FOR UPDATE`,
      [claim.orderId],
    );
    const order = lockedOrder.rows[0];
    if (!order) throw new PaymentError(404, 'PAYMENT_ORDER_NOT_FOUND', 'Payment order disappeared during crediting');
    if (order.status === 'credited') {
      const meta = order.metadata_json ?? {};
      return {
        applied: false,
        alreadyCredited: true,
        bucketId: typeof meta.bucketId === 'string' ? meta.bucketId : '',
        balanceAfterMicro: typeof meta.balanceAfterMicro === 'string' ? meta.balanceAfterMicro : grantResult.balanceAfterMicro,
        bucketBalanceAfterMicro: typeof meta.bucketBalanceAfterMicro === 'string' ? meta.bucketBalanceAfterMicro : '0',
        forfeitedRolloverMicro: typeof meta.forfeitedRolloverMicro === 'string' ? meta.forfeitedRolloverMicro : '0',
      };
    }
    if (order.status !== 'paid') {
      throw new PaymentError(409, 'PAYMENT_ORDER_INVALID_STATE', `Cannot finalize payment order in status ${order.status}`);
    }

    const bucketUpdate = await applyWalletBucketCredit(client, input);
    const metadataPatch = {
      ...input.metadata,
      bucketId: bucketUpdate.bucketId,
      balanceAfterMicro: grantResult.balanceAfterMicro,
      bucketBalanceAfterMicro: bucketUpdate.bucketBalanceAfter.toString(),
      forfeitedRolloverMicro: bucketUpdate.forfeitedMicro.toString(),
    };
    await client.query(
      `UPDATE payment_orders
       SET status = 'credited',
           credited_at = now(),
           updated_at = now(),
           metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $2::jsonb
       WHERE id = $1 AND status = 'paid'`,
      [claim.orderId, JSON.stringify(metadataPatch)],
    );
    return {
      applied: true,
      alreadyCredited: false,
      bucketId: bucketUpdate.bucketId,
      balanceAfterMicro: grantResult.balanceAfterMicro,
      bucketBalanceAfterMicro: bucketUpdate.bucketBalanceAfter.toString(),
      forfeitedRolloverMicro: bucketUpdate.forfeitedMicro.toString(),
    };
  });

  // If a monthly_included rollover forfeited excess above the 1x cap, record an idempotent ADJUST in QuotaLedger.
  let finalBalanceAfter = finalized.balanceAfterMicro;
  const forfeited = BigInt(finalized.forfeitedRolloverMicro);
  if (finalized.applied && forfeited > 0n) {
    const adjusted = await ledger.grant({
      workspaceId: input.workspaceId,
      amountMicro: -forfeited,
      idempotencyKey: rolloverAdjustKey,
      entryType: 'ADJUST',
      reason: `monthly_rollover_cap:${claim.orderId}`,
    });
    finalBalanceAfter = adjusted.balanceAfterMicro;
  }

  return {
    applied: finalized.applied,
    alreadyCredited: finalized.alreadyCredited,
    orderId: claim.orderId,
    bucketId: finalized.bucketId,
    balanceAfterMicro: finalBalanceAfter,
    bucketBalanceAfterMicro: finalized.bucketBalanceAfterMicro,
    forfeitedRolloverMicro: finalized.forfeitedRolloverMicro,
    ledgerIdempotencyKey,
  };
}

/**
 * Atomically debit dual-wallet buckets inside the caller's PG transaction.
 * Spend priority: promo_trial -> monthly_included -> topup_nonexpiring (earliest-expiring first).
 */
export async function debitDualWalletBuckets(
  client: PgClient,
  workspaceId: string,
  micro: bigint,
  now = new Date(),
): Promise<DualWalletDebitResult> {
  if (micro < 0n) {
    throw new PaymentError(400, 'INVALID_AMOUNT', 'Debit amount cannot be negative');
  }
  if (micro === 0n) {
    return { totalDebitedMicro: 0n, deductions: [] };
  }

  const res = await client.query<{
    id: string;
    bucket_kind: WalletBucketKind;
    balance_micro: string;
  }>(
    `SELECT id, bucket_kind, balance_micro::text
     FROM wallet_buckets
     WHERE workspace_id = $1
       AND balance_micro > 0
       AND (expires_at IS NULL OR expires_at > $2::timestamptz)
     ORDER BY
       CASE bucket_kind
         WHEN 'promo_trial' THEN 1
         WHEN 'monthly_included' THEN 2
         WHEN 'topup_nonexpiring' THEN 3
         ELSE 4
       END ASC,
       expires_at ASC NULLS LAST,
       created_at ASC,
       id ASC
     FOR UPDATE`,
    [workspaceId, now.toISOString()],
  );

  let totalAvailable = 0n;
  for (const row of res.rows) {
    totalAvailable += BigInt(row.balance_micro);
  }
  if (totalAvailable < micro) {
    throw new PaymentError(402, 'QUOTA_EXCEEDED', 'Insufficient wallet bucket balance');
  }

  let remaining = micro;
  const deductions: WalletBucketDeduction[] = [];
  for (const row of res.rows) {
    if (remaining === 0n) break;
    const available = BigInt(row.balance_micro);
    const take = remaining < available ? remaining : available;
    const nextBalance = available - take;
    await client.query(
      `UPDATE wallet_buckets
       SET balance_micro = $2, updated_at = now()
       WHERE id = $1`,
      [row.id, nextBalance.toString()],
    );
    deductions.push({
      bucketId: row.id,
      bucketKind: row.bucket_kind,
      debitedMicro: take,
      balanceAfterMicro: nextBalance,
    });
    remaining -= take;
  }

  return { totalDebitedMicro: micro, deductions };
}
