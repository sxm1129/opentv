import { formatLocalApiError } from '@shared/provider-errors';
import type { Locale } from '../../i18n/locale';
import { maasCopy } from '../../i18n/maas';
import { formatUserError } from '../../utils/errorDisplay';
import { ProviderAvatar } from '../common/BrandIcons';

export function formatProviderInlineError(err: unknown, locale: Locale, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const local = formatLocalApiError(err, locale === 'zh-CN', fallback);
  return local === raw && raw ? formatUserError(raw, locale) : local;
}

export function formatProviderTestInlineError(raw: string | undefined, formatted: string, locale: Locale): string {
  return raw && formatted === raw ? formatUserError(raw, locale) : formatted;
}

export function buildProviderProtocolOptions(maasOnly: boolean, locale: Locale) {
  const mc = maasCopy(locale);
  if (maasOnly) {
    return [
      { value: 'openai-compatible', label: mc.localRelayOption, icon: <ProviderAvatar providerId="openai" size="xs" /> },
      { value: 'local-video', label: 'Local Video (MiniMax H3 / h3.c / ComfyUI)', icon: <ProviderAvatar providerId="minimax" size="xs" /> },
    ];
  }
  return [
    { value: 'openai-compatible', label: 'OpenAI-Compatible', icon: <ProviderAvatar providerId="openai" size="xs" /> },
    { value: 'local-video', label: 'Local Video (MiniMax H3 / h3.c / ComfyUI)', icon: <ProviderAvatar providerId="minimax" size="xs" /> },
    { value: 'atlascloud', label: 'AtlasCloud', icon: <ProviderAvatar providerId="atlascloud" size="xs" /> },
    { value: 'fal', label: 'fal.ai', icon: <ProviderAvatar providerId="fal" size="xs" /> },
    { value: 'wavespeed', label: 'WaveSpeedAI', icon: <ProviderAvatar providerId="wavespeed" size="xs" /> },
  ];
}
