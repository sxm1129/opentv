import { AsyncLocalStorage } from 'node:async_hooks';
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
const billingOpAls = new AsyncLocalStorage<string>();

export class PreDispatchBillingError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Failed to transition charge operation to dispatching', { cause });
    this.name = 'PreDispatchBillingError';
  }
}

export function currentCloudBillingOpId(): string | undefined {
  return billingOpAls.getStore();
}

export interface RecoverOrderBillingInput {
  opId?: string;
  taskId: string;
  status: 'succeeded' | 'saved' | 'failed';
  metadata?: Record<string, unknown>;
}

function estimateTextTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 3) + Math.ceil(nonAscii * 1.5);
}

/**
 * Conservative input token ceiling estimator for text + multimodal messages.
 * Uses fixed allowances for image/video parts so base64 payloads never inflate text token counts.
 */
export function estimateMaxInputTokens(messages: readonly { content?: unknown }[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 16;
    const content = msg.content;
    if (typeof content === 'string') {
      total += estimateTextTokens(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const typed = part as { type?: unknown; text?: unknown; image_url?: { url?: unknown }; video_url?: { url?: unknown } };
      if (typed.type === 'text' && typeof typed.text === 'string') {
        total += estimateTextTokens(typed.text);
      } else if (typed.type === 'video_url') {
        total += 16_384;
      } else if (typed.type === 'image_url') {
        const url = typeof typed.image_url?.url === 'string' ? typed.image_url.url : '';
        total += /^data:video\//i.test(url) ? 16_384 : 2_048;
      }
    }
  }
  return Math.max(256, total);
}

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
  fn: (ctx: { upstreamIdempotencyKey?: string; markDispatched: () => Promise<void> }) => Promise<T>,
  extractSettle?: (result: T) => { taskId?: string; metadata?: Record<string, unknown> },
): Promise<T> {
  const billing = hooks?.billingHook;
  if (!billing?.reserve) {
    return fn({ upstreamIdempotencyKey: undefined, markDispatched: async () => {} });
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
  let markDispatchPromise: Promise<void> | undefined;
  const markDispatched = async () => {
    if (dispatched) return;
    if (!markDispatchPromise) {
      markDispatchPromise = (async () => {
        try {
          await billing.markDispatching?.({ opId: reservation.opId });
        } catch (error) {
          throw new PreDispatchBillingError(error);
        }
        dispatched = true;
      })();
    }
    return markDispatchPromise;
  };
  try {
    const result = await billingOpAls.run(
      reservation.opId,
      () => fn({ upstreamIdempotencyKey: reservation.upstreamIdempotencyKey, markDispatched }),
    );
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

export async function settleOrReleaseRecoveredOrder(
  hooks: CloudProviderHooks | undefined,
  input: RecoverOrderBillingInput,
): Promise<void> {
  const billing = hooks?.billingHook;
  if (!billing) return;
  const resolvedOpId = input.opId?.trim() || (await billing.lookupOpByTaskId?.(input.taskId))?.trim();
  if (!resolvedOpId) return;
  if (input.status === 'failed') {
    try {
      await billing.release?.({ opId: resolvedOpId, reason: 'recovered_order_failed' });
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      // fail-open: tolerate idempotent already-released state only; rethrow real billing mismatches.
      if (code === 'OPERATION_ALREADY_RELEASED') return;
      throw error;
    }
    return;
  }
  try {
    await billing.settle?.({
      opId: resolvedOpId,
      taskId: input.taskId,
      metadata: { recoveredStatus: input.status, ...input.metadata },
    });
  } catch (error) {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    // fail-open: tolerate idempotent already-settled state only; rethrow real billing mismatches.
    if (code === 'OPERATION_ALREADY_SETTLED') return;
    throw error;
  }
}
