import type { Locale } from './locale';

export type ReviewStatusKey = 'draft' | 'in_review' | 'approved' | 'changes_requested';

export interface ReviewStudioCopy {
  seriesDam: {
    title: string;
    subtitle: string;
    refresh: string;
    saveAll: string;
    saving: string;
    saveOne: string;
    importOne: string;
    importAll: string;
    importing: string;
    delete: string;
    confirmDelete: string;
    cancel: string;
    empty: string;
    noLocalEntities: string;
    loadFailed: string;
    actionFailed: string;
    savedCount: (count: number) => string;
    importedCount: (count: number) => string;
    deletedLabel: string;
    viewerHint: string;
    libraryCount: (count: number) => string;
    existsInDam: string;
    existsInProject: string;
  };
  reviewShare: {
    title: string;
    subtitle: string;
    close: string;
    createSectionTitle: string;
    titleLabel: string;
    titlePlaceholder: string;
    assetRelLabel: string;
    assetRelPlaceholder: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    expiryDaysLabel: string;
    allowDownloadLabel: string;
    createBtn: string;
    creating: string;
    requiredError: string;
    oneTimeTitle: string;
    oneTimeWarning: string;
    tokenLabel: string;
    shareUrlLabel: string;
    copyToken: string;
    copyLink: string;
    copied: string;
    openLink: string;
    activeLinksTitle: string;
    emptyLinks: string;
    refresh: string;
    revoke: string;
    confirmRevoke: string;
    revoking: string;
    cancel: string;
    revokedLabel: string;
    expiresPrefix: string;
    noExpiry: string;
    passwordProtected: string;
    downloadAllowed: string;
    downloadDisabled: string;
    loadFailed: string;
    createFailed: string;
    revokeFailed: string;
    viewerHint: string;
    statusLabels: Record<ReviewStatusKey, string>;
  };
  reviewPlayer: {
    brandLabel: string;
    loading: string;
    notFoundTitle: string;
    notFoundDesc: string;
    loadFailed: string;
    retry: string;
    passwordTitle: string;
    passwordDesc: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    unlockBtn: string;
    unlocking: string;
    wrongPassword: string;
    commentsTitle: string;
    emptyComments: string;
    seekLabel: (timecode: string) => string;
    authorLabel: string;
    authorPlaceholder: string;
    authorDefault: string;
    commentLabel: string;
    commentPlaceholder: string;
    addCommentAt: (timecode: string) => string;
    addingComment: string;
    commentAdded: string;
    commentFailed: string;
    commentRequired: string;
    playheadLabel: string;
    statusTitle: string;
    statusLabels: Record<ReviewStatusKey, string>;
    approveBtn: string;
    requestChangesBtn: string;
    reopenBtn: string;
    statusUpdated: string;
    statusFailed: string;
    downloadBtn: string;
    downloadLockedHint: string;
    noVideoSource: string;
    expiresPrefix: string;
  };
  timelineTab: {
    label: string;
    title: string;
    newEditorLabel: string;
    createdToast: string;
    noCanvasToast: string;
    viewerCannotCreate: string;
  };
}

const REVIEW_STUDIO_COPY: Record<'zh-CN' | 'en-US', ReviewStudioCopy> = {
  'zh-CN': {
    seriesDam: {
      title: '剧集资产库（跨集复用）',
      subtitle: '在当前云端工作区的多集项目间同步角色、场景与道具锚点。',
      refresh: '刷新',
      saveAll: '保存全部至资产库',
      saving: '同步中...',
      saveOne: '存至资产库',
      importOne: '导入当前项目',
      importAll: '导入全部',
      importing: '导入中...',
      delete: '删除',
      confirmDelete: '确认删除',
      cancel: '取消',
      empty: '剧集资产库暂无跨集资产。',
      noLocalEntities: '当前项目暂无可同步的故事实体。',
      loadFailed: '加载剧集资产库失败。',
      actionFailed: '同步剧集资产库失败，请重试。',
      savedCount: (count) => `已同步 ${count} 个实体到剧集资产库`,
      importedCount: (count) => `已导入 ${count} 个实体到当前项目`,
      deletedLabel: '已从剧集资产库删除',
      viewerHint: '只读访客无法写入剧集资产库或导入到项目。',
      libraryCount: (count) => `资产库共 ${count} 项`,
      existsInDam: '已在资产库',
      existsInProject: '已在当前项目',
    },
    reviewShare: {
      title: '审片分享链接',
      subtitle: '创建 Frame.io 风格的免登录审片链接，支持密码保护、时间码批注与状态签收。',
      close: '关闭',
      createSectionTitle: '新建审片链接',
      titleLabel: '审片标题',
      titlePlaceholder: '例如：第 1 集精剪 v2',
      assetRelLabel: '项目内视频路径',
      assetRelPlaceholder: '例如：exports/ep01-final.mp4',
      passwordLabel: '访问密码（可选）',
      passwordPlaceholder: '留空则无需密码',
      expiryDaysLabel: '有效天数',
      allowDownloadLabel: '允许审片人下载成片',
      createBtn: '创建审片链接',
      creating: '创建中...',
      requiredError: '请填写审片标题和视频相对路径。',
      oneTimeTitle: '链接已创建（仅本次完整显示访问令牌）',
      oneTimeWarning: '请立即复制并妥善保存令牌与分享链接，关闭后将不再显示完整令牌。',
      tokenLabel: '访问令牌',
      shareUrlLabel: '分享链接',
      copyToken: '复制令牌',
      copyLink: '复制链接',
      copied: '已复制',
      openLink: '打开审片页',
      activeLinksTitle: '有效审片链接',
      emptyLinks: '暂未创建审片链接。',
      refresh: '刷新列表',
      revoke: '撤销',
      confirmRevoke: '确认撤销',
      revoking: '撤销中...',
      cancel: '取消',
      revokedLabel: '已撤销审片链接',
      expiresPrefix: '过期时间',
      noExpiry: '长期有效',
      passwordProtected: '需密码',
      downloadAllowed: '可下载',
      downloadDisabled: '禁下载',
      loadFailed: '加载审片链接失败。',
      createFailed: '创建审片链接失败，请检查路径与权限。',
      revokeFailed: '撤销审片链接失败，请重试。',
      viewerHint: '只读访客无法创建或撤销审片链接。',
      statusLabels: {
        draft: '草稿',
        in_review: '审片中',
        approved: '已通过',
        changes_requested: '待修改',
      },
    },
    reviewPlayer: {
      brandLabel: '外部审片播放器',
      loading: '正在加载审片内容...',
      notFoundTitle: '审片链接无效或已撤销',
      notFoundDesc: '请确认链接地址完整，或联系制作团队重新生成审片链接。',
      loadFailed: '加载审片页面失败，请稍后重试。',
      retry: '重试',
      passwordTitle: '此审片链接已加密',
      passwordDesc: '请输入制作团队提供的访问密码以查看视频与批注。',
      passwordLabel: '访问密码',
      passwordPlaceholder: '请输入密码',
      unlockBtn: '解锁观看',
      unlocking: '验证中...',
      wrongPassword: '密码不正确，请重新输入。',
      commentsTitle: '时间码批注',
      emptyComments: '暂无批注，播放到目标画面即可在当前时间码留言。',
      seekLabel: (timecode) => `跳转到 ${timecode}`,
      authorLabel: '署名',
      authorPlaceholder: '例如：导演 / 制片',
      authorDefault: '审片人',
      commentLabel: '批注内容',
      commentPlaceholder: '输入修改意见或表扬细节...',
      addCommentAt: (timecode) => `在 ${timecode} 添加批注`,
      addingComment: '提交中...',
      commentAdded: '批注已添加',
      commentFailed: '提交批注失败，请重试。',
      commentRequired: '请输入批注内容。',
      playheadLabel: '当前时间码',
      statusTitle: '审片结论',
      statusLabels: {
        draft: '草稿',
        in_review: '审片中',
        approved: '已通过',
        changes_requested: '待修改',
      },
      approveBtn: '批准通过',
      requestChangesBtn: '退回修改',
      reopenBtn: '重新打开审片',
      statusUpdated: '审片状态已更新',
      statusFailed: '更新审片状态失败，请重试。',
      downloadBtn: '下载成片',
      downloadLockedHint: '制作团队未开放下载权限',
      noVideoSource: '当前审片链接尚未返回可播放的视频地址。',
      expiresPrefix: '有效期至',
    },
    timelineTab: {
      label: '时间线',
      title: '打开多轨视频剪辑时间线',
      newEditorLabel: '多轨剪辑工作台',
      createdToast: '已创建并打开多轨剪辑节点',
      noCanvasToast: '请先打开画布后再进入时间线',
      viewerCannotCreate: '只读访客无法新建剪辑节点',
    },
  },
  'en-US': {
    seriesDam: {
      title: 'Series DAM Library',
      subtitle: 'Reuse characters, scenes, and props across episodes in this cloud workspace.',
      refresh: 'Refresh',
      saveAll: 'Save All to DAM',
      saving: 'Syncing...',
      saveOne: 'Save to DAM',
      importOne: 'Import to Project',
      importAll: 'Import All',
      importing: 'Importing...',
      delete: 'Delete',
      confirmDelete: 'Confirm delete',
      cancel: 'Cancel',
      empty: 'No shared entities in the Series DAM yet.',
      noLocalEntities: 'No project story entities to sync yet.',
      loadFailed: 'Failed to load Series DAM library.',
      actionFailed: 'Failed to sync Series DAM. Please try again.',
      savedCount: (count) => `Saved ${count} entities to Series DAM`,
      importedCount: (count) => `Imported ${count} entities into this project`,
      deletedLabel: 'Removed from Series DAM',
      viewerHint: 'Read-only viewers cannot save to or import from the Series DAM.',
      libraryCount: (count) => `${count} shared`,
      existsInDam: 'In DAM',
      existsInProject: 'In project',
    },
    reviewShare: {
      title: 'Review Share Links',
      subtitle: 'Create Frame.io-style public review links with optional password protection, timecode comments, and approvals.',
      close: 'Close',
      createSectionTitle: 'Create Review Link',
      titleLabel: 'Review title',
      titlePlaceholder: 'e.g. Episode 1 Fine Cut v2',
      assetRelLabel: 'Project video path',
      assetRelPlaceholder: 'e.g. exports/ep01-final.mp4',
      passwordLabel: 'Password (optional)',
      passwordPlaceholder: 'Leave empty for public access',
      expiryDaysLabel: 'Expires in (days)',
      allowDownloadLabel: 'Allow reviewers to download video',
      createBtn: 'Create Review Link',
      creating: 'Creating...',
      requiredError: 'Enter both a review title and relative video path.',
      oneTimeTitle: 'Review link created (token shown once)',
      oneTimeWarning: 'Copy and store this token and share URL now. The full token will not be shown again after closing.',
      tokenLabel: 'Access token',
      shareUrlLabel: 'Share URL',
      copyToken: 'Copy token',
      copyLink: 'Copy link',
      copied: 'Copied',
      openLink: 'Open player',
      activeLinksTitle: 'Active Review Links',
      emptyLinks: 'No review links created yet.',
      refresh: 'Refresh',
      revoke: 'Revoke',
      confirmRevoke: 'Confirm revoke',
      revoking: 'Revoking...',
      cancel: 'Cancel',
      revokedLabel: 'Review link revoked',
      expiresPrefix: 'Expires',
      noExpiry: 'No expiry',
      passwordProtected: 'Password',
      downloadAllowed: 'Download on',
      downloadDisabled: 'No download',
      loadFailed: 'Failed to load review links.',
      createFailed: 'Failed to create review link. Check path and permissions.',
      revokeFailed: 'Failed to revoke review link. Please try again.',
      viewerHint: 'Read-only viewers cannot create or revoke review links.',
      statusLabels: {
        draft: 'Draft',
        in_review: 'In Review',
        approved: 'Approved',
        changes_requested: 'Changes Requested',
      },
    },
    reviewPlayer: {
      brandLabel: 'External Review Player',
      loading: 'Loading review...',
      notFoundTitle: 'Review link unavailable or revoked',
      notFoundDesc: 'Verify the URL or ask the production team for a new review link.',
      loadFailed: 'Failed to load this review. Please try again.',
      retry: 'Retry',
      passwordTitle: 'Password protected review',
      passwordDesc: 'Enter the access password provided by the production team to watch and comment.',
      passwordLabel: 'Access password',
      passwordPlaceholder: 'Enter password',
      unlockBtn: 'Unlock Review',
      unlocking: 'Checking...',
      wrongPassword: 'Incorrect password. Please try again.',
      commentsTitle: 'Timecode Comments',
      emptyComments: 'No comments yet. Scrub to a frame and leave feedback at the current timecode.',
      seekLabel: (timecode) => `Seek to ${timecode}`,
      authorLabel: 'Your name',
      authorPlaceholder: 'e.g. Director / Producer',
      authorDefault: 'Reviewer',
      commentLabel: 'Comment',
      commentPlaceholder: 'Add frame-accurate notes or approval feedback...',
      addCommentAt: (timecode) => `Add Comment at ${timecode}`,
      addingComment: 'Posting...',
      commentAdded: 'Comment posted',
      commentFailed: 'Failed to post comment. Please try again.',
      commentRequired: 'Enter a comment before submitting.',
      playheadLabel: 'Playhead',
      statusTitle: 'Review Status',
      statusLabels: {
        draft: 'Draft',
        in_review: 'In Review',
        approved: 'Approved',
        changes_requested: 'Changes Requested',
      },
      approveBtn: 'Approve',
      requestChangesBtn: 'Request Changes',
      reopenBtn: 'Mark In Review',
      statusUpdated: 'Review status updated',
      statusFailed: 'Failed to update review status. Please try again.',
      downloadBtn: 'Download',
      downloadLockedHint: 'Downloads are disabled by the owner',
      noVideoSource: 'No playable video URL was returned for this review link.',
      expiresPrefix: 'Expires',
    },
    timelineTab: {
      label: 'Timeline',
      title: 'Open multi-track video editor timeline',
      newEditorLabel: 'Multi-Track Video Editor',
      createdToast: 'Created and opened video editor timeline',
      noCanvasToast: 'Open a canvas before launching Timeline',
      viewerCannotCreate: 'Read-only viewers cannot create an editor node',
    },
  },
};

export function getReviewStudioCopy(locale: Locale): ReviewStudioCopy {
  return REVIEW_STUDIO_COPY[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
