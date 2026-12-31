import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import type { AssetItem } from '../../shared/types.ts';
import { runAdminCli } from '../admin-cli.ts';
import { hashInviteCode, pruneAuthTables, verifyCloudSessionActive } from '../auth/service.ts';
import type { CloudConfig } from '../config.ts';
import type { PgPool } from '../db.ts';
import { createCloudGateway } from '../entry.ts';
import { createCloudLogger } from '../logger.ts';
import {
  normalizeMetricRoute,
  recordHttpRequest,
  renderCloudMetrics,
  resetCloudMetricsForTest,
  stopEventLoopMonitor,
} from '../metrics.ts';
import {
  createPgTenantSettingsAdapter,
  evaluateCloudRoute,
  isPersonalSettingsPatchOnly,
  isRoleAllowedForRoute,
} from '../route-policy.ts';
import { PgS3AssetStorage, reapAllStaleUploads, reapRetiredS3Objects } from '../storage/asset-storage.ts';
import { S3Client, S3Error } from '../storage/s3-client.ts';
import {
  createProjectHooksCache,
  evictGlobalStaleCache,
  PgWorkspaceRegistry,
} from '../storage/workspace-registry.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

const API = standaloneApiPrefix;

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of setCookieHeaders) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

function makeAssetItem(projectId: string, rel: string, sizeBytes: number): AssetItem {
  return {
    id: `asset_${randomBytes(4).toString('hex')}`,
    projectId,
    projectName: 'P1',
    relativePath: rel,
    url: '',
    kind: 'video',
    category: 'video',
    mimeType: 'video/mp4',
    name: path.basename(rel),
    sizeBytes,
    source: 'uploaded',
    createdAt: new Date().toISOString(),
  };
}

test('Migration 004 creates partial indexes and enforces append-only admin_audit_logs', async (t) => {
  const db = await createIsolatedPg(t);
  const idxRes = await db.appPool.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes
     WHERE schemaname = 'public'
       AND indexname IN ('idx_cloud_jobs_active_status', 'idx_charge_ops_open_state', 'idx_asset_versions_retired_gc')`,
  );
  const names = new Set(idxRes.rows.map((r) => r.indexname));
  assert.deepEqual(
    names,
    new Set(['idx_cloud_jobs_active_status', 'idx_charge_ops_open_state', 'idx_asset_versions_retired_gc']),
  );

  const ins = await db.appPool.query<{ id: string }>(
    `INSERT INTO admin_audit_logs (operator_id, action, target_type, target_id, payload_json, request_id)
     VALUES ('ops-1', 'test.action', 'workspace', 'ws_1', '{"ok":true}'::jsonb, 'req-1')
     RETURNING id::text`,
  );
  const auditId = ins.rows[0]?.id;
  assert.ok(auditId);

  const sel = await db.appPool.query<{ operator_id: string; action: string }>(
    `SELECT operator_id, action FROM admin_audit_logs WHERE id = $1`,
    [auditId],
  );
  assert.equal(sel.rows[0]?.operator_id, 'ops-1');
  assert.equal(sel.rows[0]?.action, 'test.action');

  await assert.rejects(
    () => db.appPool.query(`UPDATE admin_audit_logs SET action = 'tampered' WHERE id = $1`, [auditId]),
    (err: unknown) => (err as { code?: string }).code === '42501',
  );
  await assert.rejects(
    () => db.appPool.query(`DELETE FROM admin_audit_logs WHERE id = $1`, [auditId]),
    (err: unknown) => (err as { code?: string }).code === '42501',
  );
});

test('S3Client supports batch deleteObjects (>1000 keys), retries 5xx, reports partial errors, and enforces timeout', async (t) => {
  const mock = await createMockS3Server(t, 'opentv-batch');
  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-batch',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: mock.endpoint,
    requestTimeoutMs: 2_000,
    maxRetries: 2,
    retryBaseMs: 5,
  });

  // Empty batch is a no-op with zero HTTP requests
  assert.deepEqual(await s3.deleteObjects([]), { deleted: 0, errors: [] });
  assert.equal(mock.requests.length, 0);

  // Batching > 1000 keys splits into 2 POST ?delete requests
  const keys = Array.from({ length: 1005 }, (_, i) => `k/${i}.txt`);
  keys.push('special/a&lt;b>c"d\'e.txt');
  for (const k of keys) mock.objects.set(k, { body: Buffer.from('x'), contentType: 'text/plain', etag: '"e"' });

  mock.setFailNextDeleteObjects(503);
  const res = await s3.deleteObjects(keys);
  assert.equal(res.deleted, 1006);
  assert.equal(res.errors.length, 0);
  assert.equal(mock.objects.size, 0);
  const postDeletes = mock.requests.filter((r) => r.method === 'POST' && r.search.includes('delete'));
  assert.equal(postDeletes.length, 3, 'Expected 1 failed 503 + 1 retry + 1 second batch POST ?delete');

  // Partial errors returned cleanly and cause deletePrefix to throw S3Error(502)
  mock.objects.set('p/ok.txt', { body: Buffer.from('1'), contentType: 'text/plain', etag: '"1"' });
  mock.objects.set('p/fail.txt', { body: Buffer.from('2'), contentType: 'text/plain', etag: '"2"' });
  mock.setFailDeleteKeys(['p/fail.txt']);
  const partial = await s3.deleteObjects(['p/ok.txt', 'p/fail.txt']);
  assert.equal(partial.deleted, 1);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0]?.key, 'p/fail.txt');
  assert.equal(mock.objects.has('p/ok.txt'), false);
  assert.equal(mock.objects.has('p/fail.txt'), true);
  await assert.rejects(() => s3.deletePrefix('p/'), (err: unknown) => err instanceof S3Error && err.status === 502);
  mock.setFailDeleteKeys([]);

  // Malformed XML <Error> blocks missing or blank <Key> map cleanly to 'unknown'.
  const malformedXmlServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(
      '<?xml version="1.0" encoding="UTF-8"?><DeleteResult>'
      + '<Error><Code>InternalError</Code><Message>no key</Message></Error>'
      + '<Error><Key>   </Key><Code>InternalError</Code></Error>'
      + '</DeleteResult>',
    );
  });
  await new Promise<void>((resolve) => malformedXmlServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => malformedXmlServer.close(() => resolve())));
  const malformedPort = (malformedXmlServer.address() as { port: number }).port;
  const malformedClient = new S3Client({
    endpoint: `http://127.0.0.1:${malformedPort}`,
    region: 'cn-hangzhou',
    bucket: 'b',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: `http://127.0.0.1:${malformedPort}`,
    maxRetries: 0,
  });
  const malformedRes = await malformedClient.deleteObjects(['k/1', 'k/2', 'k/3']);
  assert.equal(malformedRes.deleted, 1);
  assert.deepEqual(
    malformedRes.errors.map((e) => e.key),
    ['unknown', 'unknown'],
  );

  // Timeout aborts stalled request quickly
  const slowServer = http.createServer((_req, _res) => {
    // Intentionally stall response
  });
  await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => slowServer.close(() => resolve())));
  const slowPort = (slowServer.address() as { port: number }).port;
  const timeoutClient = new S3Client({
    endpoint: `http://127.0.0.1:${slowPort}`,
    region: 'cn-hangzhou',
    bucket: 'b',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: `http://127.0.0.1:${slowPort}`,
    requestTimeoutMs: 80,
    maxRetries: 0,
  });
  const t0 = Date.now();
  await assert.rejects(() => timeoutClient.deleteObject('slow-key'));
  assert.ok(Date.now() - t0 < 1_000, 'Expected fast timeout abort');
});

test('reapAllStaleUploads, reapRetiredS3Objects, workspace cache unification, evictGlobalStaleCache, and pruneAuthTables work on real PG', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t, 'opentv-reap');
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-p1-reap-'));
  // fail-open: clean temporary test workspace directory.
  t.after(() => rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined));

  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-reap',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    publicOrigin: mock.endpoint,
  });

  await db.appPool.query(
    `INSERT INTO users (id, email, password_hash, display_name)
     VALUES ('u1', 'u1@example.com', 'h', 'U1'), ('u2', 'u2@example.com', 'h', 'U2')`,
  );
  await db.appPool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, storage_limit_bytes)
     VALUES ('ws1', 'ws1', 'W1', 'u1', 50000000)`,
  );
  await db.appPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role)
     VALUES ('ws1', 'u1', 'owner'), ('ws1', 'u2', 'editor')`,
  );
  await db.appPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication)
     VALUES ('p1', 'ws1', 'u1', 'P1', 'ready')`,
  );

  // 1. Stale upload reaper releases reservation and purges succeeded S3 key, keeping failed key 'retired'.
  mock.objects.set('k/stale-ok', { body: Buffer.from('ok'), contentType: 'text/plain', etag: '"1"' });
  mock.objects.set('k/stale-fail', { body: Buffer.from('fail'), contentType: 'text/plain', etag: '"2"' });
  mock.setFailDeleteKeys(['k/stale-fail']);
  await db.appPool.query(
    `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state, updated_at)
     VALUES
       ('ws1', 'p1', 'assets/a.bin', 'v1', 'k/stale-ok', 100, 'h1', '{}'::jsonb, 'staged', now() - interval '2 hours'),
       ('ws1', 'p1', 'assets/b.bin', 'v2', 'k/stale-fail', 200, 'h2', '{}'::jsonb, 'uploaded', now() - interval '2 hours')`,
  );
  await db.appPool.query(`UPDATE workspaces SET storage_reserved_bytes = 300 WHERE id = 'ws1'`);
  const staleRes = await reapAllStaleUploads(db.appPool, s3, { maxAgeSec: 3600 });
  assert.deepEqual(staleRes, { retired: 2, purged: 1, failed: 1 });
  const wsReserved = await db.appPool.query<{ storage_reserved_bytes: string }>(
    `SELECT storage_reserved_bytes::text FROM workspaces WHERE id = 'ws1'`,
  );
  assert.equal(wsReserved.rows[0]?.storage_reserved_bytes, '0');
  const staleStates = await db.appPool.query<{ object_key: string; state: string }>(
    `SELECT object_key, state FROM asset_versions WHERE object_key IN ('k/stale-ok', 'k/stale-fail') ORDER BY object_key`,
  );
  assert.deepEqual(staleStates.rows, [
    { object_key: 'k/stale-fail', state: 'retired' },
    { object_key: 'k/stale-ok', state: 'purged' },
  ]);

  // 2. reapRetiredS3Objects respects retention cutoff and retries failed retired keys.
  mock.setFailDeleteKeys([]);
  await db.appPool.query(
    `UPDATE asset_versions SET updated_at = now() - interval '25 hours' WHERE object_key = 'k/stale-fail'`,
  );
  mock.objects.set('k/ret-fresh', { body: Buffer.from('f'), contentType: 'text/plain', etag: '"3"' });
  await db.appPool.query(
    `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state, updated_at)
     VALUES ('ws1', 'p1', 'assets/c.bin', 'v3', 'k/ret-fresh', 50, 'h3', '{}'::jsonb, 'retired', now() - interval '1 hour')`,
  );
  const retRes = await reapRetiredS3Objects(db.appPool, s3, { retentionSec: 24 * 3600 });
  assert.deepEqual(retRes, { scanned: 1, purged: 1, failed: 0 });
  assert.equal(mock.objects.has('k/stale-fail'), false);
  assert.equal(mock.objects.has('k/ret-fresh'), true);

  // 3. Team cache unification shares assetStorage/pin map across teammates while preserving created_by.
  const registry = new PgWorkspaceRegistry({
    pool: db.appPool,
    baseProjectsRoot: tmpRoot,
    s3,
    redirectReadsEnabled: () => false,
    evictionEnabled: () => true,
  });
  const getCachedHooks = createProjectHooksCache(registry);
  const hooksU1 = getCachedHooks('ws1', 'u1');
  const hooksU2 = getCachedHooks('ws1', 'u2');
  assert.equal(hooksU1.assetStorage, hooksU2.assetStorage);

  await hooksU2.onProjectReserved!('p-by-u2', registry.managedProjectsRoot('ws1'));
  const creator = await db.appPool.query<{ created_by: string }>(
    `SELECT created_by FROM projects_index WHERE project_id = 'p-by-u2'`,
  );
  assert.equal(creator.rows[0]?.created_by, 'u2');

  // Global cache eviction respects teammate's pin on shared PgS3AssetStorage!
  const storageU1 = hooksU1.assetStorage as PgS3AssetStorage;
  const storageU2 = hooksU2.assetStorage as PgS3AssetStorage;
  const bigSize = 2 * 1024 * 1024 + 32;
  const srcBig = path.join(tmpRoot, 'big.mp4');
  await writeFile(srcBig, Buffer.alloc(bigSize, 0x33));
  await storageU1.putAssetFile({
    projectId: 'p1',
    rel: 'assets/videos/shared.mp4',
    sourcePath: srcBig,
    item: makeAssetItem('p1', 'assets/videos/shared.mp4', bigSize),
  });
  const cachedAbs = path.join(registry.managedProjectsRoot('ws1'), 'p1', 'assets/videos/shared.mp4');
  await storageU1.materializeAsset({ projectId: 'p1', rel: 'assets/videos/shared.mp4', destAbsPath: cachedAbs });
  await storageU2.withPinnedAsset('p1', 'assets/videos/shared.mp4', async () => {
    const pinnedEvict = await evictGlobalStaleCache({ baseProjectsRoot: tmpRoot, maxBytes: 0, getCachedHooks });
    assert.equal(pinnedEvict.evicted, 0);
  });
  const unpinnedEvict = await evictGlobalStaleCache({ baseProjectsRoot: tmpRoot, maxBytes: 0, getCachedHooks });
  assert.equal(unpinnedEvict.evicted, 1);
  assert.equal(existsSync(cachedAbs), false);

  // 4. pruneAuthTables + verifyCloudSessionActive
  await db.appPool.query(
    `INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, expires_at)
     VALUES
       ('sid_exp', 'tok_exp', 'u1', 'ws1', 'c1', now() - interval '1 minute'),
       ('sid_ok', 'tok_ok', 'u1', 'ws1', 'c2', now() + interval '1 hour')`,
  );
  await db.appPool.query(
    `INSERT INTO email_verifications (email, purpose, code_sha256, expires_at, created_at)
     VALUES
       ('a@example.com', 'signup', 'c_old', now() - interval '2 hours', now() - interval '3 hours'),
       ('a@example.com', 'signup', 'c_recent', now() - interval '10 minutes', now() - interval '20 minutes')`,
  );
  await db.appPool.query(
    `INSERT INTO auth_login_attempts (email, failures, locked_until, updated_at)
     VALUES
       ('old@example.com', 2, NULL, now() - interval '2 days'),
       ('locked@example.com', 5, now() + interval '10 minutes', now() - interval '2 days'),
       ('recent@example.com', 1, NULL, now() - interval '1 hour')`,
  );
  assert.equal(await verifyCloudSessionActive(db.appPool, 'sid_ok'), true);
  assert.equal(await verifyCloudSessionActive(db.appPool, 'sid_exp'), false);
  const pruned = await pruneAuthTables(db.appPool);
  assert.deepEqual(pruned, { sessionsDeleted: 1, verificationsDeleted: 1, loginAttemptsDeleted: 1 });
});

test('route-policy allows prompt/estimate/sculta/health probes and scopes viewer PATCH /api/settings to UI preferences', async (t) => {
  const off = { remake: false, interactive: false, director3d: false };
  const on = { remake: false, interactive: false, director3d: true };

  assert.deepEqual(evaluateCloudRoute('POST', `${API}/prompt/optimize`, new URLSearchParams(), off), { action: 'allow', handler: 'core' });
  assert.deepEqual(evaluateCloudRoute('POST', `${API}/prompt/translate`, new URLSearchParams(), off), { action: 'allow', handler: 'core' });
  assert.deepEqual(evaluateCloudRoute('POST', `${API}/models/estimate`, new URLSearchParams(), off), { action: 'allow', handler: 'core' });
  assert.equal(evaluateCloudRoute('GET', `${API}/prompt/optimize`, new URLSearchParams(), off).action, 'deny');
  assert.equal(evaluateCloudRoute('POST', `${API}/models`, new URLSearchParams(), off).action, 'deny');

  assert.equal(evaluateCloudRoute('GET', `${API}/3d/sculta/status`, new URLSearchParams(), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/3d/sculta/presets`, new URLSearchParams(), off).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/3d/sculta/status`, new URLSearchParams(), on), { action: 'allow', handler: 'core' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/3d/sculta/presets`, new URLSearchParams(), on), { action: 'allow', handler: 'core' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/health/live`, new URLSearchParams(), off), { action: 'allow', handler: 'health' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/health/ready`, new URLSearchParams(), off), { action: 'allow', handler: 'health' });

  assert.equal(isPersonalSettingsPatchOnly({ theme: 'dark', locale: 'zh-CN' }), true);
  assert.equal(isPersonalSettingsPatchOnly({ theme: 'dark', defaultModels: { video: 'x' } }), false);
  assert.equal(isPersonalSettingsPatchOnly({ defaultAspectRatio: '9:16' }), false);
  assert.equal(isPersonalSettingsPatchOnly({}), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`, { settingsBody: { drawerPinned: true } }), true);
  assert.equal(isRoleAllowedForRoute('viewer', 'PATCH', `${API}/settings`, { settingsBody: { defaultModels: { image: 'x' } } }), false);

  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('uv', 'v@example.com', 'h', 'V')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id, default_models_json) VALUES ('wsv', 'wsv', 'WV', 'uv', '{"defaultModels":{"video":"orig-model"}}'::jsonb)`);
  const viewerAdapter = createPgTenantSettingsAdapter(db.appPool, 'uv', 'wsv', { role: 'viewer' });
  const updated = await viewerAdapter.updateUserSettings({ theme: 'light', canvasMinimapVisible: false });
  assert.equal(updated.theme, 'light');
  assert.equal(updated.defaultModels?.video, 'orig-model');
  await assert.rejects(
    () => viewerAdapter.updateUserSettings({ defaultModels: { video: 'evil' } }),
    (err: unknown) => (err as { code?: string }).code === 'role_forbidden',
  );
});

test('admin-cli executes Phase 1 ops commands with admin_audit_logs receipts', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'ops@example.com', 'h', 'Ops')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id, storage_limit_bytes) VALUES ('ws1', 'ws1', 'W1', 'u1', 1000)`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws1', 'u1', 'owner')`);
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws1', 10000000, 0, 20000000)`);
  await db.appPool.query(`INSERT INTO quota_ledger (workspace_id, entry_type, delta_balance, delta_reserved, balance_after, idempotency_key) VALUES ('ws1', 'GRANT', 10000000, 0, 10000000, 'seed')`);
  await db.appPool.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, publication, storage_bytes) VALUES ('p1', 'ws1', 'u1', 'ready', 0)`);
  await db.appPool.query(`INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, expires_at) VALUES ('s1', 't1', 'u1', 'ws1', 'c1', now() + interval '1 hour')`);

  const k1 = randomBytes(32).toString('base64');
  const k2 = randomBytes(32).toString('base64');
  const envV1 = {
    DATABASE_URL: db.appUrl,
    OPENTV_MASTER_KEY: k1,
    OPENTV_MASTER_KEY_VERSION: '1',
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
    OPENTV_ADMIN_OPERATOR: 'alice-sre',
  };

  // Suspend -> unsuspend
  assert.equal((await runAdminCli(['users', 'suspend', '--email', 'ops@example.com'], envV1)).exitCode, 0);
  assert.equal((await runAdminCli(['users', 'unsuspend', '--email', 'ops@example.com'], envV1)).exitCode, 0);

  // Freeze -> unfreeze -> limits
  await db.appPool.query(`INSERT INTO sessions (id, token_sha256, user_id, active_ws_id, csrf_token, expires_at) VALUES ('s2', 't2', 'u1', 'ws1', 'c2', now() + interval '1 hour')`);
  const freeze = await runAdminCli(['workspaces', 'freeze', '--workspace', 'ws1', '--reason', 'abuse'], envV1);
  assert.equal(freeze.exitCode, 0);
  assert.equal((JSON.parse(freeze.output) as { revokedSessions: number }).revokedSessions, 1);
  assert.equal((await runAdminCli(['workspaces', 'unfreeze', '--workspace', 'ws1'], envV1)).exitCode, 0);
  const limits = await runAdminCli(
    ['workspaces', 'limits', '--workspace', 'ws1', '--max-concurrent', '4', '--max-ffmpeg-slots', '2', '--storage-limit-bytes', '50000', '--daily-cny', '50'],
    envV1,
  );
  assert.equal(limits.exitCode, 0);

  // keys import (v1) -> reencrypt (v2) -> disable
  assert.equal((await runAdminCli(['keys', 'import', '--stdin'], envV1, 'sk-reenc-test-123456\n')).exitCode, 0);
  const keyRow = await db.appPool.query<{ id: string }>(`SELECT id FROM maas_sub_keys LIMIT 1`);
  const keyId = keyRow.rows[0]!.id;
  const envV2 = { ...envV1, OPENTV_MASTER_KEY: k2, OPENTV_MASTER_KEY_VERSION: '2', OPENTV_MASTER_KEYS_LEGACY: `1:${k1}` };
  const reenc = await runAdminCli(['keys', 'reencrypt'], envV2);
  assert.equal(reenc.exitCode, 0);
  assert.equal((JSON.parse(reenc.output) as { reencrypted: number }).reencrypted, 1);
  const keyVer = await db.appPool.query<{ key_version: number }>(`SELECT key_version FROM maas_sub_keys WHERE id = $1`, [keyId]);
  assert.equal(keyVer.rows[0]?.key_version, 2);
  assert.equal((await runAdminCli(['keys', 'disable', '--key-id', keyId, '--reason', 'compromised'], envV2)).exitCode, 0);

  // quotas adjust (positive & negative)
  const adjPos = await runAdminCli(['quotas', 'adjust', '--workspace', 'ws1', '--delta-cny', '2.5', '--op-id', 'a1', '--reason', 'credit'], envV2);
  assert.equal(adjPos.exitCode, 0);
  assert.equal((JSON.parse(adjPos.output) as { balanceAfterMicro: string }).balanceAfterMicro, '12500000');
  const adjNeg = await runAdminCli(['quotas', 'adjust', '--workspace', 'ws1', '--delta-cny', '-1.5', '--op-id', 'a2', '--reason', 'clawback'], envV2);
  assert.equal(adjNeg.exitCode, 0);
  assert.equal((JSON.parse(adjNeg.output) as { balanceAfterMicro: string }).balanceAfterMicro, '11000000');

  // storage audit passes clean, fails on drift
  assert.equal((await runAdminCli(['storage', 'audit'], envV2)).exitCode, 0);
  await db.appPool.query(`UPDATE projects_index SET storage_bytes = 999 WHERE project_id = 'p1'`);
  const badAudit = await runAdminCli(['storage', 'audit', '--workspace', 'ws1'], envV2);
  assert.equal(badAudit.exitCode, 1);
  assert.equal((JSON.parse(badAudit.output) as { ok: boolean }).ok, false);

  // Audit logs recorded with operator_id='alice-sre'
  const logs = await db.appPool.query<{ action: string; operator_id: string }>(
    `SELECT action, operator_id FROM admin_audit_logs ORDER BY id ASC`,
  );
  const actions = new Set(logs.rows.map((r) => r.action));
  for (const expected of [
    'users.suspend', 'users.unsuspend', 'workspaces.freeze', 'workspaces.unfreeze',
    'workspaces.limits', 'keys.import', 'keys.reencrypt', 'keys.disable', 'quotas.adjust',
  ]) {
    assert.ok(actions.has(expected), `Missing audit log action: ${expected}`);
  }
  assert.ok(logs.rows.every((r) => r.operator_id === 'alice-sre'));
});

test('metrics RED counters + 30s summary cache, /health/live + /health/ready, X-Request-Id ALS, and HTML 429 RATE_LIMITED', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t, 'opentv-ops');
  const workDir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-ops-'));
  const webDistDir = path.join(workDir, 'web-dist');
  const configPath = path.join(workDir, 'empty.json');
  await mkdir(webDistDir, { recursive: true });
  await writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
  await writeFile(configPath, '{}');
  // fail-open: clean temporary test directory.
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => undefined));
  t.after(() => stopEventLoopMonitor());

  resetCloudMetricsForTest(db.appPool);
  assert.equal(normalizeMetricRoute(`${API}/projects/abc-123/canvases/c-456`), `${API}/projects/:id/canvases/:canvasId`);
  recordHttpRequest(`${API}/health/live`, 'GET', 200, 3);

  let dbQueryCalls = 0;
  let pgHealthy = true;
  const realQuery = db.appPool.query.bind(db.appPool);
  const proxyPool = new Proxy(db.appPool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : '';
          if (text.trim() === 'SELECT 1' && !pgHealthy) {
            return Promise.reject(new Error('pg-down'));
          }
          if (text.includes('FROM cloud_jobs') || text.includes('FROM maas_sub_keys')) dbQueryCalls += 1;
          return (realQuery as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PgPool;

  const m1 = await renderCloudMetrics(proxyPool, { draining: false, activeSseConnections: 2 }, { cacheTtlMs: 30_000 });
  const callsAfterFirst = dbQueryCalls;
  assert.ok(callsAfterFirst > 0);
  const m2 = await renderCloudMetrics(proxyPool, { draining: false, activeSseConnections: 2 }, { cacheTtlMs: 30_000 });
  assert.equal(dbQueryCalls, callsAfterFirst, 'Second scrape within 30s must hit cache');
  assert.match(m1, /opentv_cloud_http_requests_total\{method="GET",route="\/api\/health\/live",status="2xx"\} 1/);
  assert.match(m2, /opentv_cloud_pg_pool_connections\{state="total"\}/);
  assert.match(m2, /opentv_cloud_process_rss_bytes /);
  assert.match(m2, /opentv_cloud_event_loop_lag_ms\{stat="p99"\}/);

  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41761',
    trustedOrigins: ['http://127.0.0.1:41761'],
    databaseUrl: db.appUrl,
    masterKeys: { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) },
    otpPepper: 'ops-pepper',
    adminToken: 'ops-admin-token',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir: workDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: { endpoint: mock.endpoint, region: 'us-east-1', bucket: 'opentv-ops', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: mock.endpoint, redirectReads: '0' },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    capabilities: { remake: false, interactive: false, director3d: false },
  };
  await db.bootstrapPool.query(
    `INSERT INTO invite_codes (code_sha256, code_hint, max_uses, grant_micro, daily_limit_micro)
     VALUES ($1, 'INV-OPS1', 1, 50000000, 20000000)`,
    [hashInviteCode('INV-OPS1')],
  );
  const gateway = await createCloudGateway(config, {
    pool: proxyPool,
    s3: new S3Client({ endpoint: mock.endpoint, region: 'us-east-1', bucket: 'opentv-ops', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: mock.endpoint }),
    webDistDir,
    enableListener: false,
    logger: createCloudLogger(() => undefined),
    sendEmail: async () => undefined,
  });
  // fail-open: close gateway on teardown.
  t.after(() => gateway.close().catch(() => undefined));

  // /health/live stays 200 even when PG is down; /health/ready flips to 503.
  const liveOk = await gateway.app.request(`${config.publicOrigin}${API}/health/live`, {
    headers: { 'X-Request-Id': 'trace-abc-123' },
  });
  assert.equal(liveOk.status, 200);
  assert.equal(liveOk.headers.get('x-request-id'), 'trace-abc-123');

  const readyOk = await gateway.app.request(`${config.publicOrigin}${API}/health/ready`, {
    headers: { 'X-Request-Id': 'bad id with spaces;../../' },
  });
  assert.equal(readyOk.status, 200);
  assert.notEqual(readyOk.headers.get('x-request-id'), 'bad id with spaces;../../');
  assert.ok(readyOk.headers.get('x-request-id'));

  pgHealthy = false;
  assert.equal((await gateway.app.request(`${config.publicOrigin}${API}/health/live`)).status, 200);
  assert.equal((await gateway.app.request(`${config.publicOrigin}${API}/health/ready`)).status, 503);
  pgHealthy = true;

  // HTML 429 on /auth/signup and /auth/login renders RATE_LIMITED copy (NOT OTP_RATE_LIMIT).
  const loginGet = await gateway.app.request(`${config.publicOrigin}/auth/login?lang=en`);
  const csrf = extractCookies(loginGet.headers.getSetCookie()).get('opentv_csrf')!;
  const postForm = (pathname: string, body: Record<string, string>) =>
    gateway.app.request(`${config.publicOrigin}${pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        Cookie: `opentv_csrf=${csrf}`,
        Origin: config.publicOrigin,
      },
      body: new URLSearchParams({ csrf, lang: 'en', ...body }).toString(),
    });

  let signup429Html = '';
  for (let i = 0; i < 12; i += 1) {
    const r = await postForm('/auth/signup', { email: 'x@example.com', password: 'short', displayName: 'X', inviteCode: 'INV', otpCode: '000000' });
    if (r.status === 429) {
      signup429Html = await r.text();
      break;
    }
  }
  assert.match(signup429Html, /Too many attempts/i);
  assert.doesNotMatch(signup429Html, /Too many code requests/i);

  let login429Html = '';
  for (let i = 0; i < 17; i += 1) {
    const r = await postForm('/auth/login', { email: 'nobody@example.com', password: 'wrong' });
    if (r.status === 429) {
      login429Html = await r.text();
      break;
    }
  }
  assert.match(login429Html, /Too many attempts/i);
  assert.doesNotMatch(login429Html, /Too many code requests/i);

  let reset429Html = '';
  for (let i = 0; i < 12; i += 1) {
    const r = await postForm('/auth/reset', { email: 'nobody@example.com', otpCode: '000000', password: 'Password123!' });
    if (r.status === 429) {
      reset429Html = await r.text();
      break;
    }
  }
  assert.match(reset429Html, /Too many attempts/i);
  assert.doesNotMatch(reset429Html, /Too many code requests/i);
});
