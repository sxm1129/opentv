import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { CloudAuthError, generateCsrfToken, hashInviteCode, type CloudAuthSession } from '../auth/service.ts';
import type { CloudMasterKeyRing } from '../config.ts';
import { type PgPool, withTransaction } from '../db.ts';
import { ensureMasterPoolAnchorRow } from '../keys/provisioner.ts';

export interface WorkspaceSummary {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  balanceMicro: string;
  reservedMicro: string;
  active: boolean;
}

const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TEAMS_PER_USER = 5;
const MAX_WORKSPACE_BODY_BYTES = 16 * 1024;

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

export async function createTeamInvite(pool: PgPool, input: { workspaceId: string; actorUserId: string }): Promise<{ code: string; expiresAt: string }> {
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
  const code = `OTV-T-${randomBytes(6).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(Date.now() + TEAM_INVITE_TTL_MS);
  await pool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count, target_ws_id, expires_at, note)
     VALUES ($1, $2, 0, 0, 1, 0, $3, $4, $5)`,
    [hashInviteCode(code), code.slice(0, 10), input.workspaceId, expiresAt, `team_invite:${input.actorUserId}`],
  );
  return { code, expiresAt: expiresAt.toISOString() };
}

export async function acceptTeamInvite(pool: PgPool, input: { userId: string; code: string }): Promise<{ workspaceId: string; alreadyMember?: boolean }> {
  const raw = input.code.trim();
  if (!raw) throw new CloudAuthError(400, 'INVITE_INVALID', 'Invitation code is invalid or expired');
  return withTransaction(pool, async (client) => {
    const inv = await client.query<{
      code_sha256: string;
      target_ws_id: string;
      used_count: number;
      max_uses: number;
    }>(
      `SELECT code_sha256, target_ws_id, used_count, max_uses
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
    const inserted = await client.query<{ workspace_id: string }>(
      `INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ($1, $2, 'editor')
       ON CONFLICT (workspace_id, user_id) DO NOTHING
       RETURNING workspace_id`,
      [row.target_ws_id, input.userId],
    );
    if (!inserted.rows[0]) {
      return { workspaceId: row.target_ws_id, alreadyMember: true };
    }
    await client.query(
      'UPDATE invite_codes SET used_count = used_count + 1 WHERE code_sha256 = $1',
      [row.code_sha256],
    );
    return { workspaceId: row.target_ws_id };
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
      const workspaceId = decodeURIComponent(inviteMatch[1]);
      const invite = await createTeamInvite(pool, { workspaceId, actorUserId: session.userId });
      return c.json(invite, 201, { 'Cache-Control': 'no-store' });
    }
    return c.json({ error: 'Route not found', code: 'route_not_found' }, 404, { 'Cache-Control': 'no-store' });
  } catch (err) {
    if (err instanceof CloudAuthError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400, { 'Cache-Control': 'no-store' });
    }
    throw err;
  }
}
