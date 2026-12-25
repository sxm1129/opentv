import { isArkProvider } from '../../shared/compatible-provider.ts';
import {
  BLOCKED_EXTERNAL_PROVIDER_IDS,
  isAllowedProviderInMaasOnly,
  isExternalCloudModelPrefix,
  isLoopbackProviderBaseUrl,
  isMaasUnsupportedMode,
  maasOnlyAccountDisabledMessage,
  maasOnlyBlockedProviderMessage,
  maasOnlyUnsupportedCapabilityMessage,
} from '../../shared/maas-mode.ts';
import type { AccountStatus, ModelModality, ProviderConfig, ProviderKind } from '../../shared/types.ts';
import { aiapbotDefaultProvider, DEFAULT_FAL_QUEUE_URL, DEFAULT_WAVESPEED_BASE_URL } from './byok-defaults.ts';
import { MissingProviderCredentialsError } from './errors.ts';

export function buildProviderDefaultsList(input: {
  maasOnly: boolean;
  now: string;
  env: Readonly<Record<string, string | undefined>>;
  atlasBaseUrl: string;
  defaultModels: { text: string; image: string; video: string; audio: string };
}): ProviderConfig[] {
  const { maasOnly, now, env, atlasBaseUrl, defaultModels } = input;
  const aiapbotKey = env.AIAPBOT_API_KEY?.trim() || '';
  const compatUrl = env.OPENAI_COMPATIBLE_BASE_URL?.trim() || '';
  const compatKey = env.OPENAI_COMPATIBLE_API_KEY?.trim() || '';
  if (maasOnly) return buildMaasOnlyDefaultProviders(now, aiapbotKey, compatUrl, compatKey);
  const atlasKey = env.ATLASCLOUD_API_KEY?.trim() || '';
  const falKey = env.FAL_API_KEY?.trim() || '';
  const waveKey = env.WAVESPEED_API_KEY?.trim() || '';
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() || '';
  const openAiKey = env.OPENAI_API_KEY?.trim() || '';
  const geminiKey = env.GEMINI_API_KEY?.trim() || '';
  const deepSeekKey = env.DEEPSEEK_API_KEY?.trim() || '';
  const list: ProviderConfig[] = [
    { id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', enabled: true, notes: 'Official account · Uses @powerformer/vela-cli OAuth session when signed in.', updatedAt: now },
    aiapbotDefaultProvider(now, aiapbotKey),
    {
      id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, baseUrl: atlasBaseUrl,
      ...(atlasKey ? { apiKey: atlasKey } : {}),
      defaultTextModel: defaultModels.text, defaultImageModel: defaultModels.image,
      defaultVideoModel: defaultModels.video, defaultAudioModel: defaultModels.audio,
      notes: '1/10th cost video & image models (MiniMax H3, HappyWan, Kling, Magi-2, Seedance, Nano Banana).', updatedAt: now,
    },
    { id: 'fal', kind: 'fal', name: 'fal.ai', enabled: Boolean(falKey), baseUrl: DEFAULT_FAL_QUEUE_URL, ...(falKey ? { apiKey: falKey } : {}), notes: 'Serverless image & video generation queue (FLUX, Kling, Wan, Veo).', updatedAt: now },
    { id: 'wavespeed', kind: 'wavespeed', name: 'WaveSpeedAI', enabled: Boolean(waveKey), baseUrl: DEFAULT_WAVESPEED_BASE_URL, ...(waveKey ? { apiKey: waveKey } : {}), notes: 'Ultra-fast Wan, Flux, and Seedance video/image inference.', updatedAt: now },
    { id: 'openrouter', kind: 'openai-compatible', name: 'OpenRouter', enabled: Boolean(openRouterKey), baseUrl: 'https://openrouter.ai/api/v1', ...(openRouterKey ? { apiKey: openRouterKey } : {}), notes: 'Unified OpenAI-compatible gateway for Claude, GPT, Gemini, and DeepSeek.', updatedAt: now },
    { id: 'new-api', kind: 'openai-compatible', name: 'New API', enabled: false, baseUrl: 'https://api.openai.com/v1', notes: 'Self-hosted New API / One API relay endpoint.', updatedAt: now },
    { id: 'openai', kind: 'openai-compatible', name: 'OpenAI', enabled: Boolean(openAiKey), baseUrl: 'https://api.openai.com/v1', ...(openAiKey ? { apiKey: openAiKey } : {}), notes: 'GPT-5, GPT-4.1, gpt-image-1, and TTS models.', updatedAt: now },
    { id: 'gemini', kind: 'openai-compatible', name: 'Gemini', enabled: Boolean(geminiKey), baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', ...(geminiKey ? { apiKey: geminiKey } : {}), notes: 'Google Gemini multimodal language models via OpenAI-compatible endpoint.', updatedAt: now },
    { id: 'deepseek', kind: 'openai-compatible', name: 'DeepSeek', enabled: Boolean(deepSeekKey), baseUrl: 'https://api.deepseek.com/v1', ...(deepSeekKey ? { apiKey: deepSeekKey } : {}), notes: 'DeepSeek Chat & Reasoner for low-cost scriptwriting and storyboarding.', updatedAt: now },
    { id: 'comfyui', kind: 'openai-compatible', name: 'ComfyUI', enabled: false, baseUrl: 'http://127.0.0.1:8188', notes: 'Local ComfyUI workflow server for custom checkpoints and LoRAs.', updatedAt: now },
  ];
  if (compatUrl) list.push({ id: 'openai-compatible', kind: 'openai-compatible', name: 'Custom OpenAI-Compatible', enabled: true, baseUrl: compatUrl, ...(compatKey ? { apiKey: compatKey } : {}), updatedAt: now });
  return list;
}

export function buildMaasOnlyDefaultProviders(
  now: string,
  aiapbotKey: string,
  compatUrl?: string,
  compatKey?: string,
): ProviderConfig[] {
  const list: ProviderConfig[] = [
    aiapbotDefaultProvider(now, aiapbotKey),
    {
      id: 'comfyui',
      kind: 'openai-compatible',
      name: 'ComfyUI',
      enabled: false,
      baseUrl: 'http://127.0.0.1:8188',
      notes: 'Local ComfyUI workflow server for custom checkpoints and LoRAs.',
      updatedAt: now,
    },
  ];
  if (compatUrl && isLoopbackProviderBaseUrl(compatUrl)) {
    list.push({
      id: 'openai-compatible',
      kind: 'openai-compatible',
      name: 'Local OpenAI-Compatible',
      enabled: true,
      baseUrl: compatUrl,
      ...(compatKey ? { apiKey: compatKey } : {}),
      updatedAt: now,
    });
  }
  return list;
}

export function filterProvidersForMaasOnly(providers: readonly ProviderConfig[]): ProviderConfig[] {
  return providers.filter((p) => isAllowedProviderInMaasOnly(p));
}

export function assertProviderAllowedInMaasOnly(input: {
  id: string;
  kind: ProviderKind;
  baseUrl?: string;
}): void {
  if (!isAllowedProviderInMaasOnly(input)) {
    throw new MissingProviderCredentialsError(maasOnlyBlockedProviderMessage(input.id || input.kind));
  }
}

export function assertModelAllowedInMaasOnly(
  rawId: string,
  resolvedId: string,
  explicitProviderId: string | undefined,
  allProviders: readonly ProviderConfig[],
): void {
  if (isExternalCloudModelPrefix(rawId) || isExternalCloudModelPrefix(resolvedId)) {
    throw new MissingProviderCredentialsError(maasOnlyBlockedProviderMessage(rawId || resolvedId));
  }
  if (!explicitProviderId) return;
  const idLower = explicitProviderId.trim().toLowerCase();
  if (BLOCKED_EXTERNAL_PROVIDER_IDS.has(idLower) || isArkProvider(explicitProviderId, '')) {
    throw new MissingProviderCredentialsError(maasOnlyBlockedProviderMessage(explicitProviderId));
  }
  const match = allProviders.find((p) => p.id === explicitProviderId);
  if (match && !isAllowedProviderInMaasOnly(match)) {
    throw new MissingProviderCredentialsError(maasOnlyBlockedProviderMessage(explicitProviderId));
  }
}

export function assertMediaCapabilityInMaasOnly(
  input: {
    modality: ModelModality;
    mode?: string;
    audioTrackKind?: string;
    generateAudio?: boolean;
    supportsAudioOutput?: boolean;
  },
  unavailable: (id: string, message: string) => Error,
): void {
  if (isMaasUnsupportedMode(input.mode, input.audioTrackKind, input.modality)) {
    const cap = input.audioTrackKind === 'bgm' || input.audioTrackKind === 'sfx'
      ? input.audioTrackKind
      : (input.mode ?? input.modality).trim().toLowerCase();
    throw unavailable('aiapbot', maasOnlyUnsupportedCapabilityMessage(cap));
  }
  if (input.modality === 'video' && input.generateAudio === true && !input.supportsAudioOutput) {
    throw unavailable('aiapbot', maasOnlyUnsupportedCapabilityMessage('generate_audio'));
  }
}

export function maasOnlyAccountStatus(_hasByokKey: boolean): AccountStatus {
  return {
    mode: 'byok',
    signedIn: false,
    connectorInstalled: false,
    checkedAt: new Date().toISOString(),
  };
}

export function assertMaasAccountRouteDisabled(): never {
  throw new MissingProviderCredentialsError(maasOnlyAccountDisabledMessage());
}
