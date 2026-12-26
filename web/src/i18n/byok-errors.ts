import type { Locale } from './locale.ts';

// Kept decoupled from en.ts/zh.ts so errorDisplay.ts stays off the eager canvas-discard i18n chunk.
export const enByokErrors = {
  byokAuthFailed: 'API key is invalid or unauthorized. Check Settings → Model Providers.',
  byokInsufficientBalance: 'Provider balance is insufficient. Top up in the provider portal or switch models.',
  byokForbidden: 'Provider denied access for this key or model. Check Settings → Model Providers.',
  providerBillingOpen: 'Task may still be billing. Check the original task status before resubmitting.',
  timeoutCheckTask: 'Generation timed out. Check task status before resubmitting if a job may have been accepted.',
  aiapbotDownloadBlocked: 'Aiapbot result download was blocked. Check the system proxy and retry.',
  aiapbotAspectUnsupported: (model: string, aspect: string) =>
    `${model} does not support aspect ratio ${aspect}. Use auto or a supported ratio.`,
  aiapbotModelUnavailable: (model: string) =>
    `${model} is not available. Choose an available Aiapbot model.`,
  aiapbotVideoUpscalePublicUrl:
    'Aiapbot video upscale currently requires a public http(s):// video URL rather than a local file. Host the video at a public URL first, or switch models.',
  maasExternalBlocked: 'This external cloud provider is unavailable here. Use Aiapbot or a local provider.',
  maasUnsupportedCapability: (cap: string) =>
    `Capability "${cap}" is not yet available on Aiapbot.`,
  maasAccountDisabled: 'External account sign-in is unavailable here. Configure your Aiapbot API key in Settings.',
};

export const zhByokErrors: typeof enByokErrors = {
  byokAuthFailed: 'API Key 无效或未授权，请在「设置 → 模型供应商」核对。',
  byokInsufficientBalance: '供应商账户余额不足，请前往对应平台充值或切换模型。',
  byokForbidden: '供应商拒绝访问当前密钥或模型，请在「设置 → 模型供应商」核对权限。',
  providerBillingOpen: '任务可能仍在计费或处理中，请先查询原任务状态，避免重复下单。',
  timeoutCheckTask: '生成超时；若任务已被受理，请先确认原任务状态后再重试。',
  aiapbotDownloadBlocked: 'Aiapbot 结果下载被拦截，请检查系统代理后重试。',
  aiapbotAspectUnsupported: (model: string, aspect: string) =>
    `${model} 不支持画幅 ${aspect}。请改用 auto 或该模型支持的画幅。`,
  aiapbotModelUnavailable: (model: string) =>
    `${model} 当前不可用。请改选可用的 Aiapbot 模型。`,
  aiapbotVideoUpscalePublicUrl:
    'Aiapbot 视频超分当前需要公网可访问的 http(s):// 视频链接，暂不支持直接上传本地文件。请先托管视频链接后再试，或切换其他模型。',
  maasExternalBlocked: '当前版本暂不支持该外部云平台，请改用 Aiapbot 或本地模型。',
  maasUnsupportedCapability: (cap: string) =>
    `当前平台暂未开放能力「${cap}」，请改用其他模式。`,
  maasAccountDisabled: '当前版本暂不支持第三方账号登录，请在设置中配置 Aiapbot API Key。',
};

export function byokErrorCopy(locale: Locale) {
  return locale === 'zh-CN' ? zhByokErrors : enByokErrors;
}
