import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import type { CloudProviderHooks, CloudTenantCredential } from '../../server/cloud-contracts.ts';
import { verifyCsrfToken, type CloudAuthSession } from '../auth/service.ts';
import { createCloudBillingHook, type CloudBillingHookContext } from '../billing/gateway-hook.ts';
import type { QuotaLedger } from '../billing/ledger.ts';
import {
  creditPaymentOrder,
  PaymentError,
  verifyStripeWebhookSignature,
  type PaymentCurrency,
  type WalletBucketKind,
} from '../billing/payments.ts';
import { loadActiveTariffs } from '../billing/tariffs-db.ts';
import type { CloudConfig } from '../config.ts';
import type { PgPool } from '../db.ts';
import { isTrustedRequestOrigin } from '../gateway-auth.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import {
  ensureMasterPoolAnchorRow,
  MASTER_POOL_KEY_ID,
  MasterKeyPoolProvisioner,
  wrapPooledKeyProvisioner,
  type CloudKeyProvisioner,
} from '../keys/provisioner.ts';
import type { CloudLogger } from '../logger.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_CHECKOUT_BODY_BYTES = 16 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const MAX_AMOUNT_MINOR = 100_000_000n;
const CNY_MICRO_PER_CNY_MINOR = 10_000n;
const CNY_MICRO_PER_USD_MINOR = 72_000n;

interface CheckoutPlanPreset {
  currency: PaymentCurrency;
  amountMinor: bigint;
  creditMicro: bigint;
  bucketKind: Exclude<WalletBucketKind, 'promo_trial'>;
}

const CHECKOUT_PLANS: Readonly<Record<string, CheckoutPlanPreset>> = {
  topup_cny_50: { currency: 'CNY', amountMinor: 5000n, creditMicro: 50_000_000n, bucketKind: 'topup_nonexpiring' },
  topup_cny_200: { currency: 'CNY', amountMinor: 20000n, creditMicro: 200_000_000n, bucketKind: 'topup_nonexpiring' },
  pro_monthly_cny: { currency: 'CNY', amountMinor: 9900n, creditMicro: 99_000_000n, bucketKind: 'monthly_included' },
  topup_usd_10: { currency: 'USD', amountMinor: 1000n, creditMicro: 72_000_000n, bucketKind: 'topup_nonexpiring' },
};

export interface BillingRouteDeps {
  pool: PgPool;
  ledger: QuotaLedger;
  apiPrefix: string;
  trustedOrigins: ReadonlySet<string>;
  stripeWebhookSecret?: string;
  logger?: CloudLogger;
}

export function createCloudKeyProvisioner(
  pool: PgPool,
  config: CloudConfig,
  logger: CloudLogger,
): CloudKeyProvisioner {
  if (config.keyProvisioner === 'master') {
    if (config.masterKeyApiKey) {
      return new MasterKeyPoolProvisioner({ apiKey: config.masterKeyApiKey });
    }
    logger.warn({ event: 'MASTER_KEY_FALLBACK_TO_POOLED', errorCategory: 'master_key_unset' });
  }
  return wrapPooledKeyProvisioner(new PooledSubKeyProvisioner(pool, config.masterKeys));
}

export function createAnchoredBillingHook<TCtx extends CloudBillingHookContext>(deps: {
  pool: PgPool;
  ledger: QuotaLedger;
  config: CloudConfig;
  keyProvisioner: CloudKeyProvisioner;
  requireTenant: () => TCtx;
  loadCredential: (ctx: TCtx) => Promise<CloudTenantCredential | undefined>;
}): NonNullable<CloudProviderHooks['billingHook']> {
  const baseHook = createCloudBillingHook({
    pool: deps.pool,
    ledger: deps.ledger,
    requireTenant: deps.requireTenant,
    loadCredential: deps.loadCredential,
  });
  const baseReserve = baseHook.reserve;
  if (!baseReserve) {
    throw new Error('Base cloud billing hook is missing reserve handler');
  }
  return {
    ...baseHook,
    reserve: async (input) => {
      const ctx = deps.requireTenant();
      let resolvedKeyId = input.keyId;
      if (!resolvedKeyId && deps.keyProvisioner.mode === 'master') {
        const cred = await deps.loadCredential(ctx);
        if (cred?.keyId === MASTER_POOL_KEY_ID) {
          resolvedKeyId = await ensureMasterPoolAnchorRow(deps.pool, ctx.workspaceId, deps.config.masterKeys);
        }
      }
      return baseReserve(resolvedKeyId ? { ...input, keyId: resolvedKeyId } : input);
    },
  };
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<{ tooLarge: true } | { tooLarge: false; bytes: Buffer }> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) return { tooLarge: true };
  }
  if (!req.body) return { tooLarge: false, bytes: Buffer.alloc(0) };
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // fail-open: cancel oversized request body stream immediately to cap memory.
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { tooLarge: false, bytes: Buffer.concat(chunks, total) };
}

function parseJsonObject(bytes: Buffer): Record<string, unknown> | undefined {
  if (bytes.length === 0) return {};
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    // fail-open: caller rejects malformed JSON with 400.
    return undefined;
  }
}

function parsePositiveBigInt(raw: unknown): bigint | undefined {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return undefined;
    return BigInt(raw);
  }
  if (typeof raw === 'string' && /^[1-9]\d{0,15}$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return undefined;
}

function resolveCheckoutSpec(body: Record<string, unknown>): { ok: true; plan: string | null; spec: CheckoutPlanPreset } | { ok: false; code: string; message: string } {
  const rawPlan = typeof body.plan === 'string' && body.plan.trim() ? body.plan.trim() : undefined;
  if (rawPlan) {
    const preset = Object.prototype.hasOwnProperty.call(CHECKOUT_PLANS, rawPlan) ? CHECKOUT_PLANS[rawPlan] : undefined;
    if (!preset) return { ok: false, code: 'INVALID_PLAN', message: 'Unsupported checkout plan' };
    return { ok: true, plan: rawPlan, spec: preset };
  }
  const currency = body.currency === 'CNY' || body.currency === 'USD' ? body.currency : undefined;
  if (!currency) return { ok: false, code: 'INVALID_CURRENCY', message: 'Currency must be CNY or USD' };
  const bucketKind = body.bucketKind === 'monthly_included' || body.bucketKind === 'topup_nonexpiring'
    ? body.bucketKind
    : body.bucketKind === undefined
      ? 'topup_nonexpiring'
      : undefined;
  if (!bucketKind) return { ok: false, code: 'INVALID_BUCKET_KIND', message: 'Bucket kind must be monthly_included or topup_nonexpiring' };
  const amountMinor = parsePositiveBigInt(body.amountMinor);
  if (!amountMinor || amountMinor > MAX_AMOUNT_MINOR) {
    return { ok: false, code: 'INVALID_AMOUNT', message: 'amountMinor must be a positive integer within allowed bounds' };
  }
  const rate = currency === 'CNY' ? CNY_MICRO_PER_CNY_MINOR : CNY_MICRO_PER_USD_MINOR;
  return { ok: true, plan: null, spec: { currency, amountMinor, creditMicro: amountMinor * rate, bucketKind } };
}

export async function handleCloudLedgerRoute(c: Context, pool: PgPool, ledger: QuotaLedger, session: CloudAuthSession): Promise<Response> {
  const [quota, storageRes, ledgerRes] = await Promise.all([
    ledger.getQuotaSnapshot(session.workspaceId),
    pool.query<{ used_bytes: string; storage_limit_bytes: string }>(
      `SELECT
         (SELECT COALESCE(sum(storage_bytes), 0)::text FROM projects_index WHERE workspace_id = $1 AND deleted_at IS NULL) AS used_bytes,
         w.storage_limit_bytes::text
       FROM workspaces w WHERE w.id = $1 LIMIT 1`,
      [session.workspaceId],
    ),
    pool.query<{ id: string; entry_type: string; delta_balance: string; delta_reserved: string; balance_after: string; modality: string | null; model_id: string | null; created_at: Date }>(
      `SELECT id::text, entry_type, delta_balance::text, delta_reserved::text, balance_after::text, modality, model_id, created_at
       FROM quota_ledger WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50`,
      [session.workspaceId],
    ),
  ]);
  return c.json({
    quota: {
      balanceMicro: quota.balanceMicro, reservedMicro: quota.reservedMicro,
      dailyLimitMicro: quota.dailyLimitMicro, todayChargedMicro: quota.todayChargedMicro,
      dailyRemainingMicro: quota.dailyRemainingMicro, currency: quota.currency,
    },
    storage: { usedBytes: storageRes.rows[0]?.used_bytes ?? '0', limitBytes: storageRes.rows[0]?.storage_limit_bytes ?? '0' },
    entries: ledgerRes.rows.map((r) => ({
      id: r.id, entryType: r.entry_type, deltaBalanceMicro: r.delta_balance,
      deltaReservedMicro: r.delta_reserved, balanceAfterMicro: r.balance_after,
      modality: r.modality, modelId: r.model_id, createdAt: r.created_at.toISOString(),
    })),
  }, 200, NO_STORE);
}

export async function handleCloudSessionRoute(c: Context, ledger: QuotaLedger, config: CloudConfig, session: CloudAuthSession): Promise<Response> {
  const quota = await ledger.getQuotaSnapshot(session.workspaceId);
  return c.json({
    cloudMode: true,
    ...(config.supportUrl ? { supportUrl: config.supportUrl } : {}),
    user: { id: session.userId, email: session.email, displayName: session.displayName, role: session.role },
    workspace: { id: session.workspaceId, name: session.workspaceName, kind: session.workspaceKind },
    csrfToken: session.csrfToken,
    capabilities: config.capabilities,
    quota: {
      balanceMicro: quota.balanceMicro, reservedMicro: quota.reservedMicro,
      dailyRemainingMicro: quota.dailyRemainingMicro, currency: quota.currency,
    },
  }, 200, NO_STORE);
}

export async function handleBillingCloudRoute(
  c: Context,
  deps: BillingRouteDeps,
  session: CloudAuthSession,
  pathname: string,
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice(deps.apiPrefix.length);

  if (rel === '/cloud/wallet' && method === 'GET') {
    const [quota, bucketsRes, tariffs, ordersRes] = await Promise.all([
      deps.ledger.getQuotaSnapshot(session.workspaceId),
      deps.pool.query<{
        id: string;
        bucket_kind: WalletBucketKind;
        balance_micro: string;
        monthly_grant_micro: string;
        period_key: string | null;
        expires_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, bucket_kind, balance_micro::text, monthly_grant_micro::text, period_key, expires_at, updated_at
         FROM wallet_buckets
         WHERE workspace_id = $1
         ORDER BY CASE bucket_kind WHEN 'promo_trial' THEN 1 WHEN 'monthly_included' THEN 2 ELSE 3 END ASC,
                  expires_at ASC NULLS LAST, created_at ASC`,
        [session.workspaceId],
      ),
      loadActiveTariffs(deps.pool, { logger: deps.logger }),
      deps.pool.query<{
        id: string;
        provider: string;
        currency: PaymentCurrency;
        amount_minor: string;
        credit_micro: string;
        bucket_kind: WalletBucketKind;
        status: string;
        created_at: Date;
        credited_at: Date | null;
      }>(
        `SELECT id, provider, currency, amount_minor::text, credit_micro::text, bucket_kind, status, created_at, credited_at
         FROM payment_orders
         WHERE workspace_id = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [session.workspaceId],
      ),
    ]);
    return c.json({
      quota: {
        balanceMicro: quota.balanceMicro,
        reservedMicro: quota.reservedMicro,
        dailyLimitMicro: quota.dailyLimitMicro,
        todayChargedMicro: quota.todayChargedMicro,
        dailyRemainingMicro: quota.dailyRemainingMicro,
        currency: quota.currency,
      },
      buckets: bucketsRes.rows.map((r) => ({
        id: r.id,
        bucketKind: r.bucket_kind,
        balanceMicro: r.balance_micro,
        monthlyGrantMicro: r.monthly_grant_micro,
        periodKey: r.period_key,
        expiresAt: r.expires_at?.toISOString() ?? null,
        updatedAt: r.updated_at.toISOString(),
      })),
      tariffs: Object.entries(tariffs.models).map(([modelId, entry]) => ({
        version: tariffs.version,
        modelId,
        modality: entry.modality,
        unit: entry.unit,
        currency: tariffs.currency,
        ...(entry.baseCnyPerUnit !== undefined ? { baseCnyPerUnit: entry.baseCnyPerUnit } : {}),
        ...(entry.inputCnyPer1k !== undefined ? { inputCnyPer1k: entry.inputCnyPer1k } : {}),
        ...(entry.outputCnyPer1k !== undefined ? { outputCnyPer1k: entry.outputCnyPer1k } : {}),
        platformMarkupBps: Object.prototype.hasOwnProperty.call(tariffs.markupBpsByModel, modelId)
          ? tariffs.markupBpsByModel[modelId]
          : 0,
      })),
      tariffMeta: {
        version: tariffs.version,
        currency: tariffs.currency,
        source: tariffs.source,
      },
      recentOrders: ordersRes.rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        currency: r.currency,
        amountMinor: r.amount_minor,
        creditMicro: r.credit_micro,
        bucketKind: r.bucket_kind,
        status: r.status,
        createdAt: r.created_at.toISOString(),
        creditedAt: r.credited_at?.toISOString() ?? null,
      })),
    }, 200, NO_STORE);
  }

  if (rel === '/cloud/billing/checkout' && method === 'POST') {
    if (!isTrustedRequestOrigin(c.req.raw, deps.trustedOrigins)) {
      return c.json({ error: 'Forbidden request source', code: 'cross_origin_forbidden' }, 403, NO_STORE);
    }
    if (!verifyCsrfToken(session.csrfToken, c.req.raw.headers.get('x-csrf-token') ?? undefined)) {
      return c.json({ error: 'Invalid CSRF token', code: 'CSRF_INVALID' }, 403, NO_STORE);
    }
    if (session.role !== 'owner' && session.role !== 'admin') {
      return c.json({ error: 'Owner or admin role required', code: 'role_forbidden' }, 403, NO_STORE);
    }
    const read = await readBoundedBytes(c.req.raw, MAX_CHECKOUT_BODY_BYTES);
    if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
    const body = parseJsonObject(read.bytes);
    if (!body) return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400, NO_STORE);
    const resolved = resolveCheckoutSpec(body);
    if (!resolved.ok) return c.json({ error: resolved.message, code: resolved.code }, 400, NO_STORE);

    const orderId = `ord_${randomBytes(8).toString('hex')}`;
    await deps.pool.query(
      `INSERT INTO payment_orders (
         id, workspace_id, user_id, provider, currency, amount_minor, credit_micro, bucket_kind, status, metadata_json
       ) VALUES ($1, $2, $3, 'stripe', $4, $5, $6, $7, 'pending', $8::jsonb)`,
      [
        orderId,
        session.workspaceId,
        session.userId,
        resolved.spec.currency,
        resolved.spec.amountMinor.toString(),
        resolved.spec.creditMicro.toString(),
        resolved.spec.bucketKind,
        JSON.stringify({ ...(resolved.plan ? { plan: resolved.plan } : {}), requestedBy: session.userId }),
      ],
    );
    return c.json({
      orderId,
      status: 'pending',
      currency: resolved.spec.currency,
      amountMinor: resolved.spec.amountMinor.toString(),
      creditMicro: resolved.spec.creditMicro.toString(),
      bucketKind: resolved.spec.bucketKind,
      checkoutConfigured: Boolean(deps.stripeWebhookSecret?.trim()),
    }, 201, NO_STORE);
  }

  return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, NO_STORE);
}

export async function handleStripeWebhookRoute(c: Context, deps: BillingRouteDeps): Promise<Response> {
  const secret = deps.stripeWebhookSecret?.trim();
  if (!secret) {
    return c.json({ error: 'Stripe webhook is not configured', code: 'WEBHOOK_NOT_CONFIGURED' }, 503, NO_STORE);
  }
  const read = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
  if (read.tooLarge) return c.json({ error: 'Payload too large', code: 'payload_too_large' }, 413, NO_STORE);
  const sigHeader = c.req.raw.headers.get('stripe-signature');
  const nowSec = Math.floor(Date.now() / 1000);
  if (!verifyStripeWebhookSignature(read.bytes, sigHeader, secret, nowSec)) {
    return c.json({ error: 'Invalid Stripe webhook signature', code: 'INVALID_WEBHOOK_SIGNATURE' }, 400, NO_STORE);
  }
  const event = parseJsonObject(read.bytes);
  if (!event || typeof event.id !== 'string' || !event.id.trim() || typeof event.type !== 'string') {
    return c.json({ error: 'Invalid webhook event payload', code: 'INVALID_WEBHOOK_EVENT' }, 400, NO_STORE);
  }
  if (event.type !== 'checkout.session.completed' && event.type !== 'payment_intent.succeeded') {
    return c.json({ received: true, ignored: true }, 200, NO_STORE);
  }
  const dataObj = (event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>).object : undefined) as Record<string, unknown> | undefined;
  if (event.type === 'checkout.session.completed' && dataObj?.payment_status !== 'paid') {
    return c.json({ received: true, ignored: true }, 200, NO_STORE);
  }
  const meta = (dataObj?.metadata && typeof dataObj.metadata === 'object' ? dataObj.metadata : undefined) as Record<string, unknown> | undefined;
  const orderId = typeof meta?.orderId === 'string' ? meta.orderId.trim() : '';
  if (!orderId) {
    return c.json({ error: 'Missing orderId in webhook metadata', code: 'INVALID_WEBHOOK_EVENT' }, 400, NO_STORE);
  }

  const orderRes = await deps.pool.query<{
    id: string;
    workspace_id: string;
    user_id: string;
    provider: 'stripe' | 'alipay' | 'wechat';
    currency: PaymentCurrency;
    amount_minor: string;
    credit_micro: string;
    bucket_kind: WalletBucketKind;
  }>(
    `SELECT id, workspace_id, user_id, provider, currency, amount_minor::text, credit_micro::text, bucket_kind
     FROM payment_orders
     WHERE id = $1
     LIMIT 1`,
    [orderId],
  );
  const order = orderRes.rows[0];
  if (!order) {
    return c.json({ error: 'Payment order not found', code: 'PAYMENT_ORDER_NOT_FOUND' }, 404, NO_STORE);
  }
  if (typeof meta?.workspaceId === 'string' && meta.workspaceId.trim() && meta.workspaceId.trim() !== order.workspace_id) {
    return c.json({ error: 'Webhook workspace mismatch', code: 'PAYMENT_EVENT_CONFLICT' }, 409, NO_STORE);
  }
  if (typeof dataObj?.currency !== 'string' || dataObj.currency.trim().toUpperCase() !== order.currency) {
    return c.json({ error: 'Webhook currency missing or mismatch', code: 'PAYMENT_AMOUNT_MISMATCH' }, 409, NO_STORE);
  }
  const rawPaidAmount = dataObj?.amount_total ?? dataObj?.amount_received ?? dataObj?.amount;
  const paidAmount = parsePositiveBigInt(rawPaidAmount);
  if (!paidAmount || paidAmount !== BigInt(order.amount_minor)) {
    return c.json({ error: 'Webhook amount missing or mismatch', code: 'PAYMENT_AMOUNT_MISMATCH' }, 409, NO_STORE);
  }

  try {
    const result = await creditPaymentOrder(deps.pool, deps.ledger, {
      orderId: order.id,
      workspaceId: order.workspace_id,
      userId: order.user_id,
      provider: 'stripe',
      externalOrderId: typeof dataObj?.id === 'string' ? dataObj.id : undefined,
      externalEventId: event.id.trim(),
      currency: order.currency,
      amountMinor: BigInt(order.amount_minor),
      creditMicro: BigInt(order.credit_micro),
      bucketKind: order.bucket_kind,
      periodKey: typeof meta?.periodKey === 'string' ? meta.periodKey : undefined,
      metadata: { stripeEventType: event.type },
    });
    return c.json({
      received: true,
      applied: result.applied,
      alreadyCredited: result.alreadyCredited,
      orderId: result.orderId,
      balanceAfterMicro: result.balanceAfterMicro,
    }, 200, NO_STORE);
  } catch (err) {
    if (err instanceof PaymentError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400, NO_STORE);
    }
    throw err;
  }
}
