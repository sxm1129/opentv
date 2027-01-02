import type { Locale } from './locale';

export const pricingUnavailable: Record<Locale, string> = {
  'zh-CN': '无法打开套餐页面',
  'en-US': 'Cannot open pricing',
  'ja-JP': '料金ページを開けません',
  'ko-KR': '요금 페이지를 열 수 없습니다.',
};

export const workspaceUnavailable: Record<Locale, string> = {
  'zh-CN': '原工作区不可用，本次请求未发送。已提交的步骤可能计费。请在「设置 → 账号」确认工作区。',
  'en-US': 'The original workspace is unavailable. This request was not sent. Earlier steps may incur charges. Confirm the workspace in Settings → Account.',
  'ja-JP': '元のワークスペースが利用できないため、このリクエストは送信されませんでした。送信済みの処理には料金が発生する場合があります。「設定 → アカウント」でワークスペースを確認してください。',
  'ko-KR': '기존 워크스페이스를 사용할 수 없어 이번 요청은 전송되지 않았습니다. 이미 전송된 단계에는 요금이 부과될 수 있습니다. 설정 → 계정에서 워크스페이스를 확인하세요.',
};
