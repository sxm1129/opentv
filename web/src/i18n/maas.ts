import type { Locale } from './locale.ts';

export const enMaasCopy = {
  accountTitle: 'MaaS Platform',
  accountDesc: 'This build uses only the Aiapbot MaaS platform (plus optional local models). Configure your API key in Model Providers to start creating.',
  accountReadyBadge: 'Aiapbot Ready',
  accountMissingBadge: 'API Key Required',
  configureKey: 'Configure Aiapbot Key',
  portalTitle: 'Aiapbot MaaS Portal',
  portalDesc: 'Manage API keys, billing, and model quotas in the MaaS Portal.',
  providersAddDesc: 'Add a local video engine (MiniMax H3 / h3.c / ComfyUI) or a loopback OpenAI-compatible server (127.0.0.1 / localhost). External cloud platforms are disabled.',
  localRelayOption: 'Local OpenAI-Compatible (127.0.0.1 / localhost)',
  loopbackRequired: 'External cloud URLs are disabled in MaaS-only mode. Use 127.0.0.1 or localhost.',
  setupTitle: 'Configure Aiapbot API Key',
  setupSubtitle: 'This build relies exclusively on the Aiapbot MaaS platform. Add your API key in Settings → Model Providers to continue.',
  setupHint: 'Your API key stays on this machine. Top up or create keys in the MaaS Portal.',
  pricingTitle: 'Aiapbot MaaS Billing',
  pricingDesc: 'Usage is billed directly in the Aiapbot MaaS Portal. No third-party cloud accounts are connected.',
  unsupportedCapability: 'This capability is not yet available on the MaaS platform.',
  externalCloudBlocked: 'External cloud platforms are disabled in MaaS-only mode. Use Aiapbot or a local provider.',
  visionHint: 'Configure your Aiapbot API key in Model Providers to use cloud vision models.',
  providersSubtitle: 'Configure your Aiapbot MaaS API key or optional local engines.',
};

export const zhMaasCopy: typeof enMaasCopy = {
  accountTitle: 'MaaS 平台',
  accountDesc: '当前上线版仅依赖 Aiapbot MaaS 平台（保留可选本地模型）。请在「模型供应商」配置 API Key 后开始创作。',
  accountReadyBadge: 'Aiapbot 已就绪',
  accountMissingBadge: '待配置 API Key',
  configureKey: '配置 Aiapbot 密钥',
  portalTitle: 'Aiapbot MaaS 控制台',
  portalDesc: '前往 MaaS 控制台管理 API Key、查看余额与模型额度。',
  providersAddDesc: '仅支持添加本地视频引擎（MiniMax H3 / h3.c / ComfyUI）或本机回环地址（127.0.0.1 / localhost）兼容服务，已禁用其他外部云平台。',
  localRelayOption: '本地 OpenAI 兼容服务（127.0.0.1 / localhost）',
  loopbackRequired: 'MaaS-only 模式已禁用外部云平台地址，仅支持 127.0.0.1 或 localhost。',
  setupTitle: '请配置 Aiapbot API Key',
  setupSubtitle: '当前版本仅接入 Aiapbot MaaS 平台，请在「设置 → 模型供应商」填写密钥后继续运行。',
  setupHint: '密钥仅保存在本机。可前往 MaaS 控制台创建密钥或充值额度。',
  pricingTitle: 'Aiapbot MaaS 计费说明',
  pricingDesc: '用量直接通过 Aiapbot MaaS 控制台计费与充值，不接入其他第三方云账号。',
  unsupportedCapability: '当前 MaaS 平台暂未开放此能力。',
  externalCloudBlocked: '当前 MaaS-only 模式已禁用外部云平台，请改用 Aiapbot 或本地模型。',
  visionHint: '请在「模型供应商」配置 Aiapbot API Key 后使用云端视觉模型。',
  providersSubtitle: '配置 Aiapbot MaaS API Key 或可选本地模型服务。',
};

export function maasCopy(locale: Locale) {
  return locale === 'zh-CN' ? zhMaasCopy : enMaasCopy;
}
