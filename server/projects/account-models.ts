import {
  accountCandidates,
  accountModality,
  matchAccountPreset,
  missingAccountModelMessage,
  missingAccountRequirement,
  requiresSpecializedModel,
  resolveUnsupportedMediaFallback,
  templateReferenceCount,
} from '../../shared/account-models.ts';
import { isArkProvider, missingArkKey, requiresCompatibleKey } from '../../shared/compatible-provider.ts';
import { compatibleImageSpec } from '../../shared/ark-image.ts';
import {
  canonicalizeAudioRequest,
  inferModeFromModelId,
  isModelAvailable,
  openDesignModelSupportsRequest,
  pickPreferredOpenDesignModel,
  reconcileNodeParamsForModel,
  speechVoicePatch,
} from '../../shared/model-capabilities.ts';
import { getSpeechVoices, resolveSpeechVoice, speechVoiceState } from '../../shared/speech-voices.ts';
import { CURATED_MODELS, findCuratedModel, resolveModelAlias } from '../../shared/model-presets.ts';
import type { CanvasDocument, CanvasNode, CanvasNodeData, ModelDescriptor, ModelModality, NodeType, ProviderConfig } from '../../shared/types.ts';
import { mediaRequest, missingMediaModel, type MediaRequest } from '../providers/media-model.ts';
import { MissingProviderCredentialsError, ModelUnavailableError, ProviderService } from '../providers/store.ts';
import { ProjectStore, type CanvasWriteOptions } from './store.ts';

export interface BlockedNode {
  nodeId: string;
  label: string;
  modality: ModelModality;
  reason: string;
}

async function loadMedia(service: ProviderService, providers: ProviderConfig[], inputs: Partial<CanvasNodeData>[], account?: ModelDescriptor[]) {
  const requests: MediaRequest[] = [];
  for (const data of inputs) {
    if (data?.type !== 'image' && data?.type !== 'video' && data?.type !== 'audio') continue;
    const request = mediaRequest(providers, data.type, data.model, data.providerId);
    if (request) requests.push(request);
  }
  return service.mediaCatalog(requests, undefined, account);
}

export async function normalizeCanvasMedia(service: ProviderService, nodes: CanvasNode[]) {
  const legacy = nodes.filter(({ type, data }) => ['image', 'video', 'audio'].includes(type) &&
    typeof data.model === 'string' && data.model.includes('/') && !findCuratedModel(data.model) &&
    (!data.providerId || data.model.startsWith(`${data.providerId}/`)));
  if (!legacy.length) return;
  const providers = await service.listProviders();
  const prefixed = legacy.flatMap(({ type, data }) => {
    const request = mediaRequest(providers, type, data.model, data.providerId);
    return request?.prefix ? [{ type, data, request }] : [];
  });
  const select = await service.mediaCatalog(prefixed.map(item => item.request));
  for (const { type, data, request } of prefixed) {
    const match = select(type, request);
    if (!match.conflict) Object.assign(data, { providerId: match.providerId, model: match.model });
  }
}

// Take one snapshot before entering a canvas mutation. Never run or change existing nodes.
export async function loadGraphModels(
  service: ProviderService,
  inputs: Partial<CanvasNodeData>[] = [],
  opts: { allowFallbackOnly?: boolean } = {},
) {
  const providers = await service.listProviders();
  const hasOpenDesignProvider = providers.some(p => p.kind === 'opendesign-account' && p.enabled);
  const atlasHasKey = providers.some(p => p.kind === 'atlascloud' && p.enabled && p.hasApiKey);
  const wantsOpenDesignPin = inputs.some(
    data => typeof data?.model === 'string' && data.model.trim().startsWith('opendesign:'),
  );
  const signedIn =
    hasOpenDesignProvider && (!atlasHasKey || wantsOpenDesignPin)
      ? (await service.getAccountStatus()).signedIn
      : false;
  const account = !atlasHasKey && hasOpenDesignProvider && signedIn;
  const loadAccountCatalog = account || (hasOpenDesignProvider && signedIn && wantsOpenDesignPin);
  if (!loadAccountCatalog && !inputs.length && !opts.allowFallbackOnly) return;
  const { models, warnings } = opts.allowFallbackOnly
    ? await service.listModelsWithWarnings()
    : loadAccountCatalog
      ? await service.listModelsWithWarnings({ providerId: 'opendesign-account' })
      : { models: [], warnings: [] };
  const hasCatalogFailureForModality = (modality: ModelModality) =>
    warnings.some(
      w =>
        (w.code === 'provider_catalog_failed' ||
          (modality === 'text' ? w.code === 'text_catalog_failed' : w.code === 'media_catalog_failed')) &&
        (!w.modality || w.modality === modality),
    );
  const select = await loadMedia(service, providers, inputs, loadAccountCatalog ? models : undefined);
  const defaults = account ? (await service.getUserSettings()).defaultModels : undefined;

  function bind(type: NodeType, data: Partial<CanvasNodeData>, allowAlternative = true, allowUnsupportedExternal = false) {
    if (type === 'audio' && data.providerId) {
      const provider = providers.find(item => item.id === data.providerId);
      if (provider?.kind === 'openai-compatible' || isArkProvider(data.providerId, '')) {
        const request = mediaRequest(providers, type, data.model, data.providerId);
        const entry = request && select(type, request).entry;
        if (isModelAvailable(entry) && entry) {
          if (getSpeechVoices(entry).length) Object.assign(data, reconcileNodeParamsForModel(type, data, entry));
        } else if (isArkProvider(data.providerId, provider?.baseUrl ?? '') || entry?.available === false) {
          data.model = undefined;
        }
        return;
      }
    }
    if (!account) {
      if (
        allowUnsupportedExternal &&
        allowAlternative &&
        (type === 'image' || type === 'video') &&
        !hasCatalogFailureForModality(type)
      ) {
        const fallback = resolveUnsupportedMediaFallback(type, data, {
          models,
          providers,
          signedIn,
          allowAtlasCloudProvider: true,
        });
        if (fallback) Object.assign(data, fallback);
      }
      return;
    }
    const modality = accountModality(type, data);
    if (!modality) return;
    const candidates = accountCandidates(models, modality, data);
    const requested = data.model?.trim() ?? '';
    // Never silently replace an explicit opendesign:* pin if missing from the current workspace catalog.
    if (requested.startsWith('opendesign:')) {
      const exact = candidates.find(
        m => m.id === requested || m.aliases?.some(alias => alias.toLowerCase() === requested.toLowerCase()),
      );
      if (!exact) return;
      Object.assign(data, { model: exact.id, providerId: exact.providerId });
      if (type === 'audio' && exact.categories.includes('TEXT-TO-SPEECH') && !getSpeechVoices(exact).length) return;
      Object.assign(data, reconcileNodeParamsForModel(type, data, exact));
      return;
    }
    const match = modality === 'audio' && !allowAlternative
      ? candidates.find(model => model.id === requested && model.providerId === data.providerId)
      : matchAccountPreset(requested, modality, candidates, data.mode);
    // Only substitute a different family for new Atlas presets (or unsupported template models when allowed),
    // and never substitute from an incomplete/stale catalog when a provider/media catalog warning is active.
    if (!match && (!allowAlternative || requiresSpecializedModel(data) || hasCatalogFailureForModality(modality))) return;
    if (!match && requested && (modality === 'audio' || (!allowUnsupportedExternal && data.providerId !== 'atlascloud' && !findCuratedModel(requested)))) return;
    const target =
      match ??
      (modality === 'image' || modality === 'video'
        ? pickPreferredOpenDesignModel(modality, candidates, {
            preferredModelId: defaults?.[modality],
            mode: data.mode,
          })
        : candidates.find(m => m.id === defaults?.[modality]) ??
          candidates.find(m => m.isDefault) ??
          candidates[0]);
    if (!target) return;
    Object.assign(data, { model: target.id, providerId: target.providerId });
    if (!match && target.id !== requested && typeof data.label === 'string' && data.label.trim()) {
      const suffixRe = /\s*[·・-]\s*(?:MiniMax\s+H3(?:\s*Dev)?|H3(?:\s*Dev)?|HappyWan|Magi-?2|Seedance(?:\s*2\.5(?:\s*Flash)?)?|Nano\s*Banana\s*\d?)$/i;
      if (suffixRe.test(data.label)) {
        data.label = data.label.replace(suffixRe, ` · ${target.displayName}`);
      }
    }
    if (type === 'audio' && target.categories.includes('TEXT-TO-SPEECH') && !getSpeechVoices(target).length) return;
    Object.assign(data, reconcileNodeParamsForModel(type, data, target));
  }

  function bindTemplate(canvas: Pick<CanvasDocument, 'nodes' | 'edges'>) {
    let changed = false;
    for (const node of canvas.nodes) {
      const { type, data } = node;
      if (type !== 'image' && type !== 'video' && type !== 'audio') continue;
      const referenceCount = templateReferenceCount(canvas, node);
      if (type === 'audio' || referenceCount > 1) {
        if (hasCatalogFailureForModality(type)) continue;
        const patch = resolveUnsupportedMediaFallback(type, data, {
          models, providers, signedIn, referenceCount, allowAtlasCloudProvider: true,
        });
        if (patch) {
          Object.assign(data, patch);
          changed = true;
        }
      } else {
        const { model, providerId } = data;
        bind(type, data, true, true);
        if (data.model !== model || data.providerId !== providerId) changed = true;
      }
    }
    return changed;
  }

  function report(nodes: CanvasNode[]) {
    const blockedNodes: BlockedNode[] = [];
    function checkVoice(nodeId: string, data: CanvasNodeData, model: ModelDescriptor) {
      if (model.modality !== 'audio' || !model.categories.includes('TEXT-TO-SPEECH')) return;
      if (speechVoiceState(model, data).blocked) {
        blockedNodes.push({
          nodeId, label: data.label, modality: 'audio',
          reason: 'Choose a supported voice for this shot before generating. 请为本镜选择可用音色后再生成。',
        });
      }
    }
    for (const { id, type, data } of nodes) {
      const request = (type === 'image' || type === 'video' || type === 'audio') && mediaRequest(providers, type, data.model, data.providerId);
      if (request) {
        const media = select(type, request);
        if (!isModelAvailable(media.entry)) {
          // For signed-in OpenDesign accounts with a bare (provider-less) template image/video model,
          // let unresolved preset/template models fall through to the OpenDesign catalog guidance below.
          if (account && type !== 'audio' && !request.providerId && !request.prefix) {
            // fall through to account catalog reporting
          } else {
          const targetProviderId = media.providerId ?? request.providerId;
          const targetProvider = targetProviderId
            ? providers.find(provider => provider.id === targetProviderId)
            : undefined;
          const isArkAudio = type === 'audio' && isArkProvider(targetProviderId ?? '', targetProvider?.baseUrl ?? '');
          const compatNeedsKey =
            !isArkAudio &&
            targetProvider?.kind === 'openai-compatible' &&
            requiresCompatibleKey(targetProvider.id, targetProvider.baseUrl ?? '');
          const missingCompatKey = Boolean(compatNeedsKey && !targetProvider?.hasApiKey);
          const disabledCompat = Boolean(!isArkAudio && targetProvider?.kind === 'openai-compatible' && !targetProvider.enabled && !missingCompatKey);
          blockedNodes.push({
            nodeId: id,
            label: data.label,
            modality: type as ModelModality,
            reason: missingArkKey(providers, type, media.model, media.providerId)
              ? '请在模型供应商设置中启用火山方舟（Volcengine Ark）并配置 API Key。'
              : missingCompatKey && targetProvider
                ? `${targetProvider.name} API key is missing. 请在模型供应商设置中启用 ${targetProvider.name} 并配置 API Key。`
                : disabledCompat && targetProvider
                  ? `${targetProvider.name} is disabled. 请在模型供应商设置中启用 ${targetProvider.name}。`
                  : missingMediaModel(media.providerId, type, media.model),
          });
          continue;
          }
        } else if (type === 'audio' && media.entry) {
          checkVoice(id, data, media.entry);
          continue;
        } else if (type === 'image' && media.entry?.providerKind === 'openai-compatible') {
          const baseUrl = providers.find(provider => provider.id === media.providerId)?.baseUrl ?? '';
          const { error } = compatibleImageSpec(media.entry.providerId, baseUrl, media.entry, data);
          if (error) blockedNodes.push({ nodeId: id, label: data.label, modality: type, reason: error });
          continue;
        } else {
          continue;
        }
      }
      const modality = accountModality(type, data);
      if (!modality) continue;
      const requestedModel = data.model?.trim() ?? '';
      if (requestedModel.startsWith('opendesign:') && loadAccountCatalog) {
        const warning = warnings.find(w =>
          modality === 'text' ? w.code !== 'media_catalog_failed' : w.code === 'media_catalog_failed',
        );
        if (warning) continue;
        const exact = models.find(
          m =>
            m.providerKind === 'opendesign-account' &&
            (m.id === requestedModel ||
              m.aliases?.some(alias => alias.toLowerCase() === requestedModel.toLowerCase())),
        );
        if (!exact || exact.modality !== modality || !isModelAvailable(exact)) {
          const candidates = accountCandidates(models, modality, data);
          if (!candidates.length) {
            blockedNodes.push({
              nodeId: id,
              label: data.label,
              modality,
              reason: missingAccountModelMessage(modality, false),
            });
          } else {
            const suggestionsEn = candidates.slice(0, 3).map(m => `${m.displayName} (${m.id})`).join(', ');
            const suggestionsZh = candidates.slice(0, 3).map(m => `${m.displayName} (${m.id})`).join('、');
            blockedNodes.push({
              nodeId: id,
              label: data.label,
              modality,
              reason: `Model "${requestedModel}" is not available in the current OpenDesign workspace catalog (available: ${suggestionsEn}). Switch to an available model or switch workspaces. 当前 OpenDesign 工作区目录不含模型「${requestedModel}」，请改选可用模型（如 ${suggestionsZh}）或切换有权限的工作区。`,
            });
          }
          continue;
        }
        if (
          modality !== 'text' &&
          !openDesignModelSupportsRequest(exact, modality, {
            mode: data.mode,
            audioTrackKind: data.audioTrackKind,
            allowUnadvertisedImageModes: true,
          })
        ) {
          blockedNodes.push({
            nodeId: id,
            label: data.label,
            modality,
            reason: missingAccountModelMessage('specialized', false),
          });
        } else if (type === 'audio') {
          checkVoice(id, data, exact);
        }
        continue;
      }
      if (!account) continue;
      const missing = missingAccountRequirement(modality, data, models, providers);
      if (!missing) {
        if (requestedModel && !requestedModel.startsWith('opendesign:')) {
          const candidates = accountCandidates(models, modality, data);
          if (
            !matchAccountPreset(requestedModel, modality, candidates, data.mode) &&
            !providers.some(
              (p) =>
                p.enabled &&
                p.kind === 'openai-compatible' &&
                Boolean(p.baseUrl?.trim()) &&
                (!requiresCompatibleKey(p.id, p.baseUrl ?? '') || Boolean(p.hasApiKey)),
            )
          ) {
            const suggestionsEn = candidates.slice(0, 3).map((m) => `${m.displayName} (${m.id})`).join(', ');
            const suggestionsZh = candidates.slice(0, 3).map((m) => `${m.displayName} (${m.id})`).join('、');
            blockedNodes.push({
              nodeId: id,
              label: data.label,
              modality,
              reason: candidates.length
                ? `Model "${requestedModel}" is not available in the current OpenDesign workspace catalog (available: ${suggestionsEn}). Switch to an available OpenDesign model or configure an AtlasCloud API key in Settings. 当前 OpenDesign 账号目录不含模型「${requestedModel}」且尚未配置 AtlasCloud API Key，请切换为可用模型（如 ${suggestionsZh}）或前往设置配置 AtlasCloud 密钥。`
                : missingAccountModelMessage(modality, false),
            });
          }
        }
        continue;
      }
      const warning = warnings.find(w => modality === 'text' ? w.code !== 'media_catalog_failed' : w.code === 'media_catalog_failed');
      const explicitMissingProvider =
        data.providerId && data.providerId !== 'opendesign-account'
          ? providers.find(provider => provider.id === data.providerId && (!provider.enabled || !provider.hasApiKey))
          : undefined;
      blockedNodes.push({
        nodeId: id,
        label: data.label,
        modality,
        reason:
          warning?.message ??
          missingAccountModelMessage(
            missing,
            false,
            explicitMissingProvider
              ? { name: explicitMissingProvider.name, disabled: !explicitMissingProvider.enabled && Boolean(explicitMissingProvider.hasApiKey) }
              : undefined,
          ),
      });
    }
    return blockedNodes.length ? { blockedNodes } : {};
  }
  return { bind, bindTemplate, report, select };
}

export async function bindNewNodeModel(
  service: ProviderService,
  nodeType: NodeType,
  dataPatch: Partial<CanvasNodeData>,
  options: { autoSelectVoice?: boolean; signal?: AbortSignal },
) {
  const routing = await loadGraphModels(service, [{ ...dataPatch, type: nodeType }]);
  const requestedModel = typeof dataPatch.model === 'string' ? dataPatch.model.trim() : '';
  const requestedProvider = typeof dataPatch.providerId === 'string' ? dataPatch.providerId.trim() : '';
  const binding = await service.resolveNodeModelBinding({
    graphMedia: routing?.select,
    nodeType,
    model: requestedModel || undefined,
    providerId: requestedProvider || undefined,
    mode: typeof dataPatch.mode === 'string' ? dataPatch.mode : undefined,
    audioTrackKind: audioTrackForBinding(dataPatch),
    aspectRatio: dataPatch.aspectRatio,
    resolution: dataPatch.resolution,
    durationSec: dataPatch.durationSec,
    generateAudio: dataPatch.generateAudio,
    imageInputCount: dataPatch.inputAssets?.filter(asset => asset.kind === 'image').length,
    hasFirstFrame: dataPatch.inputAssets?.some(asset => asset.kind === 'image' && asset.role !== 'reference' && asset.role !== 'end_frame'),
    hasLastFrame: dataPatch.inputAssets?.some(asset => asset.kind === 'image' && asset.role === 'end_frame'),
    hasReferenceImages: dataPatch.inputAssets?.some(asset => asset.kind === 'image' && asset.role === 'reference'),
  });
  if (binding.clearModel) {
    dataPatch.model = undefined;
    dataPatch.providerId = undefined;
  } else {
    if (binding.model !== undefined) dataPatch.model = binding.model;
    if (binding.providerId !== undefined) dataPatch.providerId = binding.providerId;
    if (binding.reconciledParams) Object.assign(dataPatch, binding.reconciledParams);
  }
  if (nodeType === 'audio' && (binding.model || binding.providerId)) routing?.bind(nodeType, dataPatch, false);
  if (nodeType === 'image') {
    await reconcileAiapbotImageAspect(service, undefined, dataPatch, dataPatch.aspectRatio !== undefined, options.signal);
  }
  if (requestedModel) {
    await assertAiapbotBoundModel(
      service, nodeType, requestedModel, requestedProvider || undefined, options.signal,
      { mode: typeof dataPatch.mode === 'string' ? dataPatch.mode : undefined, audioTrackKind: audioTrackForBinding(dataPatch) },
    );
  }
  if (options.autoSelectVoice && nodeType === 'audio' &&
      canonicalizeAudioRequest(dataPatch.mode, dataPatch.audioTrackKind) === 'text-to-speech') {
    const { model } = await service.resolveModel(dataPatch.model, 'audio', dataPatch.providerId, options.signal, {
      mode: dataPatch.mode, audioTrackKind: dataPatch.audioTrackKind,
    });
    const voice = selectQuickVoice(model, dataPatch);
    if (voice && !dataPatch.voiceId && !dataPatch.speakerVoice) {
      Object.assign(dataPatch, { voiceId: voice, speakerVoice: voice, voiceSource: 'default' });
    }
  }
  return routing;
}

// Only a new, one-shot voiceover opts into using the first choice when the
// catalog has no default. Never replace an explicit ID or reconfirm an old take.
export function selectQuickVoice(model: ModelDescriptor, data: Partial<CanvasNodeData>): string | undefined {
  const state = speechVoiceState(model, data);
  if (state.needsConfirmation) return undefined;
  if (state.requested && state.blocked && state.voices.length) {
    throw new Error(`Unsupported voice "${state.requested}" for ${model.id}. Supported voices: ${state.voices.join(', ')}`);
  }
  return state.voice ?? (!state.requested ? resolveSpeechVoice(model, state.voices[0]) : undefined);
}

export async function reconcileAiapbotImageAspect(
  service: ProviderService,
  current: Partial<CanvasNodeData> | undefined,
  patch: Partial<CanvasNodeData>,
  explicitAspect: boolean,
  signal?: AbortSignal,
) {
  if (explicitAspect || patch.mode === 'upscale' || current?.mode === 'upscale') return;
  const modelId = (typeof patch.model === 'string' ? patch.model : current?.model)?.trim() || '';
  const providerId = (typeof patch.providerId === 'string' ? patch.providerId : current?.providerId)?.trim() || '';
  if (!(providerId === 'aiapbot' || modelId.toLowerCase().startsWith('lf/'))) return;
  const aspect = patch.aspectRatio ?? current?.aspectRatio;
  try {
    const { model } = await service.resolveModel(modelId || undefined, 'image', providerId || undefined, signal, {
      mode: typeof patch.mode === 'string' ? patch.mode : current?.mode,
    });
    const allowed = model.capabilities?.aspectRatios;
    if (allowed?.length === 1 && allowed[0] === 'auto' && aspect !== 'auto') patch.aspectRatio = 'auto';
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    if (!(error instanceof MissingProviderCredentialsError) && !(error instanceof ModelUnavailableError)) throw error;
  }
}

export function audioTrackForBinding(data: Record<string, unknown>): CanvasNodeData['audioTrackKind'] {
  const role = data.audioTrackKind;
  if (role === 'voiceover' || role === 'bgm' || role === 'sfx') return role;
  if (!data.mode && (data.dialogueText || data.voiceId || data.speakerVoice)) return 'voiceover';
}

export function modelUpdateModes(
  node: CanvasNode,
  patch: Pick<CanvasNodeData, 'model' | 'mode' | 'audioTrackKind'>,
) {
  const { mode, audioTrackKind, model } = patch;
  if (node.type === 'audio' && (mode || audioTrackKind || (model !== undefined && model !== node.data.model))) {
    return { mode: mode?.trim() || canonicalizeAudioRequest(undefined, audioTrackKind), audioTrackKind };
  }
  return { previousModel: node.data.model, mode: mode ?? node.data.mode, audioTrackKind: audioTrackKind ?? node.data.audioTrackKind };
}

export type AudioModelSource = Partial<Pick<ProviderService, 'listModels'>>;

export async function prepareAudioModelUpdate(
  service: AudioModelSource,
  getCanvas: () => Promise<CanvasDocument>,
  nodeId: string,
  patch: Partial<CanvasNodeData>,
): Promise<{ canvasId?: string; models: ModelDescriptor[] }> {
  if (patch.model === undefined && patch.providerId === undefined && patch.activeTakeIndex === undefined) return { models: [] };
  const canvas = await getCanvas();
  const node = canvas.nodes.find(node => node.id === nodeId);
  const models = node?.type === 'audio' && service.listModels
    ? await service.listModels({ modality: 'audio', providerId: patch.providerId }).catch(() => []) // fail-open: optional audio model listing failure falls back to empty list
    : [];
  return { canvasId: canvas.id, models };
}

export function reconcileAudioNodeModelUpdate(
  current: Partial<CanvasNodeData>,
  patch: Partial<CanvasNodeData>,
  models: readonly ModelDescriptor[],
): void {
  const selected = patch.activeTakeIndex === undefined ? undefined
    : (patch.takeHistory ?? current.takeHistory)?.[patch.activeTakeIndex];
  const take = selected && (!selected.modelId || selected.modelId === (patch.model ?? current.model)) &&
    (!selected.providerId || selected.providerId === (patch.providerId ?? current.providerId)) ? selected : undefined;
  if (take && patch.model === current.model && !patch.providerId) patch.providerId = current.providerId;
  const role = take?.outputAssets?.[0]?.role;
  const requestedMode = canonicalizeAudioRequest(patch.mode, patch.audioTrackKind);
  const takeMode = role === 'voiceover' || role === 'bgm' || role === 'sfx' ? canonicalizeAudioRequest(undefined, role) : undefined;
  const voice = patch.voiceId ?? patch.speakerVoice ?? (requestedMode && takeMode && requestedMode !== takeMode ? undefined : take?.voiceId);
  if (typeof voice === 'string' || take) patch.voiceId = patch.speakerVoice = voice ?? '';
  const cleared = Object.hasOwn(patch, 'model') && patch.model === undefined;
  const modelChanged = patch.model !== undefined && patch.model !== current.model;
  const providerChanged = patch.providerId !== undefined && patch.providerId !== current.providerId;
  if (!cleared && !modelChanged && !providerChanged && !take && !requestedMode && voice === undefined) return;

  const id = resolveModelAlias(patch.model ?? current.model ?? '');
  const matches = models.filter(model => (!patch.providerId || model.providerId === patch.providerId) &&
    (model.id === id || model.aliases?.some(alias => alias.toLowerCase() === id.toLowerCase())));
  const target = matches.find(model => model.providerId === current.providerId) ?? matches[0] ??
    CURATED_MODELS.find(model => model.id === id && (!patch.providerId || model.providerId === patch.providerId));
  if (modelChanged && patch.providerId === undefined) {
    patch.providerId = target?.providerId ?? (id.startsWith('opendesign:') ? 'opendesign-account' : current.providerId);
  }
  let mode = requestedMode ?? takeMode;
  if (!mode && (modelChanged || providerChanged)) {
    const supported = target && ['text-to-music', 'text-to-sfx', 'text-to-speech']
      .filter(candidate => openDesignModelSupportsRequest(target, 'audio', { mode: candidate }));
    const currentMode = canonicalizeAudioRequest(current.mode, current.audioTrackKind);
    const inferred = inferModeFromModelId('audio', id);
    mode = canonicalizeAudioRequest(
      supported?.length === 1
        ? supported[0]
        : inferred ?? (supported?.length && (!currentMode || !supported.includes(currentMode)) ? supported[0] : undefined),
    );
  }
  if (mode) {
    patch.mode = mode;
    patch.audioTrackKind = mode === 'text-to-music' ? 'bgm' : mode === 'text-to-sfx' ? 'sfx' : 'voiceover';
  }
  Object.assign(patch, speechVoicePatch(current, patch, target));
}

function aiapbotBindingModality(nodeType: NodeType): ModelModality | undefined {
  if (nodeType === 'image' || nodeType === 'video' || nodeType === 'audio' || nodeType === 'text') return nodeType;
  if (nodeType === 'script' || nodeType === 'director') return 'text';
}

function isUnavailableTemplateBinding(error: unknown) {
  return error instanceof ModelUnavailableError || error instanceof MissingProviderCredentialsError;
}

async function applyAiapbotTemplateModel(
  service: ProviderService,
  node: CanvasNode,
  model: ModelDescriptor,
  providerId: string,
  mode?: string,
) {
  node.data.model = model.id;
  node.data.providerId = providerId;
  if (mode && !node.data.mode) node.data.mode = mode;
  if (node.type === 'image' || node.type === 'video') {
    Object.assign(node.data, reconcileNodeParamsForModel(node.type, node.data, model));
  }
  if (node.type === 'image') await reconcileAiapbotImageAspect(service, undefined, node.data, false);
  if (node.type === 'audio') {
    const voice = selectQuickVoice(model, { ...node.data, voiceId: undefined, speakerVoice: undefined, voiceSource: undefined, previousVoice: undefined });
    delete node.data.previousVoice;
    if (voice) {
      node.data.voiceId = voice;
      node.data.speakerVoice = voice;
      node.data.voiceSource = 'default';
    } else {
      delete node.data.voiceId;
      delete node.data.speakerVoice;
      delete node.data.voiceSource;
    }
  }
}

export async function rebindUnavailableTemplateModels(
  service: ProviderService,
  nodes: CanvasNode[],
): Promise<boolean> {
  const providers = await service.listProviders();
  if (!providers.some((provider) => provider.kind === 'aiapbot' && provider.enabled && provider.hasApiKey)) {
    return false;
  }
  let changed = false;
  for (const node of nodes) {
    const modality = aiapbotBindingModality(node.type);
    const requested = node.data.model?.trim() ?? '';
    if (!modality || !requested) continue;
    if (node.data.providerId === 'aiapbot' || requested.toLowerCase().startsWith('lf/')) continue;
    const mode = node.data.mode?.trim() || inferModeFromModelId(modality, requested);
    try {
      const resolved = await service.resolveModel(requested, modality, node.data.providerId, undefined, {
        mode, audioTrackKind: node.data.audioTrackKind,
      });
      if (resolved.provider.kind === 'aiapbot' && (resolved.model.id !== requested || node.data.providerId !== resolved.provider.id)) {
        await applyAiapbotTemplateModel(service, node, resolved.model, resolved.provider.id, mode);
        changed = true;
      }
      continue;
    } catch (error) {
      if (!isUnavailableTemplateBinding(error)) throw error;
    }
    try {
      const binding = await service.resolveNodeModelBinding({
        nodeType: node.type,
        mode,
        audioTrackKind: node.data.audioTrackKind,
        aspectRatio: node.data.aspectRatio,
        resolution: node.data.resolution,
        durationSec: node.data.durationSec,
        initializeVoice: node.type === 'audio',
      });
      if (!binding.model) continue;
      if (binding.reconciledParams) Object.assign(node.data, binding.reconciledParams);
      const { model, provider } = await service.resolveModel(binding.model, modality, binding.providerId, undefined, {
        mode: node.data.mode ?? mode, audioTrackKind: node.data.audioTrackKind,
      });
      await applyAiapbotTemplateModel(service, node, model, provider.id, mode);
      changed = true;
    } catch (error) {
      if (!isUnavailableTemplateBinding(error)) throw error;
    }
  }
  return changed;
}

export async function assertAiapbotBoundModel(
  service: ProviderService,
  nodeType: NodeType,
  model: string | undefined,
  providerId: string | undefined,
  signal?: AbortSignal,
  context?: { mode?: string; audioTrackKind?: CanvasNodeData['audioTrackKind'] },
) {
  const requestedModel = model?.trim() ?? '';
  const requestedProvider = providerId?.trim() ?? '';
  const modality = aiapbotBindingModality(nodeType);
  if (!requestedModel || !modality) return;
  if (!(requestedProvider === 'aiapbot' || requestedModel.toLowerCase().startsWith('lf/'))) return;
  try {
    await service.resolveModel(requestedModel, modality, requestedProvider || undefined, signal, context);
  } catch (error) {
    if (error instanceof ModelUnavailableError) {
      throw new ModelUnavailableError(error.modelId, `Aiapbot model ${error.modelId} is not available. Choose an available Aiapbot model.`);
    }
    throw error;
  }
}

let aiapbotBindingGuardInstalled = false;
const knownProviderServices = new Set<ProviderService>();

function rememberProviderService(service: ProviderService) {
  knownProviderServices.add(service);
}

async function readyAiapbotService(): Promise<ProviderService | undefined> {
  for (const service of knownProviderServices) {
    const providers = await service.listProviders();
    if (providers.some((provider) => provider.kind === 'aiapbot' && provider.enabled && provider.hasApiKey)) {
      return service;
    }
  }
}

async function assertCanvasAiapbotModelChanges(
  store: ProjectStore,
  projectId: string,
  canvasId: string | undefined,
  nextNodes: CanvasNode[] | undefined,
) {
  if (!nextNodes) return;
  const service = await readyAiapbotService();
  if (!service) return;
  const current = await store.getCanvas(projectId, canvasId);
  const previous = new Map(current.nodes.map((node) => [node.id, node]));
  for (const node of nextNodes) {
    const before = previous.get(node.id);
    if (before && before.data.model === node.data.model && before.data.providerId === node.data.providerId) continue;
    await assertAiapbotBoundModel(
      service, node.type, node.data.model, node.data.providerId, undefined,
      { mode: node.data.mode, audioTrackKind: node.data.audioTrackKind },
    );
  }
}

async function assertNewCanvasAiapbotModels(nodes: CanvasNode[] | undefined) {
  if (!nodes?.length) return;
  const service = await readyAiapbotService();
  if (!service) return;
  for (const node of nodes) {
    await assertAiapbotBoundModel(
      service, node.type, node.data.model, node.data.providerId, undefined,
      { mode: node.data.mode, audioTrackKind: node.data.audioTrackKind },
    );
  }
}

export function installAiapbotBindingGuard() {
  if (aiapbotBindingGuardInstalled) return;
  aiapbotBindingGuardInstalled = true;
  const originalBinding = ProviderService.prototype.resolveNodeModelBinding;
  ProviderService.prototype.resolveNodeModelBinding = async function (input) {
    rememberProviderService(this);
    const result = await originalBinding.call(this, input);
    await assertAiapbotBoundModel(
      this, input.nodeType, result.model ?? input.model, result.providerId ?? input.providerId, undefined,
      { mode: input.mode, audioTrackKind: input.audioTrackKind },
    );
    return result;
  };
  const originalList = ProviderService.prototype.listProviders;
  ProviderService.prototype.listProviders = async function () {
    rememberProviderService(this);
    return originalList.call(this);
  };
  const originalUpsert = ProviderService.prototype.upsertProvider;
  ProviderService.prototype.upsertProvider = async function (input) {
    rememberProviderService(this);
    return originalUpsert.call(this, input);
  };
  const originalMutate = ProjectStore.prototype.mutateCanvas;
  ProjectStore.prototype.mutateCanvas = async function <T>(
    projectId: string,
    canvasId: string | undefined,
    mutator: (canvas: CanvasDocument) => Promise<{
      patch: Partial<Pick<CanvasDocument, 'name' | 'nodes' | 'edges' | 'viewport' | 'consistencyLock'>>;
      meta: T;
    }> | {
      patch: Partial<Pick<CanvasDocument, 'name' | 'nodes' | 'edges' | 'viewport' | 'consistencyLock'>>;
      meta: T;
    },
    options?: CanvasWriteOptions,
  ) {
    const wrapped = async (canvas: CanvasDocument) => {
      const result = await mutator(canvas);
      await assertCanvasAiapbotModelChanges(this, projectId, canvas.id, result.patch.nodes);
      return result;
    };
    return originalMutate.call(this, projectId, canvasId, wrapped, options) as Promise<{ canvas: CanvasDocument; meta: T }>;
  };
  const originalCreate = ProjectStore.prototype.createCanvas;
  ProjectStore.prototype.createCanvas = async function (projectId, input = {}) {
    if (!input.preserveLipsyncConflicts) await assertNewCanvasAiapbotModels(input.nodes);
    return originalCreate.call(this, projectId, input);
  };
}

installAiapbotBindingGuard();
