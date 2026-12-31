import { computeBusinessDate, type PgClient, type PgPool, withTransaction } from '../db.ts';
import type { CloudLogger } from '../logger.ts';
import type { BillingQuote } from './quote.ts';

export type ChargeState = 'reserved' | 'dispatching' | 'pending' | 'unknown' | 'settled' | 'released';
export type DeliveryState = 'pending' | 'saved' | 'failed' | 'not_applicable';

export class QuotaError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'QuotaError';
    this.status = status;
    this.code = code;
  }
}

export interface ReserveOperationInput {
  workspaceId: string;
  opId: string;
  jobId: string;
  nodeId?: string;
  batchIdx?: number;
  callIdx: number;
  keyId: string;
  projectId?: string;
  orderId?: string;
  requestDigest: string;
  upstreamIdempotencyKey: string;
  quote: BillingQuote;
  ensureDirectJob?: { userId: string; projectId?: string };
  now?: Date;
}

export interface QuotaSnapshot {
  workspaceId: string;
  balanceMicro: string;
  reservedMicro: string;
  dailyLimitMicro: string;
  todayBusinessDate: string;
  todayHeldMicro: string;
  todayChargedMicro: string;
  dailyRemainingMicro: string;
  currency: 'CNY';
}

export interface LedgerAuditReport {
  workspaceId: string;
  ok: boolean;
  balanceMicro: string;
  reservedMicro: string;
  ledgerBalanceMicro: string;
  openReservedMicro: string;
  dayMismatches: string[];
}

export function deriveOpId(parts: {
  jobId?: string;
  nodeId?: string;
  batchIdx?: number;
  sessionId?: string;
  turnId?: string;
  toolCallId?: string;
  callIdx: number;
}): string {
  if (parts.sessionId && parts.turnId && parts.toolCallId) {
    return `ag:${parts.sessionId}:${parts.turnId}:${parts.toolCallId}:${parts.callIdx}`;
  }
  return `wf:${parts.jobId ?? 'none'}:${parts.nodeId ?? 'none'}:${parts.batchIdx ?? 0}:${parts.callIdx}`;
}

function serializeQuote(quote: BillingQuote): Record<string, unknown> {
  return {
    currency: quote.currency,
    estimateMicro: quote.estimateMicro.toString(),
    source: quote.source,
    tariffVersion: quote.tariffVersion,
    modelId: quote.modelId,
    modality: quote.modality,
    unit: quote.unit,
    quantity: quote.quantity,
  };
}

export class QuotaLedger {
  private readonly pool: PgPool;
  private readonly billingTimeZone: string;
  private readonly logger?: CloudLogger;

  constructor(pool: PgPool, billingTimeZone = 'Asia/Shanghai', logger?: CloudLogger) {
    this.pool = pool;
    this.billingTimeZone = billingTimeZone;
    this.logger = logger;
  }

  private async lockWorkspaceAndDay(
    client: PgClient,
    workspaceId: string,
    businessDate: string,
  ): Promise<{ balance: bigint; reserved: bigint; dailyLimit: bigint; held: bigint; charged: bigint; limitSynced: boolean }> {
    const qRes = await client.query<{ balance_micro: string; reserved_micro: string; daily_limit_micro: string }>(
      `SELECT balance_micro, reserved_micro, daily_limit_micro
       FROM workspace_quotas WHERE workspace_id = $1 FOR UPDATE`,
      [workspaceId],
    );
    const quota = qRes.rows[0];
    if (!quota) throw new QuotaError(404, 'WORKSPACE_QUOTA_MISSING', 'Workspace quota record not found');
    const dailyLimit = BigInt(quota.daily_limit_micro);
    await client.query(
      `INSERT INTO quota_days (workspace_id, business_date, limit_micro, held_micro, charged_micro)
       VALUES ($1, $2::date, $3, 0, 0)
       ON CONFLICT (workspace_id, business_date) DO NOTHING`,
      [workspaceId, businessDate, dailyLimit.toString()],
    );
    const dRes = await client.query<{ limit_micro: string; held_micro: string; charged_micro: string }>(
      `SELECT limit_micro, held_micro, charged_micro
       FROM quota_days WHERE workspace_id = $1 AND business_date = $2::date FOR UPDATE`,
      [workspaceId, businessDate],
    );
    const day = dRes.rows[0];
    let limitSynced = false;
    if (BigInt(day.limit_micro) !== dailyLimit) {
      await client.query(
        `UPDATE quota_days SET limit_micro = $3
         WHERE workspace_id = $1 AND business_date = $2::date AND limit_micro <> $3`,
        [workspaceId, businessDate, dailyLimit.toString()],
      );
      limitSynced = true;
    }
    return {
      balance: BigInt(quota.balance_micro),
      reserved: BigInt(quota.reserved_micro),
      dailyLimit,
      held: BigInt(day.held_micro),
      charged: BigInt(day.charged_micro),
      limitSynced,
    };
  }

  async reserve(input: ReserveOperationInput): Promise<{ created: boolean; state: ChargeState; businessDate: string; estimateMicro: string }> {
    const businessDate = computeBusinessDate(input.now ?? new Date(), this.billingTimeZone);
    const estimate = input.quote.estimateMicro;
    if (estimate <= 0n) throw new QuotaError(400, 'INVALID_QUOTE', 'Reservation amount must be positive');

    const outcome = await withTransaction(this.pool, async (client): Promise<
      | { ok: true; value: { created: boolean; state: ChargeState; businessDate: string; estimateMicro: string } }
      | { ok: false; error: QuotaError }
    > => {
      // Strict lock order: workspace_quotas -> quota_days(D) -> charge_operations
      const state = await this.lockWorkspaceAndDay(client, input.workspaceId, businessDate);
      const existingRes = await client.query<{
        request_digest: string;
        state: ChargeState;
        business_date: string;
        estimate_micro: string;
      }>(
        `SELECT request_digest, state, business_date::text, estimate_micro
         FROM charge_operations WHERE workspace_id = $1 AND op_id = $2 FOR UPDATE`,
        [input.workspaceId, input.opId],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.request_digest !== input.requestDigest) {
          throw new QuotaError(409, 'OPERATION_DIGEST_CONFLICT', 'Operation ID reused with a different request digest');
        }
        return {
          ok: true,
          value: {
            created: false,
            state: existing.state,
            businessDate: existing.business_date,
            estimateMicro: existing.estimate_micro,
          },
        };
      }

      if (state.balance < estimate) {
        throw new QuotaError(402, 'QUOTA_EXCEEDED', 'Insufficient workspace balance');
      }
      if (state.held + state.charged + estimate > state.dailyLimit) {
        const err = new QuotaError(402, 'DAILY_QUOTA_EXCEEDED', 'Daily workspace spending limit reached');
        // Commit the synced quota_days.limit_micro so subsequent reads reflect the live limit.
        if (state.limitSynced) return { ok: false, error: err };
        throw err;
      }
      if (input.ensureDirectJob) {
        // Insert synthetic direct cloud_jobs row with a finite lease inside the same TX so 402/conflict rolls it back atomically and crashes are recoverable.
        await client.query(
          `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, resource_class, status, submission_key, request_digest, job_json, lease_until)
           VALUES ($1, $2, $3, $4, 'direct', 'remote', 'running', $1, $5, '{}'::jsonb, clock_timestamp() + interval '15 minutes')
           ON CONFLICT (workspace_id, id) DO NOTHING`,
          [input.jobId, input.workspaceId, input.ensureDirectJob.userId, input.ensureDirectJob.projectId?.trim() || 'direct', input.requestDigest],
        );
      }

      const nextBalance = state.balance - estimate;
      const nextReserved = state.reserved + estimate;
      const nextHeld = state.held + estimate;

      await client.query(
        `INSERT INTO charge_operations (
           workspace_id, op_id, job_id, node_id, batch_idx, call_idx, key_id, order_id,
           request_digest, upstream_idempotency_key, business_date, quote_json, estimate_micro, state, delivery
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12::jsonb,$13,'reserved','pending')`,
        [
          input.workspaceId,
          input.opId,
          input.jobId,
          input.nodeId ?? null,
          input.batchIdx ?? null,
          input.callIdx,
          input.keyId,
          input.orderId ?? null,
          input.requestDigest,
          input.upstreamIdempotencyKey,
          businessDate,
          JSON.stringify(serializeQuote(input.quote)),
          estimate.toString(),
        ],
      );
      await client.query(
        `UPDATE workspace_quotas SET balance_micro = $2, reserved_micro = $3, updated_at = now()
         WHERE workspace_id = $1`,
        [input.workspaceId, nextBalance.toString(), nextReserved.toString()],
      );
      await client.query(
        `UPDATE quota_days SET held_micro = $3 WHERE workspace_id = $1 AND business_date = $2::date`,
        [input.workspaceId, businessDate, nextHeld.toString()],
      );
      await client.query(
        `INSERT INTO quota_ledger (
           workspace_id, op_id, entry_type, delta_balance, delta_reserved, overshoot_micro,
           balance_after, idempotency_key, modality, model_id, project_id, meta_json
         ) VALUES ($1,$2,'RESERVE',$3,$4,0,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          input.workspaceId,
          input.opId,
          (-estimate).toString(),
          estimate.toString(),
          nextBalance.toString(),
          `reserve:${input.workspaceId}:${input.opId}`,
          input.quote.modality,
          input.quote.modelId,
          input.projectId ?? null,
          JSON.stringify({ businessDate, source: input.quote.source, tariffVersion: input.quote.tariffVersion }),
        ],
      );

      return { ok: true, value: { created: true, state: 'reserved', businessDate, estimateMicro: estimate.toString() } };
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  async markDispatching(workspaceId: string, opId: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE charge_operations SET state = 'dispatching', updated_at = now()
       WHERE workspace_id = $1 AND op_id = $2 AND state = 'reserved'`,
      [workspaceId, opId],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async findOperationByTaskId(
    workspaceId: string,
    taskId: string,
  ): Promise<{ opId: string; state: ChargeState } | undefined> {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) return undefined;
    const res = await this.pool.query<{ op_id: string; state: ChargeState }>(
      `SELECT op_id, state
       FROM charge_operations
       WHERE workspace_id = $1 AND task_id = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      [workspaceId, cleanTaskId],
    );
    const row = res.rows[0];
    return row ? { opId: row.op_id, state: row.state } : undefined;
  }

  async markPendingOrUnknown(
    workspaceId: string,
    opId: string,
    state: 'pending' | 'unknown',
    taskId?: string,
  ): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE charge_operations
       SET state = $3, task_id = COALESCE($4, task_id), updated_at = now()
       WHERE workspace_id = $1 AND op_id = $2 AND state IN ('reserved', 'dispatching', 'pending', 'unknown')`,
      [workspaceId, opId, state, taskId ?? null],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async settle(input: {
    workspaceId: string;
    opId: string;
    actualMicro: bigint;
    taskId?: string;
    delivery?: DeliveryState;
    metadata?: Record<string, unknown>;
  }): Promise<{ state: 'settled'; chargedMicro: string; overshootMicro: string; alreadySettled: boolean }> {
    if (input.actualMicro < 0n) throw new QuotaError(400, 'INVALID_AMOUNT', 'Settlement amount cannot be negative');
    return withTransaction(this.pool, async (client) => {
      const lookup = await client.query<{ business_date: string }>(
        `SELECT business_date::text FROM charge_operations WHERE workspace_id = $1 AND op_id = $2`,
        [input.workspaceId, input.opId],
      );
      const businessDate = lookup.rows[0]?.business_date;
      if (!businessDate) throw new QuotaError(404, 'OPERATION_NOT_FOUND', 'Charge operation not found');

      // Always lock against original submission business_date D.
      const balances = await this.lockWorkspaceAndDay(client, input.workspaceId, businessDate);
      const opRes = await client.query<{
        state: ChargeState;
        estimate_micro: string;
        actual_micro: string | null;
      }>(
        `SELECT state, estimate_micro, actual_micro
         FROM charge_operations WHERE workspace_id = $1 AND op_id = $2 FOR UPDATE`,
        [input.workspaceId, input.opId],
      );
      const op = opRes.rows[0];
      if (op.state === 'settled') {
        const charged = BigInt(op.actual_micro ?? '0');
        const ovRes = await client.query<{ overshoot_micro: string }>(
          `SELECT overshoot_micro::text FROM quota_ledger
           WHERE workspace_id = $1 AND op_id = $2 AND entry_type = 'SETTLE' LIMIT 1`,
          [input.workspaceId, input.opId],
        );
        return {
          state: 'settled',
          chargedMicro: charged.toString(),
          overshootMicro: ovRes.rows[0]?.overshoot_micro ?? '0',
          alreadySettled: true,
        };
      }
      if (op.state === 'released') {
        throw new QuotaError(409, 'OPERATION_ALREADY_RELEASED', 'Cannot settle an already released operation');
      }

      const estimate = BigInt(op.estimate_micro);
      const maxAvailable = balances.balance + estimate;
      // D2 = Option A: clamp debit at available balance (never negative), record overshoot_micro for calibration.
      const charged = input.actualMicro <= maxAvailable ? input.actualMicro : maxAvailable;
      const overshoot = input.actualMicro - charged;
      const nextBalance = balances.balance + estimate - charged;
      const nextReserved = balances.reserved - estimate;
      const nextHeld = balances.held - estimate;
      const nextCharged = balances.charged + charged;

      await client.query(
        `UPDATE charge_operations
         SET state = 'settled',
             actual_micro = $3,
             task_id = COALESCE($4, task_id),
             delivery = COALESCE($5, delivery),
             updated_at = now()
         WHERE workspace_id = $1 AND op_id = $2`,
        [input.workspaceId, input.opId, charged.toString(), input.taskId ?? null, input.delivery ?? null],
      );
      await client.query(
        `UPDATE workspace_quotas SET balance_micro = $2, reserved_micro = $3, updated_at = now()
         WHERE workspace_id = $1`,
        [input.workspaceId, nextBalance.toString(), nextReserved.toString()],
      );
      await client.query(
        `UPDATE quota_days SET held_micro = $3, charged_micro = $4
         WHERE workspace_id = $1 AND business_date = $2::date`,
        [input.workspaceId, businessDate, nextHeld.toString(), nextCharged.toString()],
      );
      await client.query(
        `INSERT INTO quota_ledger (
           workspace_id, op_id, entry_type, delta_balance, delta_reserved, overshoot_micro,
           balance_after, idempotency_key, maas_job_id, meta_json
         ) VALUES ($1,$2,'SETTLE',$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          input.workspaceId,
          input.opId,
          (estimate - charged).toString(),
          (-estimate).toString(),
          overshoot.toString(),
          nextBalance.toString(),
          `outcome:${input.workspaceId}:${input.opId}`,
          input.taskId ?? null,
          JSON.stringify({ businessDate, requestedActualMicro: input.actualMicro.toString(), ...input.metadata }),
        ],
      );

      await client.query(
        `UPDATE cloud_jobs j
         SET status = 'completed', finished_at = COALESCE(j.finished_at, now()), lease_until = NULL
         FROM charge_operations c
         WHERE c.workspace_id = $1 AND c.op_id = $2
           AND j.workspace_id = c.workspace_id AND j.id = c.job_id
           AND j.job_kind = 'direct' AND j.status IN ('queued', 'running', 'waiting')`,
        [input.workspaceId, input.opId],
      );

      if (overshoot > 0n) {
        this.logger?.warn({
          event: 'QUOTA_OVERSHOOT',
          wsId: input.workspaceId,
          maasJobId: input.taskId,
          errorCategory: 'tariff_overshoot',
        });
      }
      return {
        state: 'settled',
        chargedMicro: charged.toString(),
        overshootMicro: overshoot.toString(),
        alreadySettled: false,
      };
    });
  }

  async release(input: {
    workspaceId: string;
    opId: string;
    reason?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ state: 'released'; alreadyReleased: boolean }> {
    return withTransaction(this.pool, async (client) => {
      const lookup = await client.query<{ business_date: string }>(
        `SELECT business_date::text FROM charge_operations WHERE workspace_id = $1 AND op_id = $2`,
        [input.workspaceId, input.opId],
      );
      const businessDate = lookup.rows[0]?.business_date;
      if (!businessDate) throw new QuotaError(404, 'OPERATION_NOT_FOUND', 'Charge operation not found');

      const balances = await this.lockWorkspaceAndDay(client, input.workspaceId, businessDate);
      const opRes = await client.query<{ state: ChargeState; estimate_micro: string }>(
        `SELECT state, estimate_micro FROM charge_operations WHERE workspace_id = $1 AND op_id = $2 FOR UPDATE`,
        [input.workspaceId, input.opId],
      );
      const op = opRes.rows[0];
      if (op.state === 'released') return { state: 'released', alreadyReleased: true };
      if (op.state === 'settled') {
        throw new QuotaError(409, 'OPERATION_ALREADY_SETTLED', 'Cannot release an already settled operation');
      }

      const estimate = BigInt(op.estimate_micro);
      const nextBalance = balances.balance + estimate;
      const nextReserved = balances.reserved - estimate;
      const nextHeld = balances.held - estimate;

      await client.query(
        `UPDATE charge_operations SET state = 'released', delivery = 'not_applicable', updated_at = now()
         WHERE workspace_id = $1 AND op_id = $2`,
        [input.workspaceId, input.opId],
      );
      await client.query(
        `UPDATE workspace_quotas SET balance_micro = $2, reserved_micro = $3, updated_at = now()
         WHERE workspace_id = $1`,
        [input.workspaceId, nextBalance.toString(), nextReserved.toString()],
      );
      await client.query(
        `UPDATE quota_days SET held_micro = $3 WHERE workspace_id = $1 AND business_date = $2::date`,
        [input.workspaceId, businessDate, nextHeld.toString()],
      );
      await client.query(
        `INSERT INTO quota_ledger (
           workspace_id, op_id, entry_type, delta_balance, delta_reserved, overshoot_micro,
           balance_after, idempotency_key, meta_json
         ) VALUES ($1,$2,'RELEASE',$3,$4,0,$5,$6,$7::jsonb)`,
        [
          input.workspaceId,
          input.opId,
          estimate.toString(),
          (-estimate).toString(),
          nextBalance.toString(),
          `outcome:${input.workspaceId}:${input.opId}`,
          JSON.stringify({ businessDate, reason: input.reason ?? 'released', ...input.metadata }),
        ],
      );
      await client.query(
        `UPDATE cloud_jobs j
         SET status = 'error', finished_at = COALESCE(j.finished_at, now()), lease_until = NULL
         FROM charge_operations c
         WHERE c.workspace_id = $1 AND c.op_id = $2
           AND j.workspace_id = c.workspace_id AND j.id = c.job_id
           AND j.job_kind = 'direct' AND j.status IN ('queued', 'running', 'waiting')`,
        [input.workspaceId, input.opId],
      );
      return { state: 'released', alreadyReleased: false };
    });
  }

  async markDelivery(workspaceId: string, opId: string, delivery: DeliveryState): Promise<void> {
    await this.pool.query(
      `UPDATE charge_operations SET delivery = $3, updated_at = now()
       WHERE workspace_id = $1 AND op_id = $2 AND delivery NOT IN ('saved', 'not_applicable')`,
      [workspaceId, opId, delivery],
    );
  }

  async grant(input: {
    workspaceId: string;
    amountMicro: bigint;
    idempotencyKey: string;
    entryType?: 'GRANT' | 'ADJUST';
    reason?: string;
  }): Promise<{ applied: boolean; balanceAfterMicro: string }> {
    const entryType = input.entryType ?? 'GRANT';
    if (entryType === 'GRANT' && input.amountMicro <= 0n) {
      throw new QuotaError(400, 'INVALID_AMOUNT', 'Grant amount must be positive');
    }
    return withTransaction(this.pool, async (client) => {
      const qRes = await client.query<{ balance_micro: string }>(
        `SELECT balance_micro FROM workspace_quotas WHERE workspace_id = $1 FOR UPDATE`,
        [input.workspaceId],
      );
      if (!qRes.rows[0]) throw new QuotaError(404, 'WORKSPACE_QUOTA_MISSING', 'Workspace quota not found');
      const dup = await client.query<{
        workspace_id: string;
        entry_type: string;
        delta_balance: string;
        balance_after: string;
      }>(
        `SELECT workspace_id, entry_type, delta_balance::text, balance_after::text
         FROM quota_ledger WHERE idempotency_key = $1 LIMIT 1`,
        [input.idempotencyKey],
      );
      const existing = dup.rows[0];
      if (existing) {
        if (
          existing.workspace_id !== input.workspaceId ||
          existing.entry_type !== entryType ||
          BigInt(existing.delta_balance) !== input.amountMicro
        ) {
          throw new QuotaError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key reused with different grant parameters');
        }
        return { applied: false, balanceAfterMicro: existing.balance_after };
      }
      const current = BigInt(qRes.rows[0].balance_micro);
      const next = current + input.amountMicro;
      if (next < 0n) throw new QuotaError(400, 'NEGATIVE_BALANCE_FORBIDDEN', 'Adjustment would make balance negative');
      await client.query(
        `UPDATE workspace_quotas SET balance_micro = $2, updated_at = now() WHERE workspace_id = $1`,
        [input.workspaceId, next.toString()],
      );
      try {
        await client.query(
          `INSERT INTO quota_ledger (
             workspace_id, entry_type, delta_balance, delta_reserved, overshoot_micro,
             balance_after, idempotency_key, meta_json
           ) VALUES ($1,$2,$3,0,0,$4,$5,$6::jsonb)`,
          [
            input.workspaceId,
            entryType,
            input.amountMicro.toString(),
            next.toString(),
            input.idempotencyKey,
            JSON.stringify({ reason: input.reason ?? '' }),
          ],
        );
      } catch (err) {
        if ((err as { code?: unknown })?.code === '23505') {
          throw new QuotaError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency key reused concurrently');
        }
        throw err;
      }
      return { applied: true, balanceAfterMicro: next.toString() };
    });
  }

  async getQuotaSnapshot(workspaceId: string, now = new Date()): Promise<QuotaSnapshot> {
    const today = computeBusinessDate(now, this.billingTimeZone);
    const qRes = await this.pool.query<{ balance_micro: string; reserved_micro: string; daily_limit_micro: string }>(
      `SELECT balance_micro, reserved_micro, daily_limit_micro FROM workspace_quotas WHERE workspace_id = $1`,
      [workspaceId],
    );
    const q = qRes.rows[0];
    if (!q) throw new QuotaError(404, 'WORKSPACE_QUOTA_MISSING', 'Workspace quota not found');
    const dRes = await this.pool.query<{ limit_micro: string; held_micro: string; charged_micro: string }>(
      `SELECT limit_micro, held_micro, charged_micro FROM quota_days
       WHERE workspace_id = $1 AND business_date = $2::date`,
      [workspaceId, today],
    );
    const dayLimit = BigInt(dRes.rows[0]?.limit_micro ?? q.daily_limit_micro);
    const held = BigInt(dRes.rows[0]?.held_micro ?? '0');
    const charged = BigInt(dRes.rows[0]?.charged_micro ?? '0');
    const remaining = dayLimit > held + charged ? dayLimit - held - charged : 0n;
    return {
      workspaceId,
      balanceMicro: q.balance_micro,
      reservedMicro: q.reserved_micro,
      dailyLimitMicro: dayLimit.toString(),
      todayBusinessDate: today,
      todayHeldMicro: held.toString(),
      todayChargedMicro: charged.toString(),
      dailyRemainingMicro: remaining.toString(),
      currency: 'CNY',
    };
  }

  async auditInvariant(workspaceId: string): Promise<LedgerAuditReport> {
    return withTransaction(this.pool, async (client) => {
      const qRes = await client.query<{ balance_micro: string; reserved_micro: string }>(
        'SELECT balance_micro, reserved_micro FROM workspace_quotas WHERE workspace_id = $1',
        [workspaceId],
      );
      const q = qRes.rows[0];
      if (!q) throw new QuotaError(404, 'WORKSPACE_QUOTA_MISSING', 'Workspace quota not found');
      const ledgerRes = await client.query<{ sum_balance: string; sum_reserved: string }>(
        `SELECT COALESCE(sum(delta_balance), 0)::text AS sum_balance,
                COALESCE(sum(delta_reserved), 0)::text AS sum_reserved
         FROM quota_ledger WHERE workspace_id = $1`,
        [workspaceId],
      );
      const openRes = await client.query<{ open_reserved: string }>(
        `SELECT COALESCE(sum(estimate_micro), 0)::text AS open_reserved
         FROM charge_operations
         WHERE workspace_id = $1 AND state IN ('reserved', 'dispatching', 'pending', 'unknown')`,
        [workspaceId],
      );
      const dayCheck = await client.query<{ business_date: string }>(
        `SELECT d.business_date::text
         FROM quota_days d
         LEFT JOIN (
           SELECT business_date,
                  COALESCE(sum(estimate_micro) FILTER (WHERE state IN ('reserved', 'dispatching', 'pending', 'unknown')), 0) AS held,
                  COALESCE(sum(actual_micro) FILTER (WHERE state = 'settled'), 0) AS charged
           FROM charge_operations
           WHERE workspace_id = $1
           GROUP BY business_date
         ) o ON o.business_date = d.business_date
         WHERE d.workspace_id = $1
           AND (d.held_micro <> COALESCE(o.held, 0) OR d.charged_micro <> COALESCE(o.charged, 0))`,
        [workspaceId],
      );
      const balance = BigInt(q.balance_micro);
      const reserved = BigInt(q.reserved_micro);
      const ledgerBalance = BigInt(ledgerRes.rows[0].sum_balance);
      const ledgerReserved = BigInt(ledgerRes.rows[0].sum_reserved);
      const openReserved = BigInt(openRes.rows[0].open_reserved);
      const dayMismatches = dayCheck.rows.map((r) => r.business_date);
      const ok = balance === ledgerBalance && reserved === ledgerReserved && reserved === openReserved && dayMismatches.length === 0;
      return {
        workspaceId,
        ok,
        balanceMicro: balance.toString(),
        reservedMicro: reserved.toString(),
        ledgerBalanceMicro: ledgerBalance.toString(),
        openReservedMicro: openReserved.toString(),
        dayMismatches,
      };
    }, 'REPEATABLE READ');
  }

  async listLedger(workspaceId: string, limit = 50) {
    const res = await this.pool.query(
      `SELECT id::text, op_id, entry_type, delta_balance::text, delta_reserved::text,
              overshoot_micro::text, balance_after::text, modality, model_id, maas_job_id, meta_json, created_at
       FROM quota_ledger WHERE workspace_id = $1
       ORDER BY id DESC LIMIT $2`,
      [workspaceId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows;
  }
}
