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
  maasExternalBlocked: 'External cloud platforms are disabled in MaaS-only mode. Use Aiapbot or a local provider.',
  maasUnsupportedCapability: (cap: string) =>
    `Capability "${cap}" is not yet available on the MaaS platform.`,
  maasAccountDisabled: 'External account sign-in is disabled in MaaS-only mode. Configure your Aiapbot API key in Settings.',
};

export const zhByokErrors: typeof enByokErrors = {
  byokAuthFailed: 'API Key 无效或未授权，请在「设置 → 模型服务」核对。',
  byokInsufficientBalance: '供应商账户余额不足，请前往对应平台充值或切换模型。',
  byokForbidden: '供应商拒绝访问当前密钥或模型，请在「设置 → 模型服务」核对权限。',
  providerBillingOpen: '任务可能仍在计费或处理中，请先查询原任务状态，避免重复下单。',
  timeoutCheckTask: '生成超时；若任务已被受理，请先确认原任务状态后再重试。',
  aiapbotDownloadBlocked: 'Aiapbot 结果下载被拦截，请检查系统代理后重试。',
  aiapbotAspectUnsupported: (model: string, aspect: string) =>
    `${model} 不支持画幅 ${aspect}。请改用 auto 或该模型支持的画幅。`,
  aiapbotModelUnavailable: (model: string) =>
    `${model} 当前不可用。请改选可用的 Aiapbot 模型。`,
  maasExternalBlocked: '当前上线版为 MaaS-only 模式，已禁用外部云平台。请使用 Aiapbot 或本地模型。',
  maasUnsupportedCapability: (cap: string) =>
    `当前 MaaS 平台暂未开放能力「${cap}」，请改用其他模式。`,
  maasAccountDisabled: '当前 MaaS-only 模式已关闭第三方账号登录，请在设置中配置 Aiapbot API Key。',
};

export function byokErrorCopy(locale: Locale) {
  return locale === 'zh-CN' ? zhByokErrors : enByokErrors;
}
