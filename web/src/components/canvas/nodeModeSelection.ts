import { atlasUpscaler } from '../../../../shared/atlas-upscaler.ts';
import {
  isModelAvailable,
  modelMatchesMediaMode,
  openDesignModelSupportsRequest,
  pickPreferredOpenDesignModel,
  reconcileNodeParamsForModel,
  selectMediaModel,
} from '../../../../shared/model-capabilities.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../../../../shared/model-defaults.ts';
import { getModelPresentation } from '../../../../shared/model-presentation.ts';
import {
  normalizeAudioMode,
  normalizeImageMode,
  normalizeVideoMode,
} from '../../../../shared/node-validation.ts';
import { hasReadyAiapbotProvider } from '../../../../shared/aiapbot-models.ts'; import { isAllowedModelInMaasOnly } from '../../../../shared/maas-mode.ts';
import { modeSelectionCopy } from '../../i18n/mode-selection.ts';
import type {
  AccountStatus,
  CanvasDocument,
  CanvasNode,
  CanvasNodeData,
  ModelDescriptor,
  NodeType,
  ProviderConfig,
} from '../../../../shared/types.ts';

export interface ResolveNodeModeSwitchInput {
  nodeType: NodeType;
  nodeData: CanvasNodeData;
  modeId: string;
  models: readonly ModelDescriptor[];
  providers: readonly ProviderConfig[];
  accountStatus: AccountStatus | null | undefined;
  defaultModels?: Partial<Record<'text' | 'image' | 'video' | 'audio', string>>; maasOnly?: boolean;
}

const VIDEO_FALLBACK_MODEL_BY_MODE: Record<string, string> = {
  'text-to-video': 'minimax/h3-developer/text-to-video',
  'image-to-video': DEFAULT_MODEL_BY_MODALITY.video,
  'first-last-frame': 'black-forest-labs/flux-3/first-last-frame-to-video',
  'reference-to-video': 'minimax/h3-fast/reference-to-video',
  'video-extend': 'alibaba/happywan/video-extend',
  lipsync: 'veed/lipsync',
  upscale: 'atlascloud/video-upscaler',
};

const IMAGE_FALLBACK_MODEL_BY_MODE: Record<string, string> = {
  'text-to-image': DEFAULT_MODEL_BY_MODALITY.image,
  'image-to-image': 'google/nano-banana-3/edit',
  upscale: 'atlascloud/image-upscaler',
};

function hasAtlasCloudApiKey(providers: readonly ProviderConfig[]): boolean {
  return providers.some(
    (p) => p.kind === 'atlascloud' && p.enabled && Boolean(p.hasApiKey || p.apiKey?.trim()),
  );
}

export function findCurrentModelForNode(
  modality: 'image' | 'video' | 'audio',
  nodeData: Pick<CanvasNodeData, 'model' | 'providerId'>,
  models: readonly ModelDescriptor[],
): ModelDescriptor | undefined {
  const modelId = nodeData.model?.trim();
  if (!modelId) return undefined;
  const modalityModels = models.filter((m) => m.modality === modality);
  const lowerId = modelId.toLowerCase();
  const matches = (m: ModelDescriptor) =>
    m.id === modelId || Boolean(m.aliases?.some((a) => a.toLowerCase() === lowerId));

  if (nodeData.providerId) {
    const scoped = modalityModels.find((m) => m.providerId === nodeData.providerId && matches(m));
    if (scoped) return scoped;
  }
  return modalityModels.find(matches);
}

export function modelSupportsMode(
  model: ModelDescriptor,
  modality: 'image' | 'video' | 'audio',
  normalizedMode: string,
): boolean {
  if (modality === 'image' || modality === 'video') {
    if (atlasUpscaler(model)) return normalizedMode === 'upscale';
    if (model.providerKind === 'opendesign-account') {
      return openDesignModelSupportsRequest(model, modality, { mode: normalizedMode });
    }
    return modelMatchesMediaMode(model, modality, normalizedMode);
  }
  return modelMatchesMediaMode(model, 'audio', normalizedMode);
}

export function isModelReadyForCurrentAccount(
  model: ModelDescriptor,
  providers: readonly ProviderConfig[],
  accountStatus: AccountStatus | null | undefined,
): boolean {
  if (!isModelAvailable(model)) return false;
  if (accountStatus?.signedIn && !hasAtlasCloudApiKey(providers) && model.providerKind === 'atlascloud') {
    return false;
  }
  return true;
}

const STRICT_VIDEO_TASK_MODES = new Set(['video-extend', 'lipsync', 'upscale']);

export function isStrictVideoTaskMode(mode?: string): boolean {
  if (!mode) return false;
  return STRICT_VIDEO_TASK_MODES.has(normalizeVideoMode(mode));
}

export interface NodeMediaInputSummary {
  imageCount: number;
  videoCount: number;
  audioCount: number;
}

export function countNodeMediaInputs(
  canvas: CanvasDocument | undefined,
  node: CanvasNode,
): NodeMediaInputSummary {
  let imageCount = 0;
  let videoCount = 0;
  let audioCount = 0;

  for (const asset of node.data.inputAssets ?? []) {
    if (asset.kind === 'image') imageCount += 1;
    else if (asset.kind === 'video') videoCount += 1;
    else if (asset.kind === 'audio') audioCount += 1;
  }

  if (canvas) {
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    for (const edge of canvas.edges) {
      if (edge.target !== node.id) continue;
      const source = byId.get(edge.source);
      if (!source) continue;
      if (source.type === 'image' || source.type === 'stage3d') imageCount += 1;
      else if (source.type === 'video' || source.type === 'editor') videoCount += 1;
      else if (source.type === 'audio') audioCount += 1;
    }
  }

  return { imageCount, videoCount, audioCount };
}

export function getGenerationModeLabel(modeId: string, isZh: boolean): string {
  return modeSelectionCopy(isZh).labels[modeId] ?? modeId;
}

export interface VideoModelSelectionPlan {
  compatible: boolean;
  currentMode: string;
  targetMode: string;
  modeChanged: boolean;
  incompatibilityNote?: string;
  switchActionLabel?: string;
  toastMessage?: string;
}

export function resolveVideoModelSelectionPlan({
  model,
  currentMode: rawCurrentMode,
  media,
  isZh,
}: {
  model: ModelDescriptor;
  currentMode: string;
  media: NodeMediaInputSummary;
  isZh: boolean;
}): VideoModelSelectionPlan {
  const currentMode = normalizeVideoMode(rawCurrentMode);
  if (modelSupportsMode(model, 'video', currentMode)) {
    return {
      compatible: true,
      currentMode,
      targetMode: currentMode,
      modeChanged: false,
    };
  }

  let priorities: string[];
  if (media.videoCount > 0) {
    priorities = [
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
      'reference-to-video',
      'image-to-video',
      'first-last-frame',
      'text-to-video',
    ];
  } else if (media.imageCount >= 2) {
    priorities = [
      'first-last-frame',
      'image-to-video',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (media.imageCount === 1) {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (
    currentMode === 'reference-to-video' ||
    currentMode === 'first-last-frame' ||
    currentMode === 'image-to-video'
  ) {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
    ];
  } else if (currentMode === 'video-to-video') {
    priorities = [
      'video-extend',
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'text-to-video',
      'lipsync',
      'upscale',
    ];
  } else {
    priorities = [
      'image-to-video',
      'first-last-frame',
      'reference-to-video',
      'video-to-video',
      'video-extend',
      'lipsync',
      'upscale',
      'text-to-video',
    ];
  }

  const targetMode =
    priorities.find(
      (candidate) => candidate !== currentMode && modelSupportsMode(model, 'video', candidate),
    ) ??
    (model.supportedModes?.[0] ? normalizeVideoMode(model.supportedModes[0]) : currentMode);

  const copy = modeSelectionCopy(isZh);
  const currentLabel = copy.labels[currentMode] ?? currentMode;
  const targetLabel = copy.labels[targetMode] ?? targetMode;
  const switchActionLabel = copy.switchAction(targetLabel);

  let incompatibilityNote: string;
  let toastMessage: string;

  if (targetMode === 'image-to-video' && media.imageCount === 1) {
    incompatibilityNote = copy.i2vSingleNote(currentLabel);
    toastMessage = copy.i2vSingleToast(model.displayName, targetLabel);
  } else if (targetMode === 'image-to-video' && media.imageCount >= 2) {
    incompatibilityNote = copy.i2vMultiNote(currentLabel);
    toastMessage = copy.i2vMultiToast(model.displayName, targetLabel);
  } else if (targetMode === 'first-last-frame' && media.imageCount >= 2) {
    incompatibilityNote = copy.flfMultiNote(currentLabel);
    toastMessage = copy.flfMultiToast(model.displayName, targetLabel);
  } else if (targetMode === 'first-last-frame' && media.imageCount === 1) {
    incompatibilityNote = copy.flfSingleNote(currentLabel);
    toastMessage = copy.flfSingleToast(model.displayName, targetLabel);
  } else if (targetMode === 'text-to-video' && (media.imageCount > 0 || media.videoCount > 0)) {
    incompatibilityNote = copy.t2vIgnoreNote(currentLabel);
    toastMessage = copy.t2vIgnoreToast(model.displayName, targetLabel);
  } else {
    incompatibilityNote = copy.genericNote(currentLabel, targetLabel);
    toastMessage = copy.genericToast(model.displayName, targetLabel);
  }

  return {
    compatible: false,
    currentMode,
    targetMode,
    modeChanged: targetMode !== currentMode,
    incompatibilityNote,
    switchActionLabel,
    toastMessage,
  };
}

export function buildModeSwitchAutoModelToast({
  nodeType,
  modeId,
  previousModelId,
  previousModel,
  nextModelId,
  nextProviderId,
  models,
  isZh,
}: {
  nodeType: NodeType;
  modeId: string;
  previousModelId?: string;
  previousModel?: ModelDescriptor;
  nextModelId?: string;
  nextProviderId?: string;
  models: readonly ModelDescriptor[];
  isZh: boolean;
}): string | undefined {
  if (nodeType !== 'image' && nodeType !== 'video' && nodeType !== 'audio') return undefined;
  if (!nextModelId || !previousModelId || nextModelId === previousModelId) return undefined;

  const normalizedMode =
    nodeType === 'video'
      ? normalizeVideoMode(modeId)
      : nodeType === 'image'
        ? normalizeImageMode(modeId)
        : normalizeAudioMode(modeId);
  const nextModel = findCurrentModelForNode(
    nodeType,
    { model: nextModelId, providerId: nextProviderId },
    models,
  );
  const prevName = previousModel?.displayName ?? previousModelId;
  const nextName = nextModel?.displayName ?? nextModelId;
  const copy = modeSelectionCopy(isZh);
  const modeLabel = copy.labels[normalizedMode] ?? normalizedMode;
  if (previousModel && modelSupportsMode(previousModel, nodeType, normalizedMode)) {
    return copy.autoMatchedToast(modeLabel, nextName);
  }
  return copy.autoFallbackToast(prevName, modeLabel, nextName);
}

export function reconcileVideoAudioPatch(model?: ModelDescriptor): Partial<Pick<CanvasNodeData, 'generateAudio'>> {
  if (!model || model.modality !== 'video') return {};
  const audioCap = getModelPresentation(model).audioCapability;
  if (audioCap === 'always-on') return { generateAudio: true };
  if (audioCap === 'unsupported') return { generateAudio: false };
  return {};
}

export function resolveNodeModeSwitchPatch({
  nodeType, nodeData, modeId, models, providers, accountStatus, defaultModels, maasOnly,
}: ResolveNodeModeSwitchInput): Partial<CanvasNodeData> {
  const effectiveMaasOnly = maasOnly ?? (!providers.some((p) => p.kind === 'opendesign-account' || p.kind === 'atlascloud') && providers.some((p) => p.kind === 'aiapbot'));
  const allowModel = (m: ModelDescriptor) => !effectiveMaasOnly || isAllowedModelInMaasOnly(m, providers);
  if (nodeType === 'audio') {
    const targetMode = normalizeAudioMode(modeId);
    const audioTrackKind: CanvasNodeData['audioTrackKind'] =
      targetMode === 'text-to-sfx' ? 'sfx' : targetMode === 'text-to-music' ? 'bgm' : 'voiceover';
    const patch: Partial<CanvasNodeData> = { mode: targetMode, audioTrackKind };

    const currentModel = findCurrentModelForNode('audio', nodeData, models);
    let targetModel = currentModel && allowModel(currentModel) && isModelReadyForCurrentAccount(currentModel, providers, accountStatus) && modelSupportsMode(currentModel, 'audio', targetMode) ? currentModel : undefined;

    if (!targetModel) {
      const matching = models.filter((m) => m.modality === 'audio' && allowModel(m) && modelSupportsMode(m, 'audio', targetMode));
      const picked = selectMediaModel(
        matching,
        [...providers],
        effectiveMaasOnly ? false : accountStatus?.signedIn,
        'audio',
        defaultModels?.audio,
        targetMode,
      );
      patch.model = picked?.id;
      patch.providerId = picked?.providerId;
      targetModel = picked;
    }

    if (targetMode !== 'text-to-speech' || !targetModel) {
      patch.voiceId = undefined;
      patch.speakerVoice = undefined; patch.voiceSource = undefined;
    } else {
      Object.assign(
        patch,
        reconcileNodeParamsForModel('audio', { ...nodeData, ...patch }, targetModel),
      );
    }

    return patch;
  }

  if (nodeType === 'image' || nodeType === 'video') {
    const modality = nodeType;
    const targetMode =
      nodeType === 'image' ? normalizeImageMode(modeId) : normalizeVideoMode(modeId);
    const patch: Partial<CanvasNodeData> = { mode: targetMode };

    const currentModel = findCurrentModelForNode(modality, nodeData, models);
    const modalityModels = models.filter((m) => m.modality === modality);
    const atlasHasKey = hasAtlasCloudApiKey(providers);
    const aiapbotReady = hasReadyAiapbotProvider(providers);
    const odEnabled = !effectiveMaasOnly && Boolean(
      accountStatus?.signedIn &&
        providers.some((p) => p.kind === 'opendesign-account' && p.enabled),
    );
    const preferOpenDesign =
      odEnabled && ((!atlasHasKey && !aiapbotReady) || currentModel?.providerKind === 'opendesign-account');

    let targetModel = currentModel && allowModel(currentModel) && isModelReadyForCurrentAccount(currentModel, providers, accountStatus) && modelSupportsMode(currentModel, modality, targetMode) ? currentModel : undefined;

    if (!targetModel) {
      let picked: ModelDescriptor | undefined;
      if (preferOpenDesign) {
        picked = pickPreferredOpenDesignModel(modality, modalityModels.filter((m) => m.providerKind === 'opendesign-account'), { mode: targetMode, preferredModelId: defaultModels?.[modality] });
      }
      if (!picked) {
        const modeMatching = modalityModels.filter((m) => allowModel(m) && modelSupportsMode(m, modality, targetMode));
        picked = selectMediaModel(modeMatching, [...providers], effectiveMaasOnly ? false : accountStatus?.signedIn, modality, defaultModels?.[modality], targetMode);
      }

      if (picked) {
        patch.model = picked.id;
        patch.providerId = picked.providerId;
        targetModel = picked;
      } else if (effectiveMaasOnly) {
        patch.model = undefined; patch.providerId = undefined;
      } else {
        const fallbackId = nodeType === 'video' ? VIDEO_FALLBACK_MODEL_BY_MODE[targetMode] : IMAGE_FALLBACK_MODEL_BY_MODE[targetMode];
        if (fallbackId) {
          patch.model = fallbackId; patch.providerId = 'atlascloud'; targetModel = modalityModels.find((m) => m.id === fallbackId);
        }
      }
    }

    if (targetModel) {
      Object.assign(
        patch,
        reconcileNodeParamsForModel(nodeType, { ...nodeData, ...patch }, targetModel),
      );
      if (nodeType === 'video') Object.assign(patch, reconcileVideoAudioPatch(targetModel));
    }

    return patch;
  }

  return { mode: modeId };
}
