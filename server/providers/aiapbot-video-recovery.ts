import type { VideoOrder } from '../../shared/types.ts';
import { AIAPBOT_BASE_URL } from '../../shared/aiapbot-models.ts';
import {
  AIAPBOT_ORDER_WORKSPACE, aiapbotAccountHash, classifyStatus, videoFromSuccess,
} from './aiapbot.ts';
import {
  aiapbotHeaders, cancelResponseBody, readJson, readStatus, type AiapbotFetch,
} from './aiapbot-http.ts';
import { VideoRecoveryAccessError } from './errors.ts';

/** Video jobs poll up to 360s; recover needs that budget plus download time. */
export const AIAPBOT_VIDEO_RECOVER_TIMEOUT_MS = 420_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export async function recoverAiapbotVideo(
  order: { taskId: string; workspaceId?: string; accountHash: string; status?: VideoOrder['status'] },
  apiKey: string | undefined,
  update: (status: 'succeeded' | 'failed' | 'pending') => Promise<void>,
  options: { request?: AiapbotFetch; signal?: AbortSignal } = {},
): Promise<Buffer | undefined> {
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
    const buffer = await videoFromSuccess(options.request, AIAPBOT_BASE_URL, order.taskId, body, key, signal);
    await mark('succeeded');
    return buffer;
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      if (current !== 'succeeded') await mark('pending');
      return undefined;
    }
    throw error;
  }
}
