import type { CanvasNodeData, ProjectMetadata, ProviderConfig } from '../../../shared/types.ts';

export type NodeMonetizationErrorCode = NonNullable<CanvasNodeData['errorCode']>;

const BYOK_ERROR_CODES = new Set<NodeMonetizationErrorCode>([
  'byok_auth_failed',
  'byok_insufficient_balance',
  'byok_forbidden',
  'provider_billing_open',
]);

const BYOK_MESSAGE_RE =
  /\b(?:aiapbot|maas\s+portal|atlas\s*cloud|atlascloud|wavespeed|volcengine|ark|fal\.ai|openai|anthropic)\b|\bfal\s+(?:image|video|audio|api|http|request|submit|did\s+not|returned|generation|completed|status|result)\b|\bcompatible\s+(?:chat|image|video|tts|audio|text|api|provider|http)\b/i;

export function classifyNodeError(error: unknown): NodeMonetizationErrorCode | undefined {
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (status === 429) {
      const code = (error as { body?: { code?: unknown } }).body?.code;
      return code === 'video_concurrency_limit_exceeded' || code === 'tier_limit_exceeded' ? code : 'rate_limited';
    }
    if (typeof status === 'number' && status >= 500) return undefined;
    const body = (error as { body?: Record<string, unknown> }).body;
    const bodyCode = typeof body?.code === 'string' ? body.code : undefined;
    if (bodyCode === 'link_forbidden') return undefined;
    if (bodyCode && BYOK_ERROR_CODES.has(bodyCode as NodeMonetizationErrorCode)) {
      return bodyCode as NodeMonetizationErrorCode;
    }
    const billingCode = (body?.billing as { code?: unknown } | undefined)?.code;
    if (billingCode === 'insufficient_balance') return 'insufficient_balance';
    if (billingCode === 'tier_limit_exceeded') return 'tier_limit_exceeded';
    if (body?.authExpired === true) return 'auth_expired';

    const providerKind = typeof body?.providerKind === 'string' ? body.providerKind : undefined;
    const providerId = typeof body?.providerId === 'string' ? body.providerId : undefined;
    if (providerKind === 'local-video') return undefined;
    const isByok = Boolean(
      (providerKind && providerKind !== 'opendesign-account') ||
        (providerId && providerId !== 'opendesign-account'),
    );
    if (status === 402) return isByok ? 'byok_insufficient_balance' : 'insufficient_balance';
    if (status === 403) return isByok ? 'byok_forbidden' : 'tier_limit_exceeded';
    if (status === 401) return isByok ? 'byok_auth_failed' : 'auth_expired';
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return undefined;

  if (/\bHTTP\s*5\d\d\b|service\s*unavailable/i.test(message)) return undefined;
  const limitMatch =
    /(video[_\s]*concurrency[_\s]*limit[_\s]*exceeded)|(tier[_\s]*limit[_\s]*exceeded)|\bHTTP\s*429\b|rate\s*limit/i.exec(
      message,
    );
  if (limitMatch) {
    if (limitMatch[1]) return 'video_concurrency_limit_exceeded';
    if (limitMatch[2]) return 'tier_limit_exceeded';
    return 'rate_limited';
  }
  const isByokMessage = BYOK_MESSAGE_RE.test(message);
  if (/\bHTTP\s*402\b|\berror\s*\(\s*402\s*\)|insufficient[_\s]*(balance|credits?)/i.test(message)) {
    return isByokMessage ? 'byok_insufficient_balance' : 'insufficient_balance';
  }
  if (/\bHTTP\s*403\b|\berror\s*\(\s*403\s*\)|tier[_\s]*limit[_\s]*exceeded/i.test(message)) {
    return isByokMessage ? 'byok_forbidden' : 'tier_limit_exceeded';
  }
  if (/\bHTTP\s*401\b|\berror\s*\(\s*401\s*\)|session[_\s]*expired|sign in to opendesign again/i.test(message)) {
    return isByokMessage ? 'byok_auth_failed' : 'auth_expired';
  }
  return undefined;
}

export function isPaidMultimodalPlan(plan?: string | null): boolean {
  if (!plan) return false;
  const normalized = plan.trim().toLowerCase();
  return /(?:^|[^a-z])(plus|pro|max|ultra|team|enterprise|business)(?:$|[^a-z])/.test(normalized);
}

export function hasConfiguredByokProvider(providers: readonly ProviderConfig[]): boolean {
  return providers.some((provider) => {
    if (!provider.enabled) return false;
    if (provider.kind === 'opendesign-account' || provider.kind === 'local-video') return false;
    if (provider.id === 'comfyui') return true;
    return Boolean(provider.hasApiKey || provider.apiKey?.trim());
  });
}

export function resolveTemplatePlacementId(
  project?: Pick<ProjectMetadata, 'sourceTemplateId' | 'tags'> | null,
): string | undefined {
  const raw = project?.sourceTemplateId?.trim();
  if (raw) {
    const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120);
    if (cleaned) return /^tpl[-_]/i.test(cleaned) ? cleaned : `tpl_${cleaned}`;
  }
  const tplTag = project?.tags?.find((tag) => /^tpl[-_]/i.test(tag.trim()));
  if (tplTag) {
    const cleaned = tplTag.trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120);
    if (cleaned) return cleaned;
  }
  return undefined;
}
