import type { StoryEntity } from '@shared/types';
import type { Locale } from './locale';

export interface CastBibleCopy {
  badgeTitle: string;
  badgeLocked: string;
  badgeUnlocked: string;
  badgeAria: (locked: boolean, count: number) => string;
  title: string;
  subtitle: string;
  close: string;
  readOnlyNotice: string;
  lockSectionTitle: string;
  lockOn: string;
  lockOff: string;
  lockToggleOn: string;
  lockToggleOff: string;
  applyToShotsHint: string;
  lockedCountSummary: (locked: number, total: number) => string;
  stylePromptLabel: string;
  stylePromptPlaceholder: string;
  styleIdLabel: string;
  paletteIdLabel: string;
  saveStyle: string;
  saving: string;
  filterAll: string;
  kindLabel: Record<StoryEntity['kind'], string>;
  entityLocked: string;
  entityUnlocked: string;
  includeInLock: string;
  excludeFromLock: string;
  voiceLabel: string;
  voiceUnset: string;
  refImageAlt: (name: string) => string;
  refNodeLabel: string;
  noRefImage: string;
  nameLabel: string;
  kindFieldLabel: string;
  descriptionLabel: string;
  visualPromptLabel: string;
  voiceFieldLabel: string;
  voicePlaceholder: string;
  edit: string;
  remove: string;
  confirmRemove: string;
  save: string;
  cancel: string;
  addEntity: string;
  newEntityTitle: string;
  editEntityTitle: string;
  namePlaceholder: string;
  descriptionPlaceholder: string;
  visualPromptPlaceholder: string;
  nameRequired: string;
  extractTitle: string;
  extractButton: string;
  extracting: string;
  extractSourceLabel: string;
  extractSourcePlaceholder: string;
  extractCreateNodes: string;
  extractNeedText: string;
  emptyTitle: string;
  emptyBody: string;
  emptyFilter: string;
  noActiveCanvas: string;
}

const CAST_BIBLE_COPY: Record<'zh-CN' | 'en-US', CastBibleCopy> = {
  'zh-CN': {
    badgeTitle: '角色圣经',
    badgeLocked: '已锁定',
    badgeUnlocked: '未锁定',
    badgeAria: (locked, count) =>
      `角色与一致性圣经（${locked ? '已锁定' : '未锁定'}，${count} 个实体）`,
    title: '角色与一致性圣经',
    subtitle: '管理项目角色、场景、道具，以及当前画布的一致性锁定。',
    close: '关闭',
    readOnlyNotice: '当前为只读工作区，角色与一致性锁定修改已禁用。',
    lockSectionTitle: '画布一致性锁定',
    lockOn: '已开启锁定',
    lockOff: '未开启锁定',
    lockToggleOn: '开启锁定',
    lockToggleOff: '关闭锁定',
    applyToShotsHint:
      '开启后，已勾选实体的外观提示词、参考图与风格锚点会自动注入当前画布下游的图片与视频镜头。',
    lockedCountSummary: (locked, total) => `已锁定 ${locked} / ${total} 个实体`,
    stylePromptLabel: '风格锚点提示词',
    stylePromptPlaceholder:
      '例如：新黑色电影雨夜反光、35mm 变形宽银幕颗粒、低饱和青橙色调',
    styleIdLabel: '风格预设',
    paletteIdLabel: '配色预设',
    saveStyle: '保存风格',
    saving: '保存中...',
    filterAll: '全部',
    kindLabel: {
      character: '角色',
      scene: '场景',
      prop: '道具',
    },
    entityLocked: '已锁定',
    entityUnlocked: '未锁定',
    includeInLock: '加入锁定',
    excludeFromLock: '移出锁定',
    voiceLabel: '音色',
    voiceUnset: '未绑定',
    refImageAlt: (name) => `${name} 参考图`,
    refNodeLabel: '参考节点',
    noRefImage: '暂无参考图',
    nameLabel: '名称',
    kindFieldLabel: '类型',
    descriptionLabel: '设定描述',
    visualPromptLabel: '视觉锚点提示词',
    voiceFieldLabel: 'TTS 音色 ID',
    voicePlaceholder: '例如：Zephyr、Puck、Kore、Fenrir',
    edit: '编辑',
    remove: '删除',
    confirmRemove: '确认删除',
    save: '保存',
    cancel: '取消',
    addEntity: '添加实体',
    newEntityTitle: '新建故事实体',
    editEntityTitle: '编辑故事实体',
    namePlaceholder: '例如：林夜',
    descriptionPlaceholder: '简短描述角色性格、场景用途或道具特征',
    visualPromptPlaceholder:
      '用于多镜头一致性生成的详细外貌、服装、光照或材质锚点',
    nameRequired: '请输入实体名称。',
    extractTitle: '从项目剧本提取角色',
    extractButton: '提取角色',
    extracting: '提取中...',
    extractSourceLabel: '剧本 / 梗概来源',
    extractSourcePlaceholder:
      '粘贴剧本内容，或直接使用画布剧本 / 导演 / 文本节点汇总的文本。',
    extractCreateNodes: '同时在画布生成角色参考图节点',
    extractNeedText: '请先在画布添加剧本文本，或在下方粘贴内容后再提取。',
    emptyTitle: '暂无角色与世界设定',
    emptyBody:
      '从项目剧本一键提取角色，或手动添加角色、场景、道具锚点，保持多镜头画面一致。',
    emptyFilter: '当前分类下暂无实体。',
    noActiveCanvas: '请先打开画布以管理一致性锁定。',
  },
  'en-US': {
    badgeTitle: 'Cast & Lock',
    badgeLocked: 'Locked',
    badgeUnlocked: 'Unlocked',
    badgeAria: (locked, count) =>
      `Cast & Consistency Bible (${locked ? 'Locked' : 'Unlocked'}, ${count} entities)`,
    title: 'Cast & Consistency Bible',
    subtitle: 'Manage project characters, scenes, props, and canvas consistency lock.',
    close: 'Close',
    readOnlyNotice: 'Read-only viewer workspace — cast and lock edits are disabled.',
    lockSectionTitle: 'Canvas Consistency Lock',
    lockOn: 'Locked',
    lockOff: 'Unlocked',
    lockToggleOn: 'Lock',
    lockToggleOff: 'Unlock',
    applyToShotsHint:
      'When locked, checked entity prompts, reference sheets, and style anchors are injected into downstream image and video shots on this canvas.',
    lockedCountSummary: (locked, total) => `${locked} / ${total} entities locked`,
    stylePromptLabel: 'Style anchor prompt',
    stylePromptPlaceholder:
      'e.g. Neo-noir rain reflections, 35mm anamorphic grain, muted teal and amber palette',
    styleIdLabel: 'Style preset',
    paletteIdLabel: 'Palette preset',
    saveStyle: 'Save style',
    saving: 'Saving...',
    filterAll: 'All',
    kindLabel: {
      character: 'Character',
      scene: 'Scene',
      prop: 'Prop',
    },
    entityLocked: 'Locked',
    entityUnlocked: 'Not locked',
    includeInLock: 'Include in lock',
    excludeFromLock: 'Remove from lock',
    voiceLabel: 'Voice',
    voiceUnset: 'Unassigned',
    refImageAlt: (name) => `${name} reference image`,
    refNodeLabel: 'Ref node',
    noRefImage: 'No ref',
    nameLabel: 'Name',
    kindFieldLabel: 'Type',
    descriptionLabel: 'Description',
    visualPromptLabel: 'Visual anchor prompt',
    voiceFieldLabel: 'TTS Voice ID',
    voicePlaceholder: 'e.g. Zephyr, Puck, Kore, Fenrir',
    edit: 'Edit',
    remove: 'Delete',
    confirmRemove: 'Confirm delete',
    save: 'Save',
    cancel: 'Cancel',
    addEntity: 'Add Entity',
    newEntityTitle: 'New Story Entity',
    editEntityTitle: 'Edit Story Entity',
    namePlaceholder: 'e.g. Detective Lin Ye',
    descriptionPlaceholder: 'Short role, setting, or prop summary',
    visualPromptPlaceholder:
      'Detailed appearance, wardrobe, lighting, or material cues for multi-shot consistency',
    nameRequired: 'Enter an entity name.',
    extractTitle: 'Extract Cast from Project',
    extractButton: 'Extract Cast',
    extracting: 'Extracting...',
    extractSourceLabel: 'Script / synopsis source',
    extractSourcePlaceholder:
      'Paste script text or use text gathered from script, director, and text nodes on this canvas.',
    extractCreateNodes: 'Also create character reference nodes on canvas',
    extractNeedText:
      'Add script text on the canvas or paste text below before extracting.',
    emptyTitle: 'No story entities yet',
    emptyBody:
      'Extract cast from your project script or add a character, scene, or prop anchor to keep shots consistent.',
    emptyFilter: 'No entities match this filter.',
    noActiveCanvas: 'Open a canvas to toggle consistency lock.',
  },
};

export function getCastBibleCopy(locale: Locale): CastBibleCopy {
  return CAST_BIBLE_COPY[locale === 'zh-CN' ? 'zh-CN' : 'en-US'];
}
