import { randomUUID } from 'node:crypto';
import type { CloudBillingReserveInput, CloudProviderHooks } from '../cloud-contracts.ts';
import { AiapbotPortalError } from './aiapbot-http.ts';
import { SafeDownloadError } from './safe-download.ts';
import {
  AiapbotImageAspectError,
  MissingProviderCredentialsError,
  ProviderRequestError,
  VideoPendingError,
  VideoRecoveryAccessError,
} from './errors.ts';

const DEFINITIVE_REJECT_STATUSES = new Set([400, 401, 402, 403, 404, 413, 415, 422]);

export function classifyCloudBillingError(error: unknown, dispatched: boolean): { action: 'pending' | 'unknown' | 'release'; taskId?: string; reason: string } {
  if (error instanceof VideoPendingError) {
    return { action: 'pending', taskId: error.taskId, reason: 'video_pending' };
  }
  const taskId = error && typeof error === 'object' && 'taskId' in error && typeof (error as { taskId?: unknown }).taskId === 'string'
    ? (error as { taskId: string }).taskId
    : undefined;
  if (error instanceof ProviderRequestError && error.code === 'provider_billing_open') {
    return { action: 'pending', taskId: error.taskId ?? taskId, reason: 'billing_still_open' };
  }
  if (!dispatched) {
    return { action: 'release', reason: 'preflight_failed' };
  }
  if (
    error instanceof MissingProviderCredentialsError ||
    error instanceof AiapbotImageAspectError ||
    error instanceof AiapbotPortalError ||
    error instanceof VideoRecoveryAccessError
  ) {
    return { action: 'release', reason: 'upstream_rejected' };
  }
  if (taskId) {
    return { action: 'pending', taskId, reason: 'post_accept_error' };
  }
  if (error instanceof SafeDownloadError) {
    return { action: 'unknown', reason: 'download_failed' };
  }
  if (error instanceof ProviderRequestError && error.status !== undefined && DEFINITIVE_REJECT_STATUSES.has(error.status)) {
    return { action: 'release', reason: `http_${error.status}` };
  }
  const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: unknown }).status : undefined;
  if (typeof status === 'number' && DEFINITIVE_REJECT_STATUSES.has(status)) {
    return { action: 'release', reason: `http_${status}` };
  }
  return { action: 'unknown', taskId, reason: 'ambiguous_dispatch' };
}

export async function withCloudBilling<T>(
  hooks: CloudProviderHooks | undefined,
  input: Omit<CloudBillingReserveInput, 'opId' | 'callIdx'> & { opId?: string; callIdx?: number },
  fn: (ctx: { upstreamIdempotencyKey?: string; markDispatched: () => void }) => Promise<T>,
  extractSettle?: (result: T) => { taskId?: string; metadata?: Record<string, unknown> },
): Promise<T> {
  const billing = hooks?.billingHook;
  if (!billing?.reserve) {
    return fn({ upstreamIdempotencyKey: undefined, markDispatched: () => {} });
  }
  const opId = input.opId?.trim() || `direct:${randomUUID()}`;
  const reservation = await billing.reserve({ ...input, opId, callIdx: input.callIdx ?? 0 });
  if (reservation.created === false) {
    throw Object.assign(
      new Error(`Billing operation ${reservation.opId} already exists in state ${reservation.state ?? 'unknown'}. Use a fresh Idempotency-Key or recover the existing order.`),
      { status: 409, code: 'idempotency_conflict' },
    );
  }
  let dispatched = false;
  const markDispatched = () => { dispatched = true; };
  try {
    const result = await fn({ upstreamIdempotencyKey: reservation.upstreamIdempotencyKey, markDispatched });
    const settled = extractSettle?.(result) ?? {};
    await billing.settle?.({ opId: reservation.opId, taskId: settled.taskId, metadata: settled.metadata });
    return result;
  } catch (error) {
    const decision = classifyCloudBillingError(error, dispatched);
    if (decision.action === 'release') {
      // fail-open: preserve original provider error if release encounters a transient DB failure.
      await billing.release?.({ opId: reservation.opId, reason: decision.reason }).catch(() => undefined);
    } else {
      // fail-open: preserve original provider error if pending/unknown state update fails transiently.
      await billing.markPendingOrUnknown?.({ opId: reservation.opId, state: decision.action, taskId: decision.taskId }).catch(() => undefined);
    }
    throw error;
  }
}
