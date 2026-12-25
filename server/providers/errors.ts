export class MissingProviderCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingProviderCredentialsError';
  }
}

export type ByokErrorCode =
  | 'byok_auth_failed'
  | 'byok_insufficient_balance'
  | 'byok_forbidden'
  | 'provider_billing_open';

export function byokErrorCodeForStatus(status: number): ByokErrorCode | undefined {
  if (status === 401) return 'byok_auth_failed';
  if (status === 402) return 'byok_insufficient_balance';
  if (status === 403) return 'byok_forbidden';
  return undefined;
}

export function redactProviderDetail(raw: string, apiKey?: string, prompt?: string): string {
  let safe = raw;
  const key = apiKey?.trim();
  if (key) safe = safe.split(key).join('***');
  const secretPrompt = prompt?.trim();
  if (secretPrompt && secretPrompt.length >= 4) safe = safe.split(secretPrompt).join('***');
  return safe
    .replace(/(?<![A-Za-z0-9_])Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/(?<![A-Za-z0-9_])(api[\s_-]?key(?:["']?\s*[:=]\s*|\s+provided:\s*))["']?[^\s"',}]+/gi, '$1***')
    .replace(/(?<![A-Za-z0-9_])(Authorization:\s*)?Key\s+(?:[A-Za-z0-9_.:-]*[:_/-][A-Za-z0-9_.:-]+|[A-Za-z0-9_.:-]{16,})/gi, '$1Key ***')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S+/gi, '$1?***')
    .replace(/\/(?:Users|home|private|tmp|var)\/\S+/g, '***')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '***')
    .slice(0, 400);
}

export class ProviderRequestError extends Error {
  readonly status: number;
  readonly code?: ByokErrorCode;
  readonly providerId: string;
  readonly providerKind: string;
  readonly safeDetail: string;
  readonly taskId?: string;

  constructor(init: {
    status: number;
    message: string;
    providerId: string;
    providerKind: string;
    code?: ByokErrorCode;
    safeDetail?: string;
    taskId?: string;
  }) {
    super(init.message);
    this.name = 'ProviderRequestError';
    this.status = init.status;
    this.code = init.code ?? byokErrorCodeForStatus(init.status);
    this.providerId = init.providerId;
    this.providerKind = init.providerKind;
    this.safeDetail = init.safeDetail ?? '';
    this.taskId = init.taskId;
  }
}

export function providerHttpError(init: {
  status: number;
  message: string;
  providerId: string;
  providerKind: string;
  code?: ByokErrorCode;
  safeDetail?: string;
  taskId?: string;
}): Error {
  const code = init.code ?? byokErrorCodeForStatus(init.status);
  if (!code) return new Error(init.message);
  return new ProviderRequestError({ ...init, code });
}

export function byokRejectionState(error: unknown, hasVideoOrder: boolean): { rejected: boolean; code?: ByokErrorCode } {
  if (!(error instanceof ProviderRequestError)) return { rejected: false };
  const preAcceptStatus = error.status === 400 || error.status === 429
    || error.code === 'byok_auth_failed' || error.code === 'byok_insufficient_balance' || error.code === 'byok_forbidden';
  const rejected = !error.taskId && !hasVideoOrder && error.code !== 'provider_billing_open' && preAcceptStatus;
  return { rejected, code: error.code };
}

export class AiapbotImageAspectError extends Error {
  readonly code = 'aiapbot_aspect_unsupported';
  readonly modelId: string;
  readonly aspectRatio: string;

  constructor(modelId: string, aspectRatio: string) {
    super(`Aiapbot image model ${modelId} does not support aspect ratio ${aspectRatio}. Use auto or a supported ratio.`);
    this.name = 'AiapbotImageAspectError';
    this.modelId = modelId;
    this.aspectRatio = aspectRatio;
  }
}

export class VideoRecoveryAccessError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403) {
    super(status === 401
      ? 'Sign in to recover the video / 请登录后取回视频'
      : 'Switch to the original account and workspace / 请切回原账号和工作区');
    this.name = 'VideoRecoveryAccessError';
    this.status = status;
  }
}

export class VideoPendingError extends Error {
  readonly taskId: string;
  /** `needs_reconciliation`: the platform has not confirmed the submission result yet. */
  readonly timedOut: boolean | 'needs_reconciliation';
  /** The node now requests other settings. Nothing was submitted for them. */
  readonly inputsChanged: boolean;
  readonly orderId?: string;
  readonly nodeId?: string;

  constructor(taskId: string, timedOut: boolean | 'needs_reconciliation', changed?: { orderId: string; nodeId: string }) {
    super(changed
      ? `Current model not submitted. Checking original task ${taskId}, which is still unconfirmed. ` +
        'Check it again, or confirm one new order on the video node. Another charge may apply.'
      : timedOut === 'needs_reconciliation'
      ? `Submission result for cloud video task ${taskId} is pending confirmation. Do not submit another order. Check the original task in Jobs later.`
      : (timedOut ? 'Local wait timed out. ' : '') +
      `Cloud video task ${taskId} may still be processing and may incur charges. Check the original task in Jobs. Do not submit another order. ` +
      (timedOut ? '本地等待超时。' : '') +
      `云端视频任务（${taskId}）可能仍在处理中，仍可能扣费。请在任务队列继续查询原任务，请勿重复下单。`,
    );
    this.name = 'VideoPendingError';
    this.taskId = taskId;
    this.timedOut = timedOut;
    this.inputsChanged = Boolean(changed);
    this.orderId = changed?.orderId;
    this.nodeId = changed?.nodeId;
  }
}

// A pending video order pauses the workflow queue. The exception is an unconfirmed
// submission outside adaptation: the order is kept for recovery, its downstream
// nodes are skipped, and the released slot goes to the other shots.
export function pendingVideoStopsQueue(error: unknown, isAdaptation: boolean | undefined): boolean {
  return error instanceof VideoPendingError && (Boolean(isAdaptation) || error.timedOut !== 'needs_reconciliation');
}
