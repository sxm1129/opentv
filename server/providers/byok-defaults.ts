import { AIAPBOT_BASE_URL, AIAPBOT_PROVIDER_ID } from '../../shared/aiapbot-models.ts';
import type { ProviderConfig } from '../../shared/types.ts';

export const DEFAULT_FAL_QUEUE_URL = 'https://queue.fal.run';
export const DEFAULT_FAL_CATALOG_URL = 'https://api.fal.ai';
export const DEFAULT_WAVESPEED_BASE_URL = 'https://api.wavespeed.ai';

export function falCatalogUrl(baseUrl?: string): string {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  if (!base || base === DEFAULT_FAL_QUEUE_URL || base === 'https://rest.alpha.fal.ai') {
    return `${DEFAULT_FAL_CATALOG_URL}/v1/models`;
  }
  return `${base.replace(/\/v1$/, '')}/v1/models`;
}

export function aiapbotDefaultProvider(now: string, apiKey: string): ProviderConfig {
  return {
    id: AIAPBOT_PROVIDER_ID,
    kind: 'aiapbot',
    name: 'Aiapbot',
    enabled: true,
    baseUrl: AIAPBOT_BASE_URL,
    ...(apiKey ? { apiKey } : {}),
    notes: 'MaaS channel. Base URL is fixed. Top up in the MaaS Portal.',
    updatedAt: now,
  };
}
