import type { ModelDescriptor, ProviderConfig } from './types.ts';

export const AIAPBOT_PROVIDER_ID = 'aiapbot';
export const AIAPBOT_BASE_URL = 'https://api.aiapbot.com/v1';
export const AIAPBOT_MANIFEST_VERSION = 1;

/** Locked H3 reference price. CNY stays in this label and never enters estimatedCostUsd. */
export const AIAPBOT_H3_PRICE_LABEL = [
  '¥0.385/',
  String.fromCharCode(0x79d2),
  ' ',
  String.fromCharCode(0x00b7),
  ' ',
  String.fromCharCode(0x4ee5),
  ' Portal ',
  String.fromCharCode(0x4e3a),
  String.fromCharCode(0x51c6),
].join('');

export type AiapbotModality = 'text' | 'image' | 'video' | 'audio';

export interface AiapbotManifestModel {
  id: string;
  modality: AiapbotModality;
  displayName: string;
  supportedModes: readonly string[];
  resolutions?: readonly string[];
  durationMin?: number;
  durationMax?: number;
  defaultDuration?: number;
  defaultResolution?: string;
  priceLabel?: string;
  pollBudgetMs: number;
  /** Maximum encoded data-URL length, in characters, for one reference image. */
  maxDataUrlChars?: number;
  aliases: readonly string[];
}

const HAPPYWAN_ALIASES = [
  'alibaba/happywan',
  'alibaba/happywan/image-to-video',
  'alibaba/happywan/video-extend',
  'opendesign:happywan',
  'happywan',
  'happywan-2.2',
] as const;

const H3_ALIASES = [
  'minimax/h3-developer/image-to-video',
  'MiniMax/MiniMax-H3',
] as const;

export const AIAPBOT_PRODUCTION_MODELS: readonly AiapbotManifestModel[] = [
  {
    id: 'lf/happywan',
    modality: 'video',
    displayName: 'HappyWan',
    supportedModes: ['text-to-video'],
    resolutions: ['480P', '720P', '1080P'],
    defaultResolution: '480P',
    durationMin: 3,
    durationMax: 15,
    defaultDuration: 5,
    priceLabel: [
      String.fromCharCode(0x4ee5),
      ' Portal ',
      String.fromCharCode(0x4e3a),
      String.fromCharCode(0x51c6),
    ].join(''),
    pollBudgetMs: 240_000,
    aliases: HAPPYWAN_ALIASES,
  },
  {
    id: 'lf/minimax-h3',
    modality: 'video',
    displayName: 'MiniMax H3',
    supportedModes: ['text-to-video', 'image-to-video', 'first-last-frame'],
    resolutions: ['768P', '2K'],
    durationMin: 4,
    durationMax: 15,
    defaultDuration: 5,
    defaultResolution: '768P',
    priceLabel: AIAPBOT_H3_PRICE_LABEL,
    pollBudgetMs: 360_000,
    maxDataUrlChars: 6_000_000,
    aliases: H3_ALIASES,
  },
];

const ALIAS_TO_ID = new Map<string, string>();
for (const model of AIAPBOT_PRODUCTION_MODELS) {
  for (const alias of model.aliases) ALIAS_TO_ID.set(alias.toLowerCase(), model.id);
}

export function aiapbotManifestModel(
  id: string | undefined,
  manifest: readonly AiapbotManifestModel[] = AIAPBOT_PRODUCTION_MODELS,
): AiapbotManifestModel | undefined {
  const raw = id?.trim();
  if (!raw) return undefined;
  return manifest.find((model) => model.id === raw);
}

/** Canonical lf/ id when the provider is aiapbot. Unknown ids, including other lf/ ids, return undefined. */
export function aliasAiapbotModelId(
  modelId: string | undefined,
  manifest: readonly AiapbotManifestModel[] = AIAPBOT_PRODUCTION_MODELS,
): string | undefined {
  const raw = modelId?.trim();
  if (!raw) return undefined;
  const direct = aiapbotManifestModel(raw, manifest);
  if (direct) return direct.id;
  const mapped = ALIAS_TO_ID.get(raw.toLowerCase());
  if (!mapped || !manifest.some((model) => model.id === mapped)) return undefined;
  return mapped;
}

export function sameAiapbotBaseUrl(value?: string): boolean {
  const trimmed = value?.trim().replace(/\/+$/, '') ?? '';
  return trimmed === AIAPBOT_BASE_URL;
}

export function assertAiapbotBaseUrl(value?: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || sameAiapbotBaseUrl(trimmed)) return AIAPBOT_BASE_URL;
  throw new Error('Aiapbot base URL is fixed and cannot be changed.');
}

export function aiapbotProviderReady(provider: Pick<ProviderConfig, 'id' | 'kind' | 'enabled'> & {
  hasApiKey?: boolean;
  apiKey?: string;
} | undefined): boolean {
  if (!provider || provider.enabled === false) return false;
  if (provider.kind !== 'aiapbot' && provider.id !== AIAPBOT_PROVIDER_ID) return false;
  return Boolean(provider.hasApiKey || provider.apiKey?.trim());
}

export function hasReadyAiapbotProvider(providers: ReadonlyArray<Pick<ProviderConfig, 'id' | 'kind' | 'enabled'> & {
  hasApiKey?: boolean;
  apiKey?: string;
}>): boolean {
  return providers.some((provider) => aiapbotProviderReady(provider));
}

export function canonicalAiapbotVideoMode(mode?: string): string {
  const value = (mode ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!value || value === 't2v') return 'text-to-video';
  if (value === 'i2v') return 'image-to-video';
  if (value === 'extend' || value === 'video-extend') return 'video-extend';
  if (value === 'first-last-frame-to-video') return 'first-last-frame';
  if (value === 'ref2v' || value === 'reference-to-video') return 'reference-to-video';
  return value;
}

export function defaultAiapbotVideoModelId(mode?: string): string | undefined {
  const model = aiapbotManifestModel('lf/minimax-h3');
  if (!model) return undefined;
  return model.supportedModes.includes(canonicalAiapbotVideoMode(mode)) ? model.id : undefined;
}

export function mapAiapbotResolution(value: string | undefined, allowed?: readonly string[]): string | undefined {
  if (!value?.trim()) return undefined;
  const lower = value.trim().toLowerCase();
  const candidates = lower === '720p' ? ['768P', '720P']
    : lower === '1080p' ? ['2K', '1080P']
      : lower === '768p' ? ['768P']
        : lower === '2k' ? ['2K']
          : lower === '480p' ? ['480P']
            : [value.trim()];
  if (!allowed?.length) return candidates[0];
  return candidates.find((item) => allowed.includes(item));
}

export interface AiapbotVideoContentItem {
  type: 'image_url';
  role: 'first_frame' | 'last_frame';
  image_url: { url: string };
}

export interface AiapbotVideoWire {
  model: string;
  prompt: string;
  ratio: string;
  aigc_watermark: false;
  duration?: number;
  resolution?: string;
  content?: AiapbotVideoContentItem[];
}

export interface AiapbotVideoDraft {
  mode?: string;
  prompt: string;
  imageUrl?: string;
  lastImageUrl?: string;
  referenceImageCount?: number;
  video?: boolean;
  audio?: boolean;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
}

export function buildAiapbotVideoWire(
  model: AiapbotManifestModel,
  draft: AiapbotVideoDraft,
  requestedModelId?: string,
): AiapbotVideoWire {
  const mode = /video-extend/i.test(requestedModelId ?? '')
    ? 'video-extend'
    : canonicalAiapbotVideoMode(draft.mode);
  if (!model.supportedModes.includes(mode)) {
    throw new Error(
      `${model.id} does not support ${mode}. Supported modes: ${model.supportedModes.join(', ')}.`,
    );
  }
  const references = draft.referenceImageCount ?? 0;
  const hasFrame = Boolean(draft.imageUrl || draft.lastImageUrl);
  if (draft.video || draft.audio) {
    throw new Error(`${model.id} does not accept video or audio input.`);
  }
  if (references > 0 && hasFrame) {
    throw new Error(`${model.id} does not allow reference images together with first or last frames.`);
  }
  if (references > 0 || mode === 'reference-to-video') {
    throw new Error(`${model.id} does not support reference-to-video or multiple reference images.`);
  }
  if (model.supportedModes.length === 1 && model.supportedModes[0] === 'text-to-video' && hasFrame) {
    throw new Error(`${model.id} does not accept image input. It only supports text-to-video.`);
  }
  if (mode === 'text-to-video' && hasFrame) {
    throw new Error(`${model.id} text-to-video does not accept image input.`);
  }
  if (mode === 'image-to-video' && (!draft.imageUrl || draft.lastImageUrl)) {
    throw new Error(`${model.id} image-to-video accepts one first frame and no last frame.`);
  }
  if (mode === 'first-last-frame' && (!draft.imageUrl || !draft.lastImageUrl)) {
    throw new Error(`${model.id} first-last-frame requires both a first frame and a last frame.`);
  }
  const cap = model.maxDataUrlChars;
  for (const url of [draft.imageUrl, draft.lastImageUrl]) {
    if (url && cap !== undefined && url.length > cap) {
      throw new Error(
        `Reference image data URL exceeds the ${cap} character limit for ${model.id}. Choose a smaller image.`,
      );
    }
  }

  let resolution: string | undefined;
  if (model.resolutions?.length) {
    resolution = draft.resolution?.trim()
      ? mapAiapbotResolution(draft.resolution, model.resolutions)
      : model.defaultResolution;
    if (!resolution || !model.resolutions.includes(resolution)) {
      throw new Error(`${model.id} resolution must be ${model.resolutions.join(' or ')}.`);
    }
  }
  let duration: number | undefined;
  if (model.durationMin !== undefined && model.durationMax !== undefined) {
    const requested = draft.duration ?? model.defaultDuration;
    if (typeof requested !== 'number' || !Number.isInteger(requested)
      || requested < model.durationMin || requested > model.durationMax) {
      throw new Error(
        `${model.id} duration must be an integer from ${model.durationMin} to ${model.durationMax}.`,
      );
    }
    duration = requested;
  } else if (typeof draft.duration === 'number' && Number.isInteger(draft.duration) && draft.duration > 0) {
    duration = draft.duration;
  }

  const ratioInput = draft.aspectRatio?.trim() ?? '';
  let ratio: string;
  if (mode === 'image-to-video' || mode === 'first-last-frame') {
    ratio = 'adaptive';
  } else if (!ratioInput || /^(adaptive|auto)$/i.test(ratioInput)) {
    throw new Error(`${model.id} text-to-video requires an explicit aspect ratio and cannot use adaptive.`);
  } else {
    ratio = ratioInput;
  }

  const content: AiapbotVideoContentItem[] = [];
  if (draft.imageUrl) content.push({ type: 'image_url', role: 'first_frame', image_url: { url: draft.imageUrl } });
  if (draft.lastImageUrl) content.push({ type: 'image_url', role: 'last_frame', image_url: { url: draft.lastImageUrl } });

  return {
    model: model.id,
    prompt: draft.prompt,
    ratio,
    aigc_watermark: false,
    ...(duration !== undefined ? { duration } : {}),
    ...(resolution ? { resolution } : {}),
    ...(content.length ? { content } : {}),
  };
}

export function aiapbotModelDescriptor(
  model: AiapbotManifestModel,
  available: boolean,
  unavailableReason?: string,
): ModelDescriptor {
  const durations = model.durationMin !== undefined && model.durationMax !== undefined
    ? Array.from({ length: model.durationMax - model.durationMin + 1 }, (_, index) => model.durationMin! + index)
    : undefined;
  return {
    id: model.id,
    name: model.displayName,
    displayName: model.displayName,
    providerId: AIAPBOT_PROVIDER_ID,
    providerKind: 'aiapbot',
    modality: model.modality,
    categories: model.supportedModes.map((mode) => mode.toUpperCase()),
    costTier: 'standard',
    ...(model.priceLabel ? { priceLabel: model.priceLabel } : {}),
    supportedModes: [...model.supportedModes],
    aliases: [...model.aliases],
    supportsFirstLastFrame: model.supportedModes.includes('first-last-frame'),
    supportsReferenceImages: false,
    capabilities: {
      ...(model.resolutions ? { resolutions: [...model.resolutions], defaultResolution: model.defaultResolution } : {}),
      ...(durations ? { durations, defaultDuration: model.defaultDuration } : {}),
    },
    available,
    ...(available ? {} : {
      unavailableReason: unavailableReason ?? 'This Aiapbot model is not in the live catalog.',
      disabledReason: unavailableReason ?? 'This Aiapbot model is not in the live catalog.',
    }),
  };
}

export function intersectAiapbotCatalog(
  liveIds: readonly string[],
  manifest: readonly AiapbotManifestModel[] = AIAPBOT_PRODUCTION_MODELS,
  unavailableReason?: string,
): ModelDescriptor[] {
  const live = new Set(liveIds);
  return manifest.map((model) => aiapbotModelDescriptor(
    model,
    live.has(model.id),
    live.has(model.id) ? undefined : unavailableReason,
  ));
}
