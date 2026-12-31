import { apiFetch, isCloudDomMarker, withCloudIdempotency } from './transport.ts';

export type CloudSession =
  | { cloudMode: false }
  | {
      cloudMode: true;
      user: {
        id: string;
        email: string;
        displayName: string;
        role: 'owner' | 'admin' | 'editor' | 'viewer';
      };
      workspace: {
        id: string;
        name: string;
        kind: 'personal' | 'team';
      };
      csrfToken: string;
      supportUrl?: string;
      capabilities: {
        remake: boolean;
        interactive: boolean;
        director3d: boolean;
      };
      quota: {
        balanceMicro: string;
        reservedMicro: string;
        dailyRemainingMicro: string;
        currency: 'CNY';
      };
    };

export interface CloudLedgerEntry {
  id: string;
  entryType: string;
  deltaBalanceMicro: string;
  deltaReservedMicro: string;
  balanceAfterMicro: string;
  modality: string | null;
  modelId: string | null;
  createdAt: string;
}

export interface CloudLedgerSnapshot {
  quota: {
    balanceMicro: string;
    reservedMicro: string;
    dailyLimitMicro: string;
    todayChargedMicro: string;
    dailyRemainingMicro: string;
    currency: 'CNY';
  };
  storage: { usedBytes: string; limitBytes: string };
  entries: CloudLedgerEntry[];
}

export async function getCloudSession(): Promise<CloudSession> {
  if (!isCloudDomMarker()) return { cloudMode: false };
  const res = await apiFetch('/cloud/session', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Cloud session request failed: ${res.status}`);
  return (await res.json()) as CloudSession;
}

export async function getCloudLedger(): Promise<CloudLedgerSnapshot> {
  const res = await apiFetch('/cloud/ledger', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Cloud ledger request failed: ${res.status}`);
  return (await res.json()) as CloudLedgerSnapshot;
}

export interface CloudWorkspaceSummary {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  balanceMicro: string;
  reservedMicro: string;
  active: boolean;
}

export async function listCloudWorkspaces(): Promise<CloudWorkspaceSummary[]> {
  const res = await apiFetch('/cloud/workspaces', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Cloud workspaces request failed: ${res.status}`);
  const data = (await res.json()) as { workspaces?: CloudWorkspaceSummary[] };
  return Array.isArray(data.workspaces) ? data.workspaces : [];
}

export async function switchCloudWorkspace(workspaceId: string): Promise<{ workspaceId: string; csrfToken: string }> {
  const res = await apiFetch('/cloud/workspaces/switch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId }),
  });
  if (!res.ok) throw new Error(`Workspace switch failed: ${res.status}`);
  return (await res.json()) as { workspaceId: string; csrfToken: string };
}

export class CloudApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
  }
}

export async function readCloudErrorPayload(
  res: Response,
  fallbackMessage: string,
): Promise<{ message: string; code?: string }> {
  const raw = await res.clone().json().catch(() => {
    // fail-open: fall back to status text when an error response is not valid JSON.
    return null;
  }) as { error?: unknown; message?: unknown; code?: unknown } | null;
  const message = typeof raw?.error === 'string' && raw.error.trim()
    ? raw.error.trim()
    : typeof raw?.message === 'string' && raw.message.trim()
      ? raw.message.trim()
      : fallbackMessage;
  const code = typeof raw?.code === 'string' && raw.code.trim() ? raw.code.trim() : undefined;
  return { message, ...(code ? { code } : {}) };
}

async function throwCloudResponseError(res: Response, fallbackMessage: string): Promise<never> {
  const err = await readCloudErrorPayload(res, fallbackMessage);
  throw new CloudApiError(res.status, err.message, err.code);
}

export type CloudWalletBucketKind = 'monthly_included' | 'topup_nonexpiring' | 'promo_trial';
export type CloudPaymentOrderStatus = 'pending' | 'paid' | 'credited' | 'refunded' | 'failed';
export type CloudPatScope = 'mcp:read' | 'mcp:write' | 'mcp:execute';

export interface CloudWalletBucket {
  id: string;
  bucketKind: CloudWalletBucketKind;
  balanceMicro: string;
  monthlyGrantMicro: string;
  periodKey: string | null;
  expiresAt: string | null;
}

export interface CloudTariffEntry {
  version: string;
  modelId: string;
  modality: 'text' | 'image' | 'video' | 'audio';
  unit: '1k_tokens' | 'image' | 'second' | '1k_chars' | 'request';
  currency: string;
  baseCnyPerUnit?: string;
  inputCnyPer1k?: string;
  outputCnyPer1k?: string;
  platformMarkupBps: number;
}

export interface CloudPaymentOrderSummary {
  id: string;
  provider: string;
  currency: string;
  amountMinor: string;
  creditMicro: string;
  bucketKind: CloudWalletBucketKind;
  status: CloudPaymentOrderStatus;
  createdAt: string;
}

export interface CloudWalletSnapshot {
  buckets: CloudWalletBucket[];
  tariffs: CloudTariffEntry[];
  recentOrders: CloudPaymentOrderSummary[];
}

export interface CloudCheckoutInput {
  plan?: string;
  amountMinor: number | string;
  currency?: 'CNY' | 'USD';
  bucketKind?: CloudWalletBucketKind;
  creditMicro?: string;
  provider?: 'stripe' | 'alipay' | 'wechat';
}

export interface CloudCheckoutResult {
  orderId: string;
  status: CloudPaymentOrderStatus;
  currency: string;
  amountMinor: string;
  creditMicro: string;
  checkoutConfigured: boolean;
}

export interface CloudPatSummary {
  id: string;
  label: string;
  tokenPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CloudPatCreateInput {
  label: string;
  scopes?: CloudPatScope[];
  expiresInDays?: number;
}

export interface CloudPatCreateResult {
  pat: CloudPatSummary;
  rawToken: string;
}

interface RawPatCreatePayload {
  pat: CloudPatSummary & { token?: string };
  rawToken?: string;
}

export async function getCloudWallet(): Promise<CloudWalletSnapshot> {
  const res = await apiFetch('/cloud/wallet', { cache: 'no-store' });
  if (!res.ok) await throwCloudResponseError(res, `Cloud wallet request failed: ${res.status}`);
  return (await res.json()) as CloudWalletSnapshot;
}

export async function createCloudCheckout(input: CloudCheckoutInput): Promise<CloudCheckoutResult> {
  const res = await apiFetch(
    '/cloud/billing/checkout',
    withCloudIdempotency({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
  if (!res.ok) await throwCloudResponseError(res, `Cloud checkout request failed: ${res.status}`);
  return (await res.json()) as CloudCheckoutResult;
}

export async function listCloudPats(): Promise<CloudPatSummary[]> {
  const res = await apiFetch('/cloud/pats', { cache: 'no-store' });
  if (!res.ok) await throwCloudResponseError(res, `Cloud PAT list request failed: ${res.status}`);
  const data = (await res.json()) as { pats?: CloudPatSummary[] };
  return Array.isArray(data.pats) ? data.pats : [];
}

export async function createCloudPat(input: CloudPatCreateInput): Promise<CloudPatCreateResult> {
  const res = await apiFetch('/cloud/pats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) await throwCloudResponseError(res, `Cloud PAT create request failed: ${res.status}`);
  const data = (await res.json()) as RawPatCreatePayload;
  const rawToken = typeof data.rawToken === 'string' && data.rawToken
    ? data.rawToken
    : typeof data.pat?.token === 'string' && data.pat.token
      ? data.pat.token
      : '';
  if (!rawToken) {
    throw new CloudApiError(500, 'Server did not return the newly created token', 'PAT_TOKEN_MISSING');
  }
  const { token: _discarded, ...pat } = data.pat;
  return { pat, rawToken };
}

export async function revokeCloudPat(patId: string): Promise<{ ok: true }> {
  const res = await apiFetch(`/cloud/pats/${encodeURIComponent(patId)}`, {
    method: 'DELETE',
  });
  if (!res.ok) await throwCloudResponseError(res, `Cloud PAT revoke request failed: ${res.status}`);
  return { ok: true };
}
