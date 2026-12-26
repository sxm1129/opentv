import {
  aiapbotDefaultVideoResolution,
  aiapbotProviderReady,
  defaultAiapbotTextModel,
  defaultAiapbotVisionTextModel,
} from '../../shared/aiapbot-models.ts';
import { isExternalCloudModelPrefix } from '../../shared/maas-mode.ts';
import { canonicalizeVideoMode, isModelAvailable } from '../../shared/model-capabilities.ts';
import type { CanvasNode, ModelDescriptor } from '../../shared/types.ts';
import { aiapbotUndeclaredImageAspectRatios } from '../providers/aiapbot-image-tables.ts';
import { adaptationMessagesHaveMedia, adaptationMessagesHaveVideo } from '../providers/aiapbot-adaptation.ts';
import type { OpenDesignChatMessage } from '../providers/opendesign.ts';
import type { ProviderService } from '../providers/store.ts';
import { READER } from './episode-video.ts';

export function isAiapbotModelId(modelId: string | undefined): boolean {
  return Boolean(modelId && /^lf\//i.test(modelId.trim()));
}

function supportsAdaptI2v(model: ModelDescriptor): boolean {
  return !model.supportedModes?.length || model.supportedModes.some((mode) => canonicalizeVideoMode(mode) === 'image-to-video');
}

export function sanitizeAdaptVideoModel(modelId: string | undefined, maasOnly: boolean): string | undefined {
  const trimmed = modelId?.trim();
  if (!trimmed) return undefined;
  return maasOnly && isExternalCloudModelPrefix(trimmed) ? undefined : trimmed;
}

export function pickAdaptVideoModel(
  kind: 'comic-drama' | 'short-drama',
  videoModels: readonly ModelDescriptor[],
  fallback?: string,
  maasOnly = false,
): string {
  const aiapbotVideos = videoModels.filter(
    (m) => (m.providerKind === 'aiapbot' || isAiapbotModelId(m.id)) && isModelAvailable(m),
  );
  if (aiapbotVideos.length > 0) {
    const i2v = aiapbotVideos.filter(supportsAdaptI2v);
    const pool = i2v.length > 0 ? i2v : aiapbotVideos;
    if (kind === 'comic-drama') {
      const seedance = pool.find((m) => /seedance/i.test(m.id));
      if (seedance) return seedance.id;
    }
    const h3 = pool.find((m) => m.id === 'lf/minimax-h3');
    if (h3) return h3.id;
    const happywan = pool.find((m) => m.id === 'lf/happywan');
    if (happywan) return happywan.id;
    return pool[0]!.id;
  }
  const safeFallback = sanitizeAdaptVideoModel(fallback, maasOnly);
  if (safeFallback) return safeFallback;
  if (maasOnly) return 'lf/minimax-h3';
  return kind === 'comic-drama' ? 'opendesign:doubao-seedance-2-5-flash-261115' : 'opendesign:happywan';
}

export async function listAdaptVideoModels(providers: ProviderService): Promise<ModelDescriptor[]> {
  if (!providers.listModels) return [];
  try {
    return await providers.listModels({ modality: 'video' });
  } catch {
    // fail-open: catalog unavailability falls back to static adaptation defaults.
    return [];
  }
}

export async function listAdaptMediaModels(
  providers: ProviderService,
  imageModelId: string,
  audioModelId: string,
): Promise<{ image?: ModelDescriptor; audio?: ModelDescriptor }> {
  if (!providers.listModels || (!isAiapbotModelId(imageModelId) && !isAiapbotModelId(audioModelId))) return {};
  const [images, audios] = await Promise.all([
    // fail-open: media catalog lookup failure falls back to static Aiapbot aspect tables.
    isAiapbotModelId(imageModelId) ? providers.listModels({ modality: 'image' }).catch(() => []) : Promise.resolve([]),
    // fail-open: audio catalog lookup failure skips optional voice pre-assignment.
    isAiapbotModelId(audioModelId) ? providers.listModels({ modality: 'audio' }).catch(() => []) : Promise.resolve([]),
  ]);
  return {
    image: images.find((m) => m.id === imageModelId),
    audio: audios.find((m) => m.id === audioModelId),
  };
}

export async function resolveAdaptLlmCandidates(
  providers: ProviderService,
  models: readonly string[],
  messages: readonly OpenDesignChatMessage[],
): Promise<string[]> {
  if (models.some((id) => isAiapbotModelId(id))) return [...models];
  if (models.includes(READER) || adaptationMessagesHaveVideo(messages)) return [...models];
  const listProviders = providers.listProviders?.bind(providers);
  if (!listProviders) return [...models];
  // fail-open: provider listing failure preserves original adaptation candidates.
  const all = await listProviders().catch(() => []);
  const aiapbot = all.find((p) => aiapbotProviderReady(p));
  if (!aiapbot) return [...models];
  const odEnabled = all.some((p) => p.enabled && p.kind === 'opendesign-account');
  if (odEnabled) {
    // fail-open: stay on OpenDesign candidates when account status cannot confirm signed-out without error.
    const account = await providers.getAccountStatus?.(false).catch(() => null);
    if (!account || account.signedIn || account.error) return [...models];
  }
  // fail-open: catalog listing failure falls back to single candidate probe in runAdaptationText.
  const catalog = await providers.listModels?.({ providerId: aiapbot.id, modality: 'text' }).catch(() => []) ?? [];
  const hasMedia = adaptationMessagesHaveMedia(messages);
  const primary = hasMedia
    ? defaultAiapbotVisionTextModel(catalog, isModelAvailable)
    : defaultAiapbotTextModel(catalog, isModelAvailable);
  const secondary = hasMedia
    ? catalog.find((m) => m.modality === 'text' && m.providerKind === 'aiapbot' && isModelAvailable(m) && m.categories.includes('VISION') && m.id !== primary?.id)
      ?? defaultAiapbotTextModel(catalog, isModelAvailable)
    : defaultAiapbotTextModel(catalog, isModelAvailable);
  const picked = [primary?.id, secondary?.id].filter((id): id is string => Boolean(id));
  const unique = [...new Set(picked)];
  return unique.length ? unique : models.slice(0, 1);
}

export function formatAdaptationModelUsed(
  res: { modelId?: string },
  requestedModel: string,
): string {
  const actual = typeof res.modelId === 'string' ? res.modelId.trim() : '';
  if (isAiapbotModelId(actual)) return actual;
  if (isAiapbotModelId(requestedModel)) return requestedModel.trim();
  return `opendesign:${requestedModel}`;
}

export function reconcileAdaptNodesForAiapbot(
  nodes: CanvasNode[],
  models: { image?: ModelDescriptor; video?: ModelDescriptor; audio?: ModelDescriptor },
): void {
  const { image: imageModel, video: videoModel, audio: audioModel } = models;
  for (const node of nodes) {
    const modelId = node.data.model?.trim() ?? '';
    if (!isAiapbotModelId(modelId)) continue;
    node.data.providerId = 'aiapbot';
    if (node.type === 'image') {
      const allowed = imageModel?.id === modelId && imageModel.capabilities?.aspectRatios?.length
        ? imageModel.capabilities.aspectRatios
        : aiapbotUndeclaredImageAspectRatios(modelId) ?? ['auto'];
      const current = node.data.aspectRatio?.trim();
      if (!current || (current !== 'auto' && !allowed.includes(current))) {
        node.data.aspectRatio = 'auto';
      }
    } else if (node.type === 'video') {
      const res = aiapbotDefaultVideoResolution(videoModel, node.data.resolution ?? '720p')
        ?? (!node.data.resolution ? videoModel?.capabilities?.defaultResolution : undefined);
      if (res) node.data.resolution = res;
    } else if (node.type === 'audio' && !node.data.voiceId && audioModel?.id === modelId && audioModel.capabilities?.voices?.length) {
      const fallbackVoice = audioModel.capabilities.defaultVoice ?? audioModel.capabilities.voices[0];
      if (fallbackVoice) {
        node.data.voiceId = fallbackVoice;
        node.data.speakerVoice = fallbackVoice;
      }
    }
  }
}
