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
  aiapbotVideoUpscaleTooLarge:
    'Video exceeds the 200MB limit for Aiapbot video upscale. Trim or compress the video and retry.',
  aiapbotVideoUpscaleFormatUnsupported:
    'Aiapbot video upscale only supports standard MP4 (.mp4) or MOV (.mov) videos. Convert the file format and retry.',
  aiapbotVideoUpscaleDurationExceeded: (maxSec: string) =>
    `Video exceeds the ${maxSec}s maximum duration for this upscale model. Trim the clip and retry.`,
  aiapbotVideoUpscaleDimensionInvalid:
    'Input video dimensions are outside the supported range for Aiapbot video upscale (short edge 360–1440px, long edge 360–2560px).',
  aiapbotVideoUpscaleSourceNotReady:
    'The upstream video task is not ready or inaccessible for direct chaining. Re-run with a local video asset.',
  aiapbotMediaFormatUnsupported:
    'This media format is not supported by Aiapbot. Convert the file and retry.',
  aiapbotPayloadTooLarge:
    'The uploaded payload exceeds Aiapbot’s size limit. Compress or trim the file and retry.',
  aiapbotMediaDimensionInvalid:
    'The media size or dimensions are outside Aiapbot’s supported range.',
  aiapbotTaskNotFound:
    'The referenced Aiapbot task was not found or belongs to another account.',
  aiapbotTaskStateConflict:
    'The Aiapbot task is not in a ready state yet. Check task status and retry shortly.',
  aiapbotVideoQuoteChanged:
    'The upscale quote expired or parameters changed. Re-run to refresh the quote.',
  aiapbotIdempotencyConflict:
    'Duplicate submission key conflict. Retry to submit with a fresh request ID.',
  aiapbotParamInvalid: (detail: string) =>
    detail ? `Invalid model parameters: ${detail}` : 'Invalid model parameters. Adjust your settings before retrying.',
  maasExternalBlocked: 'This external cloud provider is unavailable here. Use Aiapbot or a local provider.',
  maasUnsupportedCapability: (cap: string) =>
    `Capability "${cap}" is not yet available on Aiapbot.`,
  maasAccountDisabled: 'External account sign-in is unavailable here. Configure your Aiapbot API key in Settings.',
  aiapbotCatalogAuthFailed: 'Aiapbot API key is invalid or unauthorized. Check Settings → Model Providers.',
  aiapbotCatalogCloudAuthFailed: 'Workspace compute channel authentication failed. Contact your administrator or refresh and retry.',
  aiapbotCatalogRequestFailed: 'Aiapbot catalog request failed. Check your network or API key and retry.',
  aiapbotCatalogCloudUnreachable: 'Cloud compute catalog request failed. Refresh and retry shortly.',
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
  aiapbotVideoUpscaleTooLarge:
    '视频文件超过 Aiapbot 视频超分 200MB 上限，请裁剪片段或压缩码率后重试。',
  aiapbotVideoUpscaleFormatUnsupported:
    'Aiapbot 视频超分目前仅支持标准 MP4（.mp4）或 MOV（.mov）视频，请转换格式后重试。',
  aiapbotVideoUpscaleDurationExceeded: (maxSec: string) =>
    `视频时长超过当前超分模型 ${maxSec} 秒上限，请裁剪片段后重试。`,
  aiapbotVideoUpscaleDimensionInvalid:
    '输入视频分辨率超出 Aiapbot 视频超分支持范围（短边 360–1440px，长边 360–2560px）。',
  aiapbotVideoUpscaleSourceNotReady:
    '上游视频任务暂未就绪或无权直接串联，请基于本地视频素材重试。',
  aiapbotMediaFormatUnsupported:
    'Aiapbot 暂不支持该媒体格式，请转换格式后重试。',
  aiapbotPayloadTooLarge:
    '上传文件超过 Aiapbot 请求体积上限，请压缩或裁剪后重试。',
  aiapbotMediaDimensionInvalid:
    '媒体体积或分辨率超出 Aiapbot 支持范围。',
  aiapbotTaskNotFound:
    '未找到对应的 Aiapbot 任务，或该任务不属于当前账号。',
  aiapbotTaskStateConflict:
    'Aiapbot 任务当前状态尚不可用，请确认状态后再试。',
  aiapbotVideoQuoteChanged:
    '超分报价已过期或参数发生变化，请重新发起以刷新报价。',
  aiapbotIdempotencyConflict:
    '幂等请求键冲突，请重新发起生成。',
  aiapbotParamInvalid: (detail: string) =>
    detail ? `模型参数无效：${detail}` : '模型参数无效，请调整设置后再试。',
  maasExternalBlocked: '当前版本暂不支持该外部云平台，请改用 Aiapbot 或本地模型。',
  maasUnsupportedCapability: (cap: string) =>
    `当前平台暂未开放能力「${cap}」，请改用其他模式。`,
  maasAccountDisabled: '当前版本暂不支持第三方账号登录，请在设置中配置 Aiapbot API Key。',
  aiapbotCatalogAuthFailed: 'Aiapbot API Key 无效或无权限，请在「设置 → 模型供应商」核对。',
  aiapbotCatalogCloudAuthFailed: '当前空间算力通道密钥异常，请联系管理员或刷新后重试。',
  aiapbotCatalogRequestFailed: '无法拉取 Aiapbot 模型目录，请检查网络或 API Key 后重试。',
  aiapbotCatalogCloudUnreachable: '云端算力目录暂时不可达，请稍后刷新重试。',
};

export function formatAiapbotCatalogDisabledReason(reason: string, isZh: boolean, isCloud: boolean): string | undefined {
  if (!/^Aiapbot (?:rejected API key|denied catalog access|catalog (?:request failed|service unavailable|response could not be read))/i.test(reason.trim())) {
    return undefined;
  }
  const copy = isZh ? zhByokErrors : enByokErrors;
  if (/rejected API key|denied catalog access/i.test(reason)) {
    return isCloud ? copy.aiapbotCatalogCloudAuthFailed : copy.aiapbotCatalogAuthFailed;
  }
  return isCloud ? copy.aiapbotCatalogCloudUnreachable : copy.aiapbotCatalogRequestFailed;
}

export function byokErrorCopy(locale: Locale) {
  return locale === 'zh-CN' ? zhByokErrors : enByokErrors;
}
