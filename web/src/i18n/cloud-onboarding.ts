import type { Locale } from './locale';

export interface CloudOnboardingCopy {
  sampleCta: string;
  sampleTitle: string;
  samplePrompt: string;
  sampleHint: string;
}

const CLOUD_ONBOARDING: Record<'zh-CN' | 'en-US', CloudOnboardingCopy> = {
  'zh-CN': {
    sampleCta: '一键体验示例项目',
    sampleTitle: '示例短剧',
    samplePrompt: '竖屏 9:16 赛博雨夜天台追逐：快递员怀抱发光记忆核心跃过霓虹湿滑屋檐，镜头快速推进特写，伴随雨声氛围音效，悬念定格结尾。',
    sampleHint: '创建可编辑的 5 节点示例工作流（暂不消耗积分）。',
  },
  'en-US': {
    sampleCta: 'Try sample project',
    sampleTitle: 'Sample Short Drama',
    samplePrompt: 'Vertical 9:16 moody cyberpunk rooftop chase: a courier leaps across neon rain-slick ledges clutching a glowing memory core, quick push-in close-up, atmospheric rain SFX, cliffhanger freeze frame.',
    sampleHint: 'Creates an editable 5-node starter workflow (no credits spent yet).',
  },
};

export function getCloudOnboardingCopy(locale: Locale): CloudOnboardingCopy {
  return CLOUD_ONBOARDING[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
