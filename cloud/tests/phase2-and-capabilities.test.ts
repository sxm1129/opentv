import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashInviteCode } from '../auth/service.ts';
import type { CloudConfig } from '../config.ts';
import { createCloudGateway } from '../entry.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { evaluateCloudRoute } from '../route-policy.ts';
import { PgJsonbProjectRepository } from '../storage/pg-project-repo.ts';
import { S3Client } from '../storage/s3-client.ts';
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

test('capabilities gate remake/interactive/3d routes cleanly in CloudRoutePolicy', () => {
  const sp = new URLSearchParams();
  assert.equal(evaluateCloudRoute('GET', '/api/remake/sources', sp, { remake: false, interactive: false, director3d: false }).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', '/api/remake/sources', sp, { remake: true, interactive: false, director3d: false }).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', '/api/interactive/projects', sp, { remake: false, interactive: false, director3d: false }).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', '/api/interactive/projects', sp, { remake: false, interactive: true, director3d: false }).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', '/api/projects/p1/interactive/c1', sp, { remake: false, interactive: false, director3d: false }).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', '/api/projects/p1/interactive/c1', sp, { remake: false, interactive: true, director3d: false }).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', '/api/metrics', sp, { remake: false, interactive: false, director3d: false }).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('GET', '/api/cloud/metrics', sp, { remake: false, interactive: false, director3d: false }), { action: 'allow', handler: 'metrics' });
  assert.deepEqual(evaluateCloudRoute('POST', '/api/cloud/workspaces/switch', sp, { remake: false, interactive: false, director3d: false }), { action: 'allow', handler: 'cloud-session' });
});

test('password reset, signup draft cookie, PgJsonbProjectRepository, team workspaces, and Prometheus metrics work end-to-end', async (t) => {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-phase2-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const otps = new Map<string, string>();
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.bootstrapPool, ring);
  await keys.importKeys(['sk-p2-0001', 'sk-p2-0002', 'sk-p2-0003']);
  for (const code of ['INV-P2-A', 'INV-P2-B']) {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
       VALUES ($1, $2, 50000000, 20000000, 1, 0)`,
      [hashInviteCode(code), code],
    );
  }
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41741',
    trustedOrigins: ['http://127.0.0.1:41741'],
    databaseUrl: db.appUrl,
    masterKeys: ring,
    otpPepper: 'p2-pepper',
    adminToken: 'p2-admin-secret',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: { endpoint: s3Mock.endpoint, region: 'us-east-1', bucket: 'opentv-p2', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: s3Mock.endpoint, redirectReads: 'auto' },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    enableTeams: true,
    capabilities: { remake: true, interactive: true, director3d: true },
  };
  const gateway = await createCloudGateway(config, {
    pool: db.appPool,
    s3: new S3Client({ endpoint: s3Mock.endpoint, region: 'us-east-1', bucket: 'opentv-p2', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: s3Mock.endpoint }),
    webDistDir: webDist,
    enableListener: true,
    sendEmail: async (msg) => {
      const m = /\d{6}/.exec(msg.text);
      if (m) otps.set(msg.to, m[0]);
    },
  });

  try {
    // 1. Signup draft cookie preserves non-password inputs across PRG and omits password
    const suGet = await gateway.app.request('http://127.0.0.1:41741/auth/signup');
    const csrf1 = extractCookies(suGet.headers.getSetCookie()).get('opentv_csrf')!;
    const otpForm = new URLSearchParams({
      csrf: csrf1, inviteCode: 'INV-P2-A', displayName: 'Alice', email: 'alice@example.com', password: 'NeverSavePassword!', next: '/',
    });
    const otpRes = await gateway.app.request('http://127.0.0.1:41741/auth/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `opentv_csrf=${csrf1}`, Origin: config.publicOrigin },
      body: otpForm.toString(),
    });
    assert.equal(otpRes.status, 303);
    const draftCookie = extractCookies(otpRes.headers.getSetCookie()).get('opentv_auth_draft')!;
    assert.ok(draftCookie);
    assert.equal(Buffer.from(draftCookie, 'base64url').toString('utf8').includes('NeverSavePassword'), false);
    const suAfter = await gateway.app.request('http://127.0.0.1:41741/auth/signup?sent=1&lang=en', {
      headers: { Cookie: `opentv_csrf=${csrf1}; opentv_auth_draft=${draftCookie}` },
    });
    const suHtml = await suAfter.text();
    assert.match(suHtml, /value="INV-P2-A"/);
    assert.match(suHtml, /value="Alice"/);
    assert.match(suHtml, /value="alice@example\.com"/);
    assert.match(suHtml, /Wait about \d+s before resending\./);

    const signupUser = async (email: string, inviteCode: string, displayName: string) => {
      const g = await gateway.app.request('http://127.0.0.1:41741/auth/signup');
      const csrf = extractCookies(g.headers.getSetCookie()).get('opentv_csrf')!;
      if (!otps.has(email)) {
        await gateway.app.request('http://127.0.0.1:41741/auth/otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
          body: JSON.stringify({ email, inviteCode, csrf }),
        });
      }
      const res = await gateway.app.request('http://127.0.0.1:41741/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
        body: JSON.stringify({ email, password: 'InitialPassword123!', displayName, inviteCode, otpCode: otps.get(email), csrf }),
      });
      assert.equal(res.status, 201);
      const body = await res.json() as { session: { user: { id: string }; workspace: { id: string }; csrfToken: string } };
      return { cookie: `opentv_sid=${extractCookies(res.headers.getSetCookie()).get('opentv_sid')}`, ...body.session };
    };
    const alice = await signupUser('alice@example.com', 'INV-P2-A', 'Alice');
    const bob = await signupUser('bob@example.com', 'INV-P2-B', 'Bob');

    // 2. Password reset: anti-enumeration on unknown email, revoke old session on success
    // Advance prior signup OTP timestamps past the 1-min IP window so reset OTP tests run cleanly.
    await db.bootstrapPool.query(`UPDATE email_verifications SET created_at = now() - interval '2 minutes'`);
    const rstGet = await gateway.app.request('http://127.0.0.1:41741/auth/reset');
    assert.equal(rstGet.status, 200);
    const rstCsrf = extractCookies(rstGet.headers.getSetCookie()).get('opentv_csrf')!;
    const ghostOtp = await gateway.app.request('http://127.0.0.1:41741/auth/reset/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'nobody@example.com', csrf: rstCsrf }),
    });
    assert.equal(ghostOtp.status, 200);
    assert.equal(otps.has('nobody@example.com'), false);
    // Repeat immediately: unknown email MUST hit identical 429 OTP_COOLDOWN (no enumeration oracle!)
    const ghostOtp2 = await gateway.app.request('http://127.0.0.1:41741/auth/reset/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'nobody@example.com', csrf: rstCsrf }),
    });
    assert.equal(ghostOtp2.status, 429);

    const realOtp = await gateway.app.request('http://127.0.0.1:41741/auth/reset/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'alice@example.com', csrf: rstCsrf }),
    });
    assert.equal(realOtp.status, 200);
    const rstDone = await gateway.app.request('http://127.0.0.1:41741/auth/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'alice@example.com', otpCode: otps.get('alice@example.com'), password: 'NewPassword456!', csrf: rstCsrf }),
    });
    assert.equal(rstDone.status, 200);
    assert.equal((await gateway.app.request('http://127.0.0.1:41741/api/cloud/session', { headers: { Cookie: alice.cookie } })).status, 401);
    const oldLogin = await gateway.app.request('http://127.0.0.1:41741/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'alice@example.com', password: 'InitialPassword123!', csrf: rstCsrf }),
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await gateway.app.request('http://127.0.0.1:41741/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${rstCsrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email: 'alice@example.com', password: 'NewPassword456!', csrf: rstCsrf }),
    });
    assert.equal(newLogin.status, 200);
    const newAliceJson = await newLogin.json() as { session: { csrfToken: string } };
    const aliceCookie = `opentv_sid=${extractCookies(newLogin.headers.getSetCookie()).get('opentv_sid')}`;
    const aliceCsrf = newAliceJson.session.csrfToken;

    // 3. Team workspace create -> invite -> join -> switch (CSRF enforced + non-member 404)
    const noCsrfWs = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie, Origin: config.publicOrigin },
      body: JSON.stringify({ name: 'Team Studio' }),
    });
    assert.equal(noCsrfWs.status, 403);
    const createWs = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie, Origin: config.publicOrigin, 'X-CSRF-Token': aliceCsrf },
      body: JSON.stringify({ name: 'Team Studio' }),
    });
    assert.equal(createWs.status, 201);
    const teamWs = (await createWs.json() as { workspace: { id: string; balanceMicro: string } }).workspace;
    assert.equal(teamWs.balanceMicro, '0');
    const bobBlocked = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
      body: JSON.stringify({ workspaceId: teamWs.id }),
    });
    assert.equal(bobBlocked.status, 404);
    const invRes = await gateway.app.request(`http://127.0.0.1:41741/api/cloud/workspaces/${teamWs.id}/invites`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, Origin: config.publicOrigin, 'X-CSRF-Token': aliceCsrf },
    });
    assert.equal(invRes.status, 201);
    const invCode = (await invRes.json() as { code: string }).code;
    // Alice (already owner) posting the single-use invite MUST NOT burn it!
    const aliceNoopJoin = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie, Origin: config.publicOrigin, 'X-CSRF-Token': aliceCsrf },
      body: JSON.stringify({ code: invCode }),
    });
    assert.equal(aliceNoopJoin.status, 200);
    assert.equal((await aliceNoopJoin.json() as { alreadyMember?: boolean }).alreadyMember, true);
    const joinRes = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
      body: JSON.stringify({ code: invCode }),
    });
    assert.equal(joinRes.status, 200);
    // Oversized body (>16KB) on /api/cloud/workspaces MUST fail with 413
    const bigWs = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie, Origin: config.publicOrigin, 'X-CSRF-Token': aliceCsrf },
      body: JSON.stringify({ name: 'x'.repeat(20_000) }),
    });
    assert.equal(bigWs.status, 413);
    // Per-user team cap prevents sub-key pool exhaustion
    const { createTeamWorkspace: createTeamDirect, switchActiveWorkspace: switchDirect } = await import('../workspaces/service.ts');
    await assert.rejects(
      () => createTeamDirect(db.appPool, { userId: alice.user.id, name: 'Over Cap', maxTeamsPerUser: 1 }),
      /WORKSPACE_LIMIT_REACHED|Maximum/,
    );
    await assert.rejects(
      () => switchDirect(db.appPool, { sessionId: 'sid_deleted_gone', userId: bob.user.id, workspaceId: teamWs.id }),
      /SESSION_REVOKED|no longer active/,
    );
    const switchRes = await gateway.app.request('http://127.0.0.1:41741/api/cloud/workspaces/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
      body: JSON.stringify({ workspaceId: teamWs.id }),
    });
    assert.equal(switchRes.status, 200);
    const switched = await switchRes.json() as { workspaceId: string; role: string; csrfToken: string };
    assert.equal(switched.workspaceId, teamWs.id);
    assert.equal(switched.role, 'editor');
    assert.notEqual(switched.csrfToken, bob.csrfToken);

    // 4. PgJsonbProjectRepository round-trip & tenant isolation
    await db.appPool.query(
      `INSERT INTO projects_index (project_id, workspace_id, created_by, publication) VALUES ('p-meta-1', $1, $2, 'ready')`,
      [teamWs.id, alice.user.id],
    );
    const repo = new PgJsonbProjectRepository(db.appPool);
    await repo.writeProject(teamWs.id, 'p-meta-1', { id: 'p-meta-1', name: 'JSONB Film', rootDir: 'cloud://p-meta-1', kind: 'short-drama', aspectRatio: '9:16', activeCanvasId: 'c1', canvases: [], createdAt: '', updatedAt: '' } as never);
    assert.equal((await repo.readProject(teamWs.id, 'p-meta-1'))?.name, 'JSONB Film');
    assert.equal(await repo.readProject(alice.workspace.id, 'p-meta-1'), undefined);
    await repo.writeCanvas(teamWs.id, 'p-meta-1', 'c1', { id: 'c1', projectId: 'p-meta-1', name: 'C1', nodes: [], edges: [], revision: 1, updatedAt: '' } as never);
    assert.deepEqual(await repo.listCanvasIds(teamWs.id, 'p-meta-1'), ['c1']);
    assert.equal((await repo.readCanvas(teamWs.id, 'p-meta-1', 'c1'))?.revision, 1);

    // 5. Prometheus /api/cloud/metrics requires Bearer OPENTV_ADMIN_TOKEN
    assert.equal((await gateway.app.request('http://127.0.0.1:41741/api/cloud/metrics')).status, 401);
    const metricsRes = await gateway.app.request('http://127.0.0.1:41741/api/cloud/metrics', {
      headers: { Authorization: 'Bearer p2-admin-secret' },
    });
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /opentv_cloud_workspaces_active 3/);
    assert.match(metricsText, /opentv_cloud_draining 0/);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
