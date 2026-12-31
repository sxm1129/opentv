import type { NodeType } from '@shared/types';
import type { Locale } from './locale';

const NODE_LABELS: Record<'zh-CN' | 'en-US', Record<NodeType, string>> = {
  'zh-CN': {
    text: '文本节点',
    script: '剧本分镜',
    image: '图片节点',
    video: '视频节点',
    director: 'AI 导演台',
    editor: '视频剪辑器',
    audio: '音频配音',
    stage3d: '3D 虚拟片场',
  },
  'en-US': {
    text: 'Text Node',
    script: 'Script Shots',
    image: 'Image Node',
    video: 'Video Node',
    director: 'AI Director',
    editor: 'Video Editor',
    audio: 'Audio & TTS',
    stage3d: '3D Director Stage',
  },
};

export function getNodeLabels(locale: Locale): Record<NodeType, string> {
  return NODE_LABELS[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
