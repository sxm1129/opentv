import type { Locale } from './locale.ts';

export interface CollabStudioCopy {
  presence: {
    ariaLabel: string;
    connected: string;
    syncing: string;
    offline: string;
    readOnlyViewer: string;
    overflowLabel: (count: number) => string;
    collaboratorCount: (count: number) => string;
    peerActiveLabel: (name: string) => string;
    peerSelectedCount: (name: string, count: number) => string;
    pendingOps: (count: number) => string;
    defaultPeerName: string;
    cursorLabel: (name: string) => string;
    retryLabel: string;
  };
  reviewCompanion: {
    tabsAriaLabel: string;
    playbackTab: string;
    annotationsTab: string;
    detailsTab: string;
    storyboardHeading: string;
    storyboardHint: string;
    timelineSummary: string;
    remixHeading: string;
    remixDescription: string;
    remixCta: string;
    openStudioCta: string;
    statusSummaryLabel: string;
    commentsCountLabel: (count: number) => string;
    downloadReadyLabel: string;
    downloadDisabledLabel: string;
    expiresLabel: string;
    noExpiryLabel: string;
  };
}

const COLLAB_STUDIO_COPY: Record<'zh-CN' | 'en-US', CollabStudioCopy> = {
  'zh-CN': {
    presence: {
      ariaLabel: '画布实时协作状态',
      connected: '已同步',
      syncing: '同步中',
      offline: '离线',
      readOnlyViewer: '只读访客',
      overflowLabel: (count) => `还有 ${count} 位协作者`,
      collaboratorCount: (count) => `${count} 人在线`,
      peerActiveLabel: (name) => `${name} 正在查看`,
      peerSelectedCount: (name, count) => `${name} 正在查看（已选中 ${count} 个节点）`,
      pendingOps: (count) => `待同步 ${count}`,
      defaultPeerName: '协作者',
      cursorLabel: (name) => `${name} 的光标`,
      retryLabel: '重试连接',
    },
    reviewCompanion: {
      tabsAriaLabel: '审片伴侣视图切换',
      playbackTab: '播放与分镜',
      annotationsTab: '时间码批注',
      detailsTab: '详情与二创',
      storyboardHeading: '分镜进度与锚点',
      storyboardHint: '点击下方时间码批注即可跳转至对应分镜画面。',
      timelineSummary: '当前播放位置',
      remixHeading: '基于此工作流快速二创',
      remixDescription: '前往 AI 应用模板中心，一键复用同类短剧与分镜模板，或返回创作工作台。',
      remixCta: '浏览 AI 应用模板',
      openStudioCta: '打开创作工作台',
      statusSummaryLabel: '当前审片状态',
      commentsCountLabel: (count) => `共 ${count} 条批注`,
      downloadReadyLabel: '允许下载成片',
      downloadDisabledLabel: '暂未开放下载',
      expiresLabel: '链接有效期',
      noExpiryLabel: '长期有效',
    },
  },
  'en-US': {
    presence: {
      ariaLabel: 'Canvas live collaboration status',
      connected: 'Synced',
      syncing: 'Syncing',
      offline: 'Offline',
      readOnlyViewer: 'Read-only viewer',
      overflowLabel: (count) => `${count} more collaborators`,
      collaboratorCount: (count) => `${count} online`,
      peerActiveLabel: (name) => `${name} is viewing`,
      peerSelectedCount: (name, count) => `${name} selected ${count} ${count === 1 ? 'node' : 'nodes'}`,
      pendingOps: (count) => `${count} pending`,
      defaultPeerName: 'Collaborator',
      cursorLabel: (name) => `${name}'s cursor`,
      retryLabel: 'Reconnect',
    },
    reviewCompanion: {
      tabsAriaLabel: 'Review companion view switcher',
      playbackTab: 'Playback',
      annotationsTab: 'Annotations',
      detailsTab: 'Remix & Info',
      storyboardHeading: 'Storyboard Markers',
      storyboardHint: 'Select any timecode marker below to scrub directly to that shot.',
      timelineSummary: 'Current playhead',
      remixHeading: 'Remix This Workflow',
      remixDescription: 'Explore AI app templates to spin up a similar storyboard workflow, or open the studio.',
      remixCta: 'Browse AI App Templates',
      openStudioCta: 'Open Studio',
      statusSummaryLabel: 'Review status',
      commentsCountLabel: (count) => `${count} comments`,
      downloadReadyLabel: 'Download enabled',
      downloadDisabledLabel: 'Download disabled',
      expiresLabel: 'Expires',
      noExpiryLabel: 'No expiry',
    },
  },
};

export function getCollabStudioCopy(locale: Locale): CollabStudioCopy {
  return COLLAB_STUDIO_COPY[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
