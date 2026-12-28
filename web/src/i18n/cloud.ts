import type { Locale } from './locale.ts';

export const CLOUD_COPY = {
  'en-US': {
    isZh: false,
    workspaceLabel: 'Cloud workspace',
    balanceLabel: 'Balance',
    reservedLabel: 'Held',
    dailyRemainingLabel: 'Daily left',
    refreshLabel: 'Refresh balance',
    retryLabel: 'Retry session',
    settingsLabel: 'Settings',
    themeLabel: 'Theme',
    languageLabel: 'Language',
    shortcutsLabel: 'Shortcuts',
    feedbackLabel: 'Feedback',
    signOut: 'Sign out',
    channelReadyTitle: 'Workspace compute channel ready',
    channelReadyDesc: 'Models and billing are managed automatically by your workspace. No personal API key is needed.',
    pluginsCloudDesc: 'Import a portable .opendesign-tv.zip project bundle directly into your cloud workspace.',
    assetsEmptyCloudDesc: 'Upload local media files directly into your cloud workspace.',
    serviceRecoveredCloud: 'Cloud connection restored',
    serviceRecoveredLocal: 'Local service restored',
  },
  'zh-CN': {
    isZh: true,
    workspaceLabel: '云端空间',
    balanceLabel: '可用余额',
    reservedLabel: '冻结中',
    dailyRemainingLabel: '今日剩余额度',
    refreshLabel: '刷新余额',
    retryLabel: '重试会话',
    settingsLabel: '设置',
    themeLabel: '外观',
    languageLabel: '语言',
    shortcutsLabel: '快捷键',
    feedbackLabel: '反馈',
    signOut: '退出登录',
    channelReadyTitle: '空间专属算力通道已就绪',
    channelReadyDesc: '模型密钥与额度结算由当前云端空间统一托管，无需手动填写 API Key。',
    pluginsCloudDesc: '将便携式 .opendesign-tv.zip 项目包直接导入您的云端空间。',
    assetsEmptyCloudDesc: '直接上传本地媒体素材到当前云端空间。',
    serviceRecoveredCloud: '云端服务连接已恢复',
    serviceRecoveredLocal: '本地服务已恢复',
  },
} as const;

export const CLOUD_ERROR_COPY = {
  'en-US': {
    QUOTA_EXCEEDED: 'Workspace balance is insufficient. Top up or contact an admin (not charged).',
    DAILY_QUOTA_EXCEEDED: 'Daily workspace spend limit reached. Try again tomorrow or ask an admin to raise it.',
    MODEL_NOT_PRICED: 'This model is not priced in this cloud deployment. Choose another model.',
    STORAGE_QUOTA_EXCEEDED: 'Workspace storage quota exceeded. Remove unused assets and retry.',
    queue_capacity_reached: 'Cloud job queue is at capacity. Please wait a few seconds and retry.',
    upload_capacity_reached: 'Too many concurrent uploads right now. Wait a moment and retry.',
    idempotency_conflict: 'Idempotency key conflicts with a different request. Refresh and retry.',
    payload_too_large: 'Request payload exceeds the size limit. Reduce its size and retry.',
    root_dir_forbidden: 'Custom local folder paths are forbidden in cloud mode.',
    route_disabled_in_cloud: 'This endpoint is disabled in cloud mode.',
    catalog_read_only: 'The cloud catalog is managed centrally and is read-only.',
    catalog_refresh_disabled: 'Global catalog refresh is disabled in cloud mode.',
    capability_disabled: 'This capability is not enabled in this cloud deployment.',
    cloud_async_required: 'Cloud jobs must run asynchronously without wait mode.',
    cloud_auth_required: 'Your cloud session has expired. Please sign in again (local unsaved drafts were cleared for security).',
    CSRF_INVALID: 'Security token expired. Refresh the page and retry.',
    RATE_LIMITED: 'Too many requests. Please wait a moment and retry.',
  },
  'zh-CN': {
    QUOTA_EXCEEDED: '当前空间余额不足，请充值或联系管理员后重试（未扣费）',
    DAILY_QUOTA_EXCEEDED: '已达到今日消费限额，请明日再试或联系管理员调整',
    MODEL_NOT_PRICED: '当前模型暂未配置云端计费单价，请切换其他可用模型',
    STORAGE_QUOTA_EXCEEDED: '当前空间存储容量已满，请清理素材后重试',
    queue_capacity_reached: '云端任务队列繁忙，请稍候几秒再提交',
    upload_capacity_reached: '当前并发上传请求过多，请稍候片刻再试',
    idempotency_conflict: '重复提交的请求参数与原任务不一致，请刷新后重试',
    payload_too_large: '请求内容超出大小限制，请压缩或裁剪后重试',
    root_dir_forbidden: '云端模式不支持指定本地目录路径',
    route_disabled_in_cloud: '该功能在云端部署中不可用',
    catalog_read_only: '云端模式下的模型与模板目录由平台统一托管，不支持修改',
    catalog_refresh_disabled: '云端模式不支持手动触发全局目录刷新',
    capability_disabled: '当前云端部署未启用该能力',
    cloud_async_required: '云端任务必须异步执行，请勿使用同步等待模式',
    cloud_auth_required: '登录状态已失效，请重新登录（为保护隐私已清理本地未保存草稿）',
    CSRF_INVALID: '安全校验已过期，请刷新页面后重试',
    RATE_LIMITED: '操作过于频繁，请稍候再试',
  },
} as const;

export function cloudCopy(locale: Locale) {
  return CLOUD_COPY[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}

export function cloudErrorCopy(locale: Locale) {
  return CLOUD_ERROR_COPY[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
