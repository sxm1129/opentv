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

export async function getCloudSession(): Promise<CloudSession> {
  if (!isCloudDomMarker()) return { cloudMode: false };
  const res = await apiFetch('/cloud/session', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Cloud session request failed: ${res.status}`);
  return (await res.json()) as CloudSession;
}
