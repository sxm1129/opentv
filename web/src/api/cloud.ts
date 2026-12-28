import { apiFetch, isCloudDomMarker } from './transport.ts';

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
