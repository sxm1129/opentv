import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import type { CrdtOp, PresenceEntry } from '../../shared/canvas-crdt.ts';
import { hashInviteCode, sha256Hex } from '../auth/service.ts';
import type { CloudConfig } from '../config.ts';
import { assertSchemaCurrent, migrateDatabase } from '../db.ts';
import { createCloudGateway } from '../entry.ts';
import { evaluateCloudRoute } from '../route-policy.ts';
import { handleCollabCloudRoute } from '../routes/collab-endpoints.ts';
import { S3Client } from '../storage/s3-client.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

const API = standaloneApiPrefix;

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of setCookieHeaders) {
    const first = h.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return out;
}

function makeNode(id: string, x: number, y: number, prompt = 'shot') {
  return {
    id,
    type: 'image' as const,
    position: { x, y },
    data: { label: id, prompt, status: 'idle' as const },
  };
}

async function setupCollabGateway(t: test.TestContext) {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-collab');
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-up301-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const otps = new Map<string, string>();
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41881',
    trustedOrigins: ['http://127.0.0.1:41881'],
    databaseUrl: db.appUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'up301-pepper',
    adminToken: 'up301-admin-token',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: s3Mock.endpoint,
      region: 'us-east-1',
      bucket: 'opentv-collab',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      publicOrigin: s3Mock.endpoint,
      redirectReads: '0',
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    keyProvisioner: 'master',
    masterKeyApiKey: 'mk_test_up301',
    enableAgent: false,
    enableRemoteMcp: false,
    enableTeams: true,
    capabilities: { remake: false, interactive: false, director3d: false, agent: false, remoteMcp: false },
  };
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-collab',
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

  const signup = async (email: string, inviteCode: string, displayName = email) => {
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
      body: JSON.stringify({ email, password: 'StrongPassword123!', displayName, inviteCode, otpCode: otps.get(email), csrf }),
    });
    assert.equal(res.status, 201);
    const body = await res.json() as { session: { workspace: { id: string }; user: { id: string }; csrfToken: string } };
    return {
      cookie: `opentv_sid=${extractCookies(res.headers.getSetCookie()).get('opentv_sid')}`,
      csrfToken: body.session.csrfToken,
      workspaceId: body.session.workspace.id,
      userId: body.session.user.id,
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

  const createDirectUser = async (id: string, email: string, displayName: string) => {
    const wsId = `ws_${id}`;
    const rawToken = randomBytes(24).toString('base64url');
    const csrfToken = randomBytes(16).toString('base64url');
    await db.bootstrapPool.query(
      `INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'h', $3)`,
      [id, email, displayName],
    );
    await db.bootstrapPool.query(
      `INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ($1, $1, $2, $3)`,
      [wsId, displayName, id],
    );
    await db.bootstrapPool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [wsId, id],
    );
    await db.bootstrapPool.query(
      `INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
      [`sess_${id}`, sha256Hex(rawToken), id, wsId, csrfToken],
    );
    return {
      cookie: `opentv_sid=${rawToken}`,
      csrfToken,
      workspaceId: wsId,
      userId: id,
    };
  };

  return { db, config, gateway, invite, signup, createDirectUser, api };
}

test('Migration 008 is idempotent, creates CRDT/presence tables, indexes, FK cascade, and grants to opentv', async (t) => {
  const db = await createIsolatedPg(t);
  const rerun = await migrateDatabase(db.bootstrapPool);
  assert.equal(rerun.applied.length, 0);
  const latest = await assertSchemaCurrent(db.appPool);
  assert.match(latest, /^008_up301_crdt_collab\.sql$/);

  const tables = await db.appPool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN ('canvas_crdt_ops', 'canvas_presence')
     ORDER BY table_name ASC`,
  );
  assert.deepEqual(tables.rows.map((r) => r.table_name), ['canvas_crdt_ops', 'canvas_presence']);

  const privs = await db.appPool.query<{ ops_ins: boolean; pres_del: boolean; seq_usage: boolean }>(
    `SELECT
       has_table_privilege('opentv', 'canvas_crdt_ops', 'INSERT') AS ops_ins,
       has_table_privilege('opentv', 'canvas_presence', 'DELETE') AS pres_del,
       has_sequence_privilege('opentv', pg_get_serial_sequence('canvas_crdt_ops', 'seq'), 'USAGE') AS seq_usage`,
  );
  assert.deepEqual(privs.rows[0], { ops_ins: true, pres_del: true, seq_usage: true });

  // Verify FK cascade when project_meta_docs canvas row is deleted.
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'WS1', 'u1')`);
  await db.appPool.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication) VALUES ('p1', 'ws1', 'u1', 'P1', 'ready')`);
  await db.appPool.query(`INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json) VALUES ('ws1', 'p1', 'canvas', 'c1', '{}'::jsonb)`);
  await db.appPool.query(
    `INSERT INTO canvas_crdt_ops (workspace_id, project_id, canvas_id, op_id, actor_id, clock, collection, item_key, value_json, deleted, client_ts_ms)
     VALUES ('ws1', 'p1', 'c1', 'op1', 'u1', 1, 'nodes', 'n1', '{}'::jsonb, false, 1)`,
  );
  await db.appPool.query(`DELETE FROM project_meta_docs WHERE workspace_id = 'ws1' AND project_id = 'p1' AND doc_kind = 'canvas' AND doc_id = 'c1'`);
  const remaining = await db.appPool.query(`SELECT count(*)::int AS cnt FROM canvas_crdt_ops`);
  assert.equal(remaining.rows[0].cnt, 0);
});

test('Route policy routes /api/cloud/collab/* to cloud-collab and rejects unknown methods/subpaths', () => {
  const caps = { remake: false, interactive: false, director3d: false };
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/cloud/collab/p1/c1/state`, new URLSearchParams(), caps), { action: 'allow', handler: 'cloud-collab' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/cloud/collab/p1/c1/events`, new URLSearchParams(), caps), { action: 'allow', handler: 'cloud-collab' });
  assert.deepEqual(evaluateCloudRoute('POST', `${API}/cloud/collab/p1/c1/ops`, new URLSearchParams(), caps), { action: 'allow', handler: 'cloud-collab' });
  assert.deepEqual(evaluateCloudRoute('POST', `${API}/cloud/collab/p1/c1/presence`, new URLSearchParams(), caps), { action: 'allow', handler: 'cloud-collab' });
  assert.deepEqual(evaluateCloudRoute('DELETE', `${API}/cloud/collab/p1/c1/presence`, new URLSearchParams(), caps), { action: 'allow', handler: 'cloud-collab' });

  for (const denied of [
    ['GET', `${API}/cloud/collab/p1/c1/ops`],
    ['DELETE', `${API}/cloud/collab/p1/c1/state`],
    ['POST', `${API}/cloud/collab/p1/c1/unknown`],
    ['GET', `${API}/cloud/collab/p1/../c1/state`],
  ] as const) {
    const res = evaluateCloudRoute(denied[0], denied[1], new URLSearchParams(), caps);
    assert.equal(res.action, 'deny');
    if (res.action === 'deny') assert.equal(res.status, 404);
  }
});

test('Collab E2E: RBAC, CSRF, idempotent replay, concurrent convergence, tombstones, presence TTL, and isolation', async (t) => {
  const { db, config, gateway, invite, signup, createDirectUser, api } = await setupCollabGateway(t);
  await invite('UP301-TEST');
  const owner = await signup('owner@example.com', 'UP301-TEST', 'Owner');
  const viewer = await signup('viewer@example.com', 'UP301-TEST', 'Viewer');
  const editor = await signup('editor@example.com', 'UP301-TEST', 'Editor');
  // Create outsider directly to stay within the 3/min per-IP OTP signup rate limit.
  const outsider = await createDirectUser('u_outsider', 'outsider@example.com', 'Outsider');

  // Add viewer and editor into owner's workspace and switch their active sessions.
  await db.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer'), ($1, $3, 'editor')`,
    [owner.workspaceId, viewer.userId, editor.userId],
  );
  await db.bootstrapPool.query(
    `UPDATE sessions SET active_ws_id = $1 WHERE user_id = $2`,
    [owner.workspaceId, viewer.userId],
  );
  await db.bootstrapPool.query(
    `UPDATE sessions SET active_ws_id = $1 WHERE user_id = $2`,
    [owner.workspaceId, editor.userId],
  );

  // Seed project and initial canvas document in project_meta_docs.
  const projectId = 'proj_collab_1';
  const canvasId = 'canvas-main';
  await db.appPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication)
     VALUES ($1, $2, $3, 'Collab Film', 'ready')`,
    [projectId, owner.workspaceId, owner.userId],
  );
  await db.appPool.query(
    `INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json)
     VALUES ($1, $2, 'canvas', $3, $4::jsonb)`,
    [
      owner.workspaceId,
      projectId,
      canvasId,
      JSON.stringify({
        schemaVersion: 1,
        id: canvasId,
        projectId,
        name: 'Opening',
        nodes: [makeNode('n-seed', 0, 0, 'seed')],
        edges: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ],
  );

  // Unauthenticated access -> 401.
  const unauth = await gateway.app.request(`${config.publicOrigin}${API}/cloud/collab/${projectId}/${canvasId}/state`);
  assert.equal(unauth.status, 401);

  // Initial GET /state initializes from project_meta_docs.
  const initRes = await api(viewer, 'GET', `${API}/cloud/collab/${projectId}/${canvasId}/state`);
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json() as { serverSeq: number; canvas: { name: string; nodes: Array<{ id: string }> }; presence: PresenceEntry[] };
  assert.equal(initBody.serverSeq, 0);
  assert.equal(initBody.canvas.name, 'Opening');
  assert.deepEqual(initBody.canvas.nodes.map((n) => n.id), ['n-seed']);
  assert.deepEqual(initBody.presence, []);

  // Viewer MUST receive 403 on POST /ops.
  const op1: CrdtOp = { opId: 'op-seed-edit', actorId: owner.userId, clock: 1, collection: 'nodes', key: 'n-a', value: makeNode('n-a', 100, 20, 'A'), deleted: false, ts: 1_700_000_000_000 };
  const viewerWrite = await api(viewer, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] });
  assert.equal(viewerWrite.status, 403);

  // Untrusted origin / invalid CSRF -> 403.
  const badOrigin = await api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] }, { Origin: 'https://evil.example.com' });
  assert.equal(badOrigin.status, 403);
  const badCsrf = await api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] }, { 'X-CSRF-Token': 'wrong-token' });
  assert.equal(badCsrf.status, 403);

  // Oversized op batch (>200) -> 400.
  const tooManyOps = Array.from({ length: 201 }, (_, i) => ({
    opId: `batch-${i}`, actorId: editor.userId, clock: i + 1, collection: 'nodes', key: `n-${i}`, value: makeNode(`n-${i}`, i, i), deleted: false, ts: 1,
  }));
  const batchErr = await api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: tooManyOps });
  assert.equal(batchErr.status, 400);

  // Oversized body (>512 KiB) -> 413.
  const hugeRes = await api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, {
    ops: [{ opId: 'huge', actorId: editor.userId, clock: 1, collection: 'meta', key: 'note', value: 'x'.repeat(530 * 1024), deleted: false, ts: 1 }],
  });
  assert.equal(hugeRes.status, 413);

  // Concurrent two-actor edit convergence into project_meta_docs.
  const opB: CrdtOp = { opId: 'op-b-1', actorId: editor.userId, clock: 1, collection: 'nodes', key: 'n-b', value: makeNode('n-b', 200, 40, 'B'), deleted: false, ts: 1_700_000_000_001 };
  const [resA, resB] = await Promise.all([
    api(owner, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] }),
    api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [opB] }),
  ]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const bodyA = await resA.json() as { accepted: number; duplicated: number; serverSeq: number };
  const bodyB = await resB.json() as { accepted: number; duplicated: number; serverSeq: number };
  assert.equal(bodyA.accepted, 1);
  assert.equal(bodyB.accepted, 1);
  const seqAfterTwo = Math.max(bodyA.serverSeq, bodyB.serverSeq);
  assert.ok(seqAfterTwo >= 2);

  // Idempotent replay produces accepted=0, duplicated=1, same serverSeq.
  const replay = await api(editor, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] });
  assert.equal(replay.status, 200);
  const replayBody = await replay.json() as { accepted: number; duplicated: number; serverSeq: number };
  assert.equal(replayBody.accepted, 0);
  assert.equal(replayBody.duplicated, 1);
  assert.equal(replayBody.serverSeq, seqAfterTwo);

  // Verify project_meta_docs contains converged nodes.
  const persisted = await db.appPool.query<{ doc_json: { nodes: Array<{ id: string }> } }>(
    `SELECT doc_json FROM project_meta_docs WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3`,
    [owner.workspaceId, projectId, canvasId],
  );
  assert.deepEqual(persisted.rows[0].doc_json.nodes.map((n) => n.id), ['n-a', 'n-b', 'n-seed']);

  // Tombstone delete of n-seed beats seed snapshot and persists.
  const delSeed: CrdtOp = { opId: 'op-del-seed', actorId: owner.userId, clock: 2, collection: 'nodes', key: 'n-seed', value: null, deleted: true, ts: 1_700_000_000_002 };
  const delRes = await api(owner, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [delSeed] });
  assert.equal(delRes.status, 200);
  const afterDel = await db.appPool.query<{ doc_json: { nodes: Array<{ id: string }> } }>(
    `SELECT doc_json FROM project_meta_docs WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3`,
    [owner.workspaceId, projectId, canvasId],
  );
  assert.deepEqual(afterDel.rows[0].doc_json.nodes.map((n) => n.id), ['n-a', 'n-b']);

  // Presence upsert sanitizes PII & bounds, viewer allowed, stale (>45s) rows pruned, DELETE removes caller.
  await db.appPool.query(
    `INSERT INTO canvas_presence (workspace_id, project_id, canvas_id, actor_id, presence_json, updated_at)
     VALUES ($1, $2, $3, 'stale_actor', '{"actorId":"stale_actor","displayName":"Ghost"}'::jsonb, now() - interval '60 seconds')`,
    [owner.workspaceId, projectId, canvasId],
  );
  const presRes = await api(viewer, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/presence`, {
    actorId: 'spoofed',
    displayName: 'Bob bob@example.com /Users/bob/secret',
    cursor: { x: 99_999_999, y: 12.345 },
    selectedNodeIds: ['n-a', 'n-a', '/Users/bad'],
  });
  assert.equal(presRes.status, 200);
  const presBody = await presRes.json() as { entry: PresenceEntry; presence: PresenceEntry[] };
  assert.equal(presBody.entry.actorId, viewer.userId);
  assert.equal(presBody.entry.displayName, 'Bob');
  assert.deepEqual(presBody.entry.cursor, { x: 1_000_000, y: 12.35 });
  assert.deepEqual(presBody.entry.selectedNodeIds, ['n-a']);
  assert.deepEqual(presBody.presence.map((p) => p.actorId), [viewer.userId]);

  const staleCount = await db.appPool.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM canvas_presence WHERE actor_id = 'stale_actor'`,
  );
  assert.equal(staleCount.rows[0].cnt, 0);

  const delPres = await api(viewer, 'DELETE', `${API}/cloud/collab/${projectId}/${canvasId}/presence`);
  assert.equal(delPres.status, 200);
  const stateAfterDelPres = await (await api(owner, 'GET', `${API}/cloud/collab/${projectId}/${canvasId}/state`)).json() as { presence: PresenceEntry[] };
  assert.deepEqual(stateAfterDelPres.presence, []);

  // Cross-workspace isolation: outsider gets 404 on every endpoint.
  assert.equal((await api(outsider, 'GET', `${API}/cloud/collab/${projectId}/${canvasId}/state`)).status, 404);
  assert.equal((await api(outsider, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/ops`, { ops: [op1] })).status, 404);
  assert.equal((await api(outsider, 'GET', `${API}/cloud/collab/${projectId}/${canvasId}/events`)).status, 404);
  assert.equal((await api(outsider, 'POST', `${API}/cloud/collab/${projectId}/${canvasId}/presence`, { displayName: 'X' })).status, 404);
  assert.equal((await api(outsider, 'DELETE', `${API}/cloud/collab/${projectId}/${canvasId}/presence`)).status, 404);
});

test('Collab SSE events endpoint supports Last-Event-ID catch-up, live updates, heartbeat, and clean abort teardown', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_sse', 'sse@example.com', 'h', 'SSE User')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_sse', 'ws_sse', 'WS SSE', 'u_sse')`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_sse', 'u_sse', 'owner')`);
  await db.appPool.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication) VALUES ('p_sse', 'ws_sse', 'u_sse', 'SSE Project', 'ready')`);
  await db.appPool.query(`INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json) VALUES ('ws_sse', 'p_sse', 'canvas', 'c_sse', '{}'::jsonb)`);

  // Insert 2 ops upfront so Last-Event-ID=1 replays only seq=2.
  const firstSeq = (await db.appPool.query<{ seq: string }>(
    `INSERT INTO canvas_crdt_ops (workspace_id, project_id, canvas_id, op_id, actor_id, clock, collection, item_key, value_json, deleted, client_ts_ms)
     VALUES ('ws_sse', 'p_sse', 'c_sse', 'op-1', 'u_sse', 1, 'nodes', 'n1', $1::jsonb, false, 100) RETURNING seq::text`,
    [JSON.stringify(makeNode('n1', 1, 2))],
  )).rows[0].seq;
  const secondSeq = (await db.appPool.query<{ seq: string }>(
    `INSERT INTO canvas_crdt_ops (workspace_id, project_id, canvas_id, op_id, actor_id, clock, collection, item_key, value_json, deleted, client_ts_ms)
     VALUES ('ws_sse', 'p_sse', 'c_sse', 'op-2', 'u_sse', 2, 'nodes', 'n2', $1::jsonb, false, 200) RETURNING seq::text`,
    [JSON.stringify(makeNode('n2', 3, 4))],
  )).rows[0].seq;

  let trackedReleases = 0;
  const { Hono } = await import('hono');
  const app = new Hono();
  const origin = 'http://127.0.0.1:41882';
  const session = {
    sessionId: 'sess_sse',
    userId: 'u_sse',
    email: 'sse@example.com',
    displayName: 'SSE User',
    workspaceId: 'ws_sse',
    workspaceName: 'WS SSE',
    workspaceKind: 'personal' as const,
    role: 'owner' as const,
    csrfToken: 'csrf_sse',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  app.all('*', (c) =>
    handleCollabCloudRoute(
      c,
      {
        pool: db.appPool,
        apiPrefix: API,
        trustedOrigins: new Set([origin]),
        ssePollIntervalMs: 30,
        sseHeartbeatMs: 250,
        trackSse: () => () => { trackedReleases += 1; },
      },
      session,
      new URL(c.req.raw.url).pathname,
    ),
  );

  const ac = new AbortController();
  const res = await app.request(`${origin}${API}/cloud/collab/p_sse/c_sse/events`, {
    method: 'GET',
    headers: { 'Last-Event-ID': firstSeq },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let collected = '';

  const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(collected)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE data. Got:\n${collected}`);
      const next = await reader.read();
      if (next.done) break;
      collected += decoder.decode(next.value, { stream: true });
    }
  };

  await readUntil((txt) => txt.includes('op-2') && txt.includes('event: presence'));
  assert.doesNotMatch(collected, /op-1/);
  assert.match(collected, new RegExp(`id: ${secondSeq}`));

  // Insert live op-3 after connection is open and verify delivery + heartbeat.
  await db.appPool.query(
    `INSERT INTO canvas_crdt_ops (workspace_id, project_id, canvas_id, op_id, actor_id, clock, collection, item_key, value_json, deleted, client_ts_ms)
     VALUES ('ws_sse', 'p_sse', 'c_sse', 'op-3', 'u_sse', 3, 'nodes', 'n3', $1::jsonb, false, 300)`,
    [JSON.stringify(makeNode('n3', 5, 6))],
  );
  await readUntil((txt) => txt.includes('op-3') && txt.includes(': heartbeat'));

  ac.abort();
  // Drain/cancel reader and verify release callback fired exactly once.
  await reader.cancel().catch(() => undefined);
  assert.equal(trackedReleases, 1);
});
