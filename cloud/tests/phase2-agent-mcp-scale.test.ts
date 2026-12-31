import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { request as undiciRequest } from 'undici';
import {
  createWorkspacePat,
  generatePatToken,
  listWorkspacePats,
  revokeWorkspacePat,
  verifyWorkspacePat,
} from '../auth/pat.ts';
import { hashInviteCode } from '../auth/service.ts';
import { CloudConfigError, loadCloudConfig, type CloudConfig } from '../config.ts';
import { createCloudGateway } from '../entry.ts';
import { PooledSubKeyProvisioner } from '../keys/pool.ts';
import {
  claimNextQueuedJob,
  createInMemoryEventBridge,
  resourceClassesForRuntimeMode,
} from '../queue/worker-pool.ts';
import { evaluateCloudRoute, isRoleAllowedForRoute } from '../route-policy.ts';
import { CLOUD_ALLOWED_NATIVE_TOOLS } from '../routes/phase2-endpoints.ts';
import {
  commitDirectAssetUpload,
  DirectUploadError,
  MAX_NON_VIDEO_DIRECT_UPLOAD_BYTES,
  MAX_VIDEO_DIRECT_UPLOAD_BYTES,
  presignDirectAssetUpload,
} from '../storage/direct-upload.ts';
import { persistExportArchiveToS3, presignExportDownloadUrl } from '../storage/export-archive.ts';
import { S3Client } from '../storage/s3-client.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

function extractCookies(setCookieHeaders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of setCookieHeaders) {
    const first = h.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) out.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return out;
}

async function seedTenant(
  pool: Parameters<typeof listWorkspacePats>[0],
  ids: { userId: string; email: string; wsId: string; role?: string; projectId?: string; storageLimit?: number },
): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'h', $1)`,
    [ids.userId, ids.email],
  );
  await pool.query(
    `INSERT INTO workspaces (id, slug, name, owner_user_id, storage_limit_bytes) VALUES ($1, $1, $1, $2, $3)`,
    [ids.wsId, ids.userId, String(ids.storageLimit ?? 10 * 1024 * 1024)],
  );
  await pool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
    [ids.wsId, ids.userId, ids.role ?? 'owner'],
  );
  if (ids.projectId) {
    await pool.query(
      `INSERT INTO projects_index (project_id, workspace_id, created_by, publication) VALUES ($1, $2, $3, 'ready')`,
      [ids.projectId, ids.wsId, ids.userId],
    );
  }
}

test('Phase 2 config flags default to Phase 1 compat and route policy gates agent/remoteMcp/phase2 routes', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
  };
  const dflt = loadCloudConfig(baseEnv);
  assert.equal(dflt.enableAgent, false);
  assert.equal(dflt.enableRemoteMcp, false);
  assert.equal(dflt.keyProvisioner, 'pooled');
  assert.equal(dflt.runtimeMode, 'all');
  assert.equal(dflt.capabilities.agent, false);
  assert.equal(dflt.capabilities.remoteMcp, false);

  const enabled = loadCloudConfig({
    ...baseEnv,
    OPENTV_CLOUD_ENABLE_AGENT: '1',
    OPENTV_CLOUD_ENABLE_REMOTE_MCP: '1',
    OPENTV_CLOUD_KEY_PROVISIONER: 'master',
    OPENTV_CLOUD_RUNTIME_MODE: 'worker-ai',
  });
  assert.equal(enabled.enableAgent, true);
  assert.equal(enabled.enableRemoteMcp, true);
  assert.equal(enabled.keyProvisioner, 'master');
  assert.equal(enabled.runtimeMode, 'worker-ai');
  assert.equal(enabled.capabilities.agent, true);
  assert.equal(enabled.capabilities.remoteMcp, true);

  assert.throws(() => loadCloudConfig({ ...baseEnv, OPENTV_CLOUD_KEY_PROVISIONER: 'bad' }), CloudConfigError);
  assert.throws(() => loadCloudConfig({ ...baseEnv, OPENTV_CLOUD_RUNTIME_MODE: 'gpu' }), CloudConfigError);

  const sp = new URLSearchParams();
  const off = { remake: false, interactive: false, director3d: false };
  const on = { remake: false, interactive: false, director3d: false, agent: true, remoteMcp: true };
  assert.equal(evaluateCloudRoute('GET', '/mcp', sp, off).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('POST', '/mcp', sp, on), { action: 'allow', handler: 'mcp' });
  assert.equal(evaluateCloudRoute('POST', '/api/projects/p1/agent/sessions', sp, off).action, 'deny');
  assert.deepEqual(evaluateCloudRoute('POST', '/api/projects/p1/agent/sessions', sp, on), { action: 'allow', handler: 'core' });
  assert.equal(isRoleAllowedForRoute('viewer', 'POST', '/api/projects/p1/agent/sessions'), false);
  assert.equal(isRoleAllowedForRoute('viewer', 'GET', '/api/projects/p1/agent/sessions'), true);
  assert.deepEqual(evaluateCloudRoute('GET', '/api/cloud/pats', sp, off), { action: 'allow', handler: 'cloud-phase2' });
  assert.deepEqual(evaluateCloudRoute('POST', '/api/cloud/pats', sp, off), { action: 'allow', handler: 'cloud-phase2' });
  assert.deepEqual(evaluateCloudRoute('DELETE', '/api/cloud/pats/pat_1', sp, off), { action: 'allow', handler: 'cloud-phase2' });
  assert.deepEqual(evaluateCloudRoute('POST', '/api/cloud/projects/p1/assets/presign', sp, off), { action: 'allow', handler: 'cloud-phase2' });
  assert.deepEqual(evaluateCloudRoute('POST', '/api/cloud/projects/p1/assets/commit', sp, off), { action: 'allow', handler: 'cloud-phase2' });

  for (const forbidden of [
    'opentv_import_asset',
    'opentv_export_project',
    'opentv_local_h3_status',
    'opentv_account_login',
    'opentv_account_status',
    'opentv_doctor',
    'opentv_open_preview',
    'bash',
    'read',
    'write',
  ]) {
    assert.equal(CLOUD_ALLOWED_NATIVE_TOOLS.has(forbidden), false, `Forbidden native tool in cloud allowlist: ${forbidden}`);
  }
  assert.equal(CLOUD_ALLOWED_NATIVE_TOOLS.has('opentv_get_canvas'), true);
  assert.equal(CLOUD_ALLOWED_NATIVE_TOOLS.has('opentv_inspect_media'), true);
});

test('PAT lifecycle covers generation, one-time token return, no-hash-leak, verification, revocation, expiry, and tenant isolation', async (t) => {
  const db = await createIsolatedPg(t);
  await seedTenant(db.appPool, { userId: 'u_pat_a', email: 'pata@example.com', wsId: 'ws_pat_a' });
  await seedTenant(db.appPool, { userId: 'u_pat_b', email: 'patb@example.com', wsId: 'ws_pat_b' });

  const gen = generatePatToken();
  assert.match(gen.rawToken, /^otv_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal(gen.tokenPrefix, gen.rawToken.slice(0, 14));
  assert.match(gen.tokenSha256, /^[0-9a-f]{64}$/);

  const created = await createWorkspacePat(db.appPool, {
    workspaceId: 'ws_pat_a',
    createdBy: 'u_pat_a',
    label: 'CI Runner',
    scopes: ['mcp:read', 'mcp:write'],
    expiresInDays: 30,
  });
  assert.match(created.token, /^otv_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal('token_sha256' in created, false);

  const list = await listWorkspacePats(db.appPool, 'ws_pat_a');
  assert.equal(list.length, 1);
  assert.equal('token' in list[0], false);
  assert.equal('token_sha256' in list[0], false);
  assert.equal('tokenSha256' in list[0], false);
  assert.equal(list[0].tokenPrefix, created.token.slice(0, 14));
  assert.equal(list[0].lastUsedAt, null);

  assert.equal(await verifyWorkspacePat(db.appPool, 'bad-format'), undefined);
  assert.equal(await verifyWorkspacePat(db.appPool, generatePatToken().rawToken), undefined);
  const verified = await verifyWorkspacePat(db.appPool, created.token);
  assert.deepEqual(verified, {
    patId: created.id,
    workspaceId: 'ws_pat_a',
    userId: 'u_pat_a',
    role: 'owner',
    scopes: ['mcp:read', 'mcp:write'],
  });
  const afterUse = await listWorkspacePats(db.appPool, 'ws_pat_a');
  assert.ok(afterUse[0].lastUsedAt !== null);

  // Cross-workspace revoke must fail cleanly
  const crossRevoke = await revokeWorkspacePat(db.appPool, 'ws_pat_b', created.id);
  assert.equal(crossRevoke.ok, false);

  // Expiry check
  const expiring = await createWorkspacePat(db.appPool, {
    workspaceId: 'ws_pat_a',
    createdBy: 'u_pat_a',
    label: 'Short',
    expiresInDays: 1,
  });
  await db.appPool.query(
    `UPDATE workspace_pat_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1`,
    [expiring.id],
  );
  assert.equal(await verifyWorkspacePat(db.appPool, expiring.token), undefined);

  // Revocation check
  const revoked = await revokeWorkspacePat(db.appPool, 'ws_pat_a', created.id);
  assert.equal(revoked.ok, true);
  assert.equal(await verifyWorkspacePat(db.appPool, created.token), undefined);

  // Suspended user invalidates active PAT
  const activeForSuspend = await createWorkspacePat(db.appPool, {
    workspaceId: 'ws_pat_b',
    createdBy: 'u_pat_b',
    label: 'Bob Token',
  });
  await db.appPool.query(`UPDATE users SET status = 'suspended' WHERE id = 'u_pat_b'`);
  assert.equal(await verifyWorkspacePat(db.appPool, activeForSuspend.token), undefined);
});

test('Direct S3 upload enforces MIME/path/size/role checks, commits valid PNG, and retires+releases quota on SVG/HTML masquerade or mismatch', async (t) => {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-direct');
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-direct',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    publicOrigin: s3Mock.endpoint,
    forcePathStyle: true,
  });
  await seedTenant(db.appPool, { userId: 'u_up_owner', email: 'up@example.com', wsId: 'ws_up', projectId: 'p_up', storageLimit: 1024 * 1024 });
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_up_viewer', 'v@example.com', 'h', 'V')`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_up', 'u_up_viewer', 'viewer')`);

  const readQuota = async () => {
    const ws = await db.appPool.query<{ storage_reserved_bytes: string }>(`SELECT storage_reserved_bytes::text FROM workspaces WHERE id = 'ws_up'`);
    const proj = await db.appPool.query<{ storage_bytes: string }>(`SELECT storage_bytes::text FROM projects_index WHERE project_id = 'p_up'`);
    return { reserved: Number(ws.rows[0].storage_reserved_bytes), used: Number(proj.rows[0].storage_bytes) };
  };

  // Viewer, traversal, active MIME/extension, and size limits rejected
  await assert.rejects(
    () => presignDirectAssetUpload(db.appPool, s3, { workspaceId: 'ws_up', projectId: 'p_up', actorUserId: 'u_up_viewer', rel: 'assets/a.png', mimeType: 'image/png', sizeBytes: VALID_PNG.length }),
    (err: unknown) => err instanceof DirectUploadError && err.status === 403,
  );
  for (const bad of [
    { rel: '../escape.png', mimeType: 'image/png', sizeBytes: 100 },
    { rel: 'assets/evil.svg', mimeType: 'image/svg+xml', sizeBytes: 100 },
    { rel: 'assets/evil.html', mimeType: 'text/html', sizeBytes: 100 },
    { rel: 'assets/x.png', mimeType: 'image/svg+xml', sizeBytes: 100 },
    { rel: 'assets/x.png', mimeType: 'application/javascript', sizeBytes: 100 },
    { rel: 'assets/big.png', mimeType: 'image/png', sizeBytes: MAX_NON_VIDEO_DIRECT_UPLOAD_BYTES + 1 },
    { rel: 'assets/big.mp4', mimeType: 'video/mp4', sizeBytes: MAX_VIDEO_DIRECT_UPLOAD_BYTES + 1 },
  ]) {
    await assert.rejects(
      () => presignDirectAssetUpload(db.appPool, s3, { workspaceId: 'ws_up', projectId: 'p_up', actorUserId: 'u_up_owner', ...bad }),
      (err: unknown) => err instanceof DirectUploadError && err.status === 400,
    );
  }
  await assert.rejects(
    () => presignDirectAssetUpload(db.appPool, s3, { workspaceId: 'ws_up', projectId: 'p_up', actorUserId: 'u_up_owner', rel: 'assets/over.png', mimeType: 'image/png', sizeBytes: 2 * 1024 * 1024 }),
    (err: unknown) => err instanceof DirectUploadError && err.status === 413,
  );
  assert.deepEqual(await readQuota(), { reserved: 0, used: 0 });

  // Happy path: presign -> PUT -> commit
  const pre = await presignDirectAssetUpload(db.appPool, s3, {
    workspaceId: 'ws_up',
    projectId: 'p_up',
    actorUserId: 'u_up_owner',
    rel: 'assets/hero.png',
    mimeType: 'image/png',
    sizeBytes: VALID_PNG.length,
  });
  assert.deepEqual(await readQuota(), { reserved: VALID_PNG.length, used: 0 });
  const putRes = await undiciRequest(pre.putUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'content-length': String(VALID_PNG.length) },
    body: VALID_PNG,
  });
  await putRes.body.dump();
  assert.equal(putRes.statusCode, 200);
  const etag = typeof putRes.headers.etag === 'string' ? putRes.headers.etag : undefined;
  const committed = await commitDirectAssetUpload(db.appPool, s3, {
    workspaceId: 'ws_up',
    projectId: 'p_up',
    actorUserId: 'u_up_owner',
    uploadId: pre.uploadId,
    etag,
  });
  assert.equal(committed.state, 'live');
  assert.deepEqual(await readQuota(), { reserved: 0, used: VALID_PNG.length });

  // Masqueraded SVG/HTML/script uploaded with image/png MIME MUST retire and release reserved quota!
  const evilPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const evilPre = await presignDirectAssetUpload(db.appPool, s3, {
    workspaceId: 'ws_up',
    projectId: 'p_up',
    actorUserId: 'u_up_owner',
    rel: 'assets/fake.png',
    mimeType: 'image/png',
    sizeBytes: evilPayload.length,
  });
  const evilPut = await undiciRequest(evilPre.putUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'content-length': String(evilPayload.length) },
    body: evilPayload,
  });
  await evilPut.body.dump();
  assert.equal(evilPut.statusCode, 200);
  await assert.rejects(
    () => commitDirectAssetUpload(db.appPool, s3, { workspaceId: 'ws_up', projectId: 'p_up', actorUserId: 'u_up_owner', uploadId: evilPre.uploadId }),
    (err: unknown) => err instanceof DirectUploadError && err.code === 'ACTIVE_CONTENT_REJECTED',
  );
  const evilRow = await db.appPool.query<{ state: string }>(`SELECT state FROM asset_versions WHERE version_id = $1`, [evilPre.uploadId]);
  assert.equal(evilRow.rows[0]?.state, 'retired');
  assert.deepEqual(await readQuota(), { reserved: 0, used: VALID_PNG.length });

  // Missing object on commit also retires and releases quota
  const missPre = await presignDirectAssetUpload(db.appPool, s3, {
    workspaceId: 'ws_up',
    projectId: 'p_up',
    actorUserId: 'u_up_owner',
    rel: 'assets/missing.png',
    mimeType: 'image/png',
    sizeBytes: 32,
  });
  await assert.rejects(
    () => commitDirectAssetUpload(db.appPool, s3, { workspaceId: 'ws_up', projectId: 'p_up', actorUserId: 'u_up_owner', uploadId: missPre.uploadId }),
    (err: unknown) => err instanceof DirectUploadError && err.code === 'UPLOAD_OBJECT_MISSING',
  );
  const missRow = await db.appPool.query<{ state: string }>(`SELECT state FROM asset_versions WHERE version_id = $1`, [missPre.uploadId]);
  assert.equal(missRow.rows[0]?.state, 'retired');
  assert.deepEqual(await readQuota(), { reserved: 0, used: VALID_PNG.length });
});

test('Export archives persist to S3 with archive_meta_json and worker-pool claims unpinned jobs via SKIP LOCKED', async (t) => {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-exports');
  const s3 = new S3Client({
    endpoint: s3Mock.endpoint,
    region: 'us-east-1',
    bucket: 'opentv-exports',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    publicOrigin: s3Mock.endpoint,
    forcePathStyle: true,
  });
  await seedTenant(db.appPool, { userId: 'u_exp', email: 'exp@example.com', wsId: 'ws_exp', projectId: 'p_exp' });
  await seedTenant(db.appPool, { userId: 'u_exp2', email: 'exp2@example.com', wsId: 'ws_exp2', projectId: 'p_exp2' });
  await db.appPool.query(
    `INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, resource_class, status, priority, submission_key, request_digest, job_json, worker_id)
     VALUES
       ('j_exp', 'ws_exp', 'u_exp', 'p_exp', 'export', 'ffmpeg', 'completed', 10, 'sk_exp', 'dg_exp', '{"id":"j_exp","status":"completed"}'::jsonb, NULL),
       ('j_r1',  'ws_exp', 'u_exp', 'p_exp', 'node',   'remote', 'queued',    50, 'sk_r1',  'dg_r1',  '{"id":"j_r1","status":"queued"}'::jsonb, NULL),
       ('j_r2',  'ws_exp', 'u_exp', 'p_exp', 'node',   'remote', 'queued',    10, 'sk_r2',  'dg_r2',  '{"id":"j_r2","status":"queued"}'::jsonb, NULL),
       ('j_f1',  'ws_exp', 'u_exp', 'p_exp', 'stitch', 'ffmpeg', 'queued',    20, 'sk_f1',  'dg_f1',  '{"id":"j_f1","status":"queued"}'::jsonb, NULL),
       ('j_pin', 'ws_exp', 'u_exp', 'p_exp', 'node',   'remote', 'queued',     1, 'sk_pin', 'dg_pin', '{"id":"j_pin","status":"queued"}'::jsonb, 'pinned-worker')`,
  );

  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-export-test-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const zipPath = path.join(dir, 'bundle.zip');
  const zipBytes = Buffer.from('PK\x03\x04fake-archive-bytes');
  await writeFile(zipPath, zipBytes);

  const meta = await persistExportArchiveToS3(db.appPool, s3, {
    workspaceId: 'ws_exp',
    jobId: 'j_exp',
    projectId: 'p_exp',
    filePath: zipPath,
    filename: '../weird/name.zip',
    sizeBytes: zipBytes.length,
  });
  assert.equal(meta.key, 'workspaces/ws_exp/exports/j_exp.zip');
  assert.equal(meta.filename, 'name.zip');
  assert.equal(meta.sizeBytes, zipBytes.length);

  const jobRow = await db.appPool.query<{ resolved_project_id: string; archive_meta_json: { key: string; filename: string } }>(
    `SELECT resolved_project_id, archive_meta_json FROM cloud_jobs WHERE id = 'j_exp'`,
  );
  assert.equal(jobRow.rows[0]?.resolved_project_id, 'p_exp');
  assert.equal(jobRow.rows[0]?.archive_meta_json.key, meta.key);

  assert.equal(await presignExportDownloadUrl(db.appPool, s3, { workspaceId: 'ws_exp2', jobId: 'j_exp' }), undefined);
  const dl = await presignExportDownloadUrl(db.appPool, s3, { workspaceId: 'ws_exp', jobId: 'j_exp' });
  assert.ok(dl);
  assert.match(dl.url, /response-content-disposition=/);
  const dlRes = await undiciRequest(dl.url, { method: 'GET' });
  const dlBuf = Buffer.from(await dlRes.body.arrayBuffer());
  assert.equal(dlRes.statusCode, 200);
  assert.deepEqual(dlBuf, zipBytes);

  // Runtime mode classes & in-memory EventBridge
  assert.deepEqual(resourceClassesForRuntimeMode('all'), ['remote', 'ffmpeg']);
  assert.deepEqual(resourceClassesForRuntimeMode('api'), []);
  assert.deepEqual(resourceClassesForRuntimeMode('worker-ai'), ['remote']);
  assert.deepEqual(resourceClassesForRuntimeMode('worker-ffmpeg'), ['ffmpeg']);
  const bridge = createInMemoryEventBridge();
  const seen: string[] = [];
  await bridge.subscribe('jobs', () => { throw new Error('boom'); });
  const unsub = await bridge.subscribe('jobs', (p) => seen.push(p));
  await bridge.publish('jobs', 'one');
  await unsub();
  await bridge.publish('jobs', 'two');
  await bridge.close();
  assert.deepEqual(seen, ['one']);

  // Concurrent SKIP LOCKED claims never double-claim, skip pinned jobs, and respect resource class + priority
  const remoteClaims = await Promise.all([
    claimNextQueuedJob(db.appPool, { workerId: 'w-ai-1', resourceClasses: ['remote'], leaseDurationSec: 30 }),
    claimNextQueuedJob(db.appPool, { workerId: 'w-ai-2', resourceClasses: ['remote'], leaseDurationSec: 30 }),
    claimNextQueuedJob(db.appPool, { workerId: 'w-ai-3', resourceClasses: ['remote'], leaseDurationSec: 30 }),
  ]);
  const claimedIds = remoteClaims.filter((c) => c !== undefined).map((c) => c.id).sort();
  assert.deepEqual(claimedIds, ['j_r1', 'j_r2']);
  assert.equal(remoteClaims.filter((c) => c === undefined).length, 1);

  const ffmpegClaim = await claimNextQueuedJob(db.appPool, { workerId: 'w-ff-1', resourceClasses: ['ffmpeg'], leaseDurationSec: 30 });
  assert.equal(ffmpegClaim?.id, 'j_f1');
  assert.equal(ffmpegClaim?.workerId, 'w-ff-1');
  assert.equal(ffmpegClaim?.runEpoch, '1');
});

test('Gateway enforces CSRF/RBAC on /api/cloud/pats & direct upload and strictly guards /mcp with Bearer PAT + tenant isolation', async (t) => {
  const db = await createIsolatedPg(t);
  const s3Mock = await createMockS3Server(t, 'opentv-gw-p2');
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-gw-p2-'));
  const webDist = path.join(dir, 'web-dist');
  const projectsDir = path.join(dir, 'projects');
  const configPath = path.join(dir, 'empty.json');
  await mkdir(webDist, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(webDist, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
  await writeFile(configPath, '{}');

  const otps = new Map<string, string>();
  const ring = { currentVersion: 1, keys: new Map([[1, randomBytes(32)]]) };
  const keys = new PooledSubKeyProvisioner(db.bootstrapPool, ring);
  await keys.importKeys(['sk-gw-p2-111111', 'sk-gw-p2-222222']);
  for (const code of ['INV-MCP-A', 'INV-MCP-B']) {
    await db.bootstrapPool.query(
      `INSERT INTO invite_codes (code_sha256, code_hint, grant_micro, daily_limit_micro, max_uses, used_count)
       VALUES ($1, $2, 50000000, 20000000, 1, 0)`,
      [hashInviteCode(code), code],
    );
  }
  const config: CloudConfig = {
    publicOrigin: 'http://127.0.0.1:41751',
    trustedOrigins: ['http://127.0.0.1:41751'],
    databaseUrl: db.appUrl,
    masterKeys: ring,
    otpPepper: 'gw-p2-pep',
    adminToken: 'gw-p2-admin',
    billingTimeZone: 'Asia/Shanghai',
    projectsDir,
    configPath,
    maxFfmpeg: 2,
    maxRemote: 20,
    localCacheMaxGb: 5,
    s3: { endpoint: s3Mock.endpoint, region: 'us-east-1', bucket: 'opentv-gw-p2', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: s3Mock.endpoint, redirectReads: '0' },
    cloudEvict: false,
    listenHost: '127.0.0.1',
    listenPort: 0,
    enableAgent: true,
    enableRemoteMcp: true,
    capabilities: { remake: false, interactive: false, director3d: false, agent: true, remoteMcp: true },
  };
  const gateway = await createCloudGateway(config, {
    pool: db.appPool,
    s3: new S3Client({ endpoint: s3Mock.endpoint, region: 'us-east-1', bucket: 'opentv-gw-p2', accessKeyId: 'AK', secretAccessKey: 'SK', publicOrigin: s3Mock.endpoint }),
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

  const alice = await signup('alice-mcp@example.com', 'INV-MCP-A');
  const bob = await signup('bob-mcp@example.com', 'INV-MCP-B');

  // /mcp MUST return 401 without valid PAT even if browser session cookie is attached!
  const noPatCookieOnly = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(noPatCookieOnly.status, 401);
  assert.match(noPatCookieOnly.headers.get('www-authenticate') ?? '', /^Bearer /);

  const badPat = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${generatePatToken().rawToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(badPat.status, 401);

  // /api/cloud/pats enforces CSRF on POST
  const patNoCsrf = await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin },
    body: JSON.stringify({ label: 'No CSRF' }),
  });
  assert.equal(patNoCsrf.status, 403);

  // Create read-only PAT for Alice and full PAT for Bob
  const alicePatRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ label: 'Alice ReadOnly', scopes: ['mcp:read'], expiresInDays: 7 }),
  });
  assert.equal(alicePatRes.status, 201);
  const alicePat = (await alicePatRes.json() as { pat: { id: string; token: string } }).pat;
  const aliceList = await (await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, { headers: { Cookie: alice.cookie } })).json() as { pats: Array<Record<string, unknown>> };
  assert.equal(aliceList.pats.length, 1);
  assert.equal('token_sha256' in aliceList.pats[0], false);
  assert.equal('token' in aliceList.pats[0], false);

  const bobPatRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/pats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: bob.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': bob.csrfToken },
    body: JSON.stringify({ label: 'Bob Full', scopes: ['mcp:read', 'mcp:write', 'mcp:execute'], expiresInDays: 7 }),
  });
  const bobPat = (await bobPatRes.json() as { pat: { id: string; token: string } }).pat;

  // Alice initializes remote MCP session -> 200 + Mcp-Session-Id
  const initRes = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alicePat.token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } },
    }),
  });
  assert.equal(initRes.status, 200);
  const mcpSessionId = initRes.headers.get('mcp-session-id');
  assert.ok(mcpSessionId);

  // Bob cannot hijack Alice's Mcp-Session-Id -> 404
  const hijack = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobPat.token}`, 'Mcp-Session-Id': mcpSessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(hijack.status, 404);

  // Alice read-only PAT can list projects (tenant-scoped) but cannot execute opentv_run_node or blocked local tool
  const listProj = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alicePat.token}`, 'Mcp-Session-Id': mcpSessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'opentv_list_projects', arguments: {} } }),
  });
  assert.equal(listProj.status, 200);

  const execDenied = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alicePat.token}`, 'Mcp-Session-Id': mcpSessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'opentv_run_node', arguments: {} } }),
  });
  assert.equal(execDenied.status, 403);

  const blockedTool = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobPat.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'opentv_local_h3_status', arguments: {} } }),
  });
  assert.equal(blockedTool.status, 403);

  // Revoke Alice's PAT via CSRF-protected DELETE -> subsequent /mcp returns 401
  const delRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/pats/${alicePat.id}`, {
    method: 'DELETE',
    headers: { Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
  });
  assert.equal(delRes.status, 200);
  const afterRevoke = await gateway.app.request(`${config.publicOrigin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alicePat.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
  });
  assert.equal(afterRevoke.status, 401);

  // End-to-end presign + PUT + commit through gateway route
  await db.appPool.query(
    `INSERT INTO projects_index (project_id, workspace_id, created_by, publication) VALUES ('p_gw_up', $1, $2, 'ready')`,
    [alice.workspace.id, alice.user.id],
  );
  const gwPreRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/projects/p_gw_up/assets/presign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ rel: 'assets/gw.png', mimeType: 'image/png', sizeBytes: VALID_PNG.length }),
  });
  assert.equal(gwPreRes.status, 201);
  const gwPre = (await gwPreRes.json() as { upload: { uploadId: string; putUrl: string } }).upload;
  const gwPut = await undiciRequest(gwPre.putUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'content-length': String(VALID_PNG.length) },
    body: VALID_PNG,
  });
  await gwPut.body.dump();
  assert.equal(gwPut.statusCode, 200);
  const gwCommitRes = await gateway.app.request(`${config.publicOrigin}/api/cloud/projects/p_gw_up/assets/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, Origin: config.publicOrigin, 'X-CSRF-Token': alice.csrfToken },
    body: JSON.stringify({ uploadId: gwPre.uploadId }),
  });
  assert.equal(gwCommitRes.status, 200);
});
