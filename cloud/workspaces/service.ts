import { randomBytes, randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import { CloudAuthError, generateCsrfToken, hashInviteCode, type CloudAuthSession } from '../auth/service.ts';
import type { CloudMasterKeyRing } from '../config.ts';
import { type PgPool, type Queryable, withTransaction } from '../db.ts';
import { ensureMasterPoolAnchorRow } from '../keys/provisioner.ts';
import { getCurrentRequestId } from '../metrics.ts';

export type WorkspaceMemberRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type InvitableWorkspaceRole = 'admin' | 'editor' | 'viewer';

export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  role: WorkspaceMemberRole;
  balanceMicro: string;
  reservedMicro: string;
  active: boolean;
}

export interface WorkspaceMemberSummary {
  userId: string;
  email: string;
  displayName: string;
  role: WorkspaceMemberRole;
  joinedAt: string;
}

const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TEAMS_PER_USER = 5;
const MAX_WORKSPACE_BODY_BYTES = 16 * 1024;
const NOTIFY_SESSION_BATCH_SIZE = 200;
const INVITABLE_ROLES: ReadonlySet<string> = new Set(['admin', 'editor', 'viewer']);

function isInvitableRole(value: unknown): value is InvitableWorkspaceRole {
  return typeof value === 'string' && INVITABLE_ROLES.has(value);
}

function parseInviteRoleFromNote(note: string | null | undefined): InvitableWorkspaceRole {
  if (typeof note !== 'string') return 'editor';
  const parts = note.split(':');
  if (parts.length >= 3 && parts[0] === 'team_invite' && isInvitableRole(parts[2])) {
    return parts[2];
  }
  return 'editor';
}

function safeDecodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    // fail-open: treat malformed percent-encoding as invalid route segment.
    return undefined;
  }
}

async function writeWorkspaceAuditLog(
  client: Queryable,
  entry: {
    operatorId: string;
    action: 'workspace.member.role_updated' | 'workspace.member.removed' | 'workspace.owner_transferred';
    targetType: 'workspace_member' | 'workspace';
    targetId: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO admin_audit_logs (operator_id, action, target_type, target_id, payload_json, request_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      entry.operatorId,
      entry.action,
      entry.targetType,
      entry.targetId,
      JSON.stringify(entry.payload),
      getCurrentRequestId() ?? randomUUID(),
    ],
  );
}

async function notifySessionsRevoked(client: Queryable, userId: string, sessionIds: readonly string[]): Promise<void> {
  for (let i = 0; i < sessionIds.length; i += NOTIFY_SESSION_BATCH_SIZE) {
    const chunk = sessionIds.slice(i, i + NOTIFY_SESSION_BATCH_SIZE);
    await client.query(
      'SELECT pg_notify($1, $2)',
      ['cloud_session_revoked', JSON.stringify({ userId, sessionIds: chunk })],
    );
  }
}

export async function listUserWorkspaces(pool: PgPool, userId: string, activeWorkspaceId: string): Promise<WorkspaceSummary[]> {
  const res = await pool.query<{
    id: string;
    name: string;
    kind: 'personal' | 'team';
    role: 'owner' | 'admin' | 'editor' | 'viewer';
    balance_micro: string;
    reserved_micro: string;
  }>(
    `SELECT w.id, w.name, w.kind, m.role,
            COALESCE(q.balance_micro, 0)::text AS balance_micro,
            COALESCE(q.reserved_micro, 0)::text AS reserved_micro
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     LEFT JOIN workspace_quotas q ON q.workspace_id = w.id
     WHERE m.user_id = $1 AND w.status = 'active'
     ORDER BY CASE WHEN w.kind = 'personal' THEN 0 ELSE 1 END, w.created_at ASC`,
    [userId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    role: r.role,
    balanceMicro: r.balance_micro,
    reservedMicro: r.reserved_micro,
    active: r.id === activeWorkspaceId,
  }));
}

export async function createTeamWorkspace(
  pool: PgPool,
  input: {
    userId: string;
    name: string;
    maxTeamsPerUser?: number;
    keyPoolMode?: 'pooled' | 'master';
    masterKeyRing?: CloudMasterKeyRing;
  },
): Promise<WorkspaceSummary> {
  const name = input.name.trim().slice(0, 64);
  if (!name) throw new CloudAuthError(400, 'INVALID_WORKSPACE_NAME', 'Workspace name is required');
  const maxTeams = input.maxTeamsPerUser ?? MAX_TEAMS_PER_USER;
  const keyPoolMode = input.keyPoolMode ?? 'pooled';
  const workspaceId = `ws_${randomBytes(8).toString('hex')}`;
  await withTransaction(pool, async (client) => {
    // Serialize team creation per user so concurrent calls cannot bypass maxTeams and exhaust global sub-keys.
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [input.userId]);
    const owned = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM workspaces WHERE owner_user_id = $1 AND kind = 'team' AND status = 'active'`,
      [input.userId],
    );
    if (Number(owned.rows[0]?.count ?? '0') >= maxTeams) {
      throw new CloudAuthError(403, 'WORKSPACE_LIMIT_REACHED', `Maximum of ${maxTeams} team workspaces per user reached`);
    }
    let keyId: string | undefined;
    if (keyPoolMode !== 'master') {
      const keyRes = await client.query<{ id: string }>(
        `SELECT id FROM maas_sub_keys WHERE status = 'available'
         ORDER BY created_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      keyId = keyRes.rows[0]?.id;
      if (!keyId) throw new CloudAuthError(503, 'KEY_POOL_EMPTY', 'No available MaaS sub-keys for new workspace');
    }
    await client.query(
      `INSERT INTO workspaces (id, slug, name, kind, owner_user_id, status)
       VALUES ($1, $2, $3, 'team', $4, 'active')`,
      [workspaceId, workspaceId, name, input.userId],
    );
    await client.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [workspaceId, input.userId],
    );
    if (keyPoolMode === 'master') {
      await ensureMasterPoolAnchorRow(client, workspaceId, input.masterKeyRing);
    } else {
      await client.query(
        `UPDATE maas_sub_keys SET status = 'assigned', workspace_id = $1, assigned_at = now()
         WHERE id = $2 AND status = 'available'`,
        [workspaceId, keyId],
      );
    }
    // Team workspaces start at ¥0.00 until credited via admin grant or payment webhook.
    await client.query(
      `INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro)
       VALUES ($1, 0, 0, 20000000)`,
      [workspaceId],
    );
  });
  return { id: workspaceId, name, kind: 'team', role: 'owner', balanceMicro: '0', reservedMicro: '0', active: false };
}

export async function switchActiveWorkspace(
  pool: PgPool,
  input: { sessionId: string; userId: string; workspaceId: string },
): Promise<{ workspaceId: string; workspaceName: string; workspaceKind: 'personal' | 'team'; role: 'owner' | 'admin' | 'editor' | 'viewer'; csrfToken: string }> {
  const target = input.workspaceId.trim();
  if (!target) throw new CloudAuthError(400, 'INVALID_WORKSPACE_ID', 'workspaceId is required');
  return withTransaction(pool, async (client) => {
    const member = await client.query<{ name: string; kind: 'personal' | 'team'; role: 'owner' | 'admin' | 'editor' | 'viewer' }>(
      `SELECT w.name, w.kind, m.role
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = $1 AND m.workspace_id = $2 AND w.status = 'active'
       LIMIT 1`,
      [input.userId, target],
    );
    const row = member.rows[0];
    if (!row) throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    const nextCsrf = generateCsrfToken();
    const updated = await client.query<{ id: string }>(
      `UPDATE sessions SET active_ws_id = $1, csrf_token = $2 WHERE id = $3 AND user_id = $4 RETURNING id`,
      [target, nextCsrf, input.sessionId, input.userId],
    );
    if (!updated.rows[0]) {
      throw new CloudAuthError(401, 'SESSION_REVOKED', 'Session is no longer active');
    }
    await client.query(
      'SELECT pg_notify($1, $2)',
      ['cloud_session_revoked', JSON.stringify({ userId: input.userId, sessionIds: [input.sessionId] })],
    );
    return { workspaceId: target, workspaceName: row.name, workspaceKind: row.kind, role: row.role, csrfToken: nextCsrf };
  });
}

export async function createTeamInvite(
  pool: PgPool,
  input: { workspaceId: string; actorUserId: string; role?: InvitableWorkspaceRole },
): Promise<{ code: string; role: InvitableWorkspaceRole; expiresAt: string }> {
  const roleRes = await pool.query<{ role: string; kind: string }>(
    `SELECT m.role, w.kind
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.status = 'active' LIMIT 1`,
    [input.workspaceId, input.actorUserId],
  );
  const row = roleRes.rows[0];
  if (!row || row.kind !== 'team') throw new CloudAuthError(400, 'TEAM_WORKSPACE_REQUIRED', 'Invites are only available for team workspaces');
  if (row.role !== 'owner' && row.role !== 'admin') throw new CloudAuthError(403, 'FORBIDDEN', 'Only workspace owners or admins can invite members');
  const rawRole = input.role === undefined ? 'editor' : input.role;
  if (!isInvitableRole(rawRole)) {
    throw new CloudAuthError(400, 'INVALID_ROLE', 'Invite role must be admin, editor, or viewer');
  }
  if (rawRole === 'admin' && row.role !== 'owner') {
    throw new CloudAuthError(403, 'FORBIDDEN', 'Only workspace owners can create admin invites');
  }
  const code = `OTV-T-${randomBytes(6).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(Date.now() + TEAM_INVITE_TTL_MS);
  await pool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count, target_ws_id, expires_at, note)
     VALUES ($1, $2, 0, 0, 1, 0, $3, $4, $5)`,
    [hashInviteCode(code), code.slice(0, 10), input.workspaceId, expiresAt, `team_invite:${input.actorUserId}:${rawRole}`],
  );
  return { code, role: rawRole, expiresAt: expiresAt.toISOString() };
}

export async function acceptTeamInvite(
  pool: PgPool,
  input: { userId: string; code: string },
): Promise<{ workspaceId: string; role?: InvitableWorkspaceRole; alreadyMember?: boolean }> {
  const raw = input.code.trim();
  if (!raw) throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid or expired');
  return withTransaction(pool, async (client) => {
    const inv = await client.query<{
      code_sha256: string;
      target_ws_id: string;
      used_count: number;
      max_uses: number;
      note: string | null;
    }>(
      `SELECT code_sha256, target_ws_id, used_count, max_uses, note
       FROM invite_codes
       WHERE code_sha256 = $1
         AND target_ws_id IS NOT NULL
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       FOR UPDATE`,
      [hashInviteCode(raw)],
    );
    const row = inv.rows[0];
    if (!row || row.used_count >= row.max_uses) {
      throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid or expired');
    }
    const ws = await client.query<{ id: string }>(
      `SELECT id FROM workspaces WHERE id = $1 AND status = 'active' AND kind = 'team' LIMIT 1`,
      [row.target_ws_id],
    );
    if (!ws.rows[0]) throw new CloudAuthError(400, 'INVITE_INVALID', 'Target workspace is unavailable');
    const role = parseInviteRoleFromNote(row.note);
    const inserted = await client.query<{ workspace_id: string }>(
      `INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, user_id) DO NOTHING
       RETURNING workspace_id`,
      [row.target_ws_id, input.userId, role],
    );
    if (!inserted.rows[0]) {
      return { workspaceId: row.target_ws_id, alreadyMember: true };
    }
    await client.query(
      'UPDATE invite_codes SET used_count = used_count + 1 WHERE code_sha256 = $1',
      [row.code_sha256],
    );
    return { workspaceId: row.target_ws_id, role };
  });
}

export async function listWorkspaceMembers(
  pool: PgPool,
  workspaceId: string,
  actorUserId: string,
): Promise<WorkspaceMemberSummary[]> {
  const membership = await pool.query<{ ok: boolean }>(
    `SELECT true AS ok
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.status = 'active'
     LIMIT 1`,
    [workspaceId, actorUserId],
  );
  if (!membership.rows[0]) {
    throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
  const res = await pool.query<{
    user_id: string;
    email: string;
    display_name: string;
    role: WorkspaceMemberRole;
    joined_at: Date;
  }>(
    `SELECT m.user_id, u.email, u.display_name, m.role, m.joined_at
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1
     ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END ASC, m.joined_at ASC, m.user_id ASC`,
    [workspaceId],
  );
  return res.rows.map((r) => ({
    userId: r.user_id,
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    joinedAt: r.joined_at.toISOString(),
  }));
}

interface LockedMemberRow {
  user_id: string;
  role: WorkspaceMemberRole;
  joined_at: Date;
  email: string;
  display_name: string;
}

async function lockWorkspaceAndMembers(
  client: Queryable,
  workspaceId: string,
  userIds: readonly string[],
): Promise<Map<string, LockedMemberRow>> {
  const wsRes = await client.query<{ id: string }>(
    `SELECT id FROM workspaces WHERE id = $1 AND status = 'active' FOR UPDATE`,
    [workspaceId],
  );
  if (!wsRes.rows[0]) {
    throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
  const uniqueIds = Array.from(new Set(userIds)).sort();
  const membersRes = await client.query<LockedMemberRow>(
    `SELECT m.user_id, m.role, m.joined_at, u.email, u.display_name
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND m.user_id = ANY($2::text[])
     ORDER BY m.user_id ASC
     FOR UPDATE OF m`,
    [workspaceId, uniqueIds],
  );
  return new Map(membersRes.rows.map((row) => [row.user_id, row]));
}

export async function updateWorkspaceMemberRole(
  pool: PgPool,
  input: { workspaceId: string; actorUserId: string; targetUserId: string; nextRole: unknown },
): Promise<{ member: WorkspaceMemberSummary; revokedSessions: number; revokedSessionIds: string[] }> {
  const targetUserId = input.targetUserId.trim();
  if (!targetUserId) throw new CloudAuthError(400, 'INVALID_USER_ID', 'targetUserId is required');
  if (input.nextRole === 'owner') {
    throw new CloudAuthError(400, 'USE_TRANSFER_OWNER', 'Use transfer-owner to change workspace ownership');
  }
  if (!isInvitableRole(input.nextRole)) {
    throw new CloudAuthError(400, 'INVALID_ROLE', 'Role must be admin, editor, or viewer');
  }
  const nextRole = input.nextRole;
  return withTransaction(pool, async (client) => {
    const locked = await lockWorkspaceAndMembers(client, input.workspaceId, [input.actorUserId, targetUserId]);
    const actor = locked.get(input.actorUserId);
    if (!actor) throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    if (actor.role !== 'owner' && actor.role !== 'admin') {
      throw new CloudAuthError(403, 'FORBIDDEN', 'Only workspace owners or admins can update member roles');
    }
    const target = locked.get(targetUserId);
    if (!target) throw new CloudAuthError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
    if (target.role === 'owner') {
      throw new CloudAuthError(400, 'USE_TRANSFER_OWNER', 'Use transfer-owner to change workspace ownership');
    }
    if (actor.role !== 'owner' && (nextRole === 'admin' || target.role === 'admin')) {
      throw new CloudAuthError(403, 'FORBIDDEN', 'Only workspace owners can promote to or demote from admin');
    }
    await client.query(
      `UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, targetUserId, nextRole],
    );
    const delSessions = await client.query<{ id: string }>(
      `DELETE FROM sessions WHERE user_id = $1 AND active_ws_id = $2 RETURNING id`,
      [targetUserId, input.workspaceId],
    );
    const revokedSessionIds = delSessions.rows.map((r) => r.id);
    if (revokedSessionIds.length > 0) {
      await notifySessionsRevoked(client, targetUserId, revokedSessionIds);
    }
    await writeWorkspaceAuditLog(client, {
      operatorId: input.actorUserId,
      action: 'workspace.member.role_updated',
      targetType: 'workspace_member',
      targetId: `${input.workspaceId}:${targetUserId}`,
      payload: {
        workspaceId: input.workspaceId,
        targetUserId,
        previousRole: target.role,
        nextRole,
        revokedSessions: revokedSessionIds.length,
      },
    });
    return {
      member: {
        userId: target.user_id,
        email: target.email,
        displayName: target.display_name,
        role: nextRole,
        joinedAt: target.joined_at.toISOString(),
      },
      revokedSessions: revokedSessionIds.length,
      revokedSessionIds,
    };
  });
}

export async function removeWorkspaceMember(
  pool: PgPool,
  input: { workspaceId: string; actorUserId: string; targetUserId: string },
): Promise<{ removed: true; userId: string; revokedSessions: number; revokedSessionIds: string[] }> {
  const targetUserId = input.targetUserId.trim();
  if (!targetUserId) throw new CloudAuthError(400, 'INVALID_USER_ID', 'targetUserId is required');
  return withTransaction(pool, async (client) => {
    const locked = await lockWorkspaceAndMembers(client, input.workspaceId, [input.actorUserId, targetUserId]);
    const actor = locked.get(input.actorUserId);
    if (!actor) throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    const target = locked.get(targetUserId);
    if (!target) throw new CloudAuthError(404, 'MEMBER_NOT_FOUND', 'Workspace member not found');
    if (target.role === 'owner') {
      throw new CloudAuthError(400, 'CANNOT_REMOVE_OWNER', 'Workspace owner cannot be removed');
    }
    const isSelf = input.actorUserId === targetUserId;
    if (!isSelf) {
      if (actor.role !== 'owner' && actor.role !== 'admin') {
        throw new CloudAuthError(403, 'FORBIDDEN', 'Only workspace owners or admins can remove members');
      }
      if (actor.role === 'admin' && target.role === 'admin') {
        throw new CloudAuthError(403, 'FORBIDDEN', 'Admins cannot remove other admins');
      }
    }
    const delSessions = await client.query<{ id: string }>(
      `DELETE FROM sessions WHERE user_id = $1 AND active_ws_id = $2 RETURNING id`,
      [targetUserId, input.workspaceId],
    );
    await client.query(
      `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, targetUserId],
    );
    const revokedSessionIds = delSessions.rows.map((r) => r.id);
    if (revokedSessionIds.length > 0) {
      await notifySessionsRevoked(client, targetUserId, revokedSessionIds);
    }
    await writeWorkspaceAuditLog(client, {
      operatorId: input.actorUserId,
      action: 'workspace.member.removed',
      targetType: 'workspace_member',
      targetId: `${input.workspaceId}:${targetUserId}`,
      payload: {
        workspaceId: input.workspaceId,
        targetUserId,
        removedRole: target.role,
        selfLeave: isSelf,
        revokedSessions: revokedSessionIds.length,
      },
    });
    return {
      removed: true as const,
      userId: targetUserId,
      revokedSessions: revokedSessionIds.length,
      revokedSessionIds,
    };
  });
}

export async function transferWorkspaceOwner(
  pool: PgPool,
  input: { workspaceId: string; actorUserId: string; newOwnerUserId: string },
): Promise<{
  workspaceId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
  notifiedSessions: number;
  notifiedSessionIds: string[];
}> {
  const newOwnerUserId = input.newOwnerUserId.trim();
  if (!newOwnerUserId) throw new CloudAuthError(400, 'INVALID_USER_ID', 'newOwnerUserId is required');
  return withTransaction(pool, async (client) => {
    const locked = await lockWorkspaceAndMembers(client, input.workspaceId, [input.actorUserId, newOwnerUserId]);
    const actor = locked.get(input.actorUserId);
    if (!actor) throw new CloudAuthError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
    if (actor.role !== 'owner') {
      throw new CloudAuthError(403, 'FORBIDDEN', 'Only the workspace owner can transfer ownership');
    }
    if (newOwnerUserId === input.actorUserId) {
      throw new CloudAuthError(400, 'INVALID_TRANSFER_TARGET', 'New owner must be a different workspace member');
    }
    const target = locked.get(newOwnerUserId);
    if (!target) throw new CloudAuthError(404, 'MEMBER_NOT_FOUND', 'New owner must be an existing workspace member');

    await client.query(
      `UPDATE workspace_members SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.actorUserId],
    );
    await client.query(
      `UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, newOwnerUserId],
    );
    await client.query(
      `UPDATE workspaces SET owner_user_id = $2 WHERE id = $1`,
      [input.workspaceId, newOwnerUserId],
    );

    const activeSessions = await client.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM sessions WHERE active_ws_id = $1 AND user_id = ANY($2::text[])`,
      [input.workspaceId, [input.actorUserId, newOwnerUserId]],
    );
    const byUser = new Map<string, string[]>();
    const notifiedSessionIds: string[] = [];
    for (const row of activeSessions.rows) {
      notifiedSessionIds.push(row.id);
      const list = byUser.get(row.user_id) ?? [];
      list.push(row.id);
      byUser.set(row.user_id, list);
    }
    for (const [userId, ids] of byUser) {
      await notifySessionsRevoked(client, userId, ids);
    }
    await writeWorkspaceAuditLog(client, {
      operatorId: input.actorUserId,
      action: 'workspace.owner_transferred',
      targetType: 'workspace',
      targetId: input.workspaceId,
      payload: {
        workspaceId: input.workspaceId,
        previousOwnerUserId: input.actorUserId,
        newOwnerUserId,
        notifiedSessions: notifiedSessionIds.length,
      },
    });
    return {
      workspaceId: input.workspaceId,
      previousOwnerUserId: input.actorUserId,
      newOwnerUserId,
      notifiedSessions: notifiedSessionIds.length,
      notifiedSessionIds,
    };
  });
}

async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > MAX_WORKSPACE_BODY_BYTES) {
      throw new CloudAuthError(413, 'payload_too_large', 'Payload too large');
    }
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WORKSPACE_BODY_BYTES) {
        // fail-open: abort oversized workspace request body immediately.
        await reader.cancel().catch(() => undefined);
        throw new CloudAuthError(413, 'payload_too_large', 'Payload too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    // fail-open: treat invalid JSON as empty object so validation rejects cleanly.
    return {};
  }
}

export async function handleCloudWorkspaceRoute(
  c: Context,
  pool: PgPool,
  session: CloudAuthSession,
  pathname: string,
  apiPrefix: string,
  onSessionDisconnected: (sessionId: string) => void,
  options?: { enableTeams?: boolean; keyPoolMode?: 'pooled' | 'master'; masterKeyRing?: CloudMasterKeyRing },
): Promise<Response> {
  const method = c.req.method.toUpperCase();
  const rel = pathname.slice(apiPrefix.length);
  try {
    if (rel === '/cloud/workspaces' && method === 'GET') {
      const workspaces = await listUserWorkspaces(pool, session.userId, session.workspaceId);
      return c.json({ workspaces }, 200, { 'Cache-Control': 'no-store' });
    }
    if (rel === '/cloud/workspaces' && method === 'POST') {
      if (options?.enableTeams === false) {
        return c.json(
          { error: 'Self-serve team workspace creation is disabled in Phase 1', code: 'teams_disabled_in_phase1' },
          403,
          { 'Cache-Control': 'no-store' },
        );
      }
      const body = await readJsonObject(c.req.raw);
      const workspace = await createTeamWorkspace(pool, {
        userId: session.userId,
        name: typeof body.name === 'string' ? body.name : '',
        keyPoolMode: options?.keyPoolMode,
        masterKeyRing: options?.masterKeyRing,
      });
      return c.json({ workspace }, 201, { 'Cache-Control': 'no-store' });
    }
    if (rel === '/cloud/workspaces/switch' && method === 'POST') {
      const body = await readJsonObject(c.req.raw);
      const switched = await switchActiveWorkspace(pool, {
        sessionId: session.sessionId,
        userId: session.userId,
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
      });
      onSessionDisconnected(session.sessionId);
      return c.json(switched, 200, { 'Cache-Control': 'no-store' });
    }
    if (rel === '/cloud/workspaces/join' && method === 'POST') {
      const body = await readJsonObject(c.req.raw);
      const joined = await acceptTeamInvite(pool, { userId: session.userId, code: typeof body.code === 'string' ? body.code : '' });
      return c.json(joined, 200, { 'Cache-Control': 'no-store' });
    }
    const inviteMatch = /^\/cloud\/workspaces\/([^/]+)\/invites$/.exec(rel);
    if (inviteMatch && method === 'POST') {
      const workspaceId = safeDecodeSegment(inviteMatch[1]);
      if (!workspaceId) return c.json({ error: 'Invalid workspace id', code: 'INVALID_WORKSPACE_ID' }, 400, { 'Cache-Control': 'no-store' });
      const body = await readJsonObject(c.req.raw);
      const role = body.role === undefined ? undefined : (body.role as InvitableWorkspaceRole);
      const invite = await createTeamInvite(pool, { workspaceId, actorUserId: session.userId, role });
      return c.json(invite, 201, { 'Cache-Control': 'no-store' });
    }
    const membersMatch = /^\/cloud\/workspaces\/([^/]+)\/members$/.exec(rel);
    if (membersMatch && method === 'GET') {
      const workspaceId = safeDecodeSegment(membersMatch[1]);
      if (!workspaceId) return c.json({ error: 'Invalid workspace id', code: 'INVALID_WORKSPACE_ID' }, 400, { 'Cache-Control': 'no-store' });
      const members = await listWorkspaceMembers(pool, workspaceId, session.userId);
      return c.json({ members }, 200, { 'Cache-Control': 'no-store' });
    }
    const memberMatch = /^\/cloud\/workspaces\/([^/]+)\/members\/([^/]+)$/.exec(rel);
    if (memberMatch) {
      const workspaceId = safeDecodeSegment(memberMatch[1]);
      const targetUserId = safeDecodeSegment(memberMatch[2]);
      if (!workspaceId || !targetUserId) {
        return c.json({ error: 'Invalid workspace or user id', code: 'INVALID_USER_ID' }, 400, { 'Cache-Control': 'no-store' });
      }
      if (method === 'PATCH') {
        const body = await readJsonObject(c.req.raw);
        const updated = await updateWorkspaceMemberRole(pool, {
          workspaceId,
          actorUserId: session.userId,
          targetUserId,
          nextRole: body.role,
        });
        for (const sid of updated.revokedSessionIds) onSessionDisconnected(sid);
        return c.json({ member: updated.member, revokedSessions: updated.revokedSessions }, 200, { 'Cache-Control': 'no-store' });
      }
      if (method === 'DELETE') {
        const removed = await removeWorkspaceMember(pool, { workspaceId, actorUserId: session.userId, targetUserId });
        for (const sid of removed.revokedSessionIds) onSessionDisconnected(sid);
        return c.json({ removed: removed.removed, userId: removed.userId, revokedSessions: removed.revokedSessions }, 200, { 'Cache-Control': 'no-store' });
      }
    }
    const transferMatch = /^\/cloud\/workspaces\/([^/]+)\/transfer-owner$/.exec(rel);
    if (transferMatch && method === 'POST') {
      const workspaceId = safeDecodeSegment(transferMatch[1]);
      if (!workspaceId) return c.json({ error: 'Invalid workspace id', code: 'INVALID_WORKSPACE_ID' }, 400, { 'Cache-Control': 'no-store' });
      const body = await readJsonObject(c.req.raw);
      const transferred = await transferWorkspaceOwner(pool, {
        workspaceId,
        actorUserId: session.userId,
        newOwnerUserId: typeof body.newOwnerUserId === 'string' ? body.newOwnerUserId : '',
      });
      for (const sid of transferred.notifiedSessionIds) onSessionDisconnected(sid);
      return c.json({
        workspaceId: transferred.workspaceId,
        previousOwnerUserId: transferred.previousOwnerUserId,
        newOwnerUserId: transferred.newOwnerUserId,
        notifiedSessions: transferred.notifiedSessions,
      }, 200, { 'Cache-Control': 'no-store' });
    }
    return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, { 'Cache-Control': 'no-store' });
  } catch (err) {
    if (err instanceof CloudAuthError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400, { 'Cache-Control': 'no-store' });
    }
    throw err;
  }
}
