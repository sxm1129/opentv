import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import JSZip from 'jszip';
import { PgJobScheduler } from '../cloud/queue/pg-job-scheduler.ts';
import { DEFAULT_SKILLS_DIR, validateRepositorySkillCatalog } from '../scripts/skills-catalog.ts';
import type { PgPool } from '../cloud/db.ts';
import { emitEvent } from '../server/events.ts';
import { createServer } from '../server/index.ts';
import { exportInteractiveStory, streamInteractiveStoryExport } from '../server/interactive/exporter.ts';
import { synthesizeStoryVideos } from '../server/interactive/video-synth.ts';
import { buildScultaAsset, getScultaStatus, renderScultaGlbView } from '../server/media/sculta.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { lazyRemake, mountLazyRemake } from '../server/remake/lazy.ts';
import { readMultipartWithLimit, registerRemakeRoutes } from '../server/remake/routes.ts';
import { guardApiRequests } from '../server/request-guard.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { AdaptService } from '../server/remake/adapt.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { HttpJobs } from '../server/workflows/http-jobs.ts';
import type { InteractiveStoryDocument } from '../shared/interactive-types.ts';
import type { WorkflowJob } from '../shared/types.ts';
import type { JobLeaseHandle, JobSchedulerAdapter, JobScope, JobSnapshot } from '../server/cloud-contracts.ts';

function sampleJob(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
  return {
    id: 'job-1',
    projectId: 'proj-1',
    canvasId: 'canvas-1',
    kind: 'import',
    status: 'queued',
    progress: 0,
    startedAt: new Date().toISOString(),
    cancellable: false,
    ...overrides,
  };
}

test('http-jobs classifies import as ffmpeg and redacts paths in async errors while preserving VideoPendingError', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-httpjobs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const executor = new WorkflowExecutor(store, {} as ProviderGatewayLike);

  const resourceClasses: string[] = [];
  const releasedErrors: string[] = [];
  const finishedSnapshots: JobSnapshot[] = [];
  const scope: JobScope = { tenantWorkspaceId: 'ws-1', userId: 'u-1', projectId: 'proj-1' };

  const scheduler: JobSchedulerAdapter = {
    hasQueueCapacity: async () => true,
    accept: async (_scope, job) => ({ snapshot: { job }, created: true }),
    enqueueAndAcquire: async (input) => {
      resourceClasses.push(input.resourceClass);
      const lease: JobLeaseHandle = {
        epoch: '1',
        signal: new AbortController().signal,
        releaseCompleted: async () => undefined,
        releaseDetached: async () => undefined,
        releaseFailed: async (_code, safeMessage) => {
          releasedErrors.push(safeMessage);
        },
      };
      return lease;
    },
    finish: async (_scope, _epoch, snapshot) => {
      finishedSnapshots.push(snapshot);
      return true;
    },
    lookupPersistedJob: async () => undefined,
    cancel: async (_scope, jobId) => ({ ok: true, job: sampleJob({ id: jobId, status: 'cancelled' }) }),
  };

  const jobs = new HttpJobs(executor, { scheduler, getJobScope: () => scope });
  const app = new Hono();
  app.post('/import-fail', (c) => jobs.run(c, { kind: 'import', projectId: 'proj-1', message: 'Importing' }, async () => {
    throw new Error('ffmpeg failed reading /data/opentv/workspaces/ws1/p1/secret.mp4 with sk-test123456');
  }));
  app.post('/pending', (c) => jobs.run(c, { kind: 'node', projectId: 'proj-1', message: 'Generating' }, async () => {
    throw new VideoPendingError('task_abc123', true);
  }));

  const res1 = await app.request('http://127.0.0.1/import-fail', { method: 'POST' });
  assert.equal(res1.status, 202);
  const { jobId: failId } = (await res1.json()) as { jobId: string };

  const res2 = await app.request('http://127.0.0.1/pending', { method: 'POST' });
  assert.equal(res2.status, 202);
  const { jobId: pendingId } = (await res2.json()) as { jobId: string };

  for (let i = 0; i < 50 && finishedSnapshots.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await jobs.close();

  assert.equal(resourceClasses[0], 'ffmpeg');
  assert.equal(resourceClasses[1], 'remote');

  const failedSnap = finishedSnapshots.find((s) => s.job.id === failId);
  assert.ok(failedSnap);
  assert.equal(failedSnap.job.status, 'error');
  assert.doesNotMatch(failedSnap.job.error ?? '', /\/data\/opentv\/workspaces/);
  assert.doesNotMatch(failedSnap.job.message ?? '', /\/data\/opentv\/workspaces/);
  assert.doesNotMatch(failedSnap.job.error ?? '', /sk-test123456/);
  assert.match(failedSnap.job.error ?? '', /\[redacted\]/);
  assert.doesNotMatch(releasedErrors[0] ?? '', /\/data\/opentv\/workspaces/);

  const pendingSnap = finishedSnapshots.find((s) => s.job.id === pendingId);
  assert.ok(pendingSnap);
  assert.equal(pendingSnap.job.status, 'waiting');
  assert.equal(pendingSnap.job.error, undefined);
  assert.match(pendingSnap.job.message ?? '', /task_abc123/);
});

test('pg-job-scheduler classifies import as ffmpeg and redacts error/message before persisting', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const fakeClient = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FOR UPDATE')) return { rowCount: 0, rows: [] };
      if (sql.includes('count(*)')) return { rowCount: 1, rows: [{ global_cnt: '0', ws_cnt: '0' }] };
      if (sql.includes('INSERT INTO cloud_jobs')) {
        return { rowCount: 1, rows: [{ job_json: JSON.parse(String(params[10])) }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release: () => undefined,
  };
  const fakePool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
    connect: async () => fakeClient,
  } as unknown as PgPool;

  const scheduler = new PgJobScheduler({ pool: fakePool });
  const scope: JobScope = { tenantWorkspaceId: 'ws-1', userId: 'u-1', projectId: 'proj-1' };

  const accepted = await scheduler.accept(scope, sampleJob({ id: 'imp-1', kind: 'import' }), 'sub-1', 'digest-1', {});
  assert.equal(accepted.created, true);
  const insertCall = queries.find((q) => q.sql.includes('INSERT INTO cloud_jobs'));
  assert.ok(insertCall);
  assert.equal(insertCall.params[7], 'ffmpeg');

  const rawError = 'Command failed on /data/opentv/workspaces/ws1/p1/secret.mp4';
  const ok = await scheduler.finish(scope, '1', {
    job: sampleJob({
      id: 'imp-1',
      status: 'error',
      errorCode: 'MEDIA_INVALID' as WorkflowJob['errorCode'],
      error: rawError,
      message: rawError,
    }),
    result: { job: sampleJob({ id: 'imp-1', status: 'error', error: rawError, message: rawError }) },
  });
  assert.equal(ok, true);
  const finishCall = queries.find((q) => q.sql.includes('UPDATE cloud_jobs') && q.sql.includes('error_message'));
  assert.ok(finishCall);
  assert.doesNotMatch(String(finishCall.params[4]), /\/data\/opentv\/workspaces/);
  assert.doesNotMatch(String(finishCall.params[5]), /\/data\/opentv\/workspaces/);
  assert.equal(finishCall.params[6], 'MEDIA_INVALID');
  assert.doesNotMatch(String(finishCall.params[7]), /\/data\/opentv\/workspaces/);
  assert.match(String(finishCall.params[7]), /\[redacted\]/);
});

test('SSE /api/events suppresses missing-projectId broadcasts in hosted mode and closes on verifyActiveSession false', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-sse-'));
  let active = true;
  let verifyCalls = 0;
  const server = await createServer({
    projectsDir: path.join(dir, 'projects'),
    configPath: path.join(dir, 'config.json'),
    enableWatcher: false,
    writeRuntimeState: false,
    canAccessProject: (_req, projectId) => projectId === 'proj-a',
    cloud: {
      verifyActiveSession: async () => {
        verifyCalls++;
        return active;
      },
    },
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  t.mock.timers.enable({ apis: ['setInterval'] });
  const abortController = new AbortController();
  const res = await server.app.request('http://127.0.0.1/api/events?projectId=proj-a', {
    signal: abortController.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  const initial = await reader.read();
  assert.match(decoder.decode(initial.value), /event: connected/);

  // Broadcast without projectId must be suppressed in hosted mode; matching projectId must arrive.
  emitEvent({ type: 'account:updated' });
  emitEvent({ type: 'project:updated', projectId: 'proj-a', payload: { marker: 'allowed' } });
  const next = await reader.read();
  const nextText = decoder.decode(next.value);
  assert.doesNotMatch(nextText, /account:updated/);
  assert.match(nextText, /project:updated/);

  // Revoke session and advance timers 60s -> stream closes promptly after any buffered heartbeat pings.
  active = false;
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 20 && verifyCalls === 0; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(verifyCalls >= 1);
  let closed = false;
  for (let i = 0; i < 10; i++) {
    const chunk = await reader.read();
    if (chunk.done) {
      closed = true;
      break;
    }
    assert.equal(decoder.decode(chunk.value), ': ping\n\n');
  }
  assert.equal(closed, true);
});

test('remake readMultipartWithLimit streams to temp file without Buffer.concat and cleans up, and mounts hosted prefix', async (t) => {
  const source = await readFile(path.join(process.cwd(), 'server/remake/routes.ts'), 'utf8');
  assert.doesNotMatch(source, /Buffer\.concat\(/);
  assert.doesNotMatch(source, /const chunks: Buffer\[\]/);
  assert.match(source, /createWriteStream\(/);

  const beforeDirs = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('opentv-remake-upload-')));
  const boundary = 'streamtest';
  const payload = Buffer.from('hello-remake-stream-payload');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nTestTitle\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
    payload,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const parsed = await readMultipartWithLimit(new Request('http://127.0.0.1/api/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  }), true);
  assert.equal(parsed.fields.title, 'TestTitle');
  assert.equal(parsed.videoFile?.filename, 'clip.mp4');
  assert.deepEqual(parsed.videoFile?.buffer, payload);

  const afterDirs = (await readdir(tmpdir())).filter((n) => n.startsWith('opentv-remake-upload-') && !beforeDirs.has(n));
  assert.deepEqual(afterDirs, []);

  // Verify hosted prefix mount works directly via registerRemakeRoutes.
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-remake-mount-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = new Hono();
  registerRemakeRoutes(app, {
    hosted: true,
    store: new ProjectStore(path.join(dir, 'projects')),
    providers: {} as ProviderService,
    remakeService: { capabilities: async () => ({ maxUploadMb: 500 }) } as unknown as RemakeService,
    adaptService: {} as unknown as AdaptService,
  });
  const hostedRes = await app.request('http://127.0.0.1/api/opentv/remake/capabilities');
  assert.equal(hostedRes.status, 200);
  const hostedJson = (await hostedRes.json()) as { capabilities: { maxUploadMb: number } };
  assert.equal(hostedJson.capabilities.maxUploadMb, 500);

  // Verify mountLazyRemake routes both /api/remake/* and /api/opentv/remake/* including cold multipart guards.
  const lazyApp = new Hono();
  lazyApp.use('/api/*', guardApiRequests(true, ['http://127.0.0.1']));
  const lazyLoad = lazyRemake({
    hosted: true,
    store: new ProjectStore(path.join(dir, 'lazy-projects')),
    providers: {} as ProviderService,
  });
  mountLazyRemake(lazyApp, lazyLoad);
  const coldHosted = await lazyApp.request('http://127.0.0.1/api/opentv/remake/capabilities');
  assert.equal(coldHosted.status, 200);
  const coldStandalone = await lazyApp.request('http://127.0.0.1/api/remake/capabilities');
  assert.equal(coldStandalone.status, 200);
  const coldMultipart = await lazyApp.request('http://127.0.0.1/api/opentv/remake/adapt/analyze', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=empty', origin: 'http://127.0.0.1' },
    body: '--empty--\r\n',
  });
  assert.notEqual(coldMultipart.status, 415);
  await lazyLoad.close();
});

test('interactive video-synth uses spawnManaged and exporter streams ZIP via compressedStream', async (t) => {
  const synthSrc = await readFile(path.join(process.cwd(), 'server/interactive/video-synth.ts'), 'utf8');
  assert.match(synthSrc, /spawnManaged/);
  assert.doesNotMatch(synthSrc, /from 'node:child_process'/);

  const exporterSrc = await readFile(path.join(process.cwd(), 'server/interactive/exporter.ts'), 'utf8');
  assert.doesNotMatch(exporterSrc, /generateAsync\(/);
  assert.match(exporterSrc, /compressedStream\(/);

  const routesSrc = await readFile(path.join(process.cwd(), 'server/interactive/routes.ts'), 'utf8');
  assert.doesNotMatch(routesSrc, /\bexportInteractiveStory\(/);
  assert.match(routesSrc, /\bexportInteractiveStoryToFile\(/);
  const mcpInteractiveSrc = await readFile(path.join(process.cwd(), 'server/mcp/interactive-tools.ts'), 'utf8');
  assert.doesNotMatch(mcpInteractiveSrc, /\bexportInteractiveStory\(/);
  assert.match(mcpInteractiveSrc, /\bexportInteractiveStoryToFile\(/);

  // Pre-aborted signal rejects before starting ffmpeg.
  await assert.rejects(
    () => synthesizeStoryVideos({
      projectDir: tmpdir(),
      story: { id: 'story-1', schemaVersion: 1, storyVersion: 1, projectId: 'p1', title: 'T', aspectRatio: '16:9', startNodeId: 'n1', variables: [], nodes: [] } as unknown as InteractiveStoryDocument,
      signal: AbortSignal.abort(new Error('stopped')),
    }),
    /stopped/,
  );

  // Verify streaming export produces a valid ZIP archive.
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-iexport-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project } = await store.createProject({ name: 'InteractiveExport', kind: 'short-drama', aspectRatio: '9:16' });
  const now = new Date().toISOString();
  const story: InteractiveStoryDocument = {
    schemaVersion: 1,
    storyVersion: 1,
    id: 'story-stream-1',
    projectId: project.id,
    title: 'Stream Story',
    aspectRatio: '9:16',
    startNodeId: 'n1',
    variables: [],
    createdAt: now,
    updatedAt: now,
    nodes: [{
      id: 'n1',
      code: '01',
      title: 'Intro',
      role: 'ending',
      position: { x: 0, y: 0 },
      media: { kind: 'placeholder', durationMs: 3000 },
      choices: [],
      events: [],
      ending: { id: 'end1', title: 'End', kind: 'neutral' },
    }],
  };
  const streamed = await streamInteractiveStoryExport(store, story, { format: 'zip', allowPlaceholders: true });
  const chunks: Buffer[] = [];
  for await (const chunk of streamed.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const zip = await JSZip.loadAsync(Buffer.concat(chunks));
  assert.ok(zip.file('index.html'));
  assert.ok(zip.file('story.json'));
  assert.ok(zip.file('README.txt'));

  const buffered = await exportInteractiveStory(store, story, { format: 'zip', allowPlaceholders: true });
  const zip2 = await JSZip.loadAsync(buffered.buffer);
  assert.ok(zip2.file('index.html'));
  assert.equal(buffered.summary.sizeBytes, buffered.buffer.length);
});

test('sculta honors OPENTV_SCULTA_BIN and refuses npx fallback when disabled or maas-only', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-sculta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project } = await store.createProject({ name: 'ScultaGuard', kind: 'short-drama', aspectRatio: '16:9' });
  const fakeGlb = path.join(project.rootDir, 'assets/3d/test.glb');
  await mkdir(path.dirname(fakeGlb), { recursive: true });
  await writeFile(fakeGlb, 'glTF');
  // Put a fake npx binary in PATH to ensure npx is never selected when disabled.
  await writeFile(path.join(dir, 'npx'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  // 1. Explicit OPENTV_SCULTA_BIN pointing to a missing binary fails cleanly without npx fallback.
  const missingEnv = { OPENTV_SCULTA_BIN: path.join(dir, 'does-not-exist'), PATH: dir };
  await assert.rejects(
    () => buildScultaAsset(store, project.id, { code: 'box()' }, missingEnv),
    /OPENTV_SCULTA_BIN/,
  );

  // 2. OPENTV_DISABLE_NPX_SCULTA=1 and OPENTV_PROVIDER_MODE=maas-only block npx fallback.
  for (const env of [
    { OPENTV_DISABLE_NPX_SCULTA: '1', PATH: dir },
    { OPENTV_PROVIDER_MODE: 'maas-only', PATH: dir },
  ]) {
    const status = await getScultaStatus(env);
    assert.notEqual(status.mode, 'npx');
    assert.equal(status.npxAvailable, false);
    if (!status.available) {
      assert.equal(status.mode, 'missing');
      await assert.rejects(
        () => buildScultaAsset(store, project.id, { code: 'box()' }, env),
        /npx download is disabled/,
      );
      await assert.rejects(
        () => renderScultaGlbView(store, project.id, { glbRelativePath: 'assets/3d/test.glb' }, env),
        /npx download is disabled/,
      );
    }
  }

  // 3. runSubprocess receives the caller-injected env rather than process.env fallback.
  // Use a non-OPENTV_ key because buildExternalAgentEnv strips OPENTV_* prefixes.
  const injectedOut = path.join(dir, 'injected-env.txt');
  await writeFile(path.join(project.rootDir, 'eval'), `
    const fs = require('node:fs');
    const out = process.argv[process.argv.indexOf('--out') + 1];
    fs.writeFileSync(${JSON.stringify(injectedOut)}, process.env.SCULTA_TEST_INJECTED_ENV || '');
    fs.writeFileSync(out, 'glTF');
  `);
  await buildScultaAsset(
    store,
    project.id,
    { code: 'box()' },
    { SCULTA_BIN: process.execPath, SCULTA_TEST_INJECTED_ENV: 'injected-ok' },
  );
  assert.equal(await readFile(injectedOut, 'utf8'), 'injected-ok');
});

test('skills catalog check rejects uncataloged SKILL.md directories outside staticOnlySkillDirs', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'opentv-p1-skills-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(DEFAULT_SKILLS_DIR, dir, { recursive: true });
  const rogueDir = path.join(dir, 'rogue-uncataloged-skill');
  await mkdir(rogueDir, { recursive: true });
  await writeFile(path.join(rogueDir, 'SKILL.md'), '---\nname: rogue-uncataloged-skill\ndescription: Unregistered skill fixture for parity check.\n---\n# Rogue\n');
  const res = await validateRepositorySkillCatalog(dir);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes('rogue-uncataloged-skill')));
  }
});
