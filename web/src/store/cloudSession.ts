import { create } from 'zustand';
import type { AccountStatus } from '../../../shared/types.ts';
import { getCloudSession, type CloudSession } from '../api/cloud.ts';
import { abortJobRequests } from '../api/job-poll.ts';
import { hasCloudAuthCleanup, isCloudDomMarker, postCloudLogout, registerCloudAuthCleanup, setCloudCsrfToken, suppressCloudAuthRedirect } from '../api/transport.ts';
import type { Preferences } from './preferences.ts';

interface CloudSessionState {
  session: Extract<CloudSession, { cloudMode: true }> | null;
  loaded: boolean;
  setSession: (session: CloudSession) => void;
  clearSession: () => void;
}

export const useCloudSession = create<CloudSessionState>((set) => ({
  session: null,
  loaded: false,
  setSession: (session) => {
    setCloudCsrfToken(session.cloudMode ? session.csrfToken : undefined);
    set({ session: session.cloudMode ? session : null, loaded: true });
  },
  clearSession: () => {
    setCloudCsrfToken(undefined);
    set({ session: null, loaded: true });
  },
}));

export function isCloudModeEnabled(): boolean {
  return useCloudSession.getState().session?.cloudMode === true || isCloudDomMarker();
}

export function cloudScopeKey(userId: string, workspaceId: string): string {
  return `cloud:${userId}:${workspaceId}`;
}

export function cloudSessionToAccountStatus(
  session: Extract<CloudSession, { cloudMode: true }>,
): AccountStatus {
  return {
    mode: 'hybrid',
    checkedAt: new Date().toISOString(),
    signedIn: true,
    userId: session.user.id,
    email: session.user.email,
    displayName: session.user.displayName,
    workspaceId: session.workspace.id,
    workspaceName: session.workspace.name,
    workspaceRole: session.user.role,
    accountScope: cloudScopeKey(session.user.id, session.workspace.id),
    connectorInstalled: false,
  };
}

export async function bootstrapCloudAccount(preferences?: Preferences, shouldApply?: () => boolean) {
  try {
    const cs = await getCloudSession();
    if (shouldApply && !shouldApply()) return [];
    useCloudSession.getState().setSession(cs);
    if (!cs.cloudMode) return [];
    // Register draft/account-key cleanup eagerly before the lazy pill chunk finishes loading.
    if (preferences && !hasCloudAuthCleanup()) {
      registerCloudAuthCleanup(() => clearCloudLocalDrafts(preferences));
    }
    return [{
      status: 'fulfilled' as const,
      value: { ok: true as const, data: { accountStatus: cloudSessionToAccountStatus(cs), billing: { available: false as const } } },
    }];
  } catch {
    if (shouldApply && !shouldApply()) return [];
    // fail-open: transport handles 401 cloud_auth_required redirect; mark loaded so fallback UI renders retry.
    useCloudSession.setState({ session: null, loaded: true });
    return [];
  }
}

/** Exact integer micro-CNY string -> display CNY string (2-4 decimals, no float loss). */
export function formatMicroCnyDisplay(microRaw: string | undefined): string {
  if (!microRaw || !/^-?\d+$/.test(microRaw.trim())) return '—';
  const micro = BigInt(microRaw.trim());
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / 1_000_000n;
  const frac6 = (abs % 1_000_000n).toString().padStart(6, '0');
  const trimmed = frac6.replace(/0+$/, '');
  const frac = trimmed.length <= 2 ? frac6.slice(0, 2) : trimmed.slice(0, 4);
  return `${negative ? '-' : ''}¥${whole.toString()}.${frac}`;
}

export function clearCloudLocalDrafts(preferences: Preferences | undefined): void {
  try {
    preferences?.clearDraftsByPrefix?.('homeDraft.cloud:');
    preferences?.clearDraftsByPrefix?.('homeDraft.adapt.cloud:');
    preferences?.clearAccountBoundKeys?.();
  } catch {
    // fail-open: private-mode storage errors must never trap logout.
  }
}

export async function performCloudLogout(
  preferences: Preferences | undefined,
  onClearMemory: () => void,
  onBeforeLogout?: () => void,
): Promise<void> {
  const csrfToken = useCloudSession.getState().session?.csrfToken;
  suppressCloudAuthRedirect();
  abortJobRequests();
  try {
    onBeforeLogout?.();
  } catch {
    // fail-open: continue logout cleanup even if SSE/save teardown throws.
  }
  // Clear drafts synchronously BEFORE awaiting postCloudLogout so no concurrent 401 can jump away first.
  clearCloudLocalDrafts(preferences);
  try {
    // fail-open: still wipe client memory and redirect to /auth/login even if logout call fails.
    await postCloudLogout(csrfToken).catch(() => undefined);
  } finally {
    useCloudSession.getState().clearSession();
    onClearMemory();
    if (typeof window !== 'undefined') {
      window.location.assign('/auth/login');
    }
  }
}
