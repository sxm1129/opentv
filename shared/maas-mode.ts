import { AIAPBOT_PROVIDER_ID, sameAiapbotBaseUrl } from './aiapbot-models.ts';
import { isArkProvider } from './compatible-provider.ts';
import { canonicalizeAudioRequest, canonicalizeImageMode, canonicalizeVideoMode } from './model-capabilities.ts';
import type { ModelDescriptor, ModelModality, ProviderConfig } from './types.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const BLOCKED_EXTERNAL_PROVIDER_IDS = new Set([
  'opendesign-account',
  'atlascloud',
  'fal',
  'wavespeed',
  'openrouter',
  'new-api',
  'openai',
  'gemini',
  'deepseek',
  'volcengine-ark',
]);

export const MAAS_UNSUPPORTED_MEDIA_MODES = new Set([
  'text-to-music',
  'text-to-sfx',
  'upscale',
  'video-extend',
]);

export function isMaasOnlyMode(
  env: Readonly<Record<string, string | undefined>> = {},
  execArgv: readonly string[] = [],
): boolean {
  const explicit = env.OPENTV_PROVIDER_MODE?.trim().toLowerCase();
  if (explicit === 'maas' || explicit === 'maas-only' || explicit === 'aiapbot') return true;
  if (explicit === 'multi' || explicit === 'all') return false;
  // Preserve multi-provider mode only under automated test runners when OPENTV_PROVIDER_MODE is unset;
  // all real production, desktop, dev, CLI, and MCP launches default strictly to MaaS-only (aiapbot).
  const testCtx = env.NODE_TEST_CONTEXT?.trim().toLowerCase();
  if (
    env.OPENTV_TEST_MODE?.trim() === '1' ||
    Boolean(testCtx && testCtx !== '0' && testCtx !== 'false') ||
    env.NODE_ENV?.trim().toLowerCase() === 'test' ||
    execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))
  ) {
    return false;
  }
  return true;
}

export function isLoopbackProviderBaseUrl(baseUrl?: string): boolean {
  const trimmed = baseUrl?.trim() ?? '';
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // fail-open: malformed URL cannot qualify as a loopback local provider.
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

export function isAllowedProviderInMaasOnly(
  provider: Pick<ProviderConfig, 'id' | 'kind' | 'baseUrl'>,
): boolean {
  if (provider.kind === 'aiapbot') {
    return !provider.baseUrl?.trim() || sameAiapbotBaseUrl(provider.baseUrl);
  }
  const idLower = provider.id.trim().toLowerCase();
  if (idLower === AIAPBOT_PROVIDER_ID || BLOCKED_EXTERNAL_PROVIDER_IDS.has(idLower) || isArkProvider(provider.id, provider.baseUrl ?? '')) return false;
  if (provider.kind === 'local-video') return true;
  if (provider.kind === 'openai-compatible') {
    return isLoopbackProviderBaseUrl(provider.baseUrl);
  }
  return false;
}

export function isExternalCloudModelPrefix(modelId?: string): boolean {
  const lower = modelId?.trim().toLowerCase() ?? '';
  if (lower.startsWith('opendesign:') || lower.startsWith('fal:') || lower.startsWith('wavespeed:')) return true;
  const slash = lower.indexOf('/');
  return slash > 0 && isArkProvider(lower.slice(0, slash), '');
}

export function isAllowedModelInMaasOnly(
  model: Pick<ModelDescriptor, 'id' | 'providerId' | 'providerKind'>,
  providers?: readonly Pick<ProviderConfig, 'id' | 'kind' | 'baseUrl'>[],
): boolean {
  if (isExternalCloudModelPrefix(model.id)) return false;
  const idLower = model.providerId.trim().toLowerCase();
  if (BLOCKED_EXTERNAL_PROVIDER_IDS.has(idLower) || isArkProvider(model.providerId, '')) return false;
  if (model.providerKind === 'aiapbot') {
    return !idLower || idLower === AIAPBOT_PROVIDER_ID;
  }
  if (idLower === AIAPBOT_PROVIDER_ID) return false;
  if (model.providerKind === 'local-video') return true;
  if (model.providerKind === 'openai-compatible') {
    const match = providers?.find((p) => p.id === model.providerId);
    return match ? isAllowedProviderInMaasOnly(match) : false;
  }
  return false;
}

export function isMaasUnsupportedMode(
  mode?: string,
  audioTrackKind?: string,
  modality?: ModelModality,
): boolean {
  const m = (mode ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (MAAS_UNSUPPORTED_MEDIA_MODES.has(m)) return true;
  const track = (audioTrackKind ?? '').trim().toLowerCase();
  if (track === 'bgm' || track === 'sfx') return true;
  const trackKind = track === 'voiceover' ? 'voiceover' : undefined;
  if (!modality || modality === 'image') {
    if (canonicalizeImageMode(mode) === 'upscale') return true;
  }
  if (!modality || modality === 'video') {
    const vid = canonicalizeVideoMode(mode);
    if (vid === 'upscale' || vid === 'video-extend') return true;
  }
  if (!modality || modality === 'audio') {
    const aud = canonicalizeAudioRequest(mode, trackKind);
    if (aud === 'text-to-music' || aud === 'text-to-sfx') return true;
  }
  return false;
}

export function maasOnlyBlockedProviderMessage(target: string): string {
  return `External cloud provider "${target}" is disabled in MaaS-only mode. Use Aiapbot or a local provider.`;
}

export function maasOnlyAccountDisabledMessage(): string {
  return 'External account sign-in is disabled in MaaS-only mode. Configure your Aiapbot API key in Settings.';
}

export function maasOnlyUnsupportedCapabilityMessage(capability: string): string {
  return `Capability "${capability}" is not yet available on the MaaS platform.`;
}
