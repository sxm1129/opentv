import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import type { AssetItem } from '../shared/types.ts';
import type { CloudAssetStorageAdapter, CloudUploadLimiter } from '../server/cloud-contracts.ts';
import { Hono } from 'hono';
import { registerArchiveRoutes } from '../server/routes/archive-prompt-routes.ts';
import type { HttpJobs } from '../server/workflows/http-jobs.ts';
import type { OpenTvTracker } from '../server/tracking.ts';
import { importCanvasFromZip, importProjectZip } from '../server/projects/archive.ts';
import { archiveEntries, extractFile, readDocument, withArchive } from '../server/projects/archive-reader.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { assetFileSecurityHeaders } from '../server/routes/asset-security.ts';

async function tempEnv(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-deep-b1-'));
  const home = path.join(root, 'home');
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');
  t.mock.property(process, 'env', {
    HOME: home,
    USERPROFILE: home,
    OPENTV_HOME: path.join(root, 'opentv-home'),
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, projectsDir, configPath };
}

function makeStorageMock(opts?: { failOnCall?: number; failAlways?: boolean }) {
  const uploaded: Array<{ projectId: string; rel: string; sizeBytes: number }> = [];
  const deleted: Array<{ projectId: string; rel: string }> = [];
  let calls = 0;
  const adapter: CloudAssetStorageAdapter = {
    async listLiveAssets() { return undefined; },
    async putAssetFile({ projectId, rel, item }) {
      calls += 1;
      if (opts?.failAlways || (opts?.failOnCall && calls === opts.failOnCall)) {
        throw Object.assign(new Error('Storage quota exceeded'), { status: 413, code: 'STORAGE_QUOTA_EXCEEDED' });
      }
      uploaded.push({ projectId, rel, sizeBytes: item.sizeBytes ?? 0 });
      return { versionId: `v-${calls}`, item: { ...item, sha256: 'deadbeef' }, sizeBytes: item.sizeBytes ?? 0, sha256: 'deadbeef' };
    },
    async updateAssetMetadata() { return false; },
    async deleteAsset({ projectId, rel }) { deleted.push({ projectId, rel }); },
    async headAsset() { return { exists: false }; },
    async getReadRedirectUrl() { return null; },
    async materializeAsset() { return false; },
  };
  return { adapter, uploaded, deleted };
}

async function buildProjectZip(assets: Array<{ rel: string; data: Buffer }>, id = 'proj-zip-1') {
  const now = new Date().toISOString();
  const zip = new JSZip();
  zip.file('project.json', JSON.stringify({
    schemaVersion: 1,
    id,
    name: 'Zip Project',
    kind: 'short-drama',
    rootDir: '/tmp/ignored',
    aspectRatio: '16:9',
    activeCanvasId: 'c1',
    canvases: [{ id: 'c1', name: 'Main', file: 'canvases/c1.canvas.json', order: 0, nodeCount: 0, updatedAt: now }],
    totalCostUsd: 0,
    createdAt: now,
    updatedAt: now,
  }));
  zip.file('canvases/c1.canvas.json', JSON.stringify({
    schemaVersion: 1, id: 'c1', projectId: id, name: 'Main', nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, createdAt: now, updatedAt: now,
  }));
  const index: Record<string, AssetItem> = {};
  for (const a of assets) {
    zip.file(a.rel, a.data);
    index[a.rel] = {
      id: `asset-${path.basename(a.rel)}`, projectId: id, projectName: 'Zip Project',
      relativePath: a.rel, url: `/api/projects/${id}/${a.rel}`, kind: 'image', category: 'image',
      mimeType: 'image/png', name: path.basename(a.rel), sizeBytes: a.data.length, source: 'uploaded', createdAt: now,
    };
  }
  zip.file('assets-index.json', JSON.stringify({ version: 1, items: index }));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

test('importProjectZip and importCanvasFromZip sync assets to cloud storage and roll back on quota failure', async (t) => {
  const env = await tempEnv(t);
  const mockOk = makeStorageMock();
  const storeOk = new ProjectStore(env.projectsDir, { cloudHooks: { assetStorage: mockOk.adapter } });
  const buf = await buildProjectZip([
    { rel: 'assets/images/a.png', data: Buffer.from('aaaa') },
    { rel: 'assets/images/b.png', data: Buffer.from('bbbbbb') },
  ]);
  const imported = await importProjectZip(storeOk, buf);
  assert.equal(mockOk.uploaded.length, 2);
  assert.equal(mockOk.deleted.length, 0);
  assert.ok(imported.project.id);

  const mockFail = makeStorageMock({ failOnCall: 2 });
  const storeFail = new ProjectStore(path.join(env.root, 'projects-fail'), { cloudHooks: { assetStorage: mockFail.adapter } });
  const failBuf = await buildProjectZip([
    { rel: 'assets/images/one.png', data: Buffer.from('1111') },
    { rel: 'assets/images/two.png', data: Buffer.from('2222') },
  ], 'proj-zip-fail');
  await assert.rejects(() => importProjectZip(storeFail, failBuf), /quota exceeded/i);
  assert.equal(mockFail.uploaded.length, 1);
  assert.equal(mockFail.deleted.length, 1);
  assert.equal(mockFail.deleted[0].rel, 'assets/images/one.png');
  assert.equal(existsSync(path.join(env.root, 'projects-fail', 'proj-zip-fail')), false);

  // Canvas import syncs assets and rolls back local + remote files on failure
  const targetProject = await storeFail.createProject({ name: 'Canvas Target', kind: 'short-drama', aspectRatio: '16:9' });
  const canvasFail = makeStorageMock({ failOnCall: 2 });
  const storeCanvasFail = new ProjectStore(path.join(env.root, 'projects-fail'), { cloudHooks: { assetStorage: canvasFail.adapter } });
  await assert.rejects(() => importCanvasFromZip(storeCanvasFail, targetProject.project.id, failBuf), /quota exceeded/i);
  assert.equal(canvasFail.uploaded.length, 1);
  assert.equal(canvasFail.deleted.length, 1);
  assert.equal(existsSync(path.join(targetProject.project.rootDir, 'assets/images/one.png')), false);
  assert.equal(existsSync(path.join(targetProject.project.rootDir, 'assets/images/two.png')), false);
});

test('saveAssetBuffer and importAssetFile delete local file when cloud storage upload fails', async (t) => {
  const env = await tempEnv(t);
  const mockFail = makeStorageMock({ failAlways: true });
  const store = new ProjectStore(env.projectsDir, { cloudHooks: { assetStorage: mockFail.adapter } });
  const created = await store.createProject({ name: 'Quota Test', kind: 'short-drama', aspectRatio: '16:9' });

  await assert.rejects(() => store.saveAssetBuffer(created.project.id, {
    filename: 'shot.png', buffer: Buffer.from('png-data'), kind: 'image', category: 'image', mimeType: 'image/png',
  }), /quota exceeded/i);
  const assetsDir = path.join(created.project.rootDir, 'assets/images');
  const leftoverBuf = existsSync(assetsDir) ? await import('node:fs/promises').then((fs) => fs.readdir(assetsDir)) : [];
  assert.deepEqual(leftoverBuf, []);

  const src = path.join(env.root, 'ext.png');
  await writeFile(src, Buffer.from('ext-data'));
  await assert.rejects(() => store.importAssetFile(created.project.id, src, {
    filename: 'ext.png', kind: 'image', category: 'image', mimeType: 'image/png',
  }), /quota exceeded/i);
  const leftoverFile = existsSync(assetsDir) ? await import('node:fs/promises').then((fs) => fs.readdir(assetsDir)) : [];
  assert.deepEqual(leftoverFile, []);
});

test('archive reader enforces cumulative ExtractionBudget across extractFile and readDocument', async (t) => {
  const env = await tempEnv(t);
  const zip = new JSZip();
  zip.file('project.json', '{}');
  zip.file('doc.json', Buffer.alloc(1024, 'a'));
  zip.file('big.bin', Buffer.alloc(4096, 'b'));
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const out = path.join(env.root, 'big.bin');

  await withArchive(buf, async (zf) => {
    const entries = await archiveEntries(zf);
    const docEntry = entries.get('doc.json')!;
    const binEntry = entries.get('big.bin')!;
    const budget = { expandedBytes: 0, maxBytes: 2048 };
    const docBytes = await readDocument(zf, docEntry, budget);
    assert.equal(docBytes.length, 1024);
    await assert.rejects(() => extractFile(zf, binEntry, out, undefined, budget), /extraction limits/i);

    const docBudget = { expandedBytes: 0, maxBytes: 512 };
    await assert.rejects(() => readDocument(zf, docEntry, docBudget), /extraction limits/i);
  });
});

test('POST /api/projects/import enforces uploadLimiter 429 and releases slot on receive error', async (t) => {
  const env = await tempEnv(t);
  let active = 0;
  let released = 0;
  const uploadLimiter: CloudUploadLimiter = {
    async acquire() {
      if (active >= 1) throw Object.assign(new Error('Upload saturated'), { status: 429 });
      active += 1;
      return () => { active -= 1; released += 1; };
    },
  };
  const app = new Hono();
  const api = new Hono();
  registerArchiveRoutes(api, {
    store: new ProjectStore(env.projectsDir),
    providers: {} as never,
    jobs: { run: async () => { throw new Error('unused'); } } as unknown as HttpJobs,
    tracker: { trackWorkCreated() {} } as unknown as OpenTvTracker,
    enableWatcher: false,
    watchProject() {},
    allowed: () => true,
    uploadLimiter,
    messages: {
      importingProject: '', extractingArchive: '', savingProject: '',
      registeringProject: '', packingProject: '', compressingProject: '',
    },
  });
  app.route('/api', api);

  // Malformed multipart fails receiveArchive (400) and releases limiter slot
  const emptyRes = await app.request('http://127.0.0.1/api/projects/import', {
    method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=xyz' }, body: 'broken',
  });
  assert.equal(emptyRes.status, 400);
  assert.equal(active, 0);
  assert.equal(released, 1);

  // jobs.run rejection also releases limiter slot
  const jobFailRes = await app.request('http://127.0.0.1/api/projects/import', {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: Buffer.from('bytes'),
  });
  assert.equal(jobFailRes.status, 500);
  assert.equal(active, 0);
  assert.equal(released, 2);

  // Saturated limiter returns 429 with code & Retry-After
  active = 1;
  const fullRes = await app.request('http://127.0.0.1/api/projects/import', {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: Buffer.from('x'),
  });
  assert.equal(fullRes.status, 429);
  assert.equal(fullRes.headers.get('retry-after'), '2');
  assert.equal(((await fullRes.json()) as { code?: string }).code, 'upload_capacity_reached');
});

test('assetFileSecurityHeaders sandboxes newly blocked active MIME types', () => {
  for (const mime of ['text/ecmascript', 'application/ecmascript', 'application/x-javascript', 'application/xslt+xml', 'text/xsl', 'application/wasm']) {
    const headers = assetFileSecurityHeaders(`${mime}; charset=utf-8`);
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(headers['Content-Security-Policy'], "default-src 'none'; sandbox");
  }
  assert.deepEqual(assetFileSecurityHeaders('video/mp4'), { 'X-Content-Type-Options': 'nosniff' });
});

test('extractAndSyncCanvasAssets skips EEXIST winner assets and importCanvas rolls back on createCanvas error', async (t) => {
  const env = await tempEnv(t);
  const { extractAndSyncCanvasAssets } = await import('../server/projects/store-cloud.ts');
  const mock = makeStorageMock({ failOnCall: 1 });
  const targetDir = path.join(env.root, 'race-proj');
  const winnerFile = path.join(targetDir, 'assets/images/winner.png');
  const loserFile = path.join(targetDir, 'assets/images/loser.png');
  await import('node:fs/promises').then((fs) => fs.mkdir(path.dirname(winnerFile), { recursive: true }));
  await writeFile(winnerFile, Buffer.from('winner-bytes'));
  const fileMap = new Map([['assets/images/winner.png', Buffer.from('dup')], ['assets/images/loser.png', Buffer.from('new')]]);
  await assert.rejects(() => extractAndSyncCanvasAssets({
    storage: mock.adapter, projectId: 'p-race', projectName: 'Race', fileMap, parsedIndex: undefined,
    alreadyExists: () => false, ensureDir: async () => {},
    resolveTarget: async (rel) => (rel.endsWith('winner.png') ? winnerFile : loserFile),
    extractEntry: async (buf, tmp) => writeFile(tmp, buf),
    publishFile: async (tmp, target) => {
      if (target !== loserFile) return false; // winner hits EEXIST -> returns false!
      await import('node:fs/promises').then((fs) => fs.rename(tmp, target));
      return true;
    },
    inferKind: () => 'image', inferMime: () => 'image/png',
  }), /quota exceeded/i);
  assert.equal(existsSync(winnerFile), true, 'Must never delete EEXIST winner local file');
  assert.equal(existsSync(loserFile), false);
  assert.equal(mock.deleted.length, 0, 'Must never delete EEXIST winner from S3');

  // Post-extract createCanvas failure rolls back synced S3 assets + local files
  const storeOk = new ProjectStore(path.join(env.root, 'projects-postfail'), { cloudHooks: { assetStorage: makeStorageMock().adapter } });
  const created = await storeOk.createProject({ name: 'Target', kind: 'short-drama', aspectRatio: '16:9' });
  const postMock = makeStorageMock();
  const storePostFail = new ProjectStore(path.join(env.root, 'projects-postfail'), { cloudHooks: { assetStorage: postMock.adapter } });
  const zipBuf = await buildProjectZip([{ rel: 'assets/images/post.png', data: Buffer.from('post') }], 'proj-post');
  await assert.rejects(
    () => importCanvasFromZip(storePostFail, created.project.id, zipBuf, { agentSource: { canvasId: created.canvas.id, revision: 'stale-rev' } }),
  );
  assert.equal(postMock.uploaded.length, 1);
  assert.equal(postMock.deleted.length, 1);
  assert.equal(postMock.deleted[0].rel, 'assets/images/post.png');
  assert.equal(existsSync(path.join(created.project.rootDir, 'assets/images/post.png')), false);
});
