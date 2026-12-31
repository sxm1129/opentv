import type { ModelDescriptor, ProviderConfig } from './types.ts';

export const AIAPBOT_PROVIDER_ID = 'aiapbot';
export const AIAPBOT_BASE_URL = 'https://api.aiapbot.com/v1';
export const AIAPBOT_PORTAL_URL = 'https://maas.aiapbot.com';
export const AIAPBOT_MANIFEST_VERSION = 1;
export const AIAPBOT_DEFAULT_TEXT_MODEL = 'lf/deepseek-v4-flash';
export const AIAPBOT_DEFAULT_IMAGE_MODEL = 'lf/minimax-h3-image-pro';
export const AIAPBOT_DEFAULT_IMAGE_UPSCALE_MODEL = 'lf/lens-vida-nnsr';
export const AIAPBOT_DEFAULT_VIDEO_UPSCALE_MODEL = 'lf/volcengine-enhance-video-standard';
export const AIAPBOT_PRESIGNED_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const AIAPBOT_INLINE_VIDEO_MAX_BYTES = 30 * 1024 * 1024;
export const AIAPBOT_VIDEO_ENHANCE_POLL_BUDGET_MS = 20 * 60_000;
export const AIAPBOT_VIDEO_ENHANCE_STANDARD_MAX_DURATION_SEC = 300;
export const AIAPBOT_VIDEO_ENHANCE_PRO_MAX_DURATION_SEC = 180;
export const AIAPBOT_VIDEO_ENHANCE_16BIT_MAX_DURATION_SEC = 40;
export const AIAPBOT_DEFAULT_AUDIO_MODEL = 'lf/cosyvoice-v3.5-flash';
export const AIAPBOT_DEFAULT_MUSIC_MODEL = 'lf/doubao-seed-audio-1.5';
export const AIAPBOT_DEFAULT_SFX_MODEL = 'lf/doubao-seed-audio-1.5';
export const AIAPBOT_DEFAULT_VIDEO_REVIEW_MODEL = 'lf/doubao-seed-2.2-turbo';
export const AIAPBOT_PORTAL_PRICE_LABEL = 'See Portal';

/** Locked H3 reference price. CNY stays in this label and never enters estimatedCostUsd. */
export const AIAPBOT_H3_PRICE_LABEL = '¥0.385/s · See Portal';

export type AiapbotModality = 'text' | 'image' | 'video' | 'audio';

export interface AiapbotManifestModel {
  id: string;
  modality: AiapbotModality;
  displayName: string;
  supportedModes: readonly string[];
  inputModalities?: readonly string[];
  voices?: readonly string[];
  defaultVoice?: string;
  resolutions?: readonly string[];
  durationMin?: number;
  durationMax?: number;
  defaultDuration?: number;
  defaultResolution?: string;
  priceLabel?: string;
  supportsAudioOutput?: boolean;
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
    supportedModes: [
      'text-to-video',
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'video-to-video',
      'lipsync',
    ],
    resolutions: ['480P', '720P', '1080P'],
    defaultResolution: '480P',
    durationMin: 3,
    durationMax: 45,
    defaultDuration: 5,
    priceLabel: AIAPBOT_PORTAL_PRICE_LABEL,
    supportsAudioOutput: true,
    pollBudgetMs: 360_000,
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
    supportsAudioOutput: true,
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

export function aiapbotProviderReady(provider: (Pick<ProviderConfig, 'kind' | 'enabled'> & {
  id?: string;
  hasApiKey?: boolean;
  apiKey?: string;
}) | undefined): boolean {
  if (!provider || provider.enabled === false) return false;
  if (provider.kind !== 'aiapbot' && provider.id !== AIAPBOT_PROVIDER_ID) return false;
  return Boolean(provider.hasApiKey || provider.apiKey?.trim());
}

export function hasReadyAiapbotProvider(providers: ReadonlyArray<Pick<ProviderConfig, 'kind' | 'enabled'> & {
  id?: string;
  hasApiKey?: boolean;
  apiKey?: string;
}>): boolean {
  return providers.some((provider) => aiapbotProviderReady(provider));
}

export function aiapbotDefaultVideoResolution(
  model: ModelDescriptor | undefined,
  resolution: string | undefined,
): string | undefined {
  const defaultResolution = model?.capabilities?.defaultResolution;
  if (model?.providerKind !== 'aiapbot' || resolution?.trim() !== '720p') return undefined;
  if (!defaultResolution || defaultResolution.trim().toLowerCase() === '720p') return undefined;
  return defaultResolution;
}

function canonicalizeAiapbotMode(modality: AiapbotModality, mode?: string): string {
  const value = (mode ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!value) return '';
  if (modality === 'image') {
    return value === 'image-upscale' ? 'upscale' : value;
  }
  if (modality === 'video') {
    return canonicalAiapbotVideoMode(value);
  }
  if (modality === 'audio') {
    if (value === 'music' || value === 'bgm' || value === 'text-to-bgm') return 'text-to-music';
    if (value === 'sfx' || value === 'sound-effects' || value === 'text-to-sound-effects') return 'text-to-sfx';
    if (value === 'tts' || value === 'voiceover' || value === 'speech') return 'text-to-speech';
  }
  return value;
}

export function aiapbotDefaultMediaModel(
  models: readonly ModelDescriptor[],
  providers: ReadonlyArray<Pick<ProviderConfig, 'kind' | 'enabled'> & { id?: string; hasApiKey?: boolean; apiKey?: string }>,
  modality: 'image' | 'video' | 'audio',
  preferred: string | undefined,
  normalizedMode: string,
  isAvailable: (model: ModelDescriptor) => boolean,
  matchesMode: (model: ModelDescriptor, modality: 'image' | 'video' | 'audio', mode: string) => boolean,
): ModelDescriptor | undefined {
  if (!hasReadyAiapbotProvider(providers)) return undefined;
  const canonicalMode = canonicalizeAiapbotMode(modality, normalizedMode);
  const scoped = models.filter((item) => item.modality === modality && isAvailable(item));
  const modeOk = (item: ModelDescriptor) => !canonicalMode || matchesMode(item, modality, canonicalMode);
  if (preferred) {
    const modeMatch = (item: ModelDescriptor, exact: boolean) => (exact ? item.id === preferred : Boolean(item.aliases?.includes(preferred))) && modeOk(item);
    if (scoped.some((item) => item.providerKind !== 'aiapbot' && modeMatch(item, true))) return undefined;
    const exactAiapbot = scoped.find((item) => item.providerKind === 'aiapbot' && modeMatch(item, true));
    if (exactAiapbot) return exactAiapbot;
    if (scoped.some((item) => item.providerKind !== 'aiapbot' && modeMatch(item, false))) return undefined;
    const aliasAiapbot = scoped.find((item) => item.providerKind === 'aiapbot' && modeMatch(item, false));
    if (aliasAiapbot) return aliasAiapbot;
  }
  const defaultId = modality === 'image'
    ? (canonicalMode === 'upscale' ? AIAPBOT_DEFAULT_IMAGE_UPSCALE_MODEL : AIAPBOT_DEFAULT_IMAGE_MODEL)
    : modality === 'audio'
      ? (canonicalMode === 'text-to-music'
        ? AIAPBOT_DEFAULT_MUSIC_MODEL
        : canonicalMode === 'text-to-sfx'
          ? AIAPBOT_DEFAULT_SFX_MODEL
          : AIAPBOT_DEFAULT_AUDIO_MODEL)
      : (canonicalMode === 'upscale'
        ? AIAPBOT_DEFAULT_VIDEO_UPSCALE_MODEL
        : defaultAiapbotVideoModelId(canonicalMode));
  const direct = defaultId ? scoped.find((item) => item.providerKind === 'aiapbot' && item.id === defaultId && modeOk(item)) : undefined;
  if (direct) return direct;
  return scoped.find((item) => item.providerKind === 'aiapbot' && modeOk(item));
}

export function defaultAiapbotTextModel(
  models: readonly ModelDescriptor[],
  isAvailable: (model: ModelDescriptor) => boolean,
  matchesId: (model: ModelDescriptor, targetId: string) => boolean = (model, targetId) => model.id === targetId,
): ModelDescriptor | undefined {
  const scoped = models.filter((item) => item.modality === 'text' && item.providerKind === 'aiapbot' && isAvailable(item));
  return scoped.find((item) => matchesId(item, AIAPBOT_DEFAULT_TEXT_MODEL)) ?? scoped[0];
}

export function defaultAiapbotVisionTextModel(
  models: readonly ModelDescriptor[],
  isAvailable: (model: ModelDescriptor) => boolean,
): ModelDescriptor | undefined {
  const vision = models.filter((item) =>
    item.modality === 'text' && item.providerKind === 'aiapbot' && isAvailable(item) && item.categories.includes('VISION'));
  return vision.find((item) => item.id === AIAPBOT_DEFAULT_TEXT_MODEL)
    ?? vision[0]
    ?? defaultAiapbotTextModel(models, isAvailable);
}

export function pickUnpinnedAiapbotModel(
  models: readonly ModelDescriptor[],
  providers: ReadonlyArray<Pick<ProviderConfig, 'kind' | 'enabled'> & { id?: string; hasApiKey?: boolean; apiKey?: string }>,
  modality: AiapbotModality,
  mode: string | undefined,
  isAvailable: (model: ModelDescriptor) => boolean,
  matchesMode: (model: ModelDescriptor, modality: 'image' | 'video' | 'audio', mode: string) => boolean,
): ModelDescriptor | undefined {
  if (!hasReadyAiapbotProvider(providers)) return undefined;
  if (modality === 'text') {
    return defaultAiapbotTextModel(models, isAvailable);
  }
  return aiapbotDefaultMediaModel(models, providers, modality, undefined, (mode ?? '').trim().toLowerCase(), isAvailable, matchesMode);
}

export function canonicalAiapbotVideoMode(mode?: string): string {
  const value = (mode ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!value || value === 't2v') return 'text-to-video';
  if (value === 'i2v') return 'image-to-video';
  if (value === 'extend' || value === 'video-extend') return 'video-extend';
  if (value === 'video-upscale') return 'upscale';
  if (value === 'first-last-frame-to-video') return 'first-last-frame';
  if (value === 'ref2v' || value === 'reference-to-video') return 'reference-to-video';
  return value;
}

export function defaultAiapbotVideoModelId(mode?: string): string | undefined {
  const canonical = canonicalAiapbotVideoMode(mode);
  const h3 = aiapbotManifestModel('lf/minimax-h3');
  if (h3?.supportedModes.includes(canonical)) return h3.id;
  const happywan = aiapbotManifestModel('lf/happywan');
  return happywan?.supportedModes.includes(canonical) ? happywan.id : undefined;
}

export function mapAiapbotResolution(value: string | undefined, allowed?: readonly string[]): string | undefined {
  if (!value?.trim()) return undefined;
  const lower = value.trim().toLowerCase();
  const candidates = lower === '720p' ? ['768P', '720P']
    : lower === '1080p' ? ['2K', '1080P']
      : lower === '768p' ? ['768P']
        : lower === '2k' ? ['2K']
          : lower === '480p' ? ['480P']
            : lower === '4k' ? ['4K']
              : [value.trim()];
  if (!allowed?.length) return candidates[0];
  return candidates.find((item) => allowed.includes(item));
}

export interface AiapbotVideoWire {
  model: string;
  prompt?: string;
  ratio?: string;
  aigc_watermark?: boolean;
  duration?: number;
  resolution?: string;
  /** First frame. The gateway maps image_url to type first_frame. */
  image_url?: string;
  /** Last frame. The gateway maps last_frame to type last_frame. */
  last_frame?: string;
  /** Multi-image reference. The gateway maps reference_images to type reference_image. */
  reference_images?: string[];
  /** Reference video. The gateway maps video_url to type reference_video. */
  video_url?: string;
  /** Upstream same-account MaaS video job ID for zero-upload upscale chaining. */
  source_job_id?: string;
  /** Target frame rate [15, 120] to avoid 4x 120fps conservative wallet reservation. */
  fps?: number;
  scene?: string;
  enhance_style?: string;
  bitrate_level?: string;
  bitrate?: number;
  resolution_limit?: number;
  quote_id?: string;
  color_style?: string;
  skin_smoothing?: number;
  face_sharpness?: number;
  glare_suppression?: string;
  bit_depth?: number;
  codec?: string;
  pix_fmt?: string;
  dynamic_range?: string;
  /** Reference audio. The gateway maps audio_url to type reference_audio. */
  audio_url?: string;
}

const VIDEO_ENHANCE_ALLOWED_RESOLUTIONS = new Set([
  '240p', '360p', '480p', '540p', '720p', '1080p', '2k', '4k', '6k', '8k',
]);
const VIDEO_ENHANCE_COMMON_EXTRA_KEYS = [
  'scene', 'enhance_style', 'bitrate_level', 'bitrate', 'resolution_limit', 'quote_id',
] as const;
const VIDEO_ENHANCE_PRO_EXTRA_KEYS = [
  'color_style', 'skin_smoothing', 'face_sharpness', 'glare_suppression',
  'bit_depth', 'codec', 'pix_fmt', 'dynamic_range',
] as const;

export function isAiapbotImageUpscaleModel(id: string | undefined): boolean {
  const lower = (id ?? '').trim().toLowerCase();
  return lower === 'lf/lens-vida-nnsr' || lower === 'lf/lens-nnsr2-pic-common';
}

export function isAiapbotVideoUpscaleModel(id: string | undefined): boolean {
  const lower = (id ?? '').trim().toLowerCase();
  return lower.includes('enhance-video') || lower === 'lf/flashvsr';
}

export function isAiapbotProVideoUpscaleModel(id: string | undefined): boolean {
  return /enhance-video-professional/i.test((id ?? '').trim());
}

export function isAiapbotSeedAudioModel(id: string | undefined): boolean {
  return /seed-audio/i.test((id ?? '').trim());
}

export interface AiapbotVideoDraft {
  mode?: string;
  prompt: string;
  imageUrl?: string;
  lastImageUrl?: string;
  referenceImageUrls?: string[];
  videoUrl?: string;
  sourceJobId?: string;
  fps?: number;
  extraParams?: Readonly<Record<string, unknown>>;
  audioUrl?: string;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  aigcWatermark?: boolean;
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
  if (mode === 'upscale') {
    const sourceJobId = draft.sourceJobId?.trim() ?? '';
    const videoUrl = draft.videoUrl?.trim() ?? '';
    if (sourceJobId && videoUrl) {
      throw new Error(`${model.id} upscale cannot specify both source_job_id and video_url.`);
    }
    if (!sourceJobId && !videoUrl) {
      throw new Error(`${model.id} upscale requires an input video.`);
    }
    if (sourceJobId && sourceJobId.length > 128) {
      throw new Error(`${model.id} source_job_id must be 1 to 128 characters.`);
    }
    if (videoUrl && !/^(?:https?:\/\/|data:video\/(?:mp4|quicktime|x-m4v);base64,)/i.test(videoUrl)) {
      throw new Error(`Unsupported video format for ${model.id} upscale. Aiapbot video upscale only supports MP4 (.mp4) or MOV (.mov). [MEDIA_FORMAT_UNSUPPORTED]`);
    }
    const extra = draft.extraParams ?? {};
    const isPro = isAiapbotProVideoUpscaleModel(model.id);
    if (!isPro) {
      const badProKey = VIDEO_ENHANCE_PRO_EXTRA_KEYS.find((k) => extra[k] !== undefined);
      if (badProKey) {
        throw new Error(`${model.id} does not support professional parameter "${badProKey}". [PARAM_INVALID]`);
      }
    }
    const hasResolutionLimit = extra.resolution_limit !== undefined;
    if (hasResolutionLimit) {
      if (typeof extra.resolution_limit !== 'number' || !Number.isInteger(extra.resolution_limit) || extra.resolution_limit < 128 || extra.resolution_limit > 4320) {
        throw new Error(`${model.id} resolution_limit must be an integer from 128 to 4320. [PARAM_INVALID]`);
      }
    }
    let resolution: string | undefined;
    if (!hasResolutionLimit) {
      if (draft.resolution?.trim()) {
        const requested = draft.resolution.trim().toLowerCase();
        const allowed = model.resolutions?.length
          ? new Set(model.resolutions.map((item) => item.toLowerCase()).filter((item) => VIDEO_ENHANCE_ALLOWED_RESOLUTIONS.has(item)))
          : VIDEO_ENHANCE_ALLOWED_RESOLUTIONS;
        if (!allowed.has(requested)) {
          throw new Error(`${model.id} resolution must be one of ${[...allowed].join(', ')}.`);
        }
        resolution = requested;
      } else {
        resolution = (model.defaultResolution || '1080p').toLowerCase();
      }
    }
    const rawFps = draft.fps ?? (typeof extra.fps === 'number' ? extra.fps : undefined);
    const fps = rawFps !== undefined && Number.isFinite(rawFps)
      ? Math.min(120, Math.max(15, Math.round(rawFps)))
      : 30;
    const pickedExtra: Record<string, unknown> = {};
    for (const key of VIDEO_ENHANCE_COMMON_EXTRA_KEYS) {
      if (key === 'resolution_limit' && resolution) continue;
      if (extra[key] !== undefined) pickedExtra[key] = extra[key];
    }
    if (isPro) {
      for (const key of VIDEO_ENHANCE_PRO_EXTRA_KEYS) {
        if (extra[key] !== undefined) pickedExtra[key] = extra[key];
      }
    }
    if (sourceJobId && pickedExtra.scene === undefined) {
      pickedExtra.scene = 'aigc';
    }
    return {
      model: model.id,
      ...(sourceJobId ? { source_job_id: sourceJobId } : { video_url: videoUrl }),
      ...(resolution ? { resolution } : {}),
      fps,
      ...pickedExtra,
    };
  }
  const references = draft.referenceImageUrls ?? [];
  const hasFrame = Boolean(draft.imageUrl || draft.lastImageUrl);
  const supports = (name: string) => model.supportedModes.includes(name);
  if (draft.videoUrl && (!supports('video-to-video') && !supports('lipsync'))) {
    throw new Error(`${model.id} does not accept video input.`);
  }
  if (draft.videoUrl && mode !== 'video-to-video' && mode !== 'lipsync') {
    throw new Error(`${model.id} ${mode} does not accept video input.`);
  }
  if (draft.audioUrl && !supports('lipsync')) {
    throw new Error(`${model.id} does not accept audio input.`);
  }
  if (draft.audioUrl && mode !== 'lipsync') {
    throw new Error(`${model.id} ${mode} does not accept audio input.`);
  }
  if (references.length && !supports('reference-to-video')) {
    throw new Error(`${model.id} does not support reference-to-video or multiple reference images.`);
  }
  if (references.length && mode !== 'reference-to-video' && mode !== 'video-to-video') {
    throw new Error(`${model.id} ${mode} does not accept reference images.`);
  }
  if (references.length && hasFrame) {
    throw new Error(`${model.id} does not allow reference images together with first or last frames.`);
  }
  if (hasFrame && (mode === 'video-to-video' || mode === 'lipsync')) {
    throw new Error(`${model.id} ${mode} does not accept image input.`);
  }
  if (mode === 'reference-to-video' && references.length === 0) {
    throw new Error(`${model.id} reference-to-video requires at least one reference image.`);
  }
  if (mode === 'video-to-video' && !draft.videoUrl) {
    throw new Error(`${model.id} video-to-video requires a reference video.`);
  }
  if (mode === 'lipsync' && (!draft.videoUrl || !draft.audioUrl)) {
    throw new Error(`${model.id} lipsync requires a reference video and a reference audio.`);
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
  for (const url of [draft.imageUrl, draft.lastImageUrl, ...references]) {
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
    throw new Error(`${model.id} ${mode} requires an explicit aspect ratio and cannot use adaptive.`);
  } else {
    ratio = ratioInput;
  }

  return {
    model: model.id,
    prompt: draft.prompt,
    ratio,
    aigc_watermark: Boolean(draft.aigcWatermark),
    ...(duration !== undefined ? { duration } : {}),
    ...(resolution ? { resolution } : {}),
    ...(draft.imageUrl ? { image_url: draft.imageUrl } : {}),
    ...(draft.lastImageUrl ? { last_frame: draft.lastImageUrl } : {}),
    ...(references.length ? { reference_images: references } : {}),
    ...(draft.videoUrl ? { video_url: draft.videoUrl } : {}),
    ...(draft.audioUrl ? { audio_url: draft.audioUrl } : {}),
  };
}

export function manifestFromListedModel(model: ModelDescriptor): AiapbotManifestModel | undefined {
  const modality = model.modality;
  if (modality !== 'text' && modality !== 'image' && modality !== 'video' && modality !== 'audio') return undefined;
  const known = aiapbotManifestModel(model.id);
  if (known && known.modality === modality) return known;
  const durations = (model.capabilities?.durations ?? []).filter((item) => Number.isInteger(item));
  const resolutions = model.capabilities?.resolutions;
  return {
    id: model.id,
    modality,
    displayName: model.displayName || model.name,
    supportedModes: [...(model.supportedModes ?? [])],
    ...(resolutions?.length ? {
      resolutions: [...resolutions],
      ...(model.capabilities?.defaultResolution ? { defaultResolution: model.capabilities.defaultResolution } : {}),
    } : {}),
    ...(durations.length ? {
      durationMin: durations[0],
      durationMax: durations[durations.length - 1],
      ...(model.capabilities?.defaultDuration !== undefined ? { defaultDuration: model.capabilities.defaultDuration } : {}),
    } : {}),
    pollBudgetMs: modality === 'image' ? 180_000
      : modality === 'video'
        ? ((isAiapbotVideoUpscaleModel(model.id) || (model.supportedModes?.length === 1 && model.supportedModes[0] === 'upscale'))
          ? AIAPBOT_VIDEO_ENHANCE_POLL_BUDGET_MS
          : 360_000)
        : 120_000,
    aliases: [...(model.aliases ?? [])],
    ...(model.priceLabel ? { priceLabel: model.priceLabel } : {}),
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
  const categories = model.supportedModes.map((mode) => mode.toUpperCase());
  if (model.modality === 'text' && model.inputModalities?.some((m) => m === 'image' || m === 'vision' || m === 'video')) {
    categories.push('VISION');
    if (model.inputModalities.includes('video')) categories.push('VIDEO');
  }
  return {
    id: model.id,
    name: model.displayName,
    displayName: model.displayName,
    providerId: AIAPBOT_PROVIDER_ID,
    providerKind: 'aiapbot',
    modality: model.modality,
    categories,
    costTier: 'standard',
    ...(model.priceLabel ? { priceLabel: model.priceLabel } : {}),
    supportedModes: [...model.supportedModes],
    aliases: [...model.aliases],
    supportsFirstLastFrame: model.supportedModes.includes('first-last-frame'),
    supportsReferenceImages: model.supportedModes.includes('reference-to-video')
      || model.supportedModes.includes('image-to-image'),
    ...(model.supportsAudioOutput ? { supportsAudioOutput: true } : {}),
    capabilities: {
      ...(model.resolutions ? { resolutions: [...model.resolutions], defaultResolution: model.defaultResolution } : {}),
      ...(durations ? { durations, defaultDuration: model.defaultDuration } : {}),
      ...(model.voices?.length ? { voices: [...model.voices] } : {}),
      ...(model.defaultVoice ? { defaultVoice: model.defaultVoice } : {}),
    },
    available,
    ...(available ? {} : {
      unavailableReason: unavailableReason ?? 'This Aiapbot model is not in the live catalog.',
      disabledReason: unavailableReason ?? 'This Aiapbot model is not in the live catalog.',
    }),
  };
}

const STUDIO_MODALITIES = new Set<AiapbotModality>(['text', 'image', 'video', 'audio']);

function catalogString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function studioModality(value: unknown): AiapbotModality | undefined {
  const modality = catalogString(value).toLowerCase();
  return STUDIO_MODALITIES.has(modality as AiapbotModality) ? modality as AiapbotModality : undefined;
}

function displayModelName(id: string): string {
  return id.replace(/^lf\//, '');
}

function genericVideoModes(id: string, input: string): string[] {
  if (input) {
    const modes = ['text-to-video'];
    if (input.includes('image')) modes.push('image-to-video', 'first-last-frame');
    if (input.includes('video')) modes.push('video-to-video');
    if (input.includes('audio')) modes.push('lipsync');
    return modes;
  }
  if (/-t2v(?:$|[^a-z0-9])/i.test(id)) return ['text-to-video'];
  if (/-i2v(?:$|[^a-z0-9])/i.test(id)) return ['text-to-video', 'image-to-video'];
  return ['text-to-video', 'image-to-video', 'first-last-frame'];
}

function tierResolutions(value: unknown, includeEnhance = false): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const pattern = includeEnhance
    ? /^(?:(?:240|360|480|540|720|768|1080)p|[2468]k)$/i
    : /^(?:(?:480|720|768|1080)p|2k|4k)$/i;
  return Object.keys(value).filter((key) => pattern.test(key));
}

function inlineVoices(row: Record<string, unknown>): { voices?: string[]; defaultVoice?: string } {
  const asObj = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  const profile = asObj(row.integration_profile) ?? row;
  const params = asObj(profile.parameters) ?? asObj(row.parameters);
  const voice = asObj(params?.voice);
  const rawList = Array.isArray(row.voices) && row.voices.length ? row.voices : Array.isArray(voice?.enum) ? voice.enum : [];
  const voices = [...new Set(rawList.flatMap((v) => typeof v === 'string' && v.trim() ? [v.trim()] : []))];
  const defaultVoice = typeof voice?.default === 'string' && voice.default.trim() ? voice.default.trim() : undefined;
  return { ...(voices.length ? { voices } : {}), ...(defaultVoice ? { defaultVoice } : {}) };
}

export function genericAiapbotModel(id: string, modality: AiapbotModality, row: Record<string, unknown> = {}): AiapbotManifestModel {
  const input = catalogString(row.input_modality).toLowerCase();
  const inputModalities = input ? [...new Set(input.split(/[,;/\s]+/).filter(Boolean))] : undefined;
  if (modality === 'text' || modality === 'audio') {
    const voiceMeta = modality === 'audio' && !isAiapbotSeedAudioModel(id) ? inlineVoices(row) : {};
    const audioModes = modality === 'audio'
      ? (isAiapbotSeedAudioModel(id) ? ['text-to-music', 'text-to-sfx'] : ['text-to-speech'])
      : [];
    return {
      id,
      modality,
      displayName: displayModelName(id),
      supportedModes: audioModes,
      ...(inputModalities?.length ? { inputModalities } : {}),
      ...voiceMeta,
      pollBudgetMs: 120_000,
      aliases: [],
      priceLabel: AIAPBOT_PORTAL_PRICE_LABEL,
    };
  }
  if (modality === 'image') {
    const isUpscaleOnly = isAiapbotImageUpscaleModel(id)
      || (Boolean(inputModalities?.length) && inputModalities!.every((m) => m === 'image'));
    const modes = isUpscaleOnly ? ['upscale'] : ['text-to-image'];
    if (!isUpscaleOnly && input.includes('image')) modes.push('image-to-image');
    return {
      id,
      modality,
      displayName: displayModelName(id),
      supportedModes: modes,
      pollBudgetMs: 180_000,
      aliases: [],
      priceLabel: AIAPBOT_PORTAL_PRICE_LABEL,
    };
  }
  const isVideoEnhance = catalogString(row.model_role).toLowerCase() === 'video_enhance' || isAiapbotVideoUpscaleModel(id);
  if (isVideoEnhance) {
    const rawRes = Array.isArray(row.supported_resolutions)
      ? row.supported_resolutions.flatMap((v) => typeof v === 'string' && v.trim() ? [v.trim()] : [])
      : [];
    const listed = rawRes.length ? rawRes : tierResolutions(row.pricing_tiers, true);
    const resolutions = listed.length ? listed : ['720P', '1080P', '2K', '4K', '6K', '8K'];
    return {
      id,
      modality,
      displayName: displayModelName(id),
      supportedModes: ['upscale'],
      resolutions,
      defaultResolution: resolutions.find((item) => item.toLowerCase() === '1080p') ?? resolutions[0],
      pollBudgetMs: AIAPBOT_VIDEO_ENHANCE_POLL_BUDGET_MS,
      aliases: [],
      priceLabel: AIAPBOT_PORTAL_PRICE_LABEL,
    };
  }
  const seedance = /seedance/i.test(id);
  const listed = tierResolutions(row.pricing_tiers);
  const resolutions = listed.length ? listed : seedance ? ['480P', '720P', '1080P'] : [];
  return {
    id,
    modality,
    displayName: displayModelName(id),
    supportedModes: genericVideoModes(id, input),
    ...(resolutions.length ? {
      resolutions,
      defaultResolution: resolutions.find((item) => item.toLowerCase() === '720p') ?? resolutions[0],
    } : {}),
    durationMin: seedance ? 4 : 3,
    durationMax: seedance ? 30 : 15,
    defaultDuration: 5,
    pollBudgetMs: 360_000,
    aliases: [],
    priceLabel: AIAPBOT_PORTAL_PRICE_LABEL,
  };
}

function catalogRowEnabled(record: Record<string, unknown>): boolean {
  if (/production disabled/i.test(catalogString(record.description))) return false;
  return record.availability !== 'unavailable' && record.status !== 'disabled';
}

export function modelsFromCatalogRows(rows: readonly unknown[]): ModelDescriptor[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const id = catalogString(record.id);
    if (id.startsWith('lf/')) byId.set(id, record);
  }
  const models: ModelDescriptor[] = [];
  for (const known of AIAPBOT_PRODUCTION_MODELS) {
    const record = byId.get(known.id);
    if (record && catalogRowEnabled(record)) models.push(aiapbotModelDescriptor(known, true));
  }
  for (const [id, record] of byId) {
    if (aiapbotManifestModel(id) || !catalogRowEnabled(record)) continue;
    const modality = studioModality(record.output_modality);
    if (!modality) continue;
    models.push(aiapbotModelDescriptor(genericAiapbotModel(id, modality, record), true));
  }
  return models;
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
