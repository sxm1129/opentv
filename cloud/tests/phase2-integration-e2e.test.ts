import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashInviteCode, sha256Hex } from '../auth/service.ts';
import { QuotaLedger } from '../billing/ledger.ts';
import { quoteOperation } from '../billing/quote.ts';
import { loadCloudConfig, type CloudConfig } from '../config.ts';
import { assertSchemaCurrent, migrateDatabase } from '../db.ts';
import { createCloudGateway } from '../entry.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import {
  ensureMasterPoolAnchorRow,
  MASTER_POOL_KEY_ID,
  MasterKeyPoolProvisioner,
} from '../keys/provisioner.ts';
import { createAnchoredBillingHook } from '../routes/billing-endpoints.ts';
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

function signStripe(payload: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function setupGateway(t: test.TestContext, opts: {
  stripeWebhookSecret?: string;
  keyProvisioner?: 'pooled' | 'master';
  masterKeyApiKey?: string;
  enableAgent?: boolean;
  enableRemoteMcp?: boolean;
  enableTeams?: boolean;
}) {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-p2i');
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p2i-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const otps = new Map<string, string>();
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41761',
    trustedOrigins: ['http://127.0.0.1:41761'],
    databaseUrl: db.appUrl,
    masterKeys: ring,
    otpPepper: 'p2i-pepper',
    adminToken: 'p2i-admin-token',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: {
      endpoint: s3Mock.endpoint,
      region: 'us-east-1',
      bucket: 'opentv-p2i',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      publicOrigin: s3Mock.endpoint,
      redirectReads: '0',
    },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    keyProvisioner: opts.keyProvisioner ?? 'pooled',
    ...(opts.masterKeyApiKey ? { masterKeyApiKey: opts.masterKeyApiKey } : {}),
    ...(opts.stripeWebhookSecret ? { stripeWebhookSecret: opts.stripeWebhookSecret } : {}),
    enableAgent: Boolean(opts.enableAgent),
    enableRemoteMcp: Boolean(opts.enableRemoteMcp),
    enableTeams: Boolean(opts.enableTeams),
    capabilities: {
      remake: false,
      interactive: false,
      director3d: false,
      agent: Boolean(opts.enableAgent),
      remoteMcp: Boolean(opts.enableRemoteMcp),
    },
  };
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-p2i',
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
    return { cookie: `opentv_sid=${extractCookies(res.headers.getSetCookie()).get('opentv_sid')}`, ...body.session };
  };

  return { db, config, gateway, ring, s3, signup };
}

test('Migration 006 is idempotent and loadCloudConfig parses stripeWebhookSecret, masterKeyApiKey, and OPENTV_KEY_PROVISIONER', async (t) => {
  const db = await createIsolatedPg(t);
  assert.equal(await assertSchemaCurrent(db.bootstrapPool), '006_phase2_integration_and_phase3_studio.sql');
  const rerun = await migrateDatabase(db.bootstrapPool);
  assert.deepEqual(rerun.applied, []);
  assert.ok(rerun.skipped.includes('006_phase2_integration_and_phase3_studio.sql'));

  const cfg = loadCloudConfig({
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
    OPENTV_KEY_PROVISIONER: 'master',
    OPENTV_MASTER_KEY_API_KEY: 'mk_test_placeholder',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_placeholder',
  });
  assert.equal(cfg.keyProvisioner, 'master');
  assert.equal(cfg.masterKeyApiKey, 'mk_test_placeholder');
  assert.equal(cfg.stripeWebhookSecret, 'whsec_test_placeholder');
});

test('Stripe checkout -> signed webhook -> wallet credit -> idempotent replay + invalid sig 400 + unconfigured 503', async (t) => {
  const webhookSecret = `whsec_${randomBytes(16).toString('hex')}`;
  const { db, config, gateway, ring, signup } = await setupGateway(t, { stripeWebhookSecret: webhookSecret });
  const keys = new PooledSubKeyProvisioner(db.bootstrapPool, ring);
  await keys.importKeys(['sk-pay-111111111111', 'sk-pay-222222222222']);
  for (const code of ['INV-PAY-A', 'INV-PAY-B']) {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
       VALUES ($1, $2, 1000000, 20000000, 1, 0)`,
      [hashInviteCode(code), code],
    );
  }
  const alice = await signup('pay-alice@example.com', 'INV-PAY-A');
  const bob = await signup('pay-bob@example.com', 'INV-PAY-B');

  // Viewer cannot initiate checkout (403)
  await db.bootstrapPool.query(
    `UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2`,
    [bob.workspace.id, bob.user.id],
  );
  const viewerCheckout = await gateway.app.request(`${config.publicOrigin}/api/cloud/billing/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
    body: JSON.stringify({ plan: 'topup_cny_50' }),
  });
  assert.equal(viewerCheckout.status, 403);

  // Alice creates checkout order (server computes amount/credit from plan)
  const checkoutRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/billing/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ plan: 'topup_cny_50' }),
  });
  assert.equal(checkoutRes.status, 201);
  const checkout = await checkoutRes.json() as {
    orderId: string; status: string; currency: string; amountMinor: string; creditMicro: string; checkoutConfigured: boolean;
  };
  assert.equal(checkout.status, 'pending');
  assert.equal(checkout.currency, 'CNY');
  assert.equal(checkout.amountMinor, '5000');
  assert.equal(checkout.creditMicro, '50000000');
  assert.equal(checkout.checkoutConfigured, true);

  // Invalid signature -> 400
  const eventPayload = JSON.stringify({
    id: 'evt_stripe_test_001',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_001',
        currency: 'cny',
        amount_total: 5000,
        payment_status: 'paid',
        metadata: { orderId: checkout.orderId, workspaceId: alice.workspace.id },
      },
    },
  });
  const badSigRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(eventPayload, 'wrong_secret') },
    body: eventPayload,
  });
  assert.equal(badSigRes.status, 400);

  // checkout.session.completed missing payment_status -> ignored (200), order stays pending
  const missingStatusPayload = JSON.stringify({
    id: 'evt_stripe_missing_status',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_missing_status', currency: 'cny', amount_total: 5000, metadata: { orderId: checkout.orderId } } },
  });
  const missingStatusRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(missingStatusPayload, webhookSecret) },
    body: missingStatusPayload,
  });
  assert.equal(missingStatusRes.status, 200);
  assert.equal(((await missingStatusRes.json()) as { ignored?: boolean }).ignored, true);

  // Missing amount_total -> 409 PAYMENT_AMOUNT_MISMATCH
  const missingAmountPayload = JSON.stringify({
    id: 'evt_stripe_missing_amount',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_missing_amount', currency: 'cny', payment_status: 'paid', metadata: { orderId: checkout.orderId } } },
  });
  const missingAmountRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(missingAmountPayload, webhookSecret) },
    body: missingAmountPayload,
  });
  assert.equal(missingAmountRes.status, 409);

  // Missing currency -> 409 PAYMENT_AMOUNT_MISMATCH
  const missingCurrencyPayload = JSON.stringify({
    id: 'evt_stripe_missing_currency',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_missing_currency', amount_total: 5000, payment_status: 'paid', metadata: { orderId: checkout.orderId } } },
  });
  const missingCurrencyRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(missingCurrencyPayload, webhookSecret) },
    body: missingCurrencyPayload,
  });
  assert.equal(missingCurrencyRes.status, 409);

  // Valid signature -> 200 credited atomically (no session cookie!)
  const okRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(eventPayload, webhookSecret) },
    body: eventPayload,
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as { received: boolean; applied: boolean; alreadyCredited: boolean; balanceAfterMicro: string };
  assert.equal(okBody.received, true);
  assert.equal(okBody.applied, true);
  assert.equal(okBody.alreadyCredited, false);
  assert.equal(okBody.balanceAfterMicro, '51000000');

  // Duplicate event delivery -> idempotent 200, zero double credit!
  const dupRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(eventPayload, webhookSecret) },
    body: eventPayload,
  });
  assert.equal(dupRes.status, 200);
  const dupBody = await dupRes.json() as { applied: boolean; alreadyCredited: boolean; balanceAfterMicro: string };
  assert.equal(dupBody.applied, false);
  assert.equal(dupBody.alreadyCredited, true);
  assert.equal(dupBody.balanceAfterMicro, '51000000');

  // GET /api/cloud/wallet reflects bucket, order, tariffs, and exact quota
  const walletRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/wallet`, {
    headers: { Cookie: alice.cookie },
  });
  assert.equal(walletRes.status, 200);
  const wallet = await walletRes.json() as {
    quota: { balanceMicro: string };
    buckets: Array<{ bucketKind: string; balanceMicro: string }>;
    tariffs: Array<{ version: string; modelId: string; platformMarkupBps: number }>;
    recentOrders: Array<{ id: string; status: string }>;
  };
  assert.equal(wallet.quota.balanceMicro, '51000000');
  assert.equal(wallet.buckets.length, 1);
  assert.equal(wallet.buckets[0].bucketKind, 'topup_nonexpiring');
  assert.equal(wallet.buckets[0].balanceMicro, '50000000');
  assert.equal(wallet.recentOrders[0]?.id, checkout.orderId);
  assert.equal(wallet.recentOrders[0]?.status, 'credited');
  assert.ok(Array.isArray(wallet.tariffs) && wallet.tariffs.length > 0);

  // Unconfigured webhook secret -> 503
  const noSecretGw = await setupGateway(t, {});
  const unconf = await noSecretGw.gateway.app.request(`${noSecretGw.config.publicOrigin}/api/cloud/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(unconf.status, 503);
});

test('MasterKeyPoolProvisioner + ensureMasterPoolAnchorRow satisfies charge_operations FK across multiple workspaces with zero maas_sub_keys pool', async (t) => {
  const { db, config, ring } = await setupGateway(t, {
    keyProvisioner: 'master',
    masterKeyApiKey: 'sk-master-test-only',
  });
  const provisioner = new MasterKeyPoolProvisioner({ apiKey: 'sk-master-test-only' });
  const ledger = new QuotaLedger(db.appPool, 'Asia/Shanghai');

  for (const wsId of ['ws_master_a', 'ws_master_b']) {
    const userId = `u_${wsId}`;
    await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'h', $1)`, [userId, `${userId}@example.com`]);
    await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ($1, $1, $1, $2)`, [wsId, userId]);
    await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ($1, 50000000, 0, 50000000)`, [wsId]);

    const cred = await provisioner.getCredential(wsId);
    assert.equal(cred.keyId, MASTER_POOL_KEY_ID);
    const anchorId = await ensureMasterPoolAnchorRow(db.appPool, wsId, ring);
    assert.match(anchorId, /^master_pool:[0-9a-f]{24}$/);
    // Idempotent repeat call returns same anchorId
    assert.equal(await ensureMasterPoolAnchorRow(db.appPool, wsId, ring), anchorId);

    const quote = quoteOperation({ modelId: 'lf/minimax-h3-image-pro', modality: 'image', resolution: '2K', quantity: 1 });
    const resv = await ledger.reserve({
      workspaceId: wsId,
      opId: `op_${wsId}_1`,
      jobId: `job_${wsId}_1`,
      callIdx: 0,
      keyId: anchorId,
      requestDigest: sha256Hex(`digest:${wsId}`),
      upstreamIdempotencyKey: `idem:${wsId}`,
      quote,
      ensureDirectJob: { userId, projectId: 'p1' },
    });
    assert.equal(resv.created, true);
    assert.equal(resv.state, 'reserved');

    // Also verify createAnchoredBillingHook transparently resolves anchor row!
    const hook = createAnchoredBillingHook({
      pool: db.appPool,
      ledger,
      config,
      keyProvisioner: provisioner,
      requireTenant: () => ({ workspaceId: wsId, userId }),
      loadCredential: () => provisioner.getCredential(wsId),
    });
    const hooked = await hook.reserve!({
      opId: `op_${wsId}_hook`,
      providerId: 'aiapbot',
      callIdx: 0,
      modelId: 'lf/minimax-h3-image-pro',
      modality: 'image',
      resolution: '2K',
      quantity: 1,
      requestDigest: sha256Hex(`hook:${wsId}`),
    });
    assert.equal(hooked.created, true);
    assert.equal(hooked.state, 'reserved');
  }

  // Zero pooled/assigned sub-keys should exist; only 2 disabled master anchor rows exist.
  const rows = await db.appPool.query<{ status: string; count: string }>(
    `SELECT status, count(*)::text AS count FROM maas_sub_keys GROUP BY status`,
  );
  assert.deepEqual(rows.rows, [{ status: 'disabled', count: '2' }]);
});

test('Agent sessions, PAT -> /mcp, cross-tenant series-entities CRUD, and Frame.io review links work E2E', async (t) => {
  const { db, config, gateway, ring, s3, signup } = await setupGateway(t, {
    enableAgent: true,
    enableRemoteMcp: true,
  });
  const keys = new PooledSubKeyProvisioner(db.bootstrapPool, ring);
  await keys.importKeys(['sk-stu-111111111111', 'sk-stu-222222222222']);
  for (const code of ['INV-STU-A', 'INV-STU-B']) {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
       VALUES ($1, $2, 50000000, 20000000, 1, 0)`,
      [hashInviteCode(code), code],
    );
  }
  const alice = await signup('stu-alice@example.com', 'INV-STU-A');
  const bob = await signup('stu-bob@example.com', 'INV-STU-B');

  // Create Alice project via real API so filesystem + projects_index match agent runtime
  const createProj = await gateway.app.request(`${config.publicOrigin}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ name: 'Series Ep 1' }),
  });
  assert.equal(createProj.status, 201);
  const projBody = await createProj.json() as { project?: { id: string }; id?: string };
  const projectId = projBody.project?.id ?? projBody.id!;
  assert.ok(projectId);

  // lockNativeAgentOnly blocks non-native agentId with 409, allows opentv-native with 201
  const blockedAgent = await gateway.app.request(`${config.publicOrigin}/api/projects/${projectId}/agent/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ title: 'Blocked External', agentId: 'external-codex' }),
  });
  assert.equal(blockedAgent.status, 409);

  const sessRes = await gateway.app.request(`${config.publicOrigin}/api/projects/${projectId}/agent/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ title: 'Ep1 Director', agentId: 'opentv-native' }),
  });
  assert.equal(sessRes.status, 201);
  const sessData = await sessRes.json() as { session: { id: string; agentId?: string } };
  assert.ok(sessData.session.id);

  // Bob cannot access Alice's agent session (404/403)
  const bobAgent = await gateway.app.request(`${config.publicOrigin}/api/projects/${projectId}/agent/sessions`, {
    headers: { Cookie: bob.cookie },
  });
  assert.ok(bobAgent.status === 403 || bobAgent.status === 404);

  // PAT -> /mcp: 401 without PAT, 200 with PAT, 404 cross-tenant session hijack
  assert.equal((await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).status, 401);
  const alicePat = ((await (await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ label: 'Alice', scopes: ['mcp:read'], expiresInDays: 7 }),
  })).json()) as { pat: { token: string } }).pat;
  const bobPat = ((await (await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
    body: JSON.stringify({ label: 'Bob', scopes: ['mcp:read'], expiresInDays: 7 }),
  })).json()) as { pat: { token: string } }).pat;
  const mcpInit = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alicePat.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'p2i', version: '1' } } }),
  });
  assert.equal(mcpInit.status, 200);
  const sid = mcpInit.headers.get('mcp-session-id')!;
  assert.ok(sid);
  assert.equal((await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobPat.token}`, 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })).status, 404);

  // Series entities CRUD + cross-tenant isolation
  const entCreate = await gateway.app.request(`${config.publicOrigin}/api/cloud/series-entities`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ kind: 'character', name: 'Lin', description: 'Lead detective', voiceId: 'voice_lin_01', promptAnchor: 'trench coat, sharp eyes', referenceAssets: ['refs/lin_front.png'] }),
  });
  assert.equal(entCreate.status, 201);
  const ent = ((await entCreate.json()) as { entity: { id: string; name: string; voiceId: string } }).entity;
  assert.equal(ent.name, 'Lin');

  const bobListEnt = ((await (await gateway.app.request(`${config.publicOrigin}/api/cloud/series-entities`, { headers: { Cookie: bob.cookie } })).json()) as { entities: unknown[] }).entities;
  assert.equal(bobListEnt.length, 0);
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/series-entities/${ent.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
    body: JSON.stringify({ name: 'Hijack' }),
  })).status, 404);

  const entUpd = await gateway.app.request(`${config.publicOrigin}/api/cloud/series-entities/${ent.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ name: 'Lin Chen', voiceId: null }),
  });
  assert.equal(entUpd.status, 200);
  assert.equal(((await entUpd.json()) as { entity: { name: string; voiceId: string | null } }).entity.voiceId, null);

  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/series-entities/${ent.id}`, {
    method: 'DELETE',
    headers: { Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
  })).status, 200);

  // Frame.io Review links: reject traversal, create password-protected link, public GET/comment/approve, revoke -> 404
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/projects/${projectId}/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ title: 'Bad Path', assetRel: '../secret.mp4' }),
  })).status, 400);

  const revCreate = await gateway.app.request(`${config.publicOrigin}/api/cloud/projects/${projectId}/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ title: 'Ep1 Rough Cut', assetRel: 'exports/ep1_cut.mp4', password: 'cut-review-pw', allowDownload: false }),
  });
  assert.equal(revCreate.status, 201);
  const rev = await revCreate.json() as { review: { id: string; hasPassword: boolean }; token: string; shareUrl: string };
  assert.ok(rev.token);
  assert.equal(rev.shareUrl, `/review/${encodeURIComponent(rev.token)}`);
  assert.equal(rev.review.hasPassword, true);

  // Unauthenticated browser navigation to /review/:token serves SPA HTML (200), not /auth/login redirect
  const reviewSpa = await gateway.app.request(`${config.publicOrigin}/review/${rev.token}`);
  assert.equal(reviewSpa.status, 200);
  assert.match(reviewSpa.headers.get('content-type') ?? '', /text\/html/i);

  // Unauthenticated navigation to protected routes and encoded slash paths remain blocked
  const projRedirect = await gateway.app.request(`${config.publicOrigin}/projects/p1`);
  assert.equal(projRedirect.status, 302);
  assert.equal(projRedirect.headers.get('location'), '/auth/login?next=%2Fprojects%2Fp1');

  const encodedReview = await gateway.app.request(`${config.publicOrigin}/review/bad%2ftoken`);
  assert.equal(encodedReview.status, 302);

  // Without password -> 401 REVIEW_PASSWORD_REQUIRED
  const noPw = await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}`);
  assert.equal(noPw.status, 401);
  assert.equal(((await noPw.json()) as { code: string }).code, 'REVIEW_PASSWORD_REQUIRED');

  // Wrong password -> 401
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}`, {
    headers: { 'X-Review-Password': 'wrong' },
  })).status, 401);

  // Seed a live MP4 object in S3 + asset_versions to verify signed Range media proxy
  const mp4Key = `ws/${alice.workspace.id}/p/${projectId}/assets/ep1_cut.mp4`;
  const mp4Bytes = Buffer.from('0123456789ABCDEF');
  await s3.putObjectStream(mp4Key, mp4Bytes, mp4Bytes.length, 'video/mp4');
  await db.appPool.query(
    `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state)
     VALUES ($1, $2, 'exports/ep1_cut.mp4', 'v_rev_1', $3, $4, $5, $6::jsonb, 'live')`,
    [alice.workspace.id, projectId, mp4Key, mp4Bytes.length, sha256Hex(mp4Bytes.toString('utf8')), JSON.stringify({ mimeType: 'video/mp4' })],
  );

  // Right password -> 200 with signed media URL and zero workspace/path/password leak
  const pubGet = await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}`, {
    headers: { 'X-Review-Password': 'cut-review-pw' },
  });
  assert.equal(pubGet.status, 200);
  const pubText = await pubGet.text();
  assert.equal(pubText.includes(alice.workspace.id), false);
  assert.equal(pubText.includes('exports/ep1_cut.mp4'), false);
  assert.equal(pubText.includes('cut-review-pw'), false);
  assert.equal(pubGet.headers.get('cache-control'), 'no-store');
  const pubBody = JSON.parse(pubText) as { videoUrl?: string; review: { videoUrl?: string } };
  assert.ok(pubBody.videoUrl?.startsWith(`/api/cloud/public/reviews/${encodeURIComponent(rev.token)}/media?exp=`));
  assert.equal(pubBody.review.videoUrl, pubBody.videoUrl);

  // Unsigned / tampered /media -> 401; download=1 when allowDownload=false -> 403
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}/media`)).status, 401);
  assert.equal((await gateway.app.request(`${config.publicOrigin}${pubBody.videoUrl!.replace(/sig=[^&]+/, 'sig=0000000000000000000000000000000000000000000')}`)).status, 401);
  assert.equal((await gateway.app.request(`${config.publicOrigin}${pubBody.videoUrl}&download=1`)).status, 403);

  // Signed Range GET -> 206 + nosniff; HEAD -> 200
  const rangeRes = await gateway.app.request(`${config.publicOrigin}${pubBody.videoUrl}`, {
    headers: { Range: 'bytes=0-3' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-3/16');
  assert.equal(rangeRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await rangeRes.text(), '0123');

  const headRes = await gateway.app.request(`${config.publicOrigin}${pubBody.videoUrl}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(headRes.headers.get('content-length'), '16');

  // Timecode comment + status approve
  const cmtRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Review-Password': 'cut-review-pw' },
    body: JSON.stringify({ authorName: 'Producer', timecodeMs: 4250, body: 'Tighten hook cut here' }),
  });
  assert.equal(cmtRes.status, 201);

  const stRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Review-Password': 'cut-review-pw' },
    body: JSON.stringify({ status: 'approved' }),
  });
  assert.equal(stRes.status, 200);
  assert.equal(((await stRes.json()) as { status: string }).status, 'approved');

  // Revoke -> public GET and previously signed media URL immediately return 404
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/projects/${projectId}/reviews/${rev.review.id}`, {
    method: 'DELETE',
    headers: { Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
  })).status, 200);
  assert.equal((await gateway.app.request(`${config.publicOrigin}/api/cloud/public/reviews/${rev.token}`, {
    headers: { 'X-Review-Password': 'cut-review-pw' },
  })).status, 404);
  assert.equal((await gateway.app.request(`${config.publicOrigin}${pubBody.videoUrl}`)).status, 404);
});

test('MasterKey gateway supports invite signup and team creation with zero maas_sub_keys pool rows', async (t) => {
  const { db, config, gateway, signup } = await setupGateway(t, {
    keyProvisioner: 'master',
    masterKeyApiKey: 'sk-master-signup-test',
    enableTeams: true,
  });
  await db.bootstrapPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
     VALUES ($1, 'INV-MST', 50000000, 20000000, 1, 0)`,
    [hashInviteCode('INV-MST')],
  );

  // Zero pooled sub-keys imported, yet invite signup and team creation succeed!
  const owner = await signup('master-owner@example.com', 'INV-MST');
  const teamRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': owner.csrfToken },
    body: JSON.stringify({ name: 'Master Studio Team' }),
  });
  assert.equal(teamRes.status, 201);
  const team = ((await teamRes.json()) as { workspace: { id: string; kind: string } }).workspace;
  assert.equal(team.kind, 'team');

  const keys = await db.appPool.query<{ status: string; workspace_id: string; id: string }>(
    `SELECT status, workspace_id, id FROM maas_sub_keys ORDER BY workspace_id ASC`,
  );
  assert.equal(keys.rows.length, 2);
  for (const row of keys.rows) {
    assert.equal(row.status, 'disabled');
    assert.match(row.id, /^master_pool:[0-9a-f]{24}$/);
  }
  assert.deepEqual(
    keys.rows.map((r) => r.workspace_id).sort(),
    [owner.workspace.id, team.id].sort(),
  );
});
