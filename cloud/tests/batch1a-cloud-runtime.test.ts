import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import type { WorkflowJob } from '../../shared/types.ts';
import { hashInviteCode } from '../auth/service.ts';
import { CloudConfigError, loadCloudConfig, type CloudConfig } from '../config.ts';
import type { PgPool } from '../db.ts';
import { createCloudGateway } from '../entry.ts';
import { extractClientIp } from '../gateway-auth.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { createCloudLogger } from '../logger.ts';
import { PgJobScheduler, QueueCapacityError } from '../queue/pg-job-scheduler.ts';
import { isRoleAllowedForRoute } from '../route-policy.ts';
import { S3Client } from '../storage/s3-client.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

const API = standaloneApiPrefix;

function makeJob(id: string, projectId: string, kind: WorkflowJob['kind'] = 'node'): WorkflowJob {
  return {
    id,
    projectId,
    canvasId: 'c1',
    kind,
    status: 'queued',
    progress: 0,
    message: 'queued',
    startedAt: new Date().toISOString(),
    cancellable: true,
  };
}

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of setCookieHeaders) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

function buildConfig(overrides: {
  databaseUrl: string;
  projectsDir: string;
  configPath: string;
  s3Endpoint: string;
  publicOrigin?: string;
  trustedProxyIps?: readonly string[];
}): CloudConfig {
  const origin = overrides.publicOrigin ?? 'http://127.0.0.1:41755';
  return {
    publicOrigin: origin,
    trustedOrigins: [origin],
    trustedProxyIps: overrides.trustedProxyIps ?? [],
    databaseUrl: overrides.databaseUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'b1a-pepper',
    adminToken: 'b1a-admin-token',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir: overrides.projectsDir,
    configPath: overrides.configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: overrides.s3Endpoint,
      region: 'us-east-1',
      bucket: 'opentv-b1a',
      accessKeyId: 'AKTEST',
      secretAccessKey: 'SKTEST',
      publicOrigin: overrides.s3Endpoint,
      redirectReads: '0',
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    enableTeams: true,
    capabilities: { remake: false, interactive: false, director3d: false },
  };
}

function makeBaseEnv() {
  return {
    DATABASE_URL: 'postgresql://opentv:pw@127.0.0.1:5432/opentv_cloud',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
  };
}

test('extractClientIp validates OPENTV_TRUSTED_PROXY_IPS and resists spoofed headers across IPv4/IPv6/mapped CIDRs', () => {
  const baseEnv = makeBaseEnv();
  assert.deepEqual(loadCloudConfig(baseEnv).trustedProxyIps, []);
  assert.deepEqual(
    loadCloudConfig({
      ...baseEnv,
      OPENTV_TRUSTED_PROXY_IPS: '172.16.0.0/12, 10.0.0.1, ::1, 2001:db8::/32, ::ffff:192.0.2.0/120',
    }).trustedProxyIps,
    ['172.16.0.0/12', '10.0.0.1', '::1', '2001:db8::/32', '::ffff:192.0.2.0/120'],
  );

  for (const invalid of [
    'not-an-ip',
    '172.16.0.0/33',
    '172.16.0.0/-1',
    '172.16.0.0/08',
    '172.16.0.0/',
    '172.16.0.0/12/16',
    '999.0.0.1',
    '2001:db8::/129',
    '172.16.0.1:8080',
    '[::1]',
  ]) {
    assert.throws(
      () => loadCloudConfig({ ...baseEnv, OPENTV_TRUSTED_PROXY_IPS: invalid }),
      (err: unknown) => err instanceof CloudConfigError,
      `Expected CloudConfigError for OPENTV_TRUSTED_PROXY_IPS=${invalid}`,
    );
  }

  const spoofedReq = (headers: Record<string, string>) => new Request('https://cloud.example.com/auth/login', { headers });

  // Untrusted Docker bridge IP ignores spoofed headers.
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '203.0.113.50' }),
      '172.18.0.1',
    ),
    '172.18.0.1',
  );
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '203.0.113.50' }),
      '::ffff:172.18.0.1',
      ['10.0.0.0/8'],
    ),
    '172.18.0.1',
  );

  // Trusted Docker bridge CIDR honors x-real-ip and right-to-left XFF skipping trusted hops.
  const dockerTrusted = ['172.16.0.0/12'];
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }),
      '172.18.0.1',
      dockerTrusted,
    ),
    '198.51.100.7',
  );
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 172.18.0.2' }),
      '172.18.0.1',
      dockerTrusted,
    ),
    '203.0.113.9',
  );
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 172.18.0.2' }),
      '::ffff:172.18.0.1',
      dockerTrusted,
    ),
    '203.0.113.9',
  );
  // All XFF hops trusted falls back to normalized socket IP rather than letting client rotate trusted IPs.
  assert.equal(
    extractClientIp(
      spoofedReq({ 'x-forwarded-for': '172.18.0.9, 172.18.0.2' }),
      '::ffff:172.18.0.1',
      dockerTrusted,
    ),
    '172.18.0.1',
  );
  // Loopback single-hop and mapped-loopback multi-hop XFF.
  assert.equal(
    extractClientIp(spoofedReq({ 'x-forwarded-for': '203.0.113.42' }), '127.0.0.1'),
    '203.0.113.42',
  );
  assert.equal(
    extractClientIp(spoofedReq({ 'x-forwarded-for': '1.1.1.1, 203.0.113.42, ::ffff:127.0.0.1' }), '::1'),
    '203.0.113.42',
  );
  // IPv6 CIDR matching vs non-matching.
  assert.equal(
    extractClientIp(spoofedReq({ 'x-forwarded-for': '203.0.113.88' }), '2001:db8::2', ['2001:db8::/32']),
    '203.0.113.88',
  );
  assert.equal(
    extractClientIp(spoofedReq({ 'x-forwarded-for': '203.0.113.88' }), '2001:db9::2', ['2001:db8::/32']),
    '2001:db9::2',
  );
  assert.equal(extractClientIp(spoofedReq({ 'x-real-ip': '203.0.113.1' }), undefined, dockerTrusted), 'unknown');
});

test('gateway enforces /api/health PG checks, viewer read-only RBAC, and startup/periodic orphan recovery', async (t) => {
  const pg = await createIsolatedPg(t);
  const s3Server = await createMockS3Server(t, 'opentv-b1a');
  const workDir = await mkdtemp(path.join(tmpdir(), 'opentv-b1a-gw-'));
  const webDistDir = path.join(workDir, 'web-dist');
  const configPath = path.join(workDir, 'empty-readonly.json');
  await mkdir(webDistDir, { recursive: true });
  await writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>', 'utf8');
  await writeFile(configPath, '{}', 'utf8');
  // fail-open: clean temp directory on teardown.
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => undefined));

  // Pure helper assertions for RBAC.
  assert.equal(isRoleAllowedForRoute('viewer', 'GET', `${API}/projects`), true);
  assert.equal(isRoleAllowedForRoute('viewer', 'HEAD', `${API}/projects`), true);
  assert.equal(isRoleAllowedForRoute('viewer', 'POST', `${API}/projects`), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'DELETE', `${API}/projects/p1`), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`, { settingsBody: { theme: 'dark' } }), true);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`, { settingsBody: { defaultModels: { video: 'lf/minimax-h3' } } }), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'PUT', `${API}/projects/p1/canvas`), false);
  assert.equal(isRoleAllowedForRoute('editor', 'POST', `${API}/projects`), true);
  assert.equal(isRoleAllowedForRoute('admin', 'DELETE', `${API}/projects/p1`), true);
  assert.equal(isRoleAllowedForRoute('owner', 'PATCH', `${API}/settings`), true);
  assert.equal(isRoleAllowedForRoute('unknown', 'GET', `${API}/projects`), false);

  const config = buildConfig({
    databaseUrl: pg.appUrl,
    projectsDir: workDir,
    configPath,
    s3Endpoint: s3Server.endpoint,
  });
  const s3 = new S3Client({
    endpoint: s3Server.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-b1a',
    accessKeyId: 'AKTEST',
    secretAccessKey: 'SKTEST',
    publicOrigin: s3Server.endpoint,
  });

  // Seed owner, viewer, team workspace, expired-lease job, and pending charge BEFORE gateway starts.
  const keyPool = new PooledSubKeyProvisioner(pg.bootstrapPool, config.masterKeys);
  await keyPool.importKeys(['sk-b1a-key-0001', 'sk-b1a-key-0002', 'sk-b1a-key-0003', 'sk-b1a-key-0004']);
  for (const code of ['INV-B1A-OWNER', 'INV-B1A-VIEWER']) {
    await pg.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, max_uses, grant_micro, daily_limit_micro)
       VALUES ($1, $2, 1, 50000000, 20000000)`,
      [hashInviteCode(code), code.slice(0, 8)],
    );
  }
  await pg.bootstrapPool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_seed', 'seed@example.com', 'h', 'Seed')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_seed', 'ws_seed', 'Seed WS', 'u_seed')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_seed', 'u_seed', 'owner')`,
  );
  const seedKey = (await keyPool.claim('ws_seed'))!;
  await pg.bootstrapPool.query(
    `INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro)
     VALUES ('ws_seed', 1000000, 1000000, 5000000)`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO quota_days (workspace_id, business_date, limit_micro, held_micro, charged_micro)
     VALUES ('ws_seed', '2026-12-30', 5000000, 1000000, 0)`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json, lease_until)
     VALUES ('job-boot-exp', 'ws_seed', 'u_seed', 'p-seed', 'node', 'running', 'sk-boot-exp', 'd-boot', $1::jsonb, clock_timestamp() - interval '30 seconds')`,
    [JSON.stringify({ ...makeJob('job-boot-exp', 'p-seed'), status: 'running' })],
  );
  await pg.bootstrapPool.query(
    `INSERT INTO work_units (id, workspace_id, job_id, resource_class, status, worker_id, lease_until)
     VALUES ('unit-boot-exp', 'ws_seed', 'job-boot-exp', 'remote', 'running', 'w-dead', clock_timestamp() - interval '30 seconds')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO charge_operations (workspace_id, op_id, job_id, call_idx, key_id, request_digest, upstream_idempotency_key, business_date, quote_json, estimate_micro, state)
     VALUES ('ws_seed', 'op-boot-pend', 'job-boot-exp', 0, $1, 'rd', 'uk', '2026-12-30', '{}'::jsonb, 1000000, 'pending')`,
    [seedKey.id],
  );

  // Proxy pool so tests can inject PG health failure / hang and orphan recovery failure without tearing down the real DB.
  let healthQueryMode: 'ok' | 'reject' | 'hang' = 'ok';
  let failOrphanRecoveryOnce = false;
  const realQuery = pg.appPool.query.bind(pg.appPool);
  const realConnect = pg.appPool.connect.bind(pg.appPool);
  const proxyPool = new Proxy(pg.appPool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
          if (text.trim() === 'SELECT 1') {
            if (healthQueryMode === 'reject') {
              return Promise.reject(new Error('secret-db-password-leak'));
            }
            if (healthQueryMode === 'hang') {
              return new Promise(() => undefined);
            }
          }
          return (realQuery as (...a: unknown[]) => unknown)(...args);
        };
      }
      if (prop === 'connect') {
        return async () => {
          const client = await realConnect();
          const origClientQuery = client.query.bind(client);
          return new Proxy(client, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === 'query') {
                return (...args: unknown[]) => {
                  const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
                  if (failOrphanRecoveryOnce && text.includes('UPDATE work_units') && text.includes("SET status = 'detached'")) {
                    failOrphanRecoveryOnce = false;
                    return Promise.reject(new Error('simulated-orphan-failure'));
                  }
                  return (origClientQuery as (...a: unknown[]) => unknown)(...args);
                };
              }
              return Reflect.get(cTarget, cProp, cReceiver);
            },
          });
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PgPool;

  const logs: string[] = [];
  const otps = new Map<string, string>();
  const gateway = await createCloudGateway(config, {
    pool: proxyPool,
    s3,
    webDistDir,
    enableListener: false,
    orphanRecoveryIntervalMs: 50,
    logger: createCloudLogger((line) => logs.push(line)),
    sendEmail: async (msg) => {
      const code = /\b(\d{6})\b/.exec(msg.text)?.[1];
      if (code) otps.set(msg.to.toLowerCase(), code);
    },
  });
  // fail-open: ensure gateway closes cleanly even if assertions throw.
  t.after(() => gateway.close().catch(() => undefined));

  // Startup recoverOrphans detached expired unit, transitioned expired job to waiting, and preserved pending charge!
  const bootJob = await pg.bootstrapPool.query<{ status: string }>(`SELECT status FROM cloud_jobs WHERE id = 'job-boot-exp'`);
  const bootUnit = await pg.bootstrapPool.query<{ status: string }>(`SELECT status FROM work_units WHERE id = 'unit-boot-exp'`);
  const bootCharge = await pg.bootstrapPool.query<{ state: string }>(`SELECT state FROM charge_operations WHERE op_id = 'op-boot-pend'`);
  assert.equal(bootJob.rows[0]?.status, 'waiting');
  assert.equal(bootUnit.rows[0]?.status, 'detached');
  assert.equal(bootCharge.rows[0]?.state, 'pending');

  // Sign up owner and member (then demote member to viewer in a shared team workspace).
  const signup = async (email: string, inviteCode: string, displayName: string) => {
    const getRes = await gateway.app.request(`${config.publicOrigin}/auth/signup`);
    const csrf = extractCookies(getRes.headers.getSetCookie()).get('opentv_csrf')!;
    const otpRes = await gateway.app.request(`${config.publicOrigin}/auth/otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email, inviteCode, csrf }),
    });
    assert.equal(otpRes.status, 200);
    const suRes = await gateway.app.request(`${config.publicOrigin}/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: `opentv_csrf=${csrf}`, Origin: config.publicOrigin },
      body: JSON.stringify({ email, password: 'StrongPassword123!', displayName, inviteCode, otpCode: otps.get(email), csrf }),
    });
    assert.equal(suRes.status, 201);
    const sid = extractCookies(suRes.headers.getSetCookie()).get('opentv_sid')!;
    const body = await suRes.json() as { session: { csrfToken: string; user: { id: string }; workspace: { id: string } } };
    return { cookie: `opentv_sid=${sid}`, ...body.session };
  };

  const owner = await signup('owner@example.com', 'INV-B1A-OWNER', 'Owner');
  const member = await signup('viewer@example.com', 'INV-B1A-VIEWER', 'Viewer');

  // /api/health returns 200 when PG healthy, 503 { ok: false } when PG rejects or hangs past timeout, with zero error leak.
  const healthyRes = await gateway.app.request(`${config.publicOrigin}${API}/health?media=0`);
  assert.equal(healthyRes.status, 200);
  assert.deepEqual(await healthyRes.json(), { ok: true });

  healthQueryMode = 'reject';
  const rejectedUnauth = await gateway.app.request(`${config.publicOrigin}${API}/health?media=0`);
  assert.equal(rejectedUnauth.status, 503);
  assert.equal(rejectedUnauth.headers.get('cache-control'), 'no-store');
  const rejectedBody = await rejectedUnauth.text();
  assert.deepEqual(JSON.parse(rejectedBody), { ok: false });
  assert.doesNotMatch(rejectedBody, /secret-db-password-leak/);

  const rejectedAuth = await gateway.app.request(`${config.publicOrigin}${API}/health?media=0`, {
    headers: { Cookie: owner.cookie },
  });
  assert.equal(rejectedAuth.status, 503);
  assert.deepEqual(await rejectedAuth.json(), { ok: false });

  healthQueryMode = 'hang';
  const hangStart = Date.now();
  const hungRes = await gateway.app.request(`${config.publicOrigin}${API}/health?media=0`);
  const hangElapsed = Date.now() - hangStart;
  assert.equal(hungRes.status, 503);
  assert.deepEqual(await hungRes.json(), { ok: false });
  assert.ok(hangElapsed >= 1400 && hangElapsed < 3500, `Expected ~1500ms timeout, got ${hangElapsed}ms`);
  healthQueryMode = 'ok';

  // Owner creates a project in a team workspace, adds member as 'viewer', and verifies RBAC.
  const createTeam = await gateway.app.request(`${config.publicOrigin}${API}/cloud/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({ name: 'RBAC Team' }),
  });
  assert.equal(createTeam.status, 201);
  const teamId = ((await createTeam.json()) as { workspace: { id: string } }).workspace.id;

  const ownerSwitch = await gateway.app.request(`${config.publicOrigin}${API}/cloud/workspaces/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({ workspaceId: teamId }),
  });
  assert.equal(ownerSwitch.status, 200);
  const ownerTeamCsrf = ((await ownerSwitch.json()) as { csrfToken: string }).csrfToken;

  const ownerProjectRes = await gateway.app.request(`${config.publicOrigin}${API}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': ownerTeamCsrf },
    body: JSON.stringify({ name: 'Shared Film' }),
  });
  assert.equal(ownerProjectRes.status, 201);
  const projectId = ((await ownerProjectRes.json()) as { project: { id: string } }).project.id;

  await pg.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')`,
    [teamId, member.user.id],
  );
  const viewerSwitch = await gateway.app.request(`${config.publicOrigin}${API}/cloud/workspaces/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: member.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': member.csrfToken },
    body: JSON.stringify({ workspaceId: teamId }),
  });
  assert.equal(viewerSwitch.status, 200);
  const viewerTeamCsrf = ((await viewerSwitch.json()) as { csrfToken: string }).csrfToken;

  // Viewer reads succeed.
  const viewerList = await gateway.app.request(`${config.publicOrigin}${API}/projects`, {
    headers: { Cookie: member.cookie },
  });
  assert.equal(viewerList.status, 200);
  const viewerSettings = await gateway.app.request(`${config.publicOrigin}${API}/settings`, {
    headers: { Cookie: member.cookie },
  });
  assert.equal(viewerSettings.status, 200);

  // Viewer can update personal UI preferences, while workspace settings remain blocked with 403 role_forbidden.
  const viewerPersonalPatch = await gateway.app.request(`${config.publicOrigin}${API}/settings`, {
    method: 'PATCH',
    headers: {
      Cookie: member.cookie,
      Origin: config.publicOrigin,
      'X-CSRF-Token': viewerTeamCsrf,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ theme: 'dark' }),
  });
  assert.equal(viewerPersonalPatch.status, 200);

  // Viewer mutations are blocked with 403 role_forbidden even with valid Origin + CSRF.
  for (const mut of [
    { method: 'POST', path: `${API}/projects`, body: JSON.stringify({ name: 'Blocked' }) },
    { method: 'DELETE', path: `${API}/projects/${encodeURIComponent(projectId)}`, body: undefined },
    { method: 'PATCH', path: `${API}/settings`, body: JSON.stringify({ defaultModels: { video: 'lf/minimax-h3' } }) },
  ]) {
    const res = await gateway.app.request(`${config.publicOrigin}${mut.path}`, {
      method: mut.method,
      headers: {
        Cookie: member.cookie,
        Origin: config.publicOrigin,
        'X-CSRF-Token': viewerTeamCsrf,
        ...(mut.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: mut.body,
    });
    assert.equal(res.status, 403, `Expected 403 for viewer ${mut.method} ${mut.path}, got ${res.status}`);
    assert.equal(((await res.json()) as { code: string }).code, 'role_forbidden');
  }

  // Project still exists and viewer can still switch back to personal workspace.
  const viewerSwitchBack = await gateway.app.request(`${config.publicOrigin}${API}/cloud/workspaces/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: member.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': viewerTeamCsrf },
    body: JSON.stringify({ workspaceId: member.workspace.id }),
  });
  assert.equal(viewerSwitchBack.status, 200);

  // Promote member to editor in team workspace and confirm editor write succeeds.
  await pg.bootstrapPool.query(
    `UPDATE workspace_members SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2`,
    [teamId, member.user.id],
  );
  const memberBackCsrf = ((await viewerSwitchBack.json()) as { csrfToken: string }).csrfToken;
  const editorSwitch = await gateway.app.request(`${config.publicOrigin}${API}/cloud/workspaces/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: member.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': memberBackCsrf },
    body: JSON.stringify({ workspaceId: teamId }),
  });
  const editorCsrf = ((await editorSwitch.json()) as { csrfToken: string }).csrfToken;
  const editorSettings = await gateway.app.request(`${config.publicOrigin}${API}/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: member.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': editorCsrf },
    body: JSON.stringify({ theme: 'dark' }),
  });
  assert.equal(editorSettings.status, 200);

  // Owner DELETE remains allowed.
  const ownerDel = await gateway.app.request(`${config.publicOrigin}${API}/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
    headers: { Cookie: owner.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': ownerTeamCsrf },
  });
  assert.equal(ownerDel.status, 200, await ownerDel.clone().text());

  // Periodic recoverOrphans catches newly expired job AND logs non-fatal failure cleanly.
  failOrphanRecoveryOnce = true;
  await pg.bootstrapPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json, lease_until)
     VALUES ('job-tick-exp', 'ws_seed', 'u_seed', 'p-seed', 'node', 'running', 'sk-tick-exp', 'd-tick', $1::jsonb, clock_timestamp() - interval '30 seconds')`,
    [JSON.stringify({ ...makeJob('job-tick-exp', 'p-seed'), status: 'running' })],
  );
  await pg.bootstrapPool.query(
    `INSERT INTO work_units (id, workspace_id, job_id, resource_class, status, worker_id, lease_until)
     VALUES ('unit-tick-exp', 'ws_seed', 'job-tick-exp', 'remote', 'running', 'w-dead', clock_timestamp() - interval '30 seconds')`,
  );

  let tickStatus = 'running';
  const tickDeadline = Date.now() + 5_000;
  while (true) {
    const row = await pg.bootstrapPool.query<{ status: string }>(`SELECT status FROM cloud_jobs WHERE id = 'job-tick-exp'`);
    tickStatus = row.rows[0]?.status ?? 'missing';
    if (tickStatus === 'waiting' || Date.now() >= tickDeadline) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(tickStatus, 'waiting');
  assert.ok(logs.some((line) => line.includes('ORPHAN_RECOVERY_FAILED')));
  assert.ok(logs.every((line) => !line.includes('simulated-orphan-failure')));

  await gateway.close();

  // After close(), periodic recovery must not run again.
  await pg.bootstrapPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json, lease_until)
     VALUES ('job-after-close', 'ws_seed', 'u_seed', 'p-seed', 'node', 'running', 'sk-after-close', 'd-after', $1::jsonb, clock_timestamp() - interval '30 seconds')`,
    [JSON.stringify({ ...makeJob('job-after-close', 'p-seed'), status: 'running' })],
  );
  await new Promise((r) => setTimeout(r, 150));
  const afterClose = await pg.bootstrapPool.query<{ status: string }>(`SELECT status FROM cloud_jobs WHERE id = 'job-after-close'`);
  assert.equal(afterClose.rows[0]?.status, 'running');
});

test('PgJobScheduler ignores expired leases in capacity checks while counting NULL-lease direct jobs', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'cap@example.com', 'h', 'Cap')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('wsCap', 'wsCap', 'Cap WS', 'u1')`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('wsCap', 'u1', 'owner')`);

  const scheduler = new PgJobScheduler({
    pool: db.appPool,
    workerId: 'w-cap-exp',
    globalQueueLimit: 10,
    workspaceQueueLimit: 2,
    leaseDurationSec: 30,
  });
  t.after(() => scheduler.close());
  const scope = { tenantWorkspaceId: 'wsCap', userId: 'u1', projectId: 'p1' };

  // Two expired queued/running rows MUST NOT lock out the workspace.
  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json, lease_until)
     VALUES
       ('j-exp-1', 'wsCap', 'u1', 'p1', 'node', 'queued', 'sk-e1', 'd1', $1::jsonb, clock_timestamp() - interval '5 seconds'),
       ('j-exp-2', 'wsCap', 'u1', 'p1', 'node', 'running', 'sk-e2', 'd2', $2::jsonb, clock_timestamp() - interval '5 seconds')`,
    [JSON.stringify(makeJob('j-exp-1', 'p1')), JSON.stringify({ ...makeJob('j-exp-2', 'p1'), status: 'running' })],
  );
  assert.equal(await scheduler.hasQueueCapacity(scope), true);
  const accepted = await scheduler.accept(scope, makeJob('j-fresh-1', 'p1'), 'sk-f1', 'df1', {});
  assert.equal(accepted.created, true);

  // One NULL-lease direct job + one fresh leased job reaches workspaceQueueLimit=2 and rejects the 3rd!
  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, status, submission_key, request_digest, job_json, lease_until)
     VALUES ('j-null-1', 'wsCap', 'u1', 'p1', 'direct', 'running', 'sk-n1', 'dn1', $1::jsonb, NULL)`,
    [JSON.stringify({ ...makeJob('j-null-1', 'p1'), status: 'running' })],
  );
  assert.equal(await scheduler.hasQueueCapacity(scope), false);
  await assert.rejects(
    () => scheduler.accept(scope, makeJob('j-overflow', 'p1'), 'sk-ov', 'dov', {}),
    (err: unknown) => err instanceof QueueCapacityError && err.status === 429,
  );
});
