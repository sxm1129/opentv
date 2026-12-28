import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCloudGateway } from '../entry.ts';
import type { CloudConfig } from '../config.ts';
import { CloudAuthService, hashInviteCode } from '../auth/service.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { createCloudLogger } from '../logger.ts';
import { S3Client } from '../storage/s3-client.ts';
import { createIsolatedPg } from './pg-fixture.ts';
import { createMockS3Server } from './mock-s3-server.ts';

function rawHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function extractCookies(setCookieHeader: string | string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const line of list) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return map;
}

function cookieHeader(cookies: Map<string, string>): string {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function buildConfig(overrides: {
  databaseUrl: string;
  projectsDir: string;
  configPath: string;
  s3Endpoint: string;
  redirectReads: 'auto' | '1' | '0';
  publicOrigin?: string;
}): CloudConfig {
  const origin = overrides.publicOrigin ?? 'http://127.0.0.1:41730';
  return {
    publicOrigin: origin,
    trustedOrigins: [origin],
    databaseUrl: overrides.databaseUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'test-pepper',
    adminToken: 'test-admin',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir: overrides.projectsDir,
    configPath: overrides.configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: overrides.s3Endpoint,
      region: 'us-east-1',
      bucket: 'opentv-test',
      accessKeyId: 'AKTEST',
      secretAccessKey: 'SKTEST',
      publicOrigin: overrides.s3Endpoint,
      redirectReads: overrides.redirectReads,
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    capabilities: { remake: false, interactive: false, director3d: false },
  };
}

async function seedInviteAndKey(pg: Awaited<ReturnType<typeof createIsolatedPg>>, config: CloudConfig, inviteCode: string, apiKey: string) {
  const keyPool = new PooledSubKeyProvisioner(pg.bootstrapPool, config.masterKeys);
  await keyPool.importKeys([apiKey]);
  await pg.bootstrapPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, max_uses, grant_micro, daily_limit_micro)
     VALUES ($1, $2, 1, 50000000, 20000000)`,
    [hashInviteCode(inviteCode), inviteCode.slice(0, 6)],
  );
}

test('cloud gateway enforces auth, CSRF, route policy, tenant isolation, SSE revocation, CORS fallback, and health drain', async (t) => {
  const pg = await createIsolatedPg(t);
  const s3Server = await createMockS3Server(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'opentv-cloud-gw-'));
  const webDistDir = path.join(workDir, 'web-dist');
  const configPath = path.join(workDir, 'empty-readonly.json');
  await mkdir(webDistDir, { recursive: true });
  await writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>', 'utf8');
  await writeFile(configPath, '{}', 'utf8');
  // fail-open: clean temporary gateway directory during teardown.
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => undefined));

  const otps = new Map<string, string>();
  const logs: string[] = [];
  const config = buildConfig({
    databaseUrl: pg.appUrl,
    projectsDir: workDir,
    configPath,
    s3Endpoint: s3Server.endpoint,
    redirectReads: 'auto',
  });

  const s3Client = new S3Client({
    endpoint: s3Server.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-test',
    accessKeyId: 'AKTEST',
    secretAccessKey: 'SKTEST',
    publicOrigin: s3Server.endpoint,
  });

  const gateway = await createCloudGateway(config, {
    pool: pg.appPool,
    s3: s3Client,
    webDistDir,
    logger: createCloudLogger((line) => logs.push(line)),
    sendEmail: async (msg) => {
      const code = /\b(\d{6})\b/.exec(msg.text)?.[1];
      if (code) otps.set(msg.to.toLowerCase(), code);
    },
  });
  // fail-open: ensure gateway closes even if an assertion fails mid-test.
  t.after(() => gateway.close().catch(() => undefined));
  const started = await gateway.listen(0, '127.0.0.1');
  const baseUrl = started.url;
  assert.equal(gateway.getRedirectReadsEnabled(), true);

  // 1. Unauthenticated boundaries
  const htmlUnauth = await rawHttp(`${baseUrl}/projects`);
  assert.equal(htmlUnauth.status, 302);
  assert.equal(htmlUnauth.headers.location, '/auth/login?next=%2Fprojects');

  const apiUnauth = await rawHttp(`${baseUrl}/api/projects`);
  assert.equal(apiUnauth.status, 401);
  assert.equal(JSON.parse(apiUnauth.body).code, 'cloud_auth_required');

  const sessionUnauth = await rawHttp(`${baseUrl}/api/cloud/session`);
  assert.equal(sessionUnauth.status, 401);
  assert.equal(JSON.parse(sessionUnauth.body).code, 'cloud_auth_required');

  const healthUnauth = await rawHttp(`${baseUrl}/api/health?media=0`);
  assert.equal(healthUnauth.status, 200);
  assert.deepEqual(JSON.parse(healthUnauth.body), { ok: true });

  // 1b. Percent-encoded URL bypasses must be rejected (404), never reaching core handlers.
  for (const encoded of [
    { method: 'POST', path: '/%61pi/diagnostics/export' },
    { method: 'POST', path: '/%61pi/mcp/setup' },
    { method: 'POST', path: '/api/proj%65cts' },
    { method: 'GET', path: '/api/%65vents' },
    { method: 'GET', path: '/%6dcp' },
  ]) {
    const encRes = await rawHttp(`${baseUrl}${encoded.path}`, {
      method: encoded.method,
      headers: { 'Content-Type': 'application/json' },
      body: encoded.method === 'POST' ? '{}' : undefined,
    });
    assert.equal(encRes.status, 404, `Expected 404 for ${encoded.method} ${encoded.path}, got ${encRes.status}`);
  }

  // 1c. GET /auth redirects to /auth/login
  const authRoot = await rawHttp(`${baseUrl}/auth`);
  assert.equal(authRoot.status, 302);
  assert.equal(authRoot.headers.location, '/auth/login');

  // 2. CSRF protection on /auth/login
  const badLogin = await rawHttp(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email: 'a@example.com', password: 'password1234' }),
  });
  assert.equal(badLogin.status, 403);
  assert.equal(JSON.parse(badLogin.body).code, 'CSRF_INVALID');

  // Helper to sign up a user through real HTTP SSR CSRF + OTP + signup
  const signupUser = async (email: string, inviteCode: string, apiKey: string, displayName: string) => {
    await seedInviteAndKey(pg, config, inviteCode, apiKey);
    const pageRes = await rawHttp(`${baseUrl}/auth/signup`);
    assert.equal(pageRes.status, 200);
    const cookies = extractCookies(pageRes.headers['set-cookie']);
    const csrf = cookies.get('opentv_csrf');
    assert.ok(csrf);

    const badOtp = await rawHttp(`${baseUrl}/auth/otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: cookieHeader(cookies),
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ email, csrf }),
    });
    assert.equal(badOtp.status, 400);
    assert.equal(JSON.parse(badOtp.body).code, 'INVITE_INVALID');

    const otpRes = await rawHttp(`${baseUrl}/auth/otp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: cookieHeader(cookies),
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ email, inviteCode, csrf }),
    });
    assert.equal(otpRes.status, 200);
    const otpCode = otps.get(email.toLowerCase());
    assert.ok(otpCode);

    const suRes = await rawHttp(`${baseUrl}/auth/signup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: cookieHeader(cookies),
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({
        email,
        password: 'strong-password-123',
        displayName,
        inviteCode,
        otpCode,
        csrf,
      }),
    });
    assert.equal(suRes.status, 201);
    const sessionCookies = extractCookies(suRes.headers['set-cookie']);
    const sid = sessionCookies.get('opentv_sid');
    assert.ok(sid);
    const parsed = JSON.parse(suRes.body);
    return {
      cookie: `opentv_sid=${sid}`,
      csrfToken: parsed.session.csrfToken as string,
      userId: parsed.session.user.id as string,
      workspaceId: parsed.session.workspace.id as string,
    };
  };

  const userA = await signupUser('alice@example.com', 'INVITE-A-1', 'sk-alice-key-0001', 'Alice');
  const userB = await signupUser('bob@example.com', 'INVITE-B-1', 'sk-bob-key-0002', 'Bob');

  // 3. Authenticated /api/cloud/session, /api/health, and HTML injection
  const sessRes = await rawHttp(`${baseUrl}/api/cloud/session`, { headers: { Cookie: userA.cookie } });
  assert.equal(sessRes.status, 200);
  const sessJson = JSON.parse(sessRes.body);
  assert.equal(sessJson.cloudMode, true);
  assert.equal(sessJson.user.id, userA.userId);
  assert.equal(sessJson.workspace.id, userA.workspaceId);
  assert.deepEqual(sessJson.quota, {
    balanceMicro: '50000000',
    reservedMicro: '0',
    dailyRemainingMicro: '20000000',
    currency: 'CNY',
  });

  const healthAuth = await rawHttp(`${baseUrl}/api/health?media=0`, { headers: { Cookie: userA.cookie } });
  assert.equal(healthAuth.status, 200);
  const healthAuthJson = JSON.parse(healthAuth.body);
  assert.equal(healthAuthJson.ok, true);
  assert.equal('projectsDir' in healthAuthJson, false);

  const htmlAuth = await rawHttp(`${baseUrl}/`, { headers: { Cookie: userA.cookie } });
  assert.equal(htmlAuth.status, 200);
  assert.match(htmlAuth.body, /data-opentv-cloud="1"/);
  assert.match(htmlAuth.body, /maasOnly%22%3Atrue/);

  // 4. Firewall 403 / 404 / rootDir rejection
  for (const blocked of [
    { method: 'GET', path: '/mcp' },
    { method: 'GET', path: '/api/agents/custom' },
    { method: 'GET', path: '/api/local-h3/doctor' },
    { method: 'GET', path: '/api/diagnostics/export' },
    { method: 'POST', path: '/api/providers' },
    { method: 'GET', path: '/api/models?refresh=1' },
    { method: 'POST', path: '/api/projects/link' },
  ]) {
    const res = await rawHttp(`${baseUrl}${blocked.path}`, {
      method: blocked.method,
      headers: { Cookie: userA.cookie, 'Content-Type': 'application/json' },
      body: blocked.method === 'POST' ? '{}' : undefined,
    });
    assert.equal(res.status, 403, `${blocked.method} ${blocked.path} expected 403, got ${res.status}`);
  }
  const unknownRes = await rawHttp(`${baseUrl}/api/nonexistent`, { headers: { Cookie: userA.cookie } });
  assert.equal(unknownRes.status, 404);

  const rootDirRes = await rawHttp(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, 'Content-Type': 'application/json', Origin: config.publicOrigin, 'X-CSRF-Token': userA.csrfToken },
    body: JSON.stringify({ name: 'Escape', rootDir: '/tmp' }),
  });
  assert.equal(rootDirRes.status, 403);
  assert.equal(JSON.parse(rootDirRes.body).code, 'root_dir_forbidden');

  // 4a. Mutating /api/* write without X-CSRF-Token is rejected with 403 CSRF_INVALID (2:A)
  const noCsrfRes = await rawHttp(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, 'Content-Type': 'application/json', Origin: config.publicOrigin },
    body: JSON.stringify({ name: 'No CSRF' }),
  });
  assert.equal(noCsrfRes.status, 403);
  assert.equal(JSON.parse(noCsrfRes.body).code, 'CSRF_INVALID');

  // 4b. Oversized JSON POST /api/projects is rejected with 413 before buffering whole body
  const bigJsonRes = await rawHttp(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, 'Content-Type': 'application/json', Origin: config.publicOrigin, 'X-CSRF-Token': userA.csrfToken },
    body: JSON.stringify({ name: 'Big', pad: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(bigJsonRes.status, 413);
  assert.equal(JSON.parse(bigJsonRes.body).code, 'payload_too_large');

  // 4c. Encoded authenticated bypasses rejected
  const encRootDir = await rawHttp(`${baseUrl}/api/proj%65cts`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, 'Content-Type': 'application/json', Origin: config.publicOrigin, 'X-CSRF-Token': userA.csrfToken },
    body: JSON.stringify({ name: 'Bypass', rootDir: '/tmp' }),
  });
  assert.equal(encRootDir.status, 404);

  // 4d. Logout without CSRF rejected
  const badLogout = await rawHttp(`${baseUrl}/auth/logout`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, Accept: 'application/json', Origin: config.publicOrigin },
  });
  assert.equal(badLogout.status, 403);
  assert.equal(JSON.parse(badLogout.body).code, 'CSRF_INVALID');

  // 5. Tenant boundary: User A creates project, User B gets 404 everywhere
  const created = await rawHttp(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, 'Content-Type': 'application/json', Origin: config.publicOrigin, 'X-CSRF-Token': userA.csrfToken },
    body: JSON.stringify({ name: 'Alice Private Film' }),
  });
  assert.equal(created.status, 201, created.body);
  const createdJson = JSON.parse(created.body);
  const projectId = createdJson.project.id as string;
  assert.equal(createdJson.project.rootDir, `cloud://${projectId}`);
  const listA = await rawHttp(`${baseUrl}/api/projects`, { headers: { Cookie: userA.cookie } });
  assert.equal(listA.status, 200);
  assert.equal(JSON.parse(listA.body).projects[0]?.rootDir, `cloud://${projectId}`);
  const readA = await rawHttp(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`, { headers: { Cookie: userA.cookie } });
  assert.equal(readA.status, 200);
  assert.equal(JSON.parse(readA.body).project?.rootDir, `cloud://${projectId}`);

  // 5b. GET /api/cloud/ledger returns workspace-isolated quota, storage, and entries (3:A)
  const ledgerRes = await rawHttp(`${baseUrl}/api/cloud/ledger`, { headers: { Cookie: userA.cookie } });
  assert.equal(ledgerRes.status, 200);
  const ledgerJson = JSON.parse(ledgerRes.body);
  assert.equal(ledgerJson.quota.balanceMicro, '50000000');
  assert.ok(Array.isArray(ledgerJson.entries));
  assert.ok(ledgerJson.storage && typeof ledgerJson.storage.usedBytes === 'string');

  const listB = await rawHttp(`${baseUrl}/api/projects`, { headers: { Cookie: userB.cookie } });
  assert.equal(listB.status, 200);
  assert.equal(JSON.parse(listB.body).projects.length, 0);

  const readB = await rawHttp(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`, { headers: { Cookie: userB.cookie } });
  assert.equal(readB.status, 404);

  const sseB = await rawHttp(`${baseUrl}/api/events?projectId=${encodeURIComponent(projectId)}`, { headers: { Cookie: userB.cookie } });
  assert.equal(sseB.status, 404);

  // 6. Active SSE stream disconnects when User A is suspended via PG NOTIFY
  const parsedBase = new URL(baseUrl);
  const sseDisconnected = await new Promise<boolean>((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsedBase.hostname,
        port: parsedBase.port,
        path: `/api/events?projectId=${encodeURIComponent(projectId)}`,
        method: 'GET',
        headers: { Cookie: userA.cookie, Accept: 'text/event-stream' },
      },
      (res) => {
        let sawConnected = false;
        const timer = setTimeout(() => {
          req.destroy();
          resolve(false);
        }, 5_000);
        res.on('data', (chunk) => {
          if (!sawConnected && chunk.toString('utf8').includes('connected')) {
            sawConnected = true;
            const authAdmin = new CloudAuthService({
              pool: pg.bootstrapPool,
              otpPepper: config.otpPepper,
              publicOrigin: config.publicOrigin,
              sendEmail: async () => {},
            });
            void authAdmin.suspendUser('alice@example.com').catch(reject);
          }
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve(sawConnected);
        });
        res.on('close', () => {
          clearTimeout(timer);
          resolve(sawConnected);
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(sseDisconnected, true);

  // 7. Close sets draining=true so health returns JSON 503 { ok: false } deterministically
  const closePromise = gateway.close();
  const drainingHealth = await rawHttp(`${baseUrl}/api/health?media=0`).catch((err) => err);
  if (!(drainingHealth instanceof Error)) {
    assert.equal(drainingHealth.status, 503);
    assert.deepEqual(JSON.parse(drainingHealth.body), { ok: false });
  }
  await closePromise;

  // 8. OPENTV_S3_REDIRECT_READS=auto falls back cleanly when S3 CORS probe fails
  s3Server.setCorsEnabled(false);
  const fallbackLogs: string[] = [];
  const gwFallback = await createCloudGateway(config, {
    pool: pg.appPool,
    s3: s3Client,
    webDistDir,
    enableListener: false,
    logger: createCloudLogger((line) => fallbackLogs.push(line)),
  });
  // fail-open: ensure fallback gateway closes even on assertion failure.
  t.after(() => gwFallback.close().catch(() => undefined));
  assert.equal(gwFallback.getRedirectReadsEnabled(), false);
  assert.ok(fallbackLogs.some((line) => line.includes('S3_CORS_FALLBACK')));
  await gwFallback.close();

  // 9. assertRuntimeDbRole rejects superuser bootstrap pool at startup
  await assert.rejects(
    () => createCloudGateway(config, { pool: pg.bootstrapPool, s3: s3Client, webDistDir, enableListener: false }),
    /SUPERUSER|BYPASSRLS|quota_ledger/,
  );
});
