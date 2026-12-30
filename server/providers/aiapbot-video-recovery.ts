import { readFile } from 'node:fs/promises';
import type { VideoOrder } from '../../shared/types.ts';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import type { MediaOutput } from '../cloud-contracts.ts';
import {
  AIAPBOT_ORDER_WORKSPACE, aiapbotAccountHash, classifyStatus,
} from './aiapbot.ts';
import {
  aiapbotHeaders, aiapbotPortalError, cancelResponseBody, readJson, readStatus, type AiapbotFetch,
} from './aiapbot-http.ts';
import { videoOutputFromSuccess } from './aiapbot-video-output.ts';
import { VideoRecoveryAccessError } from './errors.ts';

/** Video jobs poll up to 360s; recover needs that budget plus download time. */
export const AIAPBOT_VIDEO_RECOVER_TIMEOUT_MS = 420_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export async function recoverAiapbotVideoOutput(
  order: { taskId: string; workspaceId?: string; accountHash: string; status?: VideoOrder['status'] },
  apiKey: string | undefined,
  update: (status: 'succeeded' | 'failed' | 'pending') => Promise<void>,
  options: { request?: AiapbotFetch; signal?: AbortSignal; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<MediaOutput | undefined> {
  if (order.workspaceId !== AIAPBOT_ORDER_WORKSPACE) throw new Error('Aiapbot cannot recover this video order.');
  const key = apiKey?.trim();
  if (!key) throw new VideoRecoveryAccessError(401);
  if (aiapbotAccountHash(key) !== order.accountHash) throw new VideoRecoveryAccessError(403);
  const request = options.request ?? fetch;
  const signal = options.signal ?? AbortSignal.timeout(AIAPBOT_VIDEO_RECOVER_TIMEOUT_MS);
  let current = order.status;
  const mark = async (next: 'succeeded' | 'failed' | 'pending') => {
    current = next;
    await update(next);
  };
  try {
    const response = await request(`${AIAPBOT_BASE_URL}/video/jobs/${encodeURIComponent(order.taskId)}`, {
      method: 'GET', headers: aiapbotHeaders(key, true), signal,
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      if (response.status === 402) throw aiapbotPortalError(order.taskId);
      if (response.status === 401 || response.status === 403) throw new VideoRecoveryAccessError(response.status);
      if (response.status === 404) throw new Error(`Aiapbot video job ${order.taskId} not found (HTTP 404).`);
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    const body = await readJson(response, key);
    const kind = classifyStatus(readStatus(body));
    if (kind === 'terminal') { await mark('failed'); return undefined; }
    if (kind !== 'success') {
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    const output = await videoOutputFromSuccess(options.request, AIAPBOT_BASE_URL, order.taskId, body, key, signal, undefined, options.env);
    try {
      await mark('succeeded');
      return output;
    } catch (error) {
      if (output.file) await output.dispose();
      throw error;
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    throw error;
  }
}

export async function recoverAiapbotVideo(
  order: { taskId: string; workspaceId?: string; accountHash: string; status?: VideoOrder['status'] },
  apiKey: string | undefined,
  update: (status: 'succeeded' | 'failed' | 'pending') => Promise<void>,
  options: { request?: AiapbotFetch; signal?: AbortSignal; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<Buffer | undefined> {
  const output = await recoverAiapbotVideoOutput(order, apiKey, update, options);
  if (!output) return undefined;
  if (output.buffer) return output.buffer;
  try {
    return await readFile(output.file);
  } finally {
    await output.dispose();
  }
}
