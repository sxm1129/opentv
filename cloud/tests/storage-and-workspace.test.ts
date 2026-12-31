import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssetItem } from '../../shared/types.ts';
import { runAdminCli } from '../admin-cli.ts';
import { PgS3AssetStorage, StorageQuotaExceededError } from '../storage/asset-storage.ts';
import { WorkspaceFsProjectRepository } from '../storage/project-repo.ts';
import { S3Client } from '../storage/s3-client.ts';
import { PgWorkspaceRegistry } from '../storage/workspace-registry.ts';
import { createMockS3Server } from './mock-s3-server.ts';
import { createIsolatedPg } from './pg-fixture.ts';

function makeItem(projectId: string, rel: string, mimeType: string, kind: AssetItem['kind'], sizeBytes: number): AssetItem {
  return {
    id: `asset_${randomBytes(4).toString('hex')}`,
    projectId,
    projectName: 'P1',
    relativePath: rel,
    url: '',
    kind,
    category: kind === 'video' ? 'video' : kind === 'image' ? 'image' : undefined,
    mimeType,
    name: path.basename(rel),
    sizeBytes,
    source: 'uploaded',
    createdAt: new Date().toISOString(),
  };
}

test('S3Client handles SigV4 PUT/GET/Range/HEAD/List/Delete and CORS redirect probe pass/fallback', async (t) => {
  const mock = await createMockS3Server(t);
  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });

  await s3.putObjectStream('ws/p1/clip.mp4', Buffer.from('0123456789abcdef'), 16, 'video/mp4');
  const head = await s3.headObject('ws/p1/clip.mp4');
  assert.equal(head.exists, true);
  assert.equal(head.sizeBytes, 16);

  const ranged = await s3.getObjectStream('ws/p1/clip.mp4', { range: 'bytes=4-7' });
  assert.equal(ranged.statusCode, 206);
  const chunks: Buffer[] = [];
  for await (const chunk of ranged.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString('utf8'), '4567');

  assert.equal((await s3.probeCorsRedirect(['https://cloud.example.com'])).ok, true);
  mock.setCorsEnabled(false);
  assert.equal((await s3.probeCorsRedirect(['https://cloud.example.com'])).ok, false);
  mock.setCorsEnabled(true);

  assert.equal(await s3.deletePrefix('ws/p1/'), 1);
  assert.equal((await s3.headObject('ws/p1/clip.mp4')).exists, false);

  // SigV4 code-point query sorting: 'X-Amz-Algorithm' (0x58) MUST precede 'response-content-disposition' (0x72)
  const presigned = new URL(s3.presignGetUrl('ws/p1/a.mp4', 600, { 'response-content-disposition': 'attachment' }));
  const queryKeys = [...presigned.searchParams.keys()];
  assert.ok(queryKeys.indexOf('X-Amz-Algorithm') < queryKeys.indexOf('response-content-disposition'));

  // deletePrefix handles XML-escaped '&lt;' literal without double-decoding
  await s3.putObjectStream('ws/ent/a&lt;b.txt', Buffer.from('x'), 1, 'text/plain');
  assert.equal(await s3.deletePrefix('ws/ent/'), 1);
  assert.equal((await s3.headObject('ws/ent/a&lt;b.txt')).exists, false);
});

test('PgS3AssetStorage enforces quota atomically, rolls back failed PUT, dedupes metadata updates, singleflights materialize, pins cache, and blocks active-content 302s', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t);
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-m3-assets-'));
  // fail-open: clean temporary asset workspace after test finishes.
  t.after(() => rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined));

  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id, storage_limit_bytes) VALUES ('ws1', 'ws1', 'W1', 'u1', 1500)`);
  await db.appPool.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication) VALUES ('p1', 'ws1', 'u1', 'P1', 'ready')`);

  const storage = new PgS3AssetStorage({
    pool: db.appPool,
    s3,
    workspaceId: 'ws1',
    redirectReadsEnabled: () => true,
    evictionEnabled: () => true,
  });

  const src1 = path.join(tmpRoot, 'a.bin');
  const data1 = Buffer.alloc(1000, 0x41);
  await writeFile(src1, data1);

  // Concurrent uploads of 1000 bytes each against 1500 byte quota -> strictly 1 succeeds!
  const race = await Promise.allSettled([
    storage.putAssetFile({ projectId: 'p1', rel: 'assets/files/a.bin', sourcePath: src1, item: makeItem('p1', 'assets/files/a.bin', 'application/octet-stream', 'other', 1000) }),
    storage.putAssetFile({ projectId: 'p1', rel: 'assets/files/b.bin', sourcePath: src1, item: makeItem('p1', 'assets/files/b.bin', 'application/octet-stream', 'other', 1000) }),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  const failed = race.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.ok(failed && failed.reason instanceof StorageQuotaExceededError);
  const wonRel = race[0].status === 'fulfilled' ? 'assets/files/a.bin' : 'assets/files/b.bin';
  const wonResult = (race.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<PgS3AssetStorage['putAssetFile']>>>).value;

  // Failed PUT rolls back storage_reserved_bytes to 0 and purges staged row
  mock.setFailNextPut(500);
  const srcSmall = path.join(tmpRoot, 's.bin');
  await writeFile(srcSmall, Buffer.alloc(200, 0x42));
  await assert.rejects(() =>
    storage.putAssetFile({ projectId: 'p1', rel: 'assets/files/fail.bin', sourcePath: srcSmall, item: makeItem('p1', 'assets/files/fail.bin', 'application/octet-stream', 'other', 200) }),
  );
  const wsAfterFail = await db.appPool.query<{ storage_reserved_bytes: string }>('SELECT storage_reserved_bytes::text FROM workspaces WHERE id = $1', ['ws1']);
  assert.equal(wsAfterFail.rows[0]?.storage_reserved_bytes, '0');

  // updateAssetMetadata updates item_json without re-uploading S3
  const putsBefore = mock.putCount.size;
  const metaUpdated = await storage.updateAssetMetadata({
    projectId: 'p1',
    rel: wonRel,
    sha256: wonResult.sha256,
    item: { ...wonResult.item, name: 'renamed.bin' },
  });
  assert.equal(metaUpdated, true);
  assert.equal(mock.putCount.size, putsBefore);

  // Singleflight materializeAsset issues strictly 1 S3 GET across 4 parallel callers,
  // and aborting one caller does NOT fail the other waiters.
  mock.setGetDelayMs(40);
  const destPath = path.join(tmpRoot, 'cache', wonRel);
  const abortA = new AbortController();
  const pA = storage.materializeAsset({ projectId: 'p1', rel: wonRel, destAbsPath: destPath, signal: abortA.signal });
  setTimeout(() => abortA.abort(), 5);
  const rest = Promise.all(
    Array.from({ length: 3 }, () => storage.materializeAsset({ projectId: 'p1', rel: wonRel, destAbsPath: destPath })),
  );
  await assert.rejects(() => pA);
  const mats = await rest;
  mock.setGetDelayMs(0);
  assert.deepEqual(mats, [true, true, true]);
  assert.equal(createHash('sha256').update(await readFile(destPath)).digest('hex'), wonResult.sha256);
  const totalGets = [...mock.getCount.values()].reduce((a, b) => a + b, 0);
  assert.equal(totalGets, 1);

  // Sole-waiter abort removes aborted flight immediately so the next caller succeeds cleanly
  mock.setGetDelayMs(40);
  const soleAbort = new AbortController();
  const destRetry = path.join(tmpRoot, 'cache-retry', wonRel);
  const solePromise = storage.materializeAsset({ projectId: 'p1', rel: wonRel, destAbsPath: destRetry, signal: soleAbort.signal });
  setTimeout(() => soleAbort.abort(), 5);
  await assert.rejects(() => solePromise);
  const freshAfterAbort = await storage.materializeAsset({ projectId: 'p1', rel: wonRel, destAbsPath: destRetry });
  mock.setGetDelayMs(0);
  assert.equal(freshAfterAbort, true);
  assert.equal(createHash('sha256').update(await readFile(destRetry)).digest('hex'), wonResult.sha256);

  // Active content extensions/MIMEs and <2 MiB non-video NEVER redirect (302); video always redirects
  const htmlRel = 'assets/files/evil.html';
  await writeFile(srcSmall, Buffer.from('<script>alert(1)</script>'));
  await storage.putAssetFile({ projectId: 'p1', rel: htmlRel, sourcePath: srcSmall, item: makeItem('p1', htmlRel, 'text/html', 'other', 25) });
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: htmlRel, contentType: 'text/html', sizeBytes: 5_000_000 }), null);
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: htmlRel, contentType: 'application/octet-stream', sizeBytes: 5_000_000 }), null);
  const xslRel = 'assets/files/evil.xslt';
  await storage.putAssetFile({ projectId: 'p1', rel: xslRel, sourcePath: srcSmall, item: makeItem('p1', xslRel, 'application/octet-stream', 'other', 25) });
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: xslRel, contentType: 'application/octet-stream', sizeBytes: 5_000_000 }), null);
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: wonRel, contentType: 'application/octet-stream', sizeBytes: 1000 }), null);
  const vidRel = 'assets/videos/demo.mp4';
  await storage.putAssetFile({ projectId: 'p1', rel: vidRel, sourcePath: srcSmall, item: makeItem('p1', vidRel, 'video/mp4', 'video', 25) });
  const redirectUrl = await storage.getReadRedirectUrl({ projectId: 'p1', rel: vidRel, contentType: 'video/mp4', sizeBytes: 25 });
  assert.ok(redirectUrl?.includes('X-Amz-Signature='));
  // Spoofed caller contentType='video/mp4' MUST NOT bypass stored 'text/html' active-content block
  const spoofRel = 'assets/videos/fake.mp4';
  await storage.putAssetFile({ projectId: 'p1', rel: spoofRel, sourcePath: srcSmall, item: makeItem('p1', spoofRel, 'text/html', 'video', 25) });
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: spoofRel, contentType: 'video/mp4', sizeBytes: 25 }), null);
  assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: 'assets/files/doc.pdf', contentType: 'application/pdf', sizeBytes: 5_000_000 }), null);
  for (const blockedRel of ['assets/files/a.svgz', 'assets/files/b.xht', 'assets/files/c.wasm', 'assets/files/d.mhtml', 'assets/files/e.unknown']) {
    await storage.putAssetFile({ projectId: 'p1', rel: blockedRel, sourcePath: srcSmall, item: makeItem('p1', blockedRel, 'application/octet-stream', 'other', 25) });
    assert.equal(await storage.getReadRedirectUrl({ projectId: 'p1', rel: blockedRel, contentType: 'application/octet-stream', sizeBytes: 5_000_000 }), null, `Expected no redirect for ${blockedRel}`);
  }

  // HEAD never redirects and reports exact metadata
  const head = await storage.headAsset({ projectId: 'p1', rel: vidRel });
  assert.equal(head.exists, true);
  assert.equal(head.contentType, 'video/mp4');

  // deleteAsset removes only the retired live version
  await storage.deleteAsset({ projectId: 'p1', rel: wonRel });
  assert.equal(await storage.getAssetVersion('p1', wonRel), undefined);

  // Eviction skips pinned active reader
  const bigRoot = path.join(tmpRoot, 'proj-big');
  await db.appPool.query(`UPDATE workspaces SET storage_limit_bytes = 20000000 WHERE id = 'ws1'`);
  const bigSrc = path.join(tmpRoot, 'big.mp4');
  await writeFile(bigSrc, Buffer.alloc(2 * 1024 * 1024 + 64, 0x55));
  await storage.putAssetFile({ projectId: 'p1', rel: 'assets/videos/big.mp4', sourcePath: bigSrc, item: makeItem('p1', 'assets/videos/big.mp4', 'video/mp4', 'video', 2 * 1024 * 1024 + 64) });
  const bigCached = path.join(bigRoot, 'assets/videos/big.mp4');
  await storage.materializeAsset({ projectId: 'p1', rel: 'assets/videos/big.mp4', destAbsPath: bigCached });
  await storage.withPinnedAsset('p1', 'assets/videos/big.mp4', async () => {
    const pinnedEvict = await storage.evictStaleCache(bigRoot, 'p1', 0);
    assert.equal(pinnedEvict.evicted, 0);
  });
  const unpinnedEvict = await storage.evictStaleCache(bigRoot, 'p1', 0);
  assert.equal(unpinnedEvict.evicted, 1);
  assert.equal(existsSync(bigCached), false);
});

test('PgWorkspaceRegistry isolates preparing/ready lifecycle, WorkspaceFsProjectRepository persists canvases, and smoke-s3-cors runs via admin-cli', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t);
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-m3-ws-'));
  // fail-open: clean temporary projects root after test finishes.
  t.after(() => rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined));

  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1'), ('u2', 'u2@example.com', 'h', 'U2')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws1', 'ws1', 'W1', 'u1'), ('ws2', 'ws2', 'W2', 'u2')`);

  const registry = new PgWorkspaceRegistry({
    pool: db.appPool,
    baseProjectsRoot: tmpRoot,
    s3,
    redirectReadsEnabled: () => true,
  });
  const hooks1 = registry.buildProjectHooks('ws1', 'u1');
  await hooks1.onProjectReserved!('proj-new', registry.managedProjectsRoot('ws1'));
  // Preparing project is NOT visible in ready list or sync access check
  assert.equal((await hooks1.listReadyProjectIds!())?.has('proj-new'), false);
  assert.equal(registry.canAccessProjectSync('ws1', 'proj-new'), false);
  // Dot workspaceId must be rejected
  assert.throws(() => registry.managedProjectsRoot('.'), /Invalid tenant workspace ID/);
  // Cross-workspace duplicate project_id must throw EEXIST (never silently succeed)
  const hooks2 = registry.buildProjectHooks('ws2', 'u2');
  await assert.rejects(
    () => hooks2.onProjectReserved!('proj-new', registry.managedProjectsRoot('ws2')),
    (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'EEXIST'),
  );

  const now = new Date().toISOString();
  await hooks1.commitCreation!('proj-new', {
    id: 'proj-new',
    name: 'Cloud One',
    kind: 'short-drama',
    rootDir: path.join(registry.managedProjectsRoot('ws1'), 'proj-new'),
    aspectRatio: '16:9',
    activeCanvasId: 'c1',
    canvases: [],
    totalCostUsd: 0,
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(registry.canAccessProjectSync('ws1', 'proj-new'), true);
  assert.equal(registry.canAccessProjectSync('ws2', 'proj-new'), false);

  // abortCreation MUST NOT overwrite an already-ready project
  await hooks1.abortCreation!('proj-new', '');
  assert.equal((await hooks1.listReadyProjectIds!())?.has('proj-new'), true);

  // WorkspaceFsProjectRepository round-trips project & canvas atomically
  const repo = new WorkspaceFsProjectRepository(tmpRoot);
  await repo.writeProject('ws1', 'proj-new', {
    id: 'proj-new',
    name: 'Cloud One',
    kind: 'short-drama',
    rootDir: '',
    aspectRatio: '16:9',
    activeCanvasId: 'c1',
    canvases: [],
    totalCostUsd: 0,
    createdAt: now,
    updatedAt: now,
  });
  await repo.writeCanvas('ws1', 'proj-new', 'c1', { id: 'c1', projectId: 'proj-new', name: 'Main', nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, createdAt: now, updatedAt: now });
  assert.deepEqual(await repo.listCanvasIds('ws1', 'proj-new'), ['c1']);
  assert.equal((await repo.readCanvas('ws1', 'proj-new', 'c1'))?.name, 'Main');

  // Cold-start commitCreation MUST NOT seed a partial ownedCache before refreshOwnedProjects hydrates it
  const coldReg = new PgWorkspaceRegistry({ pool: db.appPool, baseProjectsRoot: tmpRoot, s3, redirectReadsEnabled: () => true });
  const coldHooks = coldReg.buildProjectHooks('ws1', 'u1');
  await coldHooks.onProjectReserved!('proj-cold', coldReg.managedProjectsRoot('ws1'));
  await coldHooks.commitCreation!('proj-cold', {
    id: 'proj-cold', name: 'Cold', kind: 'short-drama',
    rootDir: path.join(coldReg.managedProjectsRoot('ws1'), 'proj-cold'),
    aspectRatio: '16:9', activeCanvasId: 'c1', canvases: [], totalCostUsd: 0, createdAt: now, updatedAt: now,
  });
  const hydrated = await coldReg.refreshOwnedProjects('ws1');
  assert.equal(hydrated.has('proj-new'), true);
  assert.equal(hydrated.has('proj-cold'), true);
  assert.equal(coldReg.canAccessProjectSync('ws1', 'proj-new'), true);
  assert.equal(coldReg.canAccessProjectSync('ws1', 'proj-cold'), true);

  // Put S3 object under project prefix, seed a staged reservation, and verify onProjectDeleted releases reservation & wipes prefix
  await db.appPool.query(
    `INSERT INTO asset_versions (workspace_id, project_id, rel, version_id, object_key, size_bytes, sha256, item_json, state)
     VALUES ('ws1', 'proj-new', 'assets/files/inflight.bin', 'v_inf', 'workspaces/ws1/projects/proj-new/assets/files/inflight.bin/v_inf', 500, 'abc', '{}'::jsonb, 'staged')`,
  );
  await db.appPool.query(`UPDATE workspaces SET storage_reserved_bytes = 500 WHERE id = 'ws1'`);
  await s3.putObjectStream('workspaces/ws1/projects/proj-new/assets/files/x.txt', Buffer.from('hi'), 2, 'text/plain');
  await hooks1.onProjectDeleted!('proj-new');
  assert.equal(registry.canAccessProjectSync('ws1', 'proj-new'), false);
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-new/assets/files/x.txt')).exists, false);
  const wsResAfterDel = await db.appPool.query<{ storage_reserved_bytes: string }>('SELECT storage_reserved_bytes::text FROM workspaces WHERE id = $1', ['ws1']);
  assert.equal(wsResAfterDel.rows[0]?.storage_reserved_bytes, '0');
  // Retry onProjectDeleted still sweeps lingering S3 objects for publication='deleting'
  await s3.putObjectStream('workspaces/ws1/projects/proj-new/assets/files/straggler.txt', Buffer.from('s'), 1, 'text/plain');
  await hooks1.onProjectDeleted!('proj-new');
  assert.equal((await s3.headObject('workspaces/ws1/projects/proj-new/assets/files/straggler.txt')).exists, false);

  // admin-cli smoke-s3-cors
  const cliRes = await runAdminCli(['smoke-s3-cors'], {
    DATABASE_URL: db.appUrl,
    OPENTV_MASTER_KEY: randomBytes(32).toString('base64'),
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_TRUSTED_ORIGINS: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
    S3_ENDPOINT: mock.endpoint,
    S3_REGION: 'cn-hangzhou',
    S3_BUCKET: 'opentv-test',
    S3_ACCESS_KEY_ID: 'ak-test',
    S3_SECRET_ACCESS_KEY: 'sk-test',
    S3_PUBLIC_ORIGIN: mock.endpoint,
    S3_FORCE_PATH_STYLE: '1',
  });
  assert.equal(cliRes.exitCode, 0);
  assert.equal((JSON.parse(cliRes.output) as { ok: boolean }).ok, true);
});

test('PgS3AssetStorage rollbackPendingVersion executes PG CAS before S3 delete and preserves live assets on lost COMMIT ACK', async (t) => {
  const db = await createIsolatedPg(t);
  const mock = await createMockS3Server(t);
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'opentv-m3-rollback-'));
  // fail-open: clean temporary asset directory after test finishes.
  t.after(() => rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined));

  const s3 = new S3Client({
    endpoint: mock.endpoint,
    region: 'cn-hangzhou',
    bucket: 'opentv-test',
    accessKeyId: 'ak-test',
    secretAccessKey: 'sk-test',
    publicOrigin: mock.endpoint,
  });

  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@example.com', 'h', 'U1')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id, storage_limit_bytes) VALUES ('ws1', 'ws1', 'W1', 'u1', 100000)`);
  await db.appPool.query(`INSERT INTO projects_index (project_id, workspace_id, created_by, name, publication) VALUES ('p1', 'ws1', 'u1', 'P1', 'ready')`);

  const readAll = async (stream: AsyncIterable<Buffer | Uint8Array>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  };

  let failAfterPromoteCommit = false;
  let failBeforePromoteCommit = false;
  let failRollbackUpdate = false;
  const wrappedPool = new Proxy(db.appPool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async () => {
          const client = await target.connect();
          let sawPromote = false;
          return new Proxy(client, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === 'query') {
                return async (...args: unknown[]) => {
                  const sql = typeof args[0] === 'string' ? args[0] : '';
                  if (failBeforePromoteCommit && sql.includes("SET state = 'live'")) {
                    failBeforePromoteCommit = false;
                    throw new Error('simulated pre-commit promote failure');
                  }
                  if (failRollbackUpdate && sql.includes("SET state = 'purged'")) {
                    failRollbackUpdate = false;
                    throw new Error('simulated db outage during rollback');
                  }
                  if (failAfterPromoteCommit && sql.includes("SET state = 'live'")) {
                    sawPromote = true;
                  }
                  const res = await (cTarget.query as (...a: unknown[]) => Promise<unknown>).apply(cTarget, args);
                  if (sawPromote && sql.trim().toUpperCase() === 'COMMIT') {
                    sawPromote = false;
                    failAfterPromoteCommit = false;
                    throw new Error('simulated lost COMMIT ACK');
                  }
                  return res;
                };
              }
              const value = Reflect.get(cTarget, cProp, cReceiver);
              return typeof value === 'function' ? value.bind(cTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const storage = new PgS3AssetStorage({
    pool: wrappedPool,
    s3,
    workspaceId: 'ws1',
    redirectReadsEnabled: () => false,
  });

  // (a) Lost COMMIT ACK on Step 4: PG committed 'live', so rollbackPendingVersion MUST NOT delete S3 object.
  const ackPayload = Buffer.from('live-asset-must-survive-lost-ack');
  const ackSrc = path.join(tmpRoot, 'ack.bin');
  await writeFile(ackSrc, ackPayload);
  failAfterPromoteCommit = true;
  await assert.rejects(
    () => storage.putAssetFile({
      projectId: 'p1',
      rel: 'assets/files/ack-loss.bin',
      sourcePath: ackSrc,
      item: makeItem('p1', 'assets/files/ack-loss.bin', 'application/octet-stream', 'other', ackPayload.length),
    }),
    /simulated lost COMMIT ACK/,
  );
  const ackRow = await db.appPool.query<{ state: string; object_key: string }>(
    `SELECT state, object_key FROM asset_versions WHERE workspace_id = 'ws1' AND project_id = 'p1' AND rel = 'assets/files/ack-loss.bin'`,
  );
  assert.equal(ackRow.rows[0]?.state, 'live');
  const ackKey = ackRow.rows[0]!.object_key;
  assert.equal((await s3.headObject(ackKey)).exists, true);
  assert.deepEqual(await readAll((await s3.getObjectStream(ackKey)).stream), ackPayload);
  const wsAfterAck = await db.appPool.query<{ storage_reserved_bytes: string }>(
    `SELECT storage_reserved_bytes::text FROM workspaces WHERE id = 'ws1'`,
  );
  assert.equal(wsAfterAck.rows[0]?.storage_reserved_bytes, '0');

  // (b) Normal failed PUT purges staged row and resets storage_reserved_bytes to 0.
  mock.setFailNextPut(500);
  const failPutSrc = path.join(tmpRoot, 'put-fail.bin');
  await writeFile(failPutSrc, Buffer.alloc(200, 0x42));
  await assert.rejects(() =>
    storage.putAssetFile({
      projectId: 'p1',
      rel: 'assets/files/put-fail.bin',
      sourcePath: failPutSrc,
      item: makeItem('p1', 'assets/files/put-fail.bin', 'application/octet-stream', 'other', 200),
    }),
  );
  const failPutRow = await db.appPool.query<{ state: string; object_key: string }>(
    `SELECT state, object_key FROM asset_versions WHERE workspace_id = 'ws1' AND project_id = 'p1' AND rel = 'assets/files/put-fail.bin'`,
  );
  assert.equal(failPutRow.rows[0]?.state, 'purged');
  assert.equal((await s3.headObject(failPutRow.rows[0]!.object_key)).exists, false);
  const wsAfterPutFail = await db.appPool.query<{ storage_reserved_bytes: string }>(
    `SELECT storage_reserved_bytes::text FROM workspaces WHERE id = 'ws1'`,
  );
  assert.equal(wsAfterPutFail.rows[0]?.storage_reserved_bytes, '0');

  // (c) Pre-commit Step 4 failure transitions 'uploaded' -> 'purged', releases reservation, and deletes S3 object.
  const promoteFailSrc = path.join(tmpRoot, 'promote-fail.bin');
  await writeFile(promoteFailSrc, Buffer.from('unpromoted-object-must-be-deleted'));
  failBeforePromoteCommit = true;
  await assert.rejects(
    () => storage.putAssetFile({
      projectId: 'p1',
      rel: 'assets/files/promote-fail.bin',
      sourcePath: promoteFailSrc,
      item: makeItem('p1', 'assets/files/promote-fail.bin', 'application/octet-stream', 'other', 33),
    }),
    /simulated pre-commit promote failure/,
  );
  const promoteFailRow = await db.appPool.query<{ state: string; object_key: string }>(
    `SELECT state, object_key FROM asset_versions WHERE workspace_id = 'ws1' AND project_id = 'p1' AND rel = 'assets/files/promote-fail.bin'`,
  );
  assert.equal(promoteFailRow.rows[0]?.state, 'purged');
  assert.equal((await s3.headObject(promoteFailRow.rows[0]!.object_key)).exists, false);
  const wsAfterPromoteFail = await db.appPool.query<{ storage_reserved_bytes: string }>(
    `SELECT storage_reserved_bytes::text FROM workspaces WHERE id = 'ws1'`,
  );
  assert.equal(wsAfterPromoteFail.rows[0]?.storage_reserved_bytes, '0');

  // (d) Uncertain DB state during rollback MUST NOT delete the S3 object and preserves the original error.
  const rollbackFailSrc = path.join(tmpRoot, 'rollback-fail.bin');
  const rollbackFailPayload = Buffer.from('keep-object-when-rollback-db-throws');
  await writeFile(rollbackFailSrc, rollbackFailPayload);
  failBeforePromoteCommit = true;
  failRollbackUpdate = true;
  await assert.rejects(
    () => storage.putAssetFile({
      projectId: 'p1',
      rel: 'assets/files/rollback-db-fail.bin',
      sourcePath: rollbackFailSrc,
      item: makeItem('p1', 'assets/files/rollback-db-fail.bin', 'application/octet-stream', 'other', rollbackFailPayload.length),
    }),
    /simulated pre-commit promote failure/,
  );
  const rollbackFailRow = await db.appPool.query<{ state: string; object_key: string }>(
    `SELECT state, object_key FROM asset_versions WHERE workspace_id = 'ws1' AND project_id = 'p1' AND rel = 'assets/files/rollback-db-fail.bin'`,
  );
  assert.equal(rollbackFailRow.rows[0]?.state, 'uploaded');
  assert.equal((await s3.headObject(rollbackFailRow.rows[0]!.object_key)).exists, true);
});
