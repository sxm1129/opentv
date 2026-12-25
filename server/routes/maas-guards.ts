import type { Hono } from 'hono';
import { maasOnlyAccountDisabledMessage } from '../../shared/maas-mode.ts';
import { defaultRuntimeConfig, type RuntimeConfig } from '../../shared/runtime-config.ts';

export function buildEffectiveRuntimeConfig(
  base: RuntimeConfig | undefined,
  maasOnly: boolean,
): RuntimeConfig {
  const effective = base ?? defaultRuntimeConfig;
  if (!maasOnly) return effective;
  return {
    ...effective,
    featureFlags: {
      ...effective.featureFlags,
      maasOnly: true,
      pricingPageEnabled: false,
    },
  };
}

export function installMaasApiGuards(api: Hono, maasOnly: boolean): void {
  if (!maasOnly) return;
  api.use('/account/login', async (c) =>
    c.json({ error: maasOnlyAccountDisabledMessage() }, 403));
  api.use('/account/login/*', async (c) =>
    c.json({ error: maasOnlyAccountDisabledMessage() }, 403));
  api.use('/account/workspace', async (c) =>
    c.json({ error: maasOnlyAccountDisabledMessage() }, 403));
  api.use('/account/workspace/*', async (c) =>
    c.json({ error: maasOnlyAccountDisabledMessage() }, 403));
  api.use('/pricing/go', async (c) =>
    c.json({ error: 'wallet_unavailable' }, 503, { 'Cache-Control': 'no-store' }));
  api.use('/pricing/config', async (c) =>
    c.json({ error: 'wallet_unavailable' }, 503, { 'Cache-Control': 'no-store' }));
}
