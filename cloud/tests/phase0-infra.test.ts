import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import test from 'node:test';
import { Hono } from 'hono';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import type { CloudAuthSession } from '../auth/service.ts';
import { CloudConfigError, loadCloudConfig, type CloudEnv } from '../config.ts';
import { extractClientIp, SlidingWindowLimiter } from '../gateway-auth.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import { S3Client } from '../storage/s3-client.ts';
import { handleCloudWorkspaceRoute } from '../workspaces/service.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeBaseEnv(): CloudEnv {
  return {
    DATABASE_URL: 'postgresql://opentv:pw@127.0.0.1:5432/opentv_cloud',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'p'.repeat(32),
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'a'.repeat(32),
  };
}

function makeS3Env(extra: CloudEnv = {}): CloudEnv {
  return {
    ...makeBaseEnv(),
    S3_ENDPOINT: 'https://oss-cn-hangzhou.aliyuncs.com',
    S3_REGION: 'cn-hangzhou',
    S3_BUCKET: 'my-bucket',
    S3_ACCESS_KEY_ID: 'ak-test',
    S3_SECRET_ACCESS_KEY: 'sk-test',
    S3_PUBLIC_ORIGIN: 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com',
    ...extra,
  };
}

function installLocalTestHostDispatcher(t: test.TestContext): void {
  const previous = getGlobalDispatcher();
  const agent = new Agent({
    connect: {
      lookup(hostname, opts, cb) {
        if (hostname === 'opentv.test' || hostname.endsWith('.opentv.test')) {
          if (opts && opts.all) {
            cb(null, [{ address: '127.0.0.1', family: 4 }]);
          } else {
            cb(null, '127.0.0.1', 4);
          }
          return;
        }
        dns.lookup(hostname, opts, cb);
      },
    },
  });
  setGlobalDispatcher(agent);
  t.after(async () => {
    setGlobalDispatcher(previous);
    await agent.close();
  });
}

test('loadCloudConfig parses Phase 0 S3, teams, and trusted-proxy policy flags', () => {
  const baseCfg = loadCloudConfig(makeS3Env());
  assert.equal(baseCfg.enableTeams, false);
  assert.equal(baseCfg.requireTrustedProxy, false);
  assert.equal(baseCfg.s3?.forcePathStyle, false);
  assert.equal(baseCfg.s3?.publicOriginIncludesBucket, 'auto');

  const enabledCfg = loadCloudConfig(makeS3Env({
    OPENTV_CLOUD_ENABLE_TEAMS: '1',
    S3_FORCE_PATH_STYLE: '1',
    S3_PUBLIC_ORIGIN_INCLUDES_BUCKET: '0',
    OPENTV_REQUIRE_TRUSTED_PROXY: '1',
  }));
  assert.equal(enabledCfg.enableTeams, true);
  assert.equal(enabledCfg.requireTrustedProxy, true);
  assert.equal(enabledCfg.s3?.forcePathStyle, true);
  assert.equal(enabledCfg.s3?.publicOriginIncludesBucket, '0');

  assert.equal(
    loadCloudConfig(makeS3Env({ S3_PUBLIC_ORIGIN_INCLUDES_BUCKET: '1' })).s3?.publicOriginIncludesBucket,
    '1',
  );
  assert.equal(
    loadCloudConfig(makeS3Env({ S3_PUBLIC_ORIGIN_INCLUDES_BUCKET: 'AUTO' })).s3?.publicOriginIncludesBucket,
    'auto',
  );
  assert.equal(loadCloudConfig(makeS3Env({ S3_FORCE_PATH_STYLE: '0' })).s3?.forcePathStyle, false);

  assert.throws(
    () => loadCloudConfig(makeS3Env({ S3_FORCE_PATH_STYLE: 'true' })),
    (err: unknown) => err instanceof CloudConfigError,
  );
  assert.throws(
    () => loadCloudConfig(makeS3Env({ S3_PUBLIC_ORIGIN_INCLUDES_BUCKET: 'invalid' })),
    (err: unknown) => err instanceof CloudConfigError,
  );

  // OPENTV_REQUIRE_TRUSTED_PROXY=1 fails closed in production when OPENTV_TRUSTED_PROXY_IPS is empty.
  assert.throws(
    () => loadCloudConfig({
      ...makeBaseEnv(),
      NODE_ENV: 'production',
      OPENTV_REQUIRE_TRUSTED_PROXY: '1',
    }),
    (err: unknown) => err instanceof CloudConfigError,
  );
  const prodWithProxy = loadCloudConfig({
    ...makeBaseEnv(),
    NODE_ENV: 'production',
    OPENTV_REQUIRE_TRUSTED_PROXY: '1',
    OPENTV_TRUSTED_PROXY_IPS: '127.0.0.1/32,172.16.0.0/12',
  });
  assert.deepEqual(prodWithProxy.trustedProxyIps, ['127.0.0.1/32', '172.16.0.0/12']);
});

test('S3Client presignGetUrl/presignPutUrl avoid duplicate bucket paths and double subdomains', () => {
  const fixedNow = new Date('2026-12-31T00:00:00.000Z');
  const key = 'ws/p1/clip.mp4';

  const pathStyle = new S3Client({
    endpoint: 'http://127.0.0.1:9000',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'http://127.0.0.1:9000',
    forcePathStyle: true,
    publicOriginIncludesBucket: 'auto',
  });
  const psGet = new URL(pathStyle.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(psGet.origin, 'http://127.0.0.1:9000');
  assert.equal(psGet.pathname, '/my-bucket/ws/p1/clip.mp4');

  const vhOss = new S3Client({
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com',
    forcePathStyle: false,
    publicOriginIncludesBucket: 'auto',
  });
  for (const raw of [vhOss.presignGetUrl(key, 600, {}, fixedNow), vhOss.presignPutUrl(key, 600, fixedNow)]) {
    const parsed = new URL(raw);
    assert.equal(parsed.hostname, 'my-bucket.oss-cn-hangzhou.aliyuncs.com');
    assert.equal(parsed.pathname, '/ws/p1/clip.mp4');
    assert.ok(parsed.searchParams.get('X-Amz-Signature'));
  }

  const cdnWithVh = new S3Client({
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://cdn.example.com',
    forcePathStyle: false,
    publicOriginIncludesBucket: 'auto',
  });
  const cdnGet = new URL(cdnWithVh.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(cdnGet.hostname, 'cdn.example.com');
  assert.equal(cdnGet.pathname, '/ws/p1/clip.mp4');

  const cdnWithPathStyle = new S3Client({
    endpoint: 'http://minio:9000',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://cdn.example.com',
    forcePathStyle: true,
    publicOriginIncludesBucket: '1',
  });
  const cdnPsPut = new URL(cdnWithPathStyle.presignPutUrl(key, 600, fixedNow));
  assert.equal(cdnPsPut.hostname, 'cdn.example.com');
  assert.equal(cdnPsPut.pathname, '/ws/p1/clip.mp4');

  const minioAliasAuto = new S3Client({
    endpoint: 'http://minio:9000',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'http://localhost:9000',
    forcePathStyle: true,
    publicOriginIncludesBucket: 'auto',
  });
  const minioAliasGet = new URL(minioAliasAuto.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(minioAliasGet.hostname, 'localhost');
  assert.equal(minioAliasGet.pathname, '/my-bucket/ws/p1/clip.mp4');

  const explicitNoBucketVh = new S3Client({
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://alt.oss.example.com',
    forcePathStyle: false,
    publicOriginIncludesBucket: '0',
  });
  const altVh = new URL(explicitNoBucketVh.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(altVh.hostname, 'my-bucket.alt.oss.example.com');
  assert.equal(altVh.pathname, '/ws/p1/clip.mp4');

  const explicitNoBucketPs = new S3Client({
    endpoint: 'http://minio:9000',
    region: 'us-east-1',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://proxy.example.com',
    forcePathStyle: true,
    publicOriginIncludesBucket: '0',
  });
  const altPs = new URL(explicitNoBucketPs.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(altPs.hostname, 'proxy.example.com');
  assert.equal(altPs.pathname, '/my-bucket/ws/p1/clip.mp4');

  const explicitIncludesBucketSameOrigin = new S3Client({
    endpoint: 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com',
    forcePathStyle: false,
    publicOriginIncludesBucket: '1',
  });
  const incOne = new URL(explicitIncludesBucketSameOrigin.presignGetUrl(key, 600, {}, fixedNow));
  assert.equal(incOne.hostname, 'my-bucket.oss-cn-hangzhou.aliyuncs.com');
  assert.equal(incOne.pathname, '/ws/p1/clip.mp4');
});

test('S3Client executes real HTTP PUT/GET/HEAD/DELETE/listKeys/CORS probe in path-style, virtual-hosted, and cdn-origin modes', async (t) => {
  installLocalTestHostDispatcher(t);

  // 1. Default path-style mode remains compatible.
  const psMock = await createMockS3Server(t, 'opentv-ps', { mode: 'path-style' });
  const psClient = new S3Client({
    endpoint: psMock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-ps',
    accessKeyId: 'ak-ps',
    secretAccessKey: 'sk-ps',
    publicOrigin: psMock.endpoint,
  });
  await psClient.putObjectStream('ws/a.txt', Buffer.from('hello-ps'), 8, 'text/plain');
  assert.equal((await psClient.headObject('ws/a.txt')).sizeBytes, 8);
  assert.equal((await psClient.probeCorsRedirect(['https://cloud.example.com'])).ok, true);
  await psClient.deleteObject('ws/a.txt');
  assert.equal((await psClient.headObject('ws/a.txt')).exists, false);

  // 2. Virtual-hosted mode (Aliyun OSS / Tencent COS default).
  const vhMock = await createMockS3Server(t, 'opentv-vh', { mode: 'virtual-hosted' });
  const vhPort = new URL(vhMock.endpoint).port;
  const vhEndpoint = `http://s3.opentv.test:${vhPort}`;
  const vhPublic = `http://opentv-vh.s3.opentv.test:${vhPort}`;
  const vhClient = new S3Client({
    endpoint: vhEndpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-vh',
    accessKeyId: 'ak-vh',
    secretAccessKey: 'sk-vh',
    publicOrigin: vhPublic,
    forcePathStyle: false,
    publicOriginIncludesBucket: 'auto',
  });
  await vhClient.putObjectStream('ws/p1/video.mp4', Buffer.from('0123456789'), 10, 'video/mp4');
  assert.equal((await vhClient.headObject('ws/p1/video.mp4')).exists, true);
  const ranged = await vhClient.getObjectStream('ws/p1/video.mp4', { range: 'bytes=2-5' });
  const chunks: Buffer[] = [];
  for await (const chunk of ranged.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString('utf8'), '2345');
  assert.deepEqual(await vhClient.listKeys('ws/p1/'), ['ws/p1/video.mp4']);
  assert.equal((await vhClient.probeCorsRedirect(['https://cloud.example.com'])).ok, true);
  await vhClient.deleteObject('ws/p1/video.mp4');
  assert.equal((await vhClient.headObject('ws/p1/video.mp4')).exists, false);
  assert.ok(vhMock.requests.every((req) => req.host === `opentv-vh.s3.opentv.test:${vhPort}`));
  assert.ok(vhMock.requests.every((req) => !req.pathname.startsWith('/opentv-vh/')));

  // 3. Dedicated CDN origin mode sharing the backing object store.
  const cdnMock = await createMockS3Server(t, 'opentv-vh', { mode: 'cdn-origin', objects: vhMock.objects });
  const cdnPort = new URL(cdnMock.endpoint).port;
  const cdnPublic = `http://cdn.opentv.test:${cdnPort}`;
  const cdnClient = new S3Client({
    endpoint: vhEndpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-vh',
    accessKeyId: 'ak-vh',
    secretAccessKey: 'sk-vh',
    publicOrigin: cdnPublic,
    forcePathStyle: false,
    publicOriginIncludesBucket: 'auto',
  });
  const probe = await cdnClient.probeCorsRedirect(['https://cloud.example.com']);
  assert.equal(probe.ok, true);
  assert.equal(cdnMock.requests.length, 1);
  assert.equal(cdnMock.requests[0].method, 'GET');
  assert.equal(cdnMock.requests[0].host, `cdn.opentv.test:${cdnPort}`);
  assert.ok(cdnMock.requests[0].pathname.startsWith('/.opentv-probes/'));
  assert.ok(!cdnMock.requests[0].pathname.startsWith('/opentv-vh/'));
});

test('extractClientIp behind Docker bridge separates X-Real-IP rate-limit keys and rejects untrusted spoofed headers', () => {
  const trusted = ['127.0.0.1/32', '172.16.0.0/12'];
  const reqA = new Request('https://cloud.example.com/auth/login', {
    headers: { 'x-real-ip': '198.51.100.10' },
  });
  const reqB = new Request('https://cloud.example.com/auth/login', {
    headers: { 'x-real-ip': '198.51.100.20' },
  });
  const ipA = extractClientIp(reqA, '172.18.0.1', trusted);
  const ipB = extractClientIp(reqB, '172.18.0.1', trusted);
  assert.equal(ipA, '198.51.100.10');
  assert.equal(ipB, '198.51.100.20');

  const limiter = new SlidingWindowLimiter();
  assert.equal(limiter.allow(`login:${ipA}`, 1, 60_000, 1000), true);
  assert.equal(limiter.allow(`login:${ipA}`, 1, 60_000, 1001), false);
  assert.equal(limiter.allow(`login:${ipB}`, 1, 60_000, 1002), true);

  // Without trusted proxy CIDRs, Docker bridge does NOT trust forwarded headers.
  assert.equal(extractClientIp(reqA, '172.18.0.1', []), '172.18.0.1');

  // Untrusted peer cannot spoof X-Forwarded-For or X-Real-IP.
  const spoof = new Request('https://cloud.example.com/auth/login', {
    headers: { 'x-forwarded-for': '203.0.113.77', 'x-real-ip': '203.0.113.88' },
  });
  assert.equal(extractClientIp(spoof, '198.51.100.99', trusted), '198.51.100.99');
});

test('handleCloudWorkspaceRoute blocks self-serve team creation when enableTeams is false without draining maas_sub_keys', async (t) => {
  const pg = await createIsolatedPg(t);
  const masterKey = randomBytes(32);
  const keyPool = new PooledSubKeyProvisioner(pg.bootstrapPool, {
    currentVersion: 1,
    keys: new Map([[1, masterKey]]),
  });
  await keyPool.importKeys(['sk-p0-team-0001', 'sk-p0-team-0002']);

  await pg.bootstrapPool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_p0', 'p0@example.com', 'hash', 'P0 User')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspaces (id, slug, name, kind, owner_user_id, status) VALUES ('ws_p0_personal', 'ws_p0_personal', 'Personal', 'personal', 'u_p0', 'active')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_p0_personal', 'u_p0', 'owner')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_p0_personal', 0, 0, 20000000)`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO sessions (id, user_id, active_ws_id, token_sha256, csrf_token, expires_at) VALUES ('sess_p0', 'u_p0', 'ws_p0_personal', $1, 'csrf_p0', now() + interval '1 hour')`,
    [randomBytes(32).toString('hex')],
  );

  const session: CloudAuthSession = {
    sessionId: 'sess_p0',
    userId: 'u_p0',
    email: 'p0@example.com',
    displayName: 'P0 User',
    workspaceId: 'ws_p0_personal',
    workspaceName: 'Personal',
    workspaceKind: 'personal',
    role: 'owner',
    csrfToken: 'csrf_p0',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };

  const makeApp = (options?: { enableTeams?: boolean }) => {
    const app = new Hono();
    app.all('*', (c) => handleCloudWorkspaceRoute(
      c,
      pg.appPool,
      session,
      new URL(c.req.raw.url).pathname,
      standaloneApiPrefix,
      () => undefined,
      options,
    ));
    return app;
  };

  const disabledApp = makeApp({ enableTeams: false });
  const denied = await disabledApp.request(`http://127.0.0.1${standaloneApiPrefix}/cloud/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Should Be Blocked' }),
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), {
    error: 'Self-serve team workspace creation is disabled in Phase 1',
    code: 'teams_disabled_in_phase1',
  });
  assert.equal((await keyPool.stats()).available, 2);

  // GET workspaces remains available while teams are disabled.
  const listRes = await disabledApp.request(`http://127.0.0.1${standaloneApiPrefix}/cloud/workspaces`);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json() as { workspaces: Array<{ id: string }> };
  assert.equal(listBody.workspaces.length, 1);

  // Admin-created team invites, joins, and switching still work when enableTeams is false.
  await pg.bootstrapPool.query(
    `INSERT INTO workspaces (id, slug, name, kind, owner_user_id, status) VALUES ('ws_p0_admin_team', 'ws_p0_admin_team', 'Admin Team', 'team', 'u_p0', 'active')`,
  );
  await pg.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_p0_admin_team', 'u_p0', 'owner')`,
  );
  const inviteRes = await disabledApp.request(`http://127.0.0.1${standaloneApiPrefix}/cloud/workspaces/ws_p0_admin_team/invites`, {
    method: 'POST',
  });
  assert.equal(inviteRes.status, 201);
  const inviteBody = await inviteRes.json() as { code: string };
  assert.ok(inviteBody.code.startsWith('OTV-T-'));

  const switchRes = await disabledApp.request(`http://127.0.0.1${standaloneApiPrefix}/cloud/workspaces/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'ws_p0_admin_team' }),
  });
  assert.equal(switchRes.status, 200);

  // Enabling teams allows self-serve creation and consumes one sub-key.
  const enabledApp = makeApp({ enableTeams: true });
  const created = await enabledApp.request(`http://127.0.0.1${standaloneApiPrefix}/cloud/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Allowed Team' }),
  });
  assert.equal(created.status, 201);
  assert.equal((await keyPool.stats()).available, 1);
});
