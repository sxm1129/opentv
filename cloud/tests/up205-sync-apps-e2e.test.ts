import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashInviteCode } from '../auth/service.ts';
import type { CloudConfig } from '../config.ts';
import { assertSchemaCurrent, migrateDatabase, type PgClient } from '../db.ts';
import { createCloudGateway } from '../entry.ts';
import { handleSyncAppsCloudRoute } from '../routes/sync-apps-endpoints.ts';
import { S3Client } from '../storage/s3-client.ts';
import { PgWorkspaceRegistry } from '../storage/workspace-registry.ts';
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

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makePngBytes(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`opentv-sync-test-${tag}`, 'utf8'),
  ]);
}

async function setupSyncAppsGateway(t: test.TestContext) {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-sync-apps');
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-up205-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const otps = new Map<string, string>();
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41771',
    trustedOrigins: ['http://127.0.0.1:41771'],
    databaseUrl: db.appUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'up205-pepper',
    adminToken: 'up205-admin-token',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: s3Mock.endpoint,
      region: 'us-east-1',
      bucket: 'opentv-sync-apps',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      publicOrigin: s3Mock.endpoint,
      redirectReads: '0',
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    keyProvisioner: 'master',
    masterKeyApiKey: 'mk_test_up205',
    enableAgent: false,
    enableRemoteMcp: false,
    enableTeams: true,
    capabilities: { remake: false, interactive: false, director3d: false, agent: false, remoteMcp: false },
  };
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-sync-apps',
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

  const signup = async (email: string, inviteCode: string) => {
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
      body: JSON.stringify({ email, password: 'StrongPassword123!', displayName: email, inviteCode, otpCode: otps.get(email), csrf }),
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

  const invite = async (code: string) => {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses)
       VALUES ($1, $2, 10000000, 10000000, 5)`,
      [hashInviteCode(code), code.slice(-4)],
    );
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

  return { db, config, gateway, s3, s3Mock, signup, invite, api };
}

test('Migration 007 is idempotent, creates sync/apps tables and index, and grants DML to opentv', async (t) => {
  const db = await createIsolatedPg(t);
  assert.equal(await assertSchemaCurrent(db.bootstrapPool), '009_up301_crdt_snapshots.sql');
  const rerun = await migrateDatabase(db.bootstrapPool);
  assert.deepEqual(rerun.applied, []);
  assert.ok(rerun.skipped.includes('007_phase2_sync_and_apps.sql'));

  const idx = await db.bootstrapPool.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'asset_versions' AND indexname = 'idx_asset_versions_ws_sha256'`,
  );
  assert.equal(idx.rowCount, 1);

  for (const tbl of ['sync_manifests', 'published_templates', 'template_app_runs']) {
    const priv = await db.bootstrapPool.query<{ can_sel: boolean; can_ins: boolean; can_upd: boolean; can_del: boolean }>(
      `SELECT has_table_privilege('opentv', $1, 'SELECT') AS can_sel,
              has_table_privilege('opentv', $1, 'INSERT') AS can_ins,
              has_table_privilege('opentv', $1, 'UPDATE') AS can_upd,
              has_table_privilege('opentv', $1, 'DELETE') AS can_del`,
      [tbl],
    );
    assert.deepEqual(priv.rows[0], { can_sel: true, can_ins: true, can_upd: true, can_del: true });
  }
});

test('Sync manifest hides object_key, diff & dedup stay strictly workspace-scoped, and ack enforces revision concurrency', async (t) => {
  const env = await setupSyncAppsGateway(t);
  await env.invite('SYNC-ALICE-01');
  await env.invite('SYNC-BOB-01');
  const alice = await env.signup('alice-sync@example.com', 'SYNC-ALICE-01');
  const bob = await env.signup('bob-sync@example.com', 'SYNC-BOB-01');

  await env.db.bootstrapPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication, storage_bytes)
     VALUES ('proj-a1', $1, $2, 'A1', 'ready', 0),
            ('proj-a2', $1, $2, 'A2', 'ready', 0),
            ('proj-b1', $3, $4, 'B1', 'ready', 0)`,
    [alice.workspaceId, alice.userId, bob.workspaceId, bob.userId],
  );

  const shot1 = makePngBytes('shot1');
  const sha1 = sha256Hex(shot1);
  const srcKey1 = `workspaces/${alice.workspaceId}/projects/proj-a1/assets/shot1.png/v_seed1`;
  await env.s3.putObjectStream(srcKey1, shot1, shot1.length, 'image/png');

  const unchanged = makePngBytes('unchanged');
  const shaUnchanged = sha256Hex(unchanged);
  const srcKeyU = `workspaces/${alice.workspaceId}/projects/proj-a2/assets/keep.png/v_seed2`;
  await env.s3.putObjectStream(srcKeyU, unchanged, unchanged.length, 'image/png');

  const cloudOnly = makePngBytes('cloud-only');
  const shaCloudOnly = sha256Hex(cloudOnly);
  const srcKeyC = `workspaces/${alice.workspaceId}/projects/proj-a2/assets/only-cloud.png/v_seed3`;
  await env.s3.putObjectStream(srcKeyC, cloudOnly, cloudOnly.length, 'image/png');

  const seedItem = (projectId: string, rel: string, size: number, sha: string) => JSON.stringify({
    id: `ast_${randomBytes(4).toString('hex')}`,
    projectId,
    name: path.posix.basename(rel),
    kind: 'image',
    relativePath: rel,
    mimeType: 'image/png',
    sizeBytes: size,
    source: 'uploaded',
    sha256: sha,
    createdAt: new Date().toISOString(),
  });
  await env.db.bootstrapPool.query(
    `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state)
     VALUES ($1, 'proj-a1', 'assets/shot1.png', 'v_seed1', $2, $3, $4, $5::jsonb, 'live'),
            ($1, 'proj-a2', 'assets/keep.png', 'v_seed2', $6, $7, $8, $9::jsonb, 'live'),
            ($1, 'proj-a2', 'assets/only-cloud.png', 'v_seed3', $10, $11, $12, $13::jsonb, 'live')`,
    [
      alice.workspaceId, srcKey1, shot1.length, sha1, seedItem('proj-a1', 'assets/shot1.png', shot1.length, sha1),
      srcKeyU, unchanged.length, shaUnchanged, seedItem('proj-a2', 'assets/keep.png', unchanged.length, shaUnchanged),
      srcKeyC, cloudOnly.length, shaCloudOnly, seedItem('proj-a2', 'assets/only-cloud.png', cloudOnly.length, shaCloudOnly),
    ],
  );
  await env.db.bootstrapPool.query(
    `UPDATE projects_index SET storage_bytes = $1 WHERE project_id = 'proj-a1'`,
    [shot1.length],
  );
  await env.db.bootstrapPool.query(
    `UPDATE projects_index SET storage_bytes = $1 WHERE project_id = 'proj-a2'`,
    [unchanged.length + cloudOnly.length],
  );

  // Manifest hides internal object_key & blocks cross-tenant access.
  const manifestRes = await env.api(alice, 'GET', '/api/cloud/projects/proj-a1/sync/manifest');
  assert.equal(manifestRes.status, 200);
  const manifestText = await manifestRes.text();
  assert.ok(!manifestText.includes('object_key') && !manifestText.includes('objectKey') && !manifestText.includes(srcKey1));
  const manifest = JSON.parse(manifestText) as { projectId: string; syncRevision: number; assets: Array<{ rel: string; sha256: string }> };
  assert.equal(manifest.syncRevision, 0);
  assert.equal(manifest.assets.length, 1);
  assert.equal(manifest.assets[0].sha256, sha1);
  assert.equal((await env.api(bob, 'GET', '/api/cloud/projects/proj-a1/sync/manifest')).status, 404);

  // Diff detects unchanged, reusableBySha256, missingOnCloud, missingOnLocal.
  const shaBrandNew = sha256Hex('brand-new-bytes');
  const diffRes = await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/diff', {
    assets: [
      { rel: 'assets/keep.png', sha256: shaUnchanged.toUpperCase(), sizeBytes: unchanged.length },
      { rel: 'assets/reused.png', sha256: sha1, sizeBytes: shot1.length },
      { rel: 'assets/new.png', sha256: shaBrandNew, sizeBytes: 15 },
    ],
  });
  assert.equal(diffRes.status, 200);
  const diff = await diffRes.json() as {
    unchanged: Array<{ rel: string }>;
    reusableBySha256: Array<{ rel: string; reusableFromProjectId?: string; reusableFromRel?: string }>;
    missingOnCloud: Array<{ rel: string }>;
    missingOnLocal: Array<{ rel: string }>;
  };
  assert.deepEqual(diff.unchanged.map((a) => a.rel), ['assets/keep.png']);
  assert.equal(diff.reusableBySha256.length, 1);
  assert.equal(diff.reusableBySha256[0].rel, 'assets/reused.png');
  assert.equal(diff.reusableBySha256[0].reusableFromProjectId, 'proj-a1');
  assert.deepEqual(diff.missingOnCloud.map((a) => a.rel), ['assets/new.png']);
  assert.deepEqual(diff.missingOnLocal.map((a) => a.rel), ['assets/only-cloud.png']);

  // Bob CANNOT see or dedup Alice's sha1.
  const bobDiffRes = await env.api(bob, 'POST', '/api/cloud/projects/proj-b1/sync/diff', {
    assets: [{ rel: 'assets/stolen.png', sha256: sha1, sizeBytes: shot1.length }],
  });
  assert.equal(bobDiffRes.status, 200);
  const bobDiff = await bobDiffRes.json() as { reusableBySha256: unknown[]; missingOnCloud: Array<{ rel: string }> };
  assert.equal(bobDiff.reusableBySha256.length, 0);
  assert.deepEqual(bobDiff.missingOnCloud.map((a) => a.rel), ['assets/stolen.png']);
  assert.equal((await env.api(bob, 'POST', '/api/cloud/projects/proj-b1/sync/dedup', {
    rel: 'assets/stolen.png',
    sha256: sha1,
  })).status, 404);

  // Reject traversal and active extensions on dedup.
  assert.equal((await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/dedup', { rel: '../escape.png', sha256: sha1 })).status, 400);
  assert.equal((await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/dedup', { rel: 'assets/xss.svg', sha256: sha1 })).status, 400);
  assert.equal((await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/dedup', { rel: 'assets/page.html', sha256: sha1 })).status, 400);

  // Storage quota check prevents S3 copy before touching S3.
  const s3CountBeforeQuota = env.s3Mock.objects.size;
  await env.db.bootstrapPool.query(
    `UPDATE workspaces SET storage_limit_bytes = 10 WHERE id = $1`,
    [alice.workspaceId],
  );
  assert.equal((await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/dedup', {
    rel: 'assets/reused.png',
    sha256: sha1,
  })).status, 413);
  assert.equal(env.s3Mock.objects.size, s3CountBeforeQuota);
  await env.db.bootstrapPool.query(
    `UPDATE workspaces SET storage_limit_bytes = 10737418240 WHERE id = $1`,
    [alice.workspaceId],
  );

  // Successful zero-upload server copy creates a distinct object_key.
  const dedupRes = await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/dedup', {
    rel: 'assets/reused.png',
    sha256: sha1,
  });
  assert.equal(dedupRes.status, 201);
  const dedupText = await dedupRes.text();
  assert.ok(!dedupText.includes('object_key') && !dedupText.includes('objectKey'));
  const dedup = JSON.parse(dedupText) as { deduped: boolean; versionId: string; sizeBytes: number };
  assert.equal(dedup.deduped, true);
  assert.equal(dedup.sizeBytes, shot1.length);

  const rowRes = await env.db.bootstrapPool.query<{ object_key: string; state: string }>(
    `SELECT object_key, state FROM asset_versions
     WHERE workspace_id = $1 AND project_id = 'proj-a2' AND rel = 'assets/reused.png' AND version_id = $2`,
    [alice.workspaceId, dedup.versionId],
  );
  assert.equal(rowRes.rowCount, 1);
  assert.equal(rowRes.rows[0].state, 'live');
  assert.notEqual(rowRes.rows[0].object_key, srcKey1);
  assert.deepEqual(env.s3Mock.objects.get(rowRes.rows[0].object_key)?.body, shot1);

  // PG commit failure rolls back and deletes copied S3 destination object.
  const s3CountBeforeRollback = env.s3Mock.objects.size;
  const failingClient = {
    query: async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes('INSERT INTO asset_versions')) throw new Error('simulated_pg_failure');
      return params ? realClient.query(sql, params as unknown[]) : realClient.query(sql);
    },
    release: (err?: boolean | Error) => realClient.release(err),
  };
  let realClient!: PgClient;
  const failingPool = new Proxy(env.db.appPool, {
    get(target, prop) {
      if (prop === 'connect') {
        return async () => {
          realClient = await target.connect();
          return failingClient;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { Hono } = await import('hono');
  const tmpApp = new Hono();
  tmpApp.post('/api/cloud/projects/:projectId/sync/dedup', (c) =>
    handleSyncAppsCloudRoute(
      c,
      { pool: failingPool, s3: env.s3, trustedOrigins: new Set([env.config.publicOrigin]) },
      {
        sessionId: 's_test',
        userId: alice.userId,
        email: 'alice-sync@example.com',
        displayName: 'Alice',
        workspaceId: alice.workspaceId,
        workspaceName: 'WS',
        workspaceKind: 'personal',
        role: 'owner',
        csrfToken: alice.csrfToken,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      '/api/cloud/projects/proj-a2/sync/dedup',
    ),
  );
  const failRes = await tmpApp.request(`${env.config.publicOrigin}/api/cloud/projects/proj-a2/sync/dedup`, {
    method: 'POST',
    headers: { Origin: env.config.publicOrigin, 'X-CSRF-Token': alice.csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rel: 'assets/rollback-test.png', sha256: sha1 }),
  });
  assert.equal(failRes.status, 500);
  assert.equal(env.s3Mock.objects.size, s3CountBeforeRollback);

  // Sync ack increments strictly and rejects stale expectedRevision with 409.
  const canvasSha1 = sha256Hex('canvas-v1');
  const ack1 = await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/ack', {
    expectedRevision: 0,
    canvasSha256: canvasSha1,
    clientId: 'desktop-1',
  });
  assert.equal(ack1.status, 200);
  assert.equal(((await ack1.json()) as { syncRevision: number }).syncRevision, 1);

  const ack2 = await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/ack', {
    expectedRevision: 1,
  });
  assert.equal(ack2.status, 200);
  assert.equal(((await ack2.json()) as { syncRevision: number }).syncRevision, 2);

  const stale = await env.api(alice, 'POST', '/api/cloud/projects/proj-a2/sync/ack', {
    expectedRevision: 1,
  });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json() as { code: string; currentRevision: number };
  assert.equal(staleBody.code, 'SYNC_REVISION_CONFLICT');
  assert.equal(staleBody.currentRevision, 2);
});

test('Templates sanitize server-side, isolate private templates, restrict DELETE to owner/admin, validate AI App inputs, and ignore client chargeMicro', async (t) => {
  const env = await setupSyncAppsGateway(t);
  await env.invite('APP-ALICE-01');
  await env.invite('APP-BOB-01');
  const alice = await env.signup('alice-app@example.com', 'APP-ALICE-01');
  const bob = await env.signup('bob-app@example.com', 'APP-BOB-01');

  // Viewer role added to Bob's workspace for RBAC check.
  await env.db.bootstrapPool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_viewer', 'viewer@example.com', 'h', 'V')`,
  );
  await env.db.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, 'u_viewer', 'viewer')`,
    [bob.workspaceId],
  );

  // Reject out-of-range revenueShareBps.
  assert.equal((await env.api(alice, 'POST', '/api/cloud/templates', {
    title: 'Bad bps',
    revenueShareBps: 1500,
    canvas: { nodes: [] },
  })).status, 400);

  // Publish private template with secrets, local paths, outputAssets, and long data URI.
  const longDataUri = `data:image/png;base64,${'A'.repeat(400)}`;
  const privRes = await env.api(alice, 'POST', '/api/cloud/templates', {
    title: 'Private Secret Workflow',
    summary: 'Internal only',
    category: 'drama',
    visibility: 'workspace',
    appMode: false,
    canvas: {
      apiKey: 'sk-should-be-stripped',
      rootDir: '/Users/alice/projects/secret',
      nodes: [
        {
          id: 'n1',
          data: {
            prompt: 'Safe prompt',
            token: 'tok-secret',
            preview: longDataUri,
            localPath: '/Users/alice/movie.mp4',
            outputAssets: [{ url: 'https://private.example/out.mp4' }],
          },
        },
      ],
    },
  });
  assert.equal(privRes.status, 201);
  const privBody = await privRes.json() as { template: { id: string; isOwner: boolean }; strippedCount: number };
  assert.ok(privBody.strippedCount >= 5);
  assert.equal(privBody.template.isOwner, true);

  // Private template detail is sanitized server-side and hidden from Bob.
  const privGetAlice = await env.api(alice, 'GET', `/api/cloud/templates/${privBody.template.id}`);
  assert.equal(privGetAlice.status, 200);
  const privDetailText = await privGetAlice.text();
  assert.ok(!privDetailText.includes('sk-should-be-stripped'));
  assert.ok(!privDetailText.includes('tok-secret'));
  assert.ok(!privDetailText.includes('/Users/alice'));
  assert.ok(!privDetailText.includes('https://private.example/out.mp4'));
  assert.ok(!privDetailText.includes('AAAA'.repeat(20)));
  assert.equal((await env.api(bob, 'GET', `/api/cloud/templates/${privBody.template.id}`)).status, 404);

  // Publish public AI App.
  const appRes = await env.api(alice, 'POST', '/api/cloud/templates', {
    title: 'Shorts Hook Generator',
    summary: 'One-click vertical hook builder',
    category: 'shorts',
    visibility: 'public',
    appMode: true,
    revenueShareBps: 750,
    inputSchema: [
      { key: 'prompt', label: 'Hook Prompt', type: 'text', required: true, nodeId: 'n1' },
      { key: 'refImg', label: 'Reference Image', type: 'image_url', required: false, nodeId: 'n1' },
      { key: 'ratio', label: 'Aspect Ratio', type: 'aspect_ratio', required: false, nodeId: 'n1' },
    ],
    canvas: {
      nodes: [{ id: 'n1', data: { prompt: 'default', aspectRatio: '16:9' } }],
    },
  });
  assert.equal(appRes.status, 201);
  const appBody = await appRes.json() as { template: { id: string } };

  // List omits sanitizedCanvas and marks isOwner accurately.
  const bobListRes = await env.api(bob, 'GET', '/api/cloud/templates?appMode=1&category=shorts');
  assert.equal(bobListRes.status, 200);
  const bobListText = await bobListRes.text();
  assert.ok(!bobListText.includes('sanitizedCanvas') && !bobListText.includes('sanitized_canvas_json'));
  const bobList = JSON.parse(bobListText) as { templates: Array<{ id: string; isOwner: boolean }> };
  assert.equal(bobList.templates.length, 1);
  assert.equal(bobList.templates[0].id, appBody.template.id);
  assert.equal(bobList.templates[0].isOwner, false);

  // Bob cannot DELETE Alice's public template.
  assert.equal((await env.api(bob, 'DELETE', `/api/cloud/templates/${appBody.template.id}`)).status, 404);

  // Bad CSRF blocked on mutating route.
  assert.equal((await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    inputs: { prompt: 'Hello' },
  }, { 'X-CSRF-Token': 'wrong-csrf' })).status, 403);

  // Validate AI App inputs strictly.
  assert.equal((await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    inputs: {},
  })).status, 400);
  assert.equal((await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    inputs: { prompt: 'Hi', refImg: 'javascript:alert(1)' },
  })).status, 400);
  assert.equal((await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    inputs: { prompt: 'Hi', refImg: 'data:image/png;base64,abc' },
  })).status, 400);

  // Valid run ignores forged client chargeMicro, creates draft project, materializes canvas, increments run_count.
  const runRes = await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    chargeMicro: '99999999',
    inputs: { prompt: 'Neon skyline chase', refImg: 'https://cdn.example.com/ref.png', ratio: '9:16' },
  });
  assert.equal(runRes.status, 201);
  const runBody = await runRes.json() as {
    run: { id: string; projectId: string | null; chargeMicro: string; creatorShareMicro: string; status: string };
    materializedCanvas: { nodes: Array<{ id: string; data: { prompt: string; aspectRatio: string; referenceUrl: string } }> };
    createdProjectId?: string;
    canvasId?: string;
  };
  assert.equal(runBody.run.status, 'completed');
  assert.equal(runBody.run.chargeMicro, '0');
  assert.equal(runBody.run.creatorShareMicro, '0');
  assert.match(runBody.createdProjectId ?? '', /^proj_[0-9a-f]{12}$/);
  assert.equal(runBody.canvasId, 'canvas-main');
  assert.equal(runBody.run.projectId, runBody.createdProjectId);
  assert.equal(runBody.materializedCanvas.nodes[0].data.prompt, 'Neon skyline chase');
  assert.equal(runBody.materializedCanvas.nodes[0].data.aspectRatio, '9:16');
  assert.equal(runBody.materializedCanvas.nodes[0].data.referenceUrl, 'https://cdn.example.com/ref.png');

  // Verify draft project persisted in projects_index, project_meta_docs, and filesystem (isolated from Alice).
  const idxRow = await env.db.bootstrapPool.query<{ workspace_id: string; publication: string; name: string }>(
    `SELECT workspace_id, publication, name FROM projects_index WHERE project_id = $1`,
    [runBody.createdProjectId],
  );
  assert.deepEqual(idxRow.rows, [{ workspace_id: bob.workspaceId, publication: 'ready', name: 'Shorts Hook Generator' }]);
  const metaRows = await env.db.bootstrapPool.query<{ doc_kind: string; doc_id: string; doc_json: Record<string, unknown> }>(
    `SELECT doc_kind, doc_id, doc_json FROM project_meta_docs WHERE workspace_id = $1 AND project_id = $2 ORDER BY doc_kind ASC`,
    [bob.workspaceId, runBody.createdProjectId],
  );
  assert.equal(metaRows.rowCount, 2);
  assert.equal(metaRows.rows[0].doc_kind, 'canvas');
  assert.equal(metaRows.rows[0].doc_id, 'canvas-main');
  assert.equal(metaRows.rows[1].doc_kind, 'project');
  assert.equal(metaRows.rows[1].doc_id, 'project');

  const projDir = path.join(env.config.projectsDir, 'workspaces', bob.workspaceId, runBody.createdProjectId!);
  const diskProject = JSON.parse(await readFile(path.join(projDir, 'project.json'), 'utf8')) as {
    id: string; activeCanvasId: string; canvases: Array<{ id: string; file: string; nodeCount: number }>; sourceTemplateId: string;
  };
  const diskCanvas = JSON.parse(await readFile(path.join(projDir, 'canvases', 'canvas-main.json'), 'utf8')) as {
    id: string; projectId: string; name: string; revision: string;
    nodes: Array<{ id: string; data: { prompt: string; aspectRatio: string; referenceUrl: string } }>;
  };
  assert.equal(diskProject.id, runBody.createdProjectId);
  assert.equal(diskProject.activeCanvasId, 'canvas-main');
  assert.equal(diskProject.canvases[0].file, 'canvases/canvas-main.json');
  assert.equal(diskProject.canvases[0].nodeCount, 1);
  assert.equal(diskProject.sourceTemplateId, appBody.template.id);
  assert.equal(diskCanvas.id, 'canvas-main');
  assert.equal(diskCanvas.projectId, runBody.createdProjectId);
  assert.equal(diskCanvas.name, 'Main');
  assert.equal(diskCanvas.revision, 'rev_1');
  assert.equal(diskCanvas.nodes[0].data.prompt, 'Neon skyline chase');
  assert.equal(diskCanvas.nodes[0].data.aspectRatio, '9:16');
  assert.equal(diskCanvas.nodes[0].data.referenceUrl, 'https://cdn.example.com/ref.png');
  assert.equal((await env.api(alice, 'GET', `/api/cloud/projects/${runBody.createdProjectId}/sync/manifest`)).status, 404);
  assert.equal((await env.api(bob, 'GET', `/api/cloud/projects/${runBody.createdProjectId}/sync/manifest`)).status, 200);

  // Explicit createProject: false skips draft project creation.
  const noProjRes = await env.api(bob, 'POST', `/api/cloud/templates/${appBody.template.id}/run`, {
    createProject: false,
    inputs: { prompt: 'No draft project' },
  });
  assert.equal(noProjRes.status, 201);
  const noProjBody = await noProjRes.json() as { run: { projectId: string | null }; createdProjectId?: string; canvasId?: string };
  assert.equal(noProjBody.run.projectId, null);
  assert.equal(noProjBody.createdProjectId, undefined);
  assert.equal(noProjBody.canvasId, undefined);

  const countRes = await env.db.bootstrapPool.query<{ run_count: string }>(
    `SELECT run_count::text FROM published_templates WHERE id = $1`,
    [appBody.template.id],
  );
  assert.equal(countRes.rows[0].run_count, '2');

  // Viewer session cannot mutate sync or templates.
  const { Hono } = await import('hono');
  const viewerApp = new Hono();
  viewerApp.all('*', (c) =>
    handleSyncAppsCloudRoute(
      c,
      { pool: env.db.appPool, s3: env.s3, trustedOrigins: new Set([env.config.publicOrigin]) },
      {
        sessionId: 's_viewer',
        userId: 'u_viewer',
        email: 'viewer@example.com',
        displayName: 'V',
        workspaceId: bob.workspaceId,
        workspaceName: 'Bob WS',
        workspaceKind: 'personal',
        role: 'viewer',
        csrfToken: 'v_csrf',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      new URL(c.req.raw.url).pathname,
    ),
  );
  assert.equal((await viewerApp.request(`${env.config.publicOrigin}/api/cloud/templates`, {
    method: 'POST',
    headers: { Origin: env.config.publicOrigin, 'X-CSRF-Token': 'v_csrf', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'No', canvas: {} }),
  })).status, 403);
  assert.equal((await viewerApp.request(`${env.config.publicOrigin}/api/cloud/templates/${appBody.template.id}/run`, {
    method: 'POST',
    headers: { Origin: env.config.publicOrigin, 'X-CSRF-Token': 'v_csrf', 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: { prompt: 'No' } }),
  })).status, 403);
  assert.equal((await viewerApp.request(`${env.config.publicOrigin}/api/cloud/templates`, {
    method: 'GET',
  })).status, 200);

  // Alice (owner) can soft-archive her template; afterwards it returns 404.
  assert.equal((await env.api(alice, 'DELETE', `/api/cloud/templates/${appBody.template.id}`)).status, 200);
  assert.equal((await env.api(alice, 'GET', `/api/cloud/templates/${appBody.template.id}`)).status, 404);
});

test('Server-computed app run charge debits caller, credits creator share, rejects 402 atomically, and blocks self-farming', async (t) => {
  const env = await setupSyncAppsGateway(t);
  await env.invite('BILL-ALICE-01');
  await env.invite('BILL-BOB-01');
  const alice = await env.signup('alice-bill@example.com', 'BILL-ALICE-01');
  const bob = await env.signup('bob-bill@example.com', 'BILL-BOB-01');

  const pubRes = await env.api(alice, 'POST', '/api/cloud/templates', {
    title: 'Paid Creator App',
    summary: '5% creator revenue share',
    category: 'shorts',
    visibility: 'public',
    appMode: true,
    revenueShareBps: 500,
    inputSchema: [{ key: 'prompt', label: 'Prompt', type: 'text', required: true, nodeId: 'n1' }],
    canvas: { nodes: [{ id: 'n1', data: { prompt: 'base' } }] },
  });
  assert.equal(pubRes.status, 201);
  const { template } = await pubRes.json() as { template: { id: string } };

  const registry = new PgWorkspaceRegistry({
    pool: env.db.appPool,
    baseProjectsRoot: env.config.projectsDir,
    s3: env.s3,
    redirectReadsEnabled: () => false,
  });
  const { Hono } = await import('hono');
  const makeSession = (u: { userId: string; workspaceId: string; csrfToken: string }, email: string) => ({
    sessionId: `s_${u.userId}`,
    userId: u.userId,
    email,
    displayName: email,
    workspaceId: u.workspaceId,
    workspaceName: 'WS',
    workspaceKind: 'personal' as const,
    role: 'owner' as const,
    csrfToken: u.csrfToken,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  let computedCharge = 1_000_000n;
  const billedApp = new Hono();
  billedApp.post('/api/cloud/templates/:id/run', (c) => {
    const actor = c.req.header('x-test-actor') === 'alice' ? makeSession(alice, 'alice-bill@example.com') : makeSession(bob, 'bob-bill@example.com');
    return handleSyncAppsCloudRoute(
      c,
      {
        pool: env.db.appPool,
        s3: env.s3,
        trustedOrigins: new Set([env.config.publicOrigin]),
        registry,
        computeAppRunChargeMicro: () => computedCharge,
      },
      actor,
      new URL(c.req.raw.url).pathname,
    );
  });
  const callRun = (actor: 'alice' | 'bob', csrfToken: string, body: unknown) =>
    billedApp.request(`${env.config.publicOrigin}/api/cloud/templates/${template.id}/run`, {
      method: 'POST',
      headers: { Origin: env.config.publicOrigin, 'X-CSRF-Token': csrfToken, 'X-Test-Actor': actor, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const getBalance = async (wsId: string) => BigInt((await env.db.bootstrapPool.query<{ balance_micro: string }>(
    `SELECT balance_micro::text FROM workspace_quotas WHERE workspace_id = $1`, [wsId],
  )).rows[0].balance_micro);

  const aliceBefore = await getBalance(alice.workspaceId);
  const bobBefore = await getBalance(bob.workspaceId);

  // Paid run ignores forged client chargeMicro: 0 and debits/credits exact micro amounts.
  const paidRes = await callRun('bob', bob.csrfToken, { chargeMicro: '0', inputs: { prompt: 'Paid scene' } });
  assert.equal(paidRes.status, 201);
  const paid = await paidRes.json() as {
    run: { id: string; chargeMicro: string; creatorShareMicro: string; projectId: string };
    createdProjectId: string;
    canvasId: string;
  };
  assert.equal(paid.run.chargeMicro, '1000000');
  assert.equal(paid.run.creatorShareMicro, '50000');
  assert.equal(paid.run.projectId, paid.createdProjectId);
  assert.equal(paid.canvasId, 'canvas-main');
  assert.equal(await getBalance(bob.workspaceId), bobBefore - 1_000_000n);
  assert.equal(await getBalance(alice.workspaceId), aliceBefore + 50_000n);

  const ledgerRows = await env.db.bootstrapPool.query<{
    workspace_id: string; entry_type: string; delta_balance: string; balance_after: string;
    idempotency_key: string; meta_json: Record<string, unknown>;
  }>(
    `SELECT workspace_id, entry_type, delta_balance::text, balance_after::text, idempotency_key, meta_json
     FROM quota_ledger WHERE idempotency_key = ANY($1::text[]) ORDER BY idempotency_key ASC`,
    [[`app-run:${paid.run.id}`, `app-share:${paid.run.id}`]],
  );
  assert.equal(ledgerRows.rowCount, 2);
  assert.deepEqual(ledgerRows.rows[0], {
    workspace_id: bob.workspaceId,
    entry_type: 'ADJUST',
    delta_balance: '-1000000',
    balance_after: (bobBefore - 1_000_000n).toString(),
    idempotency_key: `app-run:${paid.run.id}`,
    meta_json: { source: 'template_app_run', templateId: template.id, runId: paid.run.id, authorWorkspaceId: alice.workspaceId },
  });
  assert.deepEqual(ledgerRows.rows[1], {
    workspace_id: alice.workspaceId,
    entry_type: 'ADJUST',
    delta_balance: '50000',
    balance_after: (aliceBefore + 50_000n).toString(),
    idempotency_key: `app-share:${paid.run.id}`,
    meta_json: { source: 'template_app_share', templateId: template.id, runId: paid.run.id, callerWorkspaceId: bob.workspaceId },
  });
  const diskProj = JSON.parse(await readFile(path.join(env.config.projectsDir, 'workspaces', bob.workspaceId, paid.createdProjectId, 'project.json'), 'utf8')) as { id: string };
  assert.equal(diskProj.id, paid.createdProjectId);

  // Insufficient balance rejects with 402 and zero partial ledger/run/project write.
  await env.db.bootstrapPool.query(`UPDATE workspace_quotas SET balance_micro = 999999 WHERE workspace_id = $1`, [bob.workspaceId]);
  const countsBefore = (await env.db.bootstrapPool.query<{ ledger: string; runs: string; projects: string; docs: string; run_count: string }>(
    `SELECT (SELECT count(*) FROM quota_ledger)::text AS ledger,
            (SELECT count(*) FROM template_app_runs)::text AS runs,
            (SELECT count(*) FROM projects_index)::text AS projects,
            (SELECT count(*) FROM project_meta_docs)::text AS docs,
            (SELECT run_count FROM published_templates WHERE id = $1)::text AS run_count`,
    [template.id],
  )).rows[0];
  const lowRes = await callRun('bob', bob.csrfToken, { inputs: { prompt: 'Too expensive' } });
  assert.equal(lowRes.status, 402);
  assert.equal(((await lowRes.json()) as { code: string }).code, 'INSUFFICIENT_BALANCE');
  assert.equal(await getBalance(bob.workspaceId), 999_999n);
  assert.equal(await getBalance(alice.workspaceId), aliceBefore + 50_000n);
  const countsAfter = (await env.db.bootstrapPool.query<{ ledger: string; runs: string; projects: string; docs: string; run_count: string }>(
    `SELECT (SELECT count(*) FROM quota_ledger)::text AS ledger,
            (SELECT count(*) FROM template_app_runs)::text AS runs,
            (SELECT count(*) FROM projects_index)::text AS projects,
            (SELECT count(*) FROM project_meta_docs)::text AS docs,
            (SELECT run_count FROM published_templates WHERE id = $1)::text AS run_count`,
    [template.id],
  )).rows[0];
  assert.deepEqual(countsAfter, countsBefore);

  // Negative server-computed charge is rejected with 500.
  computedCharge = -1n;
  assert.equal((await callRun('alice', alice.csrfToken, { inputs: { prompt: 'Bad charge' } })).status, 500);
  computedCharge = 1_000_000n;

  // Self-farming blocked: author running own app pays chargeMicro with creatorShareMicro === '0'.
  const aliceSelfBefore = await getBalance(alice.workspaceId);
  const selfRes = await callRun('alice', alice.csrfToken, { inputs: { prompt: 'Self run' } });
  assert.equal(selfRes.status, 201);
  const selfBody = await selfRes.json() as { run: { id: string; chargeMicro: string; creatorShareMicro: string } };
  assert.equal(selfBody.run.chargeMicro, '1000000');
  assert.equal(selfBody.run.creatorShareMicro, '0');
  assert.equal(await getBalance(alice.workspaceId), aliceSelfBefore - 1_000_000n);
  const selfLedger = await env.db.bootstrapPool.query<{ idempotency_key: string }>(
    `SELECT idempotency_key FROM quota_ledger WHERE idempotency_key = ANY($1::text[])`,
    [[`app-run:${selfBody.run.id}`, `app-share:${selfBody.run.id}`]],
  );
  assert.deepEqual(selfLedger.rows, [{ idempotency_key: `app-run:${selfBody.run.id}` }]);
});
