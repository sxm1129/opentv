import { createHash } from 'node:crypto';
import type { ImageOrder } from '../../shared/image-order.ts';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import {
  aiapbotHeaders, aiapbotPortalError, cancelResponseBody, imageBuffers, readJson, readStatus, type AiapbotFetch,
} from './aiapbot-http.ts';
import { VideoRecoveryAccessError } from './errors.ts';

const IN_PROGRESS = new Set(['queued', 'running', 'processing', 'pending']);
const SUCCESS = new Set(['succeeded']);
const TERMINAL = new Set(['failed', 'cancelled', 'canceled']);
/** Image jobs poll for 180s; recover needs that budget plus download time. */
export const AIAPBOT_IMAGE_RECOVER_TIMEOUT_MS = 240_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}
const imageTaskKeys = new WeakMap<Map<string, Promise<string>>, Map<string, Set<string>>>();

export function recordImageTaskKey(accepted: Map<string, Promise<string>>, taskId: string, key: string) {
  let byId = imageTaskKeys.get(accepted);
  if (!byId) { byId = new Map(); imageTaskKeys.set(accepted, byId); }
  let keys = byId.get(taskId);
  if (!keys) { keys = new Set(); byId.set(taskId, keys); }
  keys.add(key);
}

export function clearImageTaskKeys(accepted: Map<string, Promise<string>>, taskId: string) {
  const byId = imageTaskKeys.get(accepted);
  const keys = byId?.get(taskId);
  if (!keys) return;
  for (const key of keys) accepted.delete(key);
  byId?.delete(taskId);
}

function accountHash(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex');
}

export async function pollWithTransientRetry(opts: {
  request: () => Promise<Response>;
  signal: AbortSignal;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  intervalMs: number;
  limit: number;
  state: { serverErrors: number };
  onPending: () => Promise<Error>;
  expired?: () => boolean;
}): Promise<Response> {
  for (;;) {
    if (opts.signal.aborted || opts.expired?.()) throw await opts.onPending();
    let response: Response;
    try {
      response = await opts.request();
    } catch (error) {
      if (opts.signal.aborted) throw await opts.onPending();
      opts.state.serverErrors += 1;
      if (opts.state.serverErrors >= opts.limit) throw await opts.onPending();
      console.warn('[aiapbot] transient poll error, retrying:', error instanceof Error ? error.name : 'unknown');
      await opts.wait(opts.intervalMs, opts.signal);
      continue;
    }
    if (response.status >= 500) {
      opts.state.serverErrors += 1;
      await cancelResponseBody(response);
      if (opts.state.serverErrors >= opts.limit) throw await opts.onPending();
      await opts.wait(opts.intervalMs, opts.signal);
      continue;
    }
    return response;
  }
}

export async function recoverAiapbotImage(
  order: Pick<ImageOrder, 'taskId' | 'providerId' | 'accountHash' | 'status'>,
  apiKey: string | undefined,
  update: (status: 'succeeded' | 'failed' | 'pending') => Promise<void>,
  options: { request?: AiapbotFetch; signal?: AbortSignal } = {},
): Promise<Array<{ buffer: Buffer; mimeType: string }> | undefined> {
  if (order.providerId !== 'aiapbot') throw new Error('Aiapbot cannot recover this image order.');
  const key = apiKey?.trim();
  if (!key) throw new VideoRecoveryAccessError(401);
  if (accountHash(key) !== order.accountHash) throw new VideoRecoveryAccessError(403);
  const request = options.request ?? fetch;
  const signal = options.signal ?? AbortSignal.timeout(AIAPBOT_IMAGE_RECOVER_TIMEOUT_MS);
  let current = order.status;
  const mark = async (next: 'succeeded' | 'failed' | 'pending') => {
    current = next;
    await update(next);
  };
  try {
    const response = await request(`${AIAPBOT_BASE_URL}/images/jobs/${encodeURIComponent(order.taskId)}`, {
      method: 'GET', headers: aiapbotHeaders(key, true), signal,
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      if (response.status === 402) throw aiapbotPortalError(order.taskId);
      if (response.status === 401 || response.status === 403) throw new VideoRecoveryAccessError(response.status);
      if (response.status === 404) throw new Error(`Aiapbot image job ${order.taskId} not found (HTTP 404).`);
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    const body = await readJson(response, key);
    const status = readStatus(body).trim().toLowerCase();
    if (TERMINAL.has(status)) {
      await mark('failed');
      return undefined;
    }
    if (IN_PROGRESS.has(status)) {
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    if (SUCCESS.has(status)) {
      await mark('succeeded');
      const outputs = await imageBuffers(options.request, body, key, signal, undefined, order.taskId);
      if (!outputs.length) throw new Error('Aiapbot image job succeeded without image data.');
      return outputs;
    }
    if (!status) {
      const outputs = await imageBuffers(options.request, body, key, signal, undefined, order.taskId);
      if (outputs.length) {
        await mark('succeeded');
        return outputs;
      }
    }
    if (current !== 'succeeded') await mark('pending');
    return undefined;
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    throw error;
  }
}
