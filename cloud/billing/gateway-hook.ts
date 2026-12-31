import { createHash } from 'node:crypto';
import type { CloudProviderHooks, CloudTenantCredential } from '../../server/cloud-contracts.ts';
import type { PgPool } from '../db.ts';
import { computeTextActualMicroFromUsage, resolveCloudBillingResolution } from '../gateway-helpers.ts';
import { deriveOpId, QuotaError, type QuotaLedger } from './ledger.ts';
import { quoteOperation } from './quote.ts';

export interface CloudBillingHookContext {
  workspaceId: string;
  userId: string;
}

export function createCloudBillingHook<TCtx extends CloudBillingHookContext>(deps: {
  pool: PgPool;
  ledger: QuotaLedger;
  requireTenant: () => TCtx;
  loadCredential: (ctx: TCtx) => Promise<CloudTenantCredential | undefined>;
}): NonNullable<CloudProviderHooks['billingHook']> {
  const { pool, ledger, requireTenant, loadCredential } = deps;
  return {
    reserve: async (input) => {
      const ctx = requireTenant();
      const cred = await loadCredential(ctx);
      if (!cred?.keyId) throw new Error('Workspace has no active MaaS sub-key');
      const opId = input.opId || deriveOpId({
        jobId: input.jobId,
        nodeId: input.nodeId,
        batchIdx: input.batchIdx,
        callIdx: input.callIdx,
      });
      const explicitJobId = input.jobId?.trim();
      const jobId = explicitJobId
        || `direct:${createHash('sha256').update(`${ctx.workspaceId}:${opId}`).digest('hex').slice(0, 32)}`;
      const resolution = resolveCloudBillingResolution(input.modelId, input.resolution, input.aspectRatio);
      const quote = quoteOperation({
        modelId: input.modelId,
        modality: input.modality,
        resolution,
        durationSec: input.durationSec,
        quantity: input.quantity,
        maxInputTokens: input.maxInputTokens,
        maxOutputTokens: input.maxOutputTokens,
        charCount: input.charCount,
        upstreamPreflightCny: input.upstreamPreflightCny,
      });
      const digest = input.requestDigest
        || createHash('sha256').update(`${ctx.workspaceId}:${opId}:${input.modelId}`).digest('hex');
      const upstreamIdempotencyKey = `otv:${createHash('sha256').update(`${ctx.workspaceId}:${opId}`).digest('hex').slice(0, 32)}`;
      const reserved = await ledger.reserve({
        workspaceId: ctx.workspaceId,
        opId,
        jobId,
        nodeId: input.nodeId,
        batchIdx: input.batchIdx,
        callIdx: input.callIdx,
        keyId: input.keyId ?? cred.keyId,
        requestDigest: digest,
        upstreamIdempotencyKey,
        quote,
        ensureDirectJob: explicitJobId ? undefined : { userId: ctx.userId, projectId: input.projectId },
      });
      return { opId, upstreamIdempotencyKey, estimateMicro: reserved.estimateMicro, created: reserved.created, state: reserved.state };
    },
    settle: async (input) => {
      const ctx = requireTenant();
      if (input.actualMicro !== undefined && (typeof input.actualMicro !== 'string' || !/^\d+$/.test(input.actualMicro))) {
        throw new QuotaError(400, 'INVALID_AMOUNT', 'Settlement amount must be a non-negative integer string');
      }
      let actualMicro = input.actualMicro !== undefined ? BigInt(input.actualMicro) : 0n;
      if (input.actualMicro === undefined) {
        const row = await pool.query<{ estimate_micro: string; quote_json: { modelId?: string; modality?: string } }>(
          'SELECT estimate_micro::text, quote_json FROM charge_operations WHERE workspace_id = $1 AND op_id = $2 LIMIT 1',
          [ctx.workspaceId, input.opId],
        );
        if (!row.rows[0]) throw new QuotaError(404, 'OPERATION_NOT_FOUND', 'Charge operation not found');
        const usageMicro = row.rows[0].quote_json?.modelId && row.rows[0].quote_json?.modality
          ? computeTextActualMicroFromUsage(row.rows[0].quote_json.modelId, row.rows[0].quote_json.modality as 'text', input.metadata)
          : undefined;
        actualMicro = usageMicro ?? BigInt(row.rows[0].estimate_micro);
      }
      await ledger.settle({ workspaceId: ctx.workspaceId, opId: input.opId, taskId: input.taskId, actualMicro, metadata: input.metadata });
      await pool.query(
        `UPDATE cloud_jobs j SET status = 'completed', finished_at = COALESCE(j.finished_at, now())
         FROM charge_operations c
         WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct'`,
        [ctx.workspaceId, input.opId],
      );
    },
    release: async (input) => {
      const ctx = requireTenant();
      await ledger.release({ workspaceId: ctx.workspaceId, opId: input.opId, reason: input.reason });
      await pool.query(
        `UPDATE cloud_jobs j SET status = 'error', finished_at = COALESCE(j.finished_at, now())
         FROM charge_operations c
         WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct'`,
        [ctx.workspaceId, input.opId],
      );
    },
    markPendingOrUnknown: async (input) => {
      const ctx = requireTenant();
      await ledger.markPendingOrUnknown(ctx.workspaceId, input.opId, input.state, input.taskId);
      await pool.query(
        `UPDATE cloud_jobs j SET status = 'waiting'
         FROM charge_operations c
         WHERE c.workspace_id = $1 AND c.op_id = $2 AND j.workspace_id = c.workspace_id AND j.id = c.job_id AND j.job_kind = 'direct' AND j.status = 'running'`,
        [ctx.workspaceId, input.opId],
      );
    },
    markDispatching: async ({ opId }) => {
      const ctx = requireTenant();
      const ok = await ledger.markDispatching(ctx.workspaceId, opId);
      if (!ok) {
        throw new QuotaError(409, 'OPERATION_STATE_CONFLICT', 'Charge operation is no longer reserved for dispatch');
      }
    },
    lookupOpByTaskId: async (taskId) => {
      const ctx = requireTenant();
      return (await ledger.findOperationByTaskId(ctx.workspaceId, taskId))?.opId;
    },
  };
}
