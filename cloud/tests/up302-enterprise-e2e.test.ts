import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { hashInviteCode } from '../auth/service.ts';
import type { CloudConfig } from '../config.ts';
import { createCloudGateway } from '../entry.ts';
import { evaluateCloudRoute } from '../route-policy.ts';
import { handleCloudOpsRoute } from '../routes/enterprise-endpoints.ts';
import { S3Client } from '../storage/s3-client.ts';
import { acceptTeamInvite } from '../workspaces/service.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of setCookieHeaders) {
    const first = h.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return out;
}

interface TestUser {
  cookie: string;
  csrfToken: string;
  workspaceId: string;
  userId: string;
  email: string;
}

async function setupEnterpriseGateway(t: test.TestContext) {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-up302');
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-up302-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const otps = new Map<string, string>();
  const adminToken = 'up302-admin-secret-token';
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41781',
    trustedOrigins: ['http://127.0.0.1:41781'],
    databaseUrl: db.appUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'up302-pepper',
    adminToken,
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: s3Mock.endpoint,
      region: 'us-east-1',
      bucket: 'opentv-up302',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      publicOrigin: s3Mock.endpoint,
      redirectReads: '0',
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    keyProvisioner: 'master',
    masterKeyApiKey: 'mk_secret_canary_up302',
    enableAgent: false,
    enableRemoteMcp: false,
    enableTeams: true,
    capabilities: { remake: false, interactive: false, director3d: false, agent: false, remoteMcp: false },
  };
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-up302',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    publicOrigin: s3Mock.endpoint,
  });
  const gateway = await createCloudGateway(config, {
    pool: db.appPool,
    s3,
    webDistDir: webDist,
    enableListener: false,
    sendEmail: async (msg) => {
      const m = /\d{6}/.exec(msg.text);
      if (m) otps.set(msg.to, m[0]);
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });

  const invite = async (code: string) => {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses)
       VALUES ($1, $2, 10000000, 10000000, 10)`,
      [hashInviteCode(code), code.slice(-4)],
    );
  };

  const signup = async (email: string, inviteCode: string): Promise<TestUser> => {
    // Clear test OTP cooldown history so synthetic users can all complete real HTTP signup from the same test peer.
    await db.bootstrapPool.query('DELETE FROM email_verifications');
    const g = await gateway.app.request(`${config.publicOrigin}/auth/signup`);
    const csrf = extractCookies(g.headers.getSetCookie()).get('opentv_csrf')!;
    await gateway.app.request(`${config.publicOrigin}/auth/otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email, inviteCode, csrf }),
    });
    const res = await gateway.app.request(`${config.publicOrigin}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email, password: 'StrongPassword123!', displayName: email.split('@')[0], inviteCode, otpCode: otps.get(email), csrf }),
    });
    assert.equal(res.status, 201);
    const body = await res.json() as { session: { workspace: { id: string }; user: { id: string }; csrfToken: string } };
    return {
      cookie: `opentv_sid=${extractCookies(res.headers.getSetCookie()).get('opentv_sid')}`,
      csrfToken: body.session.csrfToken,
      workspaceId: body.session.workspace.id,
      userId: body.session.user.id,
      email,
    };
  };

  const api = (
    user: { cookie: string; csrfToken: string },
    method: string,
    pathname: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) =>
    gateway.app.request(`${config.publicOrigin}${pathname}`, {
      method,
      headers: {
        Cookie: user.cookie,
        ...(method !== 'GET' && method !== 'HEAD'
          ? { Origin: config.publicOrigin, 'X-CSRF-Token': user.csrfToken, 'Content-Type': 'application/json' }
          : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const switchWs = async (user: TestUser, workspaceId: string) => {
    const res = await api(user, 'POST', '/api/cloud/workspaces/switch', { workspaceId });
    assert.equal(res.status, 200);
    const body = await res.json() as { csrfToken: string };
    return { ...user, workspaceId, csrfToken: body.csrfToken };
  };

  return { db, config, gateway, projectsDir, invite, signup, api, switchWs };
}

test('route policy maps cloud-ops and cloud-v1 endpoints with strict HTTP methods', () => {
  const caps = { remake: false, interactive: false, director3d: false, agent: false, remoteMcp: false };
  const empty = new URLSearchParams();
  assert.deepEqual(evaluateCloudRoute('GET', '/api/cloud/ops/overview', empty, caps), { action: 'allow', handler: 'cloud-ops' });
  assert.equal(evaluateCloudRoute('POST', '/api/cloud/ops/overview', empty, caps).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('GET', '/api/v1/pricing', empty, caps), { action: 'allow', handler: 'cloud-v1' });
  assert.equal(evaluateCloudRoute('POST', '/api/v1/pricing', empty, caps).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('POST', '/api/v1/workflows/tpl_123/run', empty, caps), { action: 'allow', handler: 'cloud-v1' });
  assert.equal(evaluateCloudRoute('GET', '/api/v1/workflows/tpl_123/run', empty, caps).action, 'deny');
});

test('workspace member RBAC: role invites, legacy fallback, role/admin/owner guards, revoke+NOTIFY, transfer-owner, and audit receipts', async (t) => {
  const env = await setupEnterpriseGateway(t);
  await env.invite('ENT-RBAC-SIGNUP');

  const notifyEvents: Array<{ userId?: string; sessionIds?: string[] }> = [];
  const listener = new pg.Client({ connectionString: env.db.appUrl });
  listener.on('error', () => undefined);
  await listener.connect();
  try {
    listener.on('notification', (msg) => {
      if (msg.channel === 'cloud_session_revoked' && msg.payload) {
        notifyEvents.push(JSON.parse(msg.payload) as { userId?: string; sessionIds?: string[] });
      }
    });
    await listener.query('LISTEN cloud_session_revoked');

    const owner = await env.signup('owner-ent@example.com', 'ENT-RBAC-SIGNUP');
  const admin = await env.signup('admin-ent@example.com', 'ENT-RBAC-SIGNUP');
  const admin2 = await env.signup('admin2-ent@example.com', 'ENT-RBAC-SIGNUP');
  const editor = await env.signup('editor-ent@example.com', 'ENT-RBAC-SIGNUP');
  const viewer = await env.signup('viewer-ent@example.com', 'ENT-RBAC-SIGNUP');
  const outsider = await env.signup('outsider-ent@example.com', 'ENT-RBAC-SIGNUP');

  // Create team workspace owned by `owner`.
  const wsRes = await env.api(owner, 'POST', '/api/cloud/workspaces', { name: 'Enterprise Team' });
  assert.equal(wsRes.status, 201);
  const { workspace } = await wsRes.json() as { workspace: { id: string } };
  const teamWsId = workspace.id;

  // Invalid invite role rejected with 400 INVALID_ROLE.
  for (const badRole of ['owner', 'superadmin', 123]) {
    const badRes = await env.api(owner, 'POST', `/api/cloud/workspaces/${teamWsId}/invites`, { role: badRole });
    assert.equal(badRes.status, 400);
    assert.equal(((await badRes.json()) as { code: string }).code, 'INVALID_ROLE');
  }

  // Owner invites admin, admin2, viewer; default invite omits role -> editor.
  const mkInvite = async (actor: TestUser, role?: string) => {
    const res = await env.api(actor, 'POST', `/api/cloud/workspaces/${teamWsId}/invites`, role ? { role } : {});
    assert.equal(res.status, 201);
    return await res.json() as { code: string; role: string };
  };
  const invAdmin = await mkInvite(owner, 'admin');
  const invAdmin2 = await mkInvite(owner, 'admin');
  const invDefault = await mkInvite(owner);
  const invViewer = await mkInvite(owner, 'viewer');
  assert.equal(invAdmin.role, 'admin');
  assert.equal(invDefault.role, 'editor');
  assert.equal(invViewer.role, 'viewer');

  assert.equal((await env.api(admin, 'POST', '/api/cloud/workspaces/join', { code: invAdmin.code })).status, 200);
  assert.equal((await env.api(admin2, 'POST', '/api/cloud/workspaces/join', { code: invAdmin2.code })).status, 200);
  assert.equal((await env.api(editor, 'POST', '/api/cloud/workspaces/join', { code: invDefault.code })).status, 200);
  assert.equal((await env.api(viewer, 'POST', '/api/cloud/workspaces/join', { code: invViewer.code })).status, 200);

  // Legacy 2-segment invite note falls back strictly to editor.
  const legacyCode = 'OTV-T-LEGACY01';
  await env.db.bootstrapPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count, target_ws_id, expires_at, note)
     VALUES ($1, 'OTV-T-LEGA', 0, 0, 1, 0, $2, now() + interval '1 day', $3)`,
    [hashInviteCode(legacyCode), teamWsId, `team_invite:${owner.userId}`],
  );
  const legacyUser = await env.signup('legacy-ent@example.com', 'ENT-RBAC-SIGNUP');
  const legacyJoined = await acceptTeamInvite(env.db.appPool, { userId: legacyUser.userId, code: legacyCode });
  assert.equal(legacyJoined.role, 'editor');

  // Switch members into the team workspace so active sessions exist for revocation/NOTIFY assertions.
  const ownerWs = await env.switchWs(owner, teamWsId);
  const adminWs = await env.switchWs(admin, teamWsId);
  const admin2Ws = await env.switchWs(admin2, teamWsId);
  const editorWs = await env.switchWs(editor, teamWsId);
  const viewerWs = await env.switchWs(viewer, teamWsId);

  // Non-member cannot list members (404).
  assert.equal((await env.api(outsider, 'GET', `/api/cloud/workspaces/${teamWsId}/members`)).status, 404);

  // Member list puts owner first, then joined_at order.
  const listRes = await env.api(viewerWs, 'GET', `/api/cloud/workspaces/${teamWsId}/members`);
  assert.equal(listRes.status, 200);
  const { members } = await listRes.json() as { members: Array<{ userId: string; role: string; email: string; displayName: string; joinedAt: string }> };
  assert.equal(members[0].userId, owner.userId);
  assert.equal(members[0].role, 'owner');
  assert.equal(members.find((m) => m.userId === admin.userId)?.role, 'admin');
  assert.equal(members.find((m) => m.userId === editor.userId)?.role, 'editor');
  assert.equal(members.find((m) => m.userId === viewer.userId)?.role, 'viewer');

  // Admin cannot create admin invites, but can create editor/viewer invites.
  assert.equal((await env.api(adminWs, 'POST', `/api/cloud/workspaces/${teamWsId}/invites`, { role: 'admin' })).status, 403);
  assert.equal((await env.api(adminWs, 'POST', `/api/cloud/workspaces/${teamWsId}/invites`, { role: 'viewer' })).status, 201);

  // CSRF check on member PATCH.
  assert.equal((await env.api(ownerWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${editor.userId}`, { role: 'viewer' }, { 'X-CSRF-Token': 'bad' })).status, 403);

  // Role mutation guards.
  assert.equal((await env.api(editorWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${viewer.userId}`, { role: 'editor' })).status, 403);
  assert.equal(((await (await env.api(ownerWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${owner.userId}`, { role: 'editor' })).json()) as { code: string }).code, 'USE_TRANSFER_OWNER');
  assert.equal(((await (await env.api(ownerWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${editor.userId}`, { role: 'owner' })).json()) as { code: string }).code, 'USE_TRANSFER_OWNER');
  assert.equal(((await (await env.api(ownerWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${editor.userId}`, { role: 'bogus' })).json()) as { code: string }).code, 'INVALID_ROLE');
  assert.equal((await env.api(adminWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${editor.userId}`, { role: 'admin' })).status, 403);
  assert.equal((await env.api(adminWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${admin2.userId}`, { role: 'editor' })).status, 403);

  // Owner updates viewer -> editor; revokes viewer session + emits PG NOTIFY.
  notifyEvents.length = 0;
  const patchRes = await env.api(ownerWs, 'PATCH', `/api/cloud/workspaces/${teamWsId}/members/${viewer.userId}`, { role: 'editor' });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json() as { member: { role: string }; revokedSessions: number };
  assert.equal(patchBody.member.role, 'editor');
  assert.equal(patchBody.revokedSessions, 1);
  assert.equal((await env.api(viewerWs, 'GET', '/api/cloud/session')).status, 401);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(notifyEvents.some((e) => e.userId === viewer.userId && Array.isArray(e.sessionIds) && e.sessionIds.length === 1));

  // Admin cannot remove owner (400) or another admin (403); editor cannot remove another member (403).
  assert.equal(((await (await env.api(adminWs, 'DELETE', `/api/cloud/workspaces/${teamWsId}/members/${owner.userId}`)).json()) as { code: string }).code, 'CANNOT_REMOVE_OWNER');
  assert.equal((await env.api(adminWs, 'DELETE', `/api/cloud/workspaces/${teamWsId}/members/${admin2.userId}`)).status, 403);
  assert.equal((await env.api(editorWs, 'DELETE', `/api/cloud/workspaces/${teamWsId}/members/${admin2.userId}`)).status, 403);

  // Admin removes editor -> session deleted + PG NOTIFY emitted.
  notifyEvents.length = 0;
  const delRes = await env.api(adminWs, 'DELETE', `/api/cloud/workspaces/${teamWsId}/members/${editor.userId}`);
  assert.equal(delRes.status, 200);
  assert.equal(((await delRes.json()) as { removed: boolean; revokedSessions: number }).revokedSessions, 1);
  assert.equal((await env.api(editorWs, 'GET', '/api/cloud/session')).status, 401);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(notifyEvents.some((e) => e.userId === editor.userId && Array.isArray(e.sessionIds) && e.sessionIds.length === 1));

  // Non-owner self-leave succeeds.
  const leaveRes = await env.api(admin2Ws, 'DELETE', `/api/cloud/workspaces/${teamWsId}/members/${admin2.userId}`);
  assert.equal(leaveRes.status, 200);
  assert.equal((await env.api(admin2Ws, 'GET', '/api/cloud/session')).status, 401);

  // Owner transfer guards and atomic swap.
  assert.equal((await env.api(adminWs, 'POST', `/api/cloud/workspaces/${teamWsId}/transfer-owner`, { newOwnerUserId: admin.userId })).status, 403);
  assert.equal((await env.api(ownerWs, 'POST', `/api/cloud/workspaces/${teamWsId}/transfer-owner`, { newOwnerUserId: owner.userId })).status, 400);
  assert.equal((await env.api(ownerWs, 'POST', `/api/cloud/workspaces/${teamWsId}/transfer-owner`, { newOwnerUserId: outsider.userId })).status, 404);

  notifyEvents.length = 0;
  const xferRes = await env.api(ownerWs, 'POST', `/api/cloud/workspaces/${teamWsId}/transfer-owner`, { newOwnerUserId: admin.userId });
  assert.equal(xferRes.status, 200);
  const xferBody = await xferRes.json() as { previousOwnerUserId: string; newOwnerUserId: string; notifiedSessions: number };
  assert.equal(xferBody.previousOwnerUserId, owner.userId);
  assert.equal(xferBody.newOwnerUserId, admin.userId);
  assert.ok(xferBody.notifiedSessions >= 2);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(notifyEvents.some((e) => e.userId === admin.userId));
  assert.ok(notifyEvents.some((e) => e.userId === owner.userId));

  const wsDb = await env.db.bootstrapPool.query<{ owner_user_id: string }>('SELECT owner_user_id FROM workspaces WHERE id = $1', [teamWsId]);
  assert.equal(wsDb.rows[0]?.owner_user_id, admin.userId);
  // Previous owner is now admin and cannot transfer ownership again.
  assert.equal((await env.api(ownerWs, 'POST', `/api/cloud/workspaces/${teamWsId}/transfer-owner`, { newOwnerUserId: owner.userId })).status, 403);
  // Audit receipts recorded without email leakage.
  const audits = await env.db.bootstrapPool.query<{ action: string; payload_json: Record<string, unknown> }>(
    `SELECT action, payload_json FROM admin_audit_logs ORDER BY id ASC`,
  );
  assert.deepEqual(
    audits.rows.map((r) => r.action),
    ['workspace.member.role_updated', 'workspace.member.removed', 'workspace.member.removed', 'workspace.owner_transferred'],
  );
  assert.equal(JSON.stringify(audits.rows).includes('@example.com'), false);
  } finally {
    await listener.end();
  }
});

test('ops overview enforces admin token (403 unset / 401 wrong / 200 redacted) with zero email or secret leak', async (t) => {
  const env = await setupEnterpriseGateway(t);
  await env.invite('ENT-OPS-SIGNUP');
  const owner = await env.signup('secret-email-ops@example.com', 'ENT-OPS-SIGNUP');

  // Unset adminToken -> 403 ops_disabled.
  const unsetApp = new Hono();
  unsetApp.get('/api/cloud/ops/overview', (c) => handleCloudOpsRoute(c, { pool: env.db.appPool, adminToken: undefined }, '/api/cloud/ops/overview'));
  const unsetRes = await unsetApp.request('http://127.0.0.1/api/cloud/ops/overview', {
    headers: { Authorization: 'Bearer anything' },
  });
  assert.equal(unsetRes.status, 403);
  assert.equal(((await unsetRes.json()) as { code: string }).code, 'ops_disabled');

  // Missing / wrong token -> 401.
  assert.equal((await env.gateway.app.request(`${env.config.publicOrigin}/api/cloud/ops/overview`)).status, 401);
  assert.equal((await env.gateway.app.request(`${env.config.publicOrigin}/api/cloud/ops/overview`, {
    headers: { Authorization: 'Bearer wrong-token' },
  })).status, 401);

  // Seed a canary audit row containing sensitive data inside payload_json to verify it is never projected.
  await env.db.bootstrapPool.query(
    `INSERT INTO admin_audit_logs (operator_id, action, target_type, target_id, payload_json, request_id)
     VALUES ('cli', 'canary.audit', 'workspace', $1, $2::jsonb, 'req-canary')`,
    [owner.workspaceId, JSON.stringify({ email: 'canary-leak@example.com', ciphertext_b64: 'SECRET_CIPHERTEXT_999' })],
  );

  const okRes = await env.gateway.app.request(`${env.config.publicOrigin}/api/cloud/ops/overview`, {
    headers: { Authorization: `Bearer ${env.config.adminToken}` },
  });
  assert.equal(okRes.status, 200);
  const raw = await okRes.text();
  assert.equal(raw.includes('secret-email-ops@example.com'), false);
  assert.equal(raw.includes('canary-leak@example.com'), false);
  assert.equal(raw.includes('SECRET_CIPHERTEXT_999'), false);
  assert.equal(raw.includes('payload_json'), false);
  assert.equal(raw.includes('payloadJson'), false);
  assert.equal(raw.includes('ciphertext'), false);
  assert.equal(raw.includes('mk_secret_canary_up302'), false);
  assert.equal(raw.includes('up302-admin-secret-token'), false);

  const body = JSON.parse(raw) as {
    workspacesByStatus: Record<string, number>;
    usersByStatus: Record<string, number>;
    activeSessions: number;
    maasKeysByStatus: Record<string, number>;
    jobsByStatus: Record<string, number>;
    ordersByStatus: Record<string, number>;
    recentAudits: Array<Record<string, unknown>>;
  };
  assert.equal(body.workspacesByStatus.active, 1);
  assert.equal(body.usersByStatus.active, 1);
  assert.equal(body.activeSessions, 1);
  assert.ok(body.recentAudits.length >= 1);
  assert.deepEqual(
    Object.keys(body.recentAudits[0]).sort(),
    ['action', 'createdAt', 'id', 'operatorId', 'requestId', 'targetId', 'targetType'],
  );
});

test('public v1 API enforces PAT scopes/roles for pricing and delegates workflow run to create draft projects', async (t) => {
  const env = await setupEnterpriseGateway(t);
  await env.invite('ENT-V1-SIGNUP');
  const owner = await env.signup('v1-owner@example.com', 'ENT-V1-SIGNUP');
  const viewerUser = await env.signup('v1-viewer@example.com', 'ENT-V1-SIGNUP');

  await env.db.bootstrapPool.query(
    `INSERT INTO billing_tariffs (version, model_id, modality, unit, currency, base_cny_per_unit, platform_markup_bps, active)
     VALUES ('v2026-test', 'test-video-v1', 'video', 'second', 'CNY', 0.250000, 1000, true)`,
  );

  // Create PATs via API: read-only, write-only, execute.
  const createPat = async (label: string, scopes: string[]) => {
    const res = await env.api(owner, 'POST', '/api/cloud/pats', { label, scopes });
    assert.equal(res.status, 201);
    return ((await res.json()) as { pat: { token: string } }).pat.token;
  };
  const readToken = await createPat('reader', ['mcp:read']);
  const writeToken = await createPat('writer', ['mcp:read', 'mcp:write']);
  const execToken = await createPat('runner', ['mcp:read', 'mcp:execute']);

  // Create viewer PAT in owner's workspace (added as viewer).
  await env.db.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')`,
    [owner.workspaceId, viewerUser.userId],
  );
  const viewerWs = await env.switchWs(viewerUser, owner.workspaceId);
  // Temporarily elevate to owner to mint a PAT created_by viewerUser, then restore viewer role via DB.
  await env.db.bootstrapPool.query(
    `UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, viewerUser.userId],
  );
  const viewerTokenRes = await env.api(viewerWs, 'POST', '/api/cloud/pats', { label: 'viewer-exec', scopes: ['mcp:execute'] });
  assert.equal(viewerTokenRes.status, 201);
  const viewerExecPat = ((await viewerTokenRes.json()) as { pat: { token: string } }).pat.token;
  await env.db.bootstrapPool.query(
    `UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, viewerUser.userId],
  );

  // GET /api/v1/pricing
  assert.equal((await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/pricing`)).status, 401);
  assert.equal((await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/pricing`, {
    headers: { Authorization: 'Bearer invalid_token', Cookie: owner.cookie },
  })).status, 401);
  const priceCookieRes = await env.api(owner, 'GET', '/api/v1/pricing');
  assert.equal(priceCookieRes.status, 200);
  const pricePatRes = await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/pricing`, {
    headers: { Authorization: `Bearer ${readToken}` },
  });
  assert.equal(pricePatRes.status, 200);
  const priceBody = await pricePatRes.json() as { version: string; source: string; models: Array<{ modelId: string; platformMarkupBps: number }> };
  assert.equal(priceBody.source, 'db');
  assert.equal(priceBody.version, 'v2026-test');
  assert.ok(priceBody.models.some((m) => m.modelId === 'test-video-v1' && m.platformMarkupBps === 1000));
  assert.equal(JSON.stringify(priceBody).includes('mk_secret_canary_up302'), false);

  // Publish an app template owned by `owner`.
  const pubRes = await env.api(owner, 'POST', '/api/cloud/templates', {
    title: 'V1 Workflow Template',
    visibility: 'workspace',
    appMode: true,
    inputSchema: [{ key: 'topic', label: 'Topic', type: 'text', required: true, nodeId: 'n1' }],
    canvas: {
      nodes: [{ id: 'n1', type: 'text', data: { label: 'Intro', prompt: 'Default prompt' } }],
      edges: [],
    },
  });
  assert.equal(pubRes.status, 201);
  const templateId = ((await pubRes.json()) as { template: { id: string } }).template.id;

  // POST /api/v1/workflows/:id/run auth & RBAC checks.
  assert.equal((await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/workflows/${templateId}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { topic: 'space' } }),
  })).status, 401);

  const readRun = await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/workflows/${templateId}/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { topic: 'space' } }),
  });
  assert.equal(readRun.status, 403);
  assert.equal(((await readRun.json()) as { code: string }).code, 'pat_scope_denied');

  const writeRun = await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/workflows/${templateId}/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${writeToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { topic: 'space' } }),
  });
  assert.equal(writeRun.status, 403);
  assert.equal(((await writeRun.json()) as { code: string }).code, 'pat_scope_denied');

  const viewerPatRun = await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/workflows/${templateId}/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${viewerExecPat}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { topic: 'space' } }),
  });
  assert.equal(viewerPatRun.status, 403);
  assert.equal(((await viewerPatRun.json()) as { code: string }).code, 'role_forbidden');

  const viewerCookieRun = await env.api(viewerWs, 'POST', `/api/v1/workflows/${templateId}/run`, { inputs: { topic: 'space' } });
  assert.equal(viewerCookieRun.status, 403);
  assert.equal(((await viewerCookieRun.json()) as { code: string }).code, 'role_forbidden');

  const badCsrfRun = await env.api(owner, 'POST', `/api/v1/workflows/${templateId}/run`, { inputs: { topic: 'space' } }, { 'X-CSRF-Token': 'wrong' });
  assert.equal(badCsrfRun.status, 403);
  assert.equal(((await badCsrfRun.json()) as { code: string }).code, 'CSRF_INVALID');

  // Execute with mcp:execute PAT -> 201 and creates draft project in DB + disk.
  const execRun = await env.gateway.app.request(`${env.config.publicOrigin}/api/v1/workflows/${templateId}/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { topic: 'aurora' } }),
  });
  assert.equal(execRun.status, 201);
  const execBody = await execRun.json() as {
    createdProjectId: string;
    canvasId: string;
    materializedCanvas: { nodes: Array<{ data: { prompt: string } }> };
  };
  assert.ok(execBody.createdProjectId.startsWith('proj_'));
  assert.equal(execBody.materializedCanvas.nodes[0].data.prompt, 'aurora');

  const projRow = await env.db.bootstrapPool.query<{ project_id: string }>(
    `SELECT project_id FROM projects_index WHERE workspace_id = $1 AND project_id = $2`,
    [owner.workspaceId, execBody.createdProjectId],
  );
  assert.equal(projRow.rowCount, 1);
  const canvasRaw = await readFile(
    path.join(env.projectsDir, 'workspaces', owner.workspaceId, execBody.createdProjectId, 'canvases', `${execBody.canvasId}.json`),
    'utf8',
  );
  assert.ok(canvasRaw.includes('aurora'));

  // Execute with authenticated session cookie + Origin + CSRF -> 201.
  const cookieRun = await env.api(owner, 'POST', `/api/v1/workflows/${templateId}/run`, { inputs: { topic: 'nebula' } });
  assert.equal(cookieRun.status, 201);
  const cookieBody = await cookieRun.json() as { createdProjectId: string };
  assert.ok(cookieBody.createdProjectId.startsWith('proj_'));
  assert.notEqual(cookieBody.createdProjectId, execBody.createdProjectId);
});
