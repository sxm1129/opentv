import { CloudApiError, readCloudErrorPayload } from './cloud.ts';
import { apiFetch, withCloudIdempotency } from './transport.ts';

export type WorkspaceMemberRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type InvitableWorkspaceRole = 'admin' | 'editor' | 'viewer';

export interface WorkspaceMemberSummary {
  userId: string;
  email: string;
  displayName: string;
  role: WorkspaceMemberRole;
  joinedAt: string;
}

export interface WorkspaceInviteWithRoleResult {
  code: string;
  expiresAt: string;
  role: InvitableWorkspaceRole;
}

async function throwMembersError(res: Response, fallback: string): Promise<never> {
  const err = await readCloudErrorPayload(res, fallback);
  throw new CloudApiError(res.status, err.message, err.code);
}

export async function listWorkspaceMembers(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceMemberSummary[]> {
  const res = await apiFetch(
    `/cloud/workspaces/${encodeURIComponent(workspaceId)}/members`,
    { cache: 'no-store', signal },
  );
  if (!res.ok) {
    await throwMembersError(res, `Failed to list workspace members: ${res.status}`);
  }
  const data = (await res.json()) as { members?: unknown };
  return Array.isArray(data.members) ? (data.members as WorkspaceMemberSummary[]) : [];
}

export async function updateWorkspaceMemberRole(
  workspaceId: string,
  targetUserId: string,
  nextRole: InvitableWorkspaceRole,
): Promise<{ userId: string; role: InvitableWorkspaceRole }> {
  const res = await apiFetch(
    `/cloud/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(targetUserId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: nextRole }),
    },
  );
  if (!res.ok) {
    await throwMembersError(res, `Failed to update workspace member role: ${res.status}`);
  }
  const data = (await res.json().catch(() => {
    // fail-open: return requested role when server responds with empty 200/204 body.
    return null;
  })) as { userId?: unknown; role?: unknown; member?: Partial<WorkspaceMemberSummary> } | null;
  const resolvedRole = data?.role ?? data?.member?.role;
  const validRole: InvitableWorkspaceRole =
    resolvedRole === 'admin' || resolvedRole === 'editor' || resolvedRole === 'viewer'
      ? resolvedRole
      : nextRole;
  const resolvedUserId =
    typeof data?.userId === 'string'
      ? data.userId
      : typeof data?.member?.userId === 'string'
        ? data.member.userId
        : targetUserId;
  return { userId: resolvedUserId, role: validRole };
}

export async function removeWorkspaceMember(
  workspaceId: string,
  targetUserId: string,
): Promise<{ ok: true }> {
  const res = await apiFetch(
    `/cloud/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(targetUserId)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    await throwMembersError(res, `Failed to remove workspace member: ${res.status}`);
  }
  return { ok: true };
}

export async function transferWorkspaceOwner(
  workspaceId: string,
  newOwnerUserId: string,
): Promise<{ ok: true; newOwnerUserId: string }> {
  const res = await apiFetch(
    `/cloud/workspaces/${encodeURIComponent(workspaceId)}/transfer-owner`,
    withCloudIdempotency({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newOwnerUserId }),
    }),
  );
  if (!res.ok) {
    await throwMembersError(res, `Failed to transfer workspace ownership: ${res.status}`);
  }
  return { ok: true, newOwnerUserId };
}

export async function createWorkspaceInviteWithRole(
  workspaceId: string,
  role: InvitableWorkspaceRole = 'editor',
): Promise<WorkspaceInviteWithRoleResult> {
  const res = await apiFetch(
    `/cloud/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    withCloudIdempotency({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role }),
    }),
  );
  if (!res.ok) {
    await throwMembersError(res, `Failed to generate workspace invite: ${res.status}`);
  }
  const data = (await res.json()) as {
    code?: unknown;
    expiresAt?: unknown;
    role?: unknown;
  };
  if (typeof data.code !== 'string' || !data.code.trim()) {
    throw new CloudApiError(502, 'Server did not return an invite code', 'INVITE_CODE_MISSING');
  }
  const resolvedRole: InvitableWorkspaceRole =
    data.role === 'admin' || data.role === 'editor' || data.role === 'viewer'
      ? data.role
      : role;
  return {
    code: data.code,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    role: resolvedRole,
  };
}
