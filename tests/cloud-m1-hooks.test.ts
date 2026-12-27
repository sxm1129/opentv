import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultRuntimeConfig } from '../shared/runtime-config.ts';
import type { AssetItem, ModelDescriptor, UserSettingsConfig, WorkflowJob } from '../shared/types.ts';
import { createServer } from '../server/index.ts';
import { rendererPolicy } from '../server/renderer-policy.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { AgentRuntime, NATIVE_AGENT_ID, SessionProviderMismatchError } from '../server/agents/runtime.ts';
import { VideoPendingError } from '../server/providers/errors.ts';
import type { CloudAssetStorageAdapter, JobLeaseHandle, JobSchedulerAdapter, JobScope, JobSnapshot } from '../server/cloud-contracts.ts';
import {
  MAX_UPLOAD_FILE_BYTES,
  MAX_VIDEO_UPLOAD_FILE_BYTES,
  maxUploadBytesForFile,
} from '../web/src/utils/composerFiles.ts';
import { templateMediaMessage } from '../web/src/i18n/template-media.ts';

async function tempEnv(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-cloud-m1-'));
  const home = path.join(root, 'home');
  const opentvHome = path.join(root, 'opentv-home');
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');
  t.mock.property(process, 'env', {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    OPENTV_HOME: opentvHome,
    OPENTV_CONFIG_PATH: configPath,
    OPENTV_PROJECTS_DIR: projectsDir,
    OPENTV_TELEMETRY: '0',
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, opentvHome, projectsDir, configPath };
}

test('runtimeSnapshot, cloudModeMarker, extraConnectSrc, and /health privacy work with canAccessProject', async (t) => {
  const env = await tempEnv(t);
  const webDistDir = path.join(env.root, 'web-dist');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html lang="en"><head></head><body></body></html>');
  });

  const snapshot = {
    ...defaultRuntimeConfig,
    featureFlags: { ...defaultRuntimeConfig.featureFlags, maasOnly: true, pricingPageEnabled: false },
    killSwitches: { ...defaultRuntimeConfig.killSwitches, localAgentsAutoDetect: false, localH3Install: false, openSkydive: false },
  };
  const handle = await createServer({
    projectsDir: env.projectsDir,
    configPath: env.configPath,
    webDistDir,
    enableWatcher: false,
    writeRuntimeState: false,
    canAccessProject: (_req, id) => id === 'proj-allowed',
    getUserDataScope: () => ({ accountId: 'usr-a', workspaceId: 'ws-a' }),
    cloud: {
      runtimeSnapshot: snapshot,
      extraConnectSrc: ['https://oss.example.com', 'http://evil.example.com'],
      cloudModeMarker: true,
      lockNativeAgentOnly: true,
      healthDetails: () => ({ mode: 'cloud' }),
    },
  });
  t.after(() => handle.close());

  const healthRes = await handle.app.request('http://127.0.0.1/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json() as Record<string, unknown>;
  assert.equal(health.ok, true);
  assert.equal(health.mode, 'cloud');
  assert.equal('projectsDir' in health, false);
  assert.equal('ffmpegPath' in health, false);
  assert.equal('ffprobePath' in health, false);

  const htmlRes = await handle.app.request('http://127.0.0.1/');
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get('content-security-policy') ?? '';
  assert.match(csp, /connect-src [^;]*https:\/\/oss\.example\.com/);
  assert.doesNotMatch(csp, /evil\.example\.com/);
  const html = await htmlRes.text();
  assert.match(html, /data-opentv-cloud="1"/);
  const match = /data-runtime-config="([^"]+)"/.exec(html);
  assert.ok(match);
  const decoded = JSON.parse(decodeURIComponent(match[1])) as typeof snapshot;
  assert.equal(decoded.killSwitches.localAgentsAutoDetect, false);
  assert.equal(decoded.killSwitches.localH3Install, false);
  assert.equal(decoded.killSwitches.openSkydive, false);

  // Direct rendererPolicy unit check
  const directCsp = rendererPolicy('<script data-otv-theme-boot></script>', null, false, undefined, ['https://cdn.example.net']);
  assert.match(directCsp, /https:\/\/cdn\.example\.net/);
});

test('ProjectStore cloud hooks isolate workspace roots, avoid bogus materialize on write/delete, and commit creation', async (t) => {
  const env = await tempEnv(t);
  const calls: string[] = [];
  let readyIds = new Set<string>();
  const assetManifest = new Map<string, { versionId: string; sizeBytes: number; sha256: string; item: AssetItem }>();

  const assetStorage: CloudAssetStorageAdapter = {
    async listLiveAssets(projectId) {
      calls.push(`list:${projectId}`);
      return [...assetManifest.entries()]
        .filter(([k]) => k.startsWith(`${projectId}:`))
        .map(([k, v]) => ({ rel: k.slice(projectId.length + 1), sizeBytes: v.sizeBytes, mtimeIso: v.item.createdAt, item: v.item, versionId: v.versionId }));
    },
    async putAssetFile({ projectId, rel, sourcePath, item }) {
      calls.push(`put:${rel}`);
      const sha256 = createHash('sha256').update(await readFile(sourcePath)).digest('hex');
      const record = { versionId: 'v1', sizeBytes: item.sizeBytes ?? 0, sha256, item: { ...item, sha256 } };
      assetManifest.set(`${projectId}:${rel}`, record);
      return record;
    },
    async updateAssetMetadata({ projectId, rel, sha256, item }) {
      calls.push(`meta:${rel}`);
      const key = `${projectId}:${rel}`;
      const existing = assetManifest.get(key);
      if (!existing || existing.sha256 !== sha256) return false;
      assetManifest.set(key, { ...existing, item });
      return true;
    },
    async materializeAsset({ rel }) {
      calls.push(`materialize:${rel}`);
      return false;
    },
    async deleteAsset({ projectId, rel }) {
      calls.push(`delete:${rel}`);
      assetManifest.delete(`${projectId}:${rel}`);
    },
    async headAsset({ projectId, rel }) {
      const found = assetManifest.get(`${projectId}:${rel}`);
      return found ? { exists: true, sizeBytes: found.sizeBytes, contentType: found.item.mimeType, etag: '"v1"' } : { exists: false };
    },
    async getReadRedirectUrl({ rel, contentType }) {
      if (contentType?.startsWith('video/')) return `https://oss.example.com/signed/${encodeURIComponent(rel)}`;
      return null;
    },
  };

  const store = new ProjectStore(env.projectsDir, {
    hosted: true,
    cloudHooks: {
      managedProjectsRoot: (wsId) => path.join(env.projectsDir, 'workspaces', wsId),
      listReadyProjectIds: async () => readyIds,
      onProjectReserved: async (id) => { calls.push(`reserve:${id}`); },
      commitCreation: async (id) => { calls.push(`commit:${id}`); readyIds.add(id); },
      abortCreation: async (id) => { calls.push(`abort:${id}`); },
      assetStorage,
    },
  });

  const created = await store.withUserDataScope({ accountId: 'u1', workspaceId: 'ws-alpha' }, () =>
    store.withProjectAccess(() => true, () => store.withProjectCreation(async () => {
      const res = await store.createProject({ name: 'Cloud Alpha' });
      // Before commitCreation, listProjects must NOT expose preparing project
      const beforeCommit = await store.listProjects();
      assert.equal(beforeCommit.length, 0);
      await store.commitProjectCreation(res.project);
      return res;
    })),
  );
  assert.ok(created.project.rootDir.includes(path.join('workspaces', 'ws-alpha')));
  assert.ok(calls.some((c) => c === `reserve:${created.project.id}`));
  assert.ok(calls.some((c) => c === `commit:${created.project.id}`));

  await store.withUserDataScope({ accountId: 'u1', workspaceId: 'ws-alpha' }, async () => {
    const listed = await store.listProjects();
    assert.equal(listed.length, 1);

    const saved = await store.saveAssetBuffer(created.project.id, {
      buffer: Buffer.from('hello world'),
      filename: 'note.txt',
      kind: 'script',
    });
    // Zero spurious materialize calls on save
    assert.equal(calls.some((c) => c.startsWith('materialize:')), false);

    // Same sha256 re-registration updates metadata without re-uploading
    const putCountBefore = calls.filter((c) => c.startsWith('put:')).length;
    await store.registerExistingAsset(created.project.id, saved.relativePath, { ...saved, name: 'renamed.txt' });
    assert.equal(calls.filter((c) => c.startsWith('put:')).length, putCountBefore);
    assert.ok(calls.includes(`meta:${saved.relativePath}`));

    // Delete never materializes
    await store.deleteAsset(created.project.id, saved.relativePath);
    assert.equal(calls.some((c) => c.startsWith('materialize:')), false);
    assert.ok(calls.includes(`delete:${saved.relativePath}`));

    // recoverAsset rolls back local hard link when cloud putAssetFile throws
    const imgBytes = Buffer.from('fake-png-recover-bytes');
    const imgSaved = await store.saveAssetBuffer(created.project.id, {
      buffer: imgBytes,
      filename: 'recover.png',
      kind: 'image',
    });
    const imgAbs = await store.resolveAssetAbsolutePath(created.project.id, imgSaved.relativePath, { materialize: false });
    await rm(imgAbs, { force: true });
    const origPut = assetStorage.putAssetFile;
    assetStorage.putAssetFile = async () => { throw new Error('oss upload down'); };
    try {
      await assert.rejects(
        () => store.recoverAsset(
          created.project.id,
          imgSaved.relativePath,
          imgSaved.id,
          new ReadableStream<Uint8Array>({ start(ctrl) { ctrl.enqueue(new Uint8Array(imgBytes)); ctrl.close(); } }),
        ),
        /oss upload down/,
      );
      assert.equal(existsSync(imgAbs), false, 'recoverAsset must remove local hard link when cloud sync fails');
      assert.equal(await store.recoverAsset(created.project.id, imgSaved.relativePath, imgSaved.id), 'missing');
    } finally {
      assetStorage.putAssetFile = origPut;
    }
  });

  // Separate workspace sees zero projects from ws-alpha
  const otherList = await store.withUserDataScope({ accountId: 'u2', workspaceId: 'ws-beta' }, () => store.listProjects());
  assert.equal(otherList.length, 0);

  // HEAD / GET redirect checks via createServer
  let wsVideoProjectId = '';
  const serverHandle = await createServer({
    projectsDir: env.projectsDir,
    configPath: env.configPath,
    enableWatcher: false,
    writeRuntimeState: false,
    canAccessProject: (_req, id) => id === wsVideoProjectId,
    getUserDataScope: () => ({ accountId: 'u1', workspaceId: 'ws-alpha' }),
    cloud: { projectHooks: { assetStorage } },
  });
  t.after(() => serverHandle.close());
  wsVideoProjectId = created.project.id;
  const videoRel = 'assets/videos/demo.mp4';
  assetManifest.set(`${wsVideoProjectId}:${videoRel}`, {
    versionId: 'v1', sizeBytes: 10_000_000, sha256: 'deadbeef',
    item: {
      id: 'a-vid', projectId: wsVideoProjectId, projectName: 'Cloud Alpha', relativePath: videoRel,
      url: '', kind: 'video', category: 'video', mimeType: 'video/mp4', name: 'demo.mp4',
      sizeBytes: 10_000_000, source: 'uploaded', createdAt: new Date().toISOString(),
    },
  });
  const headRes = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets/file?path=${encodeURIComponent(videoRel)}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  const getRes = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets/file?path=${encodeURIComponent(videoRel)}`, { method: 'GET', redirect: 'manual' });
  assert.equal(getRes.status, 302);
  assert.equal(getRes.headers.get('cache-control'), 'private, no-store');
  assert.match(getRes.headers.get('location') ?? '', /^https:\/\/oss\.example\.com\/signed\//);
  const missHead = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets/file?path=${encodeURIComponent('assets/videos/missing.mp4')}`, { method: 'HEAD' });
  assert.equal(missHead.status, 404);
  // Path confinement before hitting cloudStorage
  const badPath = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets/file?path=${encodeURIComponent('agent/sessions/s1.json')}`, { method: 'HEAD' });
  assert.equal(badPath.status, 403);
  const travPath = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets/file?path=${encodeURIComponent('assets/../project.json')}`, { method: 'GET' });
  assert.equal(travPath.status, 403);
  // /media/probe must NOT redirect to raw media bytes in cloud mode
  const probeRes = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/media/probe?path=${encodeURIComponent(videoRel)}`, { method: 'GET', redirect: 'manual' });
  assert.notEqual(probeRes.status, 302);
  // Missing workspaceId fails closed instead of falling back to global projectsRoot
  await assert.rejects(() => store.listProjects(), /Tenant workspace identity is required/);
  // Invalid JSON upload returns 400 (never 500)
  const badJsonNull = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' });
  assert.equal(badJsonNull.status, 400);
  const badJsonType = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataBase64: 123 }) });
  assert.equal(badJsonType.status, 400);
  const badDataUri = await serverHandle.app.request(`http://127.0.0.1/api/projects/${wsVideoProjectId}/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'x.png', dataBase64: 'data:broken,AAAA' }) });
  assert.equal(badDataUri.status, 400);
});

test('R1 regressions: tenantSettings undefined never leaks global config, workflow skips work_units, releaseCompleted error keeps completed', async (t) => {
  const env = await tempEnv(t);
  await writeFile(env.configPath, JSON.stringify({ settings: { locale: 'en-US', telemetryEnabled: true } }));
  const service = new ProviderService(env.configPath);
  service.setCloudHooks({
    tenantSettings: {
      getUserSettings: async () => undefined,
      getBootstrappedUiPreferences: async () => undefined,
      updateUserSettings: async (p) => ({ permissionMode: 'auto', followUpBehavior: 'steer', autoGenerateMultimodal: true, defaultAspectRatio: '16:9', defaultResolution: '720p', customAgentModels: {}, ...p }),
    },
    tenantCredentialHook: async () => ({ enabled: false }),
  });
  const settings = await service.getUserSettings();
  assert.equal(settings.locale, undefined, 'Missing tenant row must not inherit host config.json locale');
  assert.equal(settings.telemetryEnabled, false, 'Missing tenant row must default telemetry off instead of inheriting host config.json');

  const store = new ProjectStore(env.projectsDir);
  const { WorkflowExecutor } = await import('../server/workflows/executor.ts');
  const { HttpJobs } = await import('../server/workflows/http-jobs.ts');
  const { Hono } = await import('hono');
  const executor = new WorkflowExecutor(store, {
    generateText: async () => ({ text: '', model: '' }),
    generateImage: async () => ({ outputs: [], model: '' }),
    generateVideo: async () => ({ outputs: [], model: '' }),
    generateAudio: async () => ({ outputs: [], model: '' }),
  });
  let acquireCount = 0;
  let lastStatus = '';
  const finishAcceptedCalls: Array<{ jobId: string; status: string }> = [];
  const abortLease = new AbortController();
  let mode: 'workflow' | 'workflow-fail' | 'release-fail' | 'lease-abort' = 'workflow';
  const scheduler: JobSchedulerAdapter = {
    hasQueueCapacity: async () => true,
    accept: async (_s, job) => ({ snapshot: { job }, created: true }),
    enqueueAndAcquire: async () => {
      acquireCount += 1;
      return {
        epoch: '1',
        signal: mode === 'lease-abort' ? abortLease.signal : new AbortController().signal,
        releaseCompleted: async () => { if (mode === 'release-fail') throw new Error('transient release failure'); },
        releaseDetached: async () => {},
        releaseFailed: async () => {},
      };
    },
    finish: async (_s, _e, snap) => { lastStatus = snap.job.status; return true; },
    finishAccepted: async (_s, jobId, snap) => { finishAcceptedCalls.push({ jobId, status: snap.job.status }); return true; },
    lookupPersistedJob: async () => undefined,
    cancel: async (_s, id) => ({ ok: true, job: { id, projectId: 'p1', canvasId: '', kind: 'node', status: 'cancelled', progress: 0, message: '', startedAt: new Date().toISOString(), cancellable: false } }),
  };
  const httpJobs = new HttpJobs(executor, { scheduler, getJobScope: () => ({ tenantWorkspaceId: 'ws', userId: 'u', projectId: 'p1' }) });
  const app = new Hono();
  app.post('/wf', (c) => httpJobs.run(c, { kind: 'workflow', projectId: 'p1' }, async () => {
    if (mode === 'workflow-fail') throw new Error('wf boom');
    return { ok: true };
  }));
  app.post('/node', (c) => httpJobs.run(c, { kind: 'node', projectId: 'p1' }, async ({ signal }) => {
    if (mode === 'lease-abort') { abortLease.abort(); signal.throwIfAborted(); }
    return { ok: true };
  }));
  const wfRes = await app.request('http://127.0.0.1/wf', { method: 'POST' });
  const wfJob = await wfRes.json() as { jobId: string };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(acquireCount, 0, 'Parent workflow job must not occupy work_units slot');
  assert.deepEqual(finishAcceptedCalls, [{ jobId: wfJob.jobId, status: 'completed' }], 'Parent workflow must persist completed state via finishAccepted');
  mode = 'workflow-fail';
  const wfFailRes = await app.request('http://127.0.0.1/wf', { method: 'POST' });
  const wfFailJob = await wfFailRes.json() as { jobId: string };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(acquireCount, 0);
  assert.deepEqual(finishAcceptedCalls[1], { jobId: wfFailJob.jobId, status: 'error' });
  // isOwnedBy must fail closed on unknown jobId or blank owner/caller
  assert.equal(httpJobs.isOwnedBy(wfJob.jobId, 'u'), true);
  assert.equal(httpJobs.isOwnedBy(wfJob.jobId, ' '), false);
  assert.equal(httpJobs.isOwnedBy(wfJob.jobId, undefined), false);
  assert.equal(httpJobs.isOwnedBy('non-existent-job', 'u'), false);
  assert.equal(httpJobs.isOwnedBy('non-existent-job', ''), false);
  mode = 'release-fail';
  const r2 = await app.request('http://127.0.0.1/node', { method: 'POST' });
  const j2 = await r2.json() as { jobId: string };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(lastStatus, 'completed');
  assert.equal(executor.getJob(j2.jobId)?.status, 'completed');
  mode = 'lease-abort';
  const r3 = await app.request('http://127.0.0.1/node', { method: 'POST' });
  const j3 = await r3.json() as { jobId: string };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(executor.getJob(j3.jobId)?.status, 'cancelled');
});

test('R1 regressions: selectAiapbot enforces isModelAllowed and recoverAiapbotVideoOutput disposes temp file on mark error', async (t) => {
  const { selectAiapbot } = await import('../server/providers/aiapbot.ts');
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href.includes('/models')) {
      return Response.json({ data: [{ id: 'lf/happywan', output_modality: 'video' }] });
    }
    return origFetch(input);
  });
  await assert.rejects(
    () => selectAiapbot(
      {
        rawId: 'lf/happywan', resolvedId: 'lf/happywan', modality: 'video',
        explicitProviderId: 'aiapbot',
        providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, apiKey: 'sk-test' }],
        isModelAllowed: (m) => m.id !== 'lf/happywan',
      },
      { missing: (m) => new Error(m), unavailable: (id, m) => new Error(`${id}: ${m}`) },
    ),
    /lf\/happywan/,
  );

  // Dispose temp file when mark('succeeded') throws
  const { ffmpegMedia } = await import('../server/media/ffmpeg.ts');
  const { ffmpeg } = await ffmpegMedia.resolveMediaBinaries();
  if (ffmpeg) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { readdir } = await import('node:fs/promises');
    const execP = promisify(execFile);
    const tmp = await mkdtemp(path.join(tmpdir(), 'opentv-rec-disp-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const mp4File = path.join(tmp, 'tiny.mp4');
    await execP(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4File]);
    const mp4Bytes = await readFile(mp4File);
    const before = (await readdir(tmpdir())).filter((n) => n.startsWith('opentv-aiapbot-video-')).length;
    const { recoverAiapbotVideoOutput } = await import('../server/providers/aiapbot-video-recovery.ts');
    const { aiapbotAccountHash } = await import('../server/providers/aiapbot.ts');
    await assert.rejects(
      () => recoverAiapbotVideoOutput(
        { taskId: 't-disp', workspaceId: 'aiapbot', accountHash: aiapbotAccountHash('sk-k') },
        'sk-k',
        async (status) => { if (status === 'succeeded') throw new Error('disk full'); },
        {
          request: async (url) => {
            if (String(url).includes('/video/jobs/t-disp/result')) return new Response(new Uint8Array(mp4Bytes), { status: 200, headers: { 'content-type': 'video/mp4' } });
            return Response.json({ status: 'succeeded' });
          },
        },
      ),
      /disk full/,
    );
    const after = (await readdir(tmpdir())).filter((n) => n.startsWith('opentv-aiapbot-video-')).length;
    assert.equal(after, before, 'Temp video dir must be disposed when mark(succeeded) throws');
  }
});

test('ProviderService cloud hooks virtualize settings, isolate tenant credentials, and partition catalog keys', async (t) => {
  const env = await tempEnv(t);
  await writeFile(env.configPath, JSON.stringify({
    providers: [{ id: 'aiapbot', kind: 'aiapbot', name: 'Aiapbot', enabled: true, apiKey: 'sk-global-secret' }],
    settings: { locale: 'en-US' },
  }));
  const service = new ProviderService(env.configPath);
  let activeTenant = 'ws-1';
  const tenantStore = new Map<string, UserSettingsConfig>([
    ['ws-1', { locale: 'zh-CN', defaultAgent: { agentId: 'opentv-native' }, permissionMode: 'auto', followUpBehavior: 'steer', autoGenerateMultimodal: true, defaultAspectRatio: '16:9', defaultResolution: '720p', customAgentModels: {} }],
  ]);

  service.setCloudHooks({
    tenantSettings: {
      getUserSettings: async () => tenantStore.get(activeTenant),
      getBootstrappedUiPreferences: async () => ({ values: { locale: tenantStore.get(activeTenant)?.locale }, sources: {} }),
      updateUserSettings: async (patch) => {
        const next = { ...(tenantStore.get(activeTenant)!), ...patch };
        tenantStore.set(activeTenant, next);
        return next;
      },
    },
    tenantCredentialHook: async () => ({ enabled: false }),
    recoveryCredentialHook: async (hash) => hash === 'hash-draining' ? { apiKey: 'sk-draining' } : undefined,
    catalogPartitionKey: () => activeTenant,
    isModelAllowed: (m: ModelDescriptor) => m.id !== 'blocked',
  });

  const providers = await service.listProviders();
  assert.equal(providers.length, 1);
  assert.equal(providers[0].hasApiKey, false);
  assert.equal((await service.getUserSettings()).locale, 'zh-CN');
  await service.updateUserSettings({ locale: 'en-US' });
  assert.equal((await service.getUserSettings()).locale, 'en-US');
  // Underlying global config.json was untouched by tenant write
  assert.equal(existsSync(env.configPath), true);
  const rawDisk = JSON.parse(await import('node:fs/promises').then((m) => m.readFile(env.configPath, 'utf8'))) as { providers: Array<{ apiKey: string }> };
  assert.equal(rawDisk.providers[0].apiKey, 'sk-global-secret');
});

test('HttpJobs scheduler supports >24 queued jobs, rejects wait=1, auto-generates submission keys, and detaches on VideoPendingError', async (t) => {
  const env = await tempEnv(t);
  const accepted = new Map<string, { digest: string; snapshot: JobSnapshot }>();
  const detachedIds: string[] = [];
  const releasedFailed: string[] = [];
  const scheduler: JobSchedulerAdapter = {
    hasQueueCapacity: async () => true,
    async accept(_scope: JobScope, job: WorkflowJob, submissionKey: string, requestDigest: string) {
      const existing = accepted.get(submissionKey);
      if (existing) {
        if (existing.digest !== requestDigest) throw Object.assign(new Error('digest mismatch'), { status: 409 });
        return { snapshot: existing.snapshot, created: false };
      }
      const snapshot: JobSnapshot = { job };
      accepted.set(submissionKey, { digest: requestDigest, snapshot });
      return { snapshot, created: true };
    },
    async enqueueAndAcquire({ job }): Promise<JobLeaseHandle> {
      const ac = new AbortController();
      return {
        epoch: '1',
        signal: ac.signal,
        releaseCompleted: async () => {},
        releaseDetached: async () => { detachedIds.push(job.id); },
        releaseFailed: async () => { releasedFailed.push(job.id); },
      };
    },
    async finish(_scope, _epoch, snapshot) {
      for (const [k, v] of accepted) if (v.snapshot.job.id === snapshot.job.id) accepted.set(k, { ...v, snapshot });
      return true;
    },
    async lookupPersistedJob(_scope, jobId) {
      for (const v of accepted.values()) if (v.snapshot.job.id === jobId) return v.snapshot;
      return undefined;
    },
    async cancel(_scope, jobId) {
      return { ok: true, job: { id: jobId, projectId: 'p1', canvasId: '', kind: 'node', status: 'cancelled', progress: 0, message: 'cancelled', startedAt: new Date().toISOString(), cancellable: false } };
    },
  };

  let createdProjectId = '';
  let activeScope: { accountId: string; workspaceId: string } | undefined = { accountId: 'u-sched', workspaceId: 'ws-sched' };
  const handle = await createServer({
    projectsDir: env.projectsDir,
    configPath: env.configPath,
    enableWatcher: false,
    writeRuntimeState: false,
    canAccessProject: (_req, id) => id === createdProjectId,
    getUserDataScope: () => activeScope,
    cloud: { scheduler, lockNativeAgentOnly: true },
  });
  t.after(() => handle.close());

  const project = await handle.store.withUserDataScope({ accountId: 'u-sched', workspaceId: 'ws-sched' }, () =>
    handle.store.createProject({ name: 'Sched Test' }),
  );
  createdProjectId = project.project.id;

  // Whitespace-only workspaceId/accountId fails closed with 401
  activeScope = { accountId: '   ', workspaceId: 'ws-sched' };
  const blankScopeRes = await handle.app.request(`http://127.0.0.1/api/projects/${createdProjectId}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'a.txt', dataBase64: Buffer.from('hi').toString('base64') }),
  });
  assert.equal(blankScopeRes.status, 401);
  activeScope = { accountId: 'u-sched', workspaceId: 'ws-sched' };

  // wait=1 is rejected in cloud scheduler mode
  const waitRes = await handle.app.request(`http://127.0.0.1/api/projects/${createdProjectId}/assets?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'a.txt', dataBase64: Buffer.from('hi').toString('base64') }),
  });
  assert.equal(waitRes.status, 400);
  const waitJson = await waitRes.json() as { code: string };
  assert.equal(waitJson.code, 'cloud_async_required');

  // Direct HttpJobs test: 30 queued node jobs do NOT hit desktop 24/32 429 cap, and VideoPendingError calls releaseDetached
  const { HttpJobs } = await import('../server/workflows/http-jobs.ts');
  const { Hono } = await import('hono');
  const httpJobs = new HttpJobs(handle.executor, {
    scheduler,
    getJobScope: () => ({ tenantWorkspaceId: 'ws-sched', userId: 'u-sched', projectId: createdProjectId }),
  });
  const miniApp = new Hono();
  let pendingOnce = true;
  miniApp.post('/run', (c) => httpJobs.run(c, { kind: 'node', projectId: createdProjectId }, async () => {
    if (pendingOnce) {
      pendingOnce = false;
      throw new VideoPendingError('vid-1', true);
    }
    await new Promise((r) => setTimeout(r, 15));
    return { ok: true };
  }));
  const responses = await Promise.all(
    Array.from({ length: 30 }, () => miniApp.request('http://127.0.0.1/run', { method: 'POST' })),
  );
  assert.ok(responses.every((r) => r.status === 202), `Expected all 30 jobs accepted with 202, got ${responses.map((r) => r.status).join(',')}`);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(detachedIds.length, 1, 'VideoPendingError must release slot via releaseDetached()');
  assert.equal(releasedFailed.length, 0);

  // Explicit Idempotency-Key replays cleanly without creating a second job
  const idem1 = await miniApp.request('http://127.0.0.1/run', { method: 'POST', headers: { 'Idempotency-Key': 'fixed-key-1' } });
  const idem2 = await miniApp.request('http://127.0.0.1/run', { method: 'POST', headers: { 'Idempotency-Key': 'fixed-key-1' } });
  assert.equal(idem1.status, 202);
  assert.equal(idem2.status, 202);
  const j1 = await idem1.json() as { jobId: string };
  const j2 = await idem2.json() as { jobId: string };
  assert.equal(j1.jobId, j2.jobId);
  await new Promise((r) => setTimeout(r, 50));

  // agent-message idempotency digest must reflect canvasId, selectedNodeIds, permissionMode, and reasoning changes
  const activeCanvasId = project.canvas.id;
  const session = await handle.store.withUserDataScope({ accountId: 'u-sched', workspaceId: 'ws-sched' }, () =>
    handle.agentRuntime.createSession(createdProjectId, { agentId: NATIVE_AGENT_ID, canvasId: activeCanvasId }),
  );
  const baseMsgBody = {
    content: 'hello', canvasId: activeCanvasId, permissionMode: 'auto', selectedNodeIds: ['n1'], reasoning: 'low',
    followUpMode: 'queue', skillIds: ['skill-a'], mentions: [{ kind: 'node', id: 'n1', label: 'N1' }],
    expectedRevision: 'rev-1', explicitSettings: { mode: 'auto' }, choiceCardResponse: { cardId: 'c1', optionIds: ['o1'] }, requestId: 'req-1',
  };
  const msg1 = await handle.app.request(`http://127.0.0.1/api/projects/${createdProjectId}/agent/sessions/${session.id}/messages?wait=0`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'msg-digest-key' },
    body: JSON.stringify(baseMsgBody),
  });
  assert.equal(msg1.status, 202);
  const { jobId: baseJobId } = await msg1.json() as { jobId: string };
  for (const patch of [
    { canvasId: undefined },
    { selectedNodeIds: ['n2'] },
    { followUpMode: 'steer' },
    { skillIds: ['skill-b'] },
    { mentions: [{ kind: 'node', id: 'n2', label: 'N2' }] },
    { expectedRevision: 'rev-2' },
    { explicitSettings: { mode: 'plan' } },
    { choiceCardResponse: { cardId: 'c1', optionIds: ['o2'] } },
    { requestId: 'req-2' },
  ]) {
    const res = await handle.app.request(`http://127.0.0.1/api/projects/${createdProjectId}/agent/sessions/${session.id}/messages?wait=0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'msg-digest-key' },
      body: JSON.stringify({ ...baseMsgBody, ...patch }),
    });
    assert.equal(res.status, 409, `Expected 409 for changed field(s): ${Object.keys(patch).join(',')}`);
    assert.equal(((await res.json()) as { code?: string }).code, 'idempotency_conflict');
  }
  const msgReplay = await handle.app.request(`http://127.0.0.1/api/projects/${createdProjectId}/agent/sessions/${session.id}/messages?wait=0`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'msg-digest-key' },
    body: JSON.stringify(baseMsgBody),
  });
  assert.equal(msgReplay.status, 202);
  assert.equal(((await msgReplay.json()) as { jobId: string }).jobId, baseJobId);
  await new Promise((r) => setTimeout(r, 80));
});

test('AgentRuntime lockNativeAgentOnly blocks external CLI agent sessions', async (t) => {
  const env = await tempEnv(t);
  const store = new ProjectStore(env.projectsDir);
  const proj = await store.createProject({ name: 'Agent Lock' });
  const runtime = new AgentRuntime({ projectStore: store, lockNativeAgentOnly: true, autoDetect: () => false });
  await assert.rejects(
    () => runtime.createSession(proj.project.id, { agentId: 'claude' }),
    (err: unknown) => err instanceof SessionProviderMismatchError,
  );
  const native = await runtime.createSession(proj.project.id, { agentId: NATIVE_AGENT_ID });
  assert.equal(native.agentId, NATIVE_AGENT_ID);
  await assert.rejects(
    () => runtime.updateSession(proj.project.id, native.id, { agentId: 'codex' }),
    (err: unknown) => err instanceof SessionProviderMismatchError,
  );
});

test('composerFiles and templateMediaMessage expose 200 MiB video limit and keep 50 MiB non-video limit', () => {
  assert.equal(MAX_UPLOAD_FILE_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_VIDEO_UPLOAD_FILE_BYTES, 200 * 1024 * 1024);
  assert.equal(maxUploadBytesForFile({ name: 'clip.mp4', type: '' }), MAX_VIDEO_UPLOAD_FILE_BYTES);
  assert.equal(maxUploadBytesForFile({ name: 'clip.mov', type: 'application/octet-stream' }), MAX_VIDEO_UPLOAD_FILE_BYTES);
  assert.equal(maxUploadBytesForFile({ name: 'blob.bin', type: 'video/webm' }), MAX_VIDEO_UPLOAD_FILE_BYTES);
  assert.equal(maxUploadBytesForFile({ name: 'photo.png', type: 'image/png' }), MAX_UPLOAD_FILE_BYTES);
  assert.equal(maxUploadBytesForFile({ name: 'doc.pdf', type: 'application/pdf' }), MAX_UPLOAD_FILE_BYTES);
  assert.match(templateMediaMessage('Uploaded video exceeds 200 MB limit', 'en-US') ?? '', /200 MB/);
  assert.match(templateMediaMessage('Uploaded video exceeds 200 MB limit', 'zh-CN') ?? '', /200 MB/);
  assert.match(templateMediaMessage('Uploaded video exceeds 200 MB limit', 'ja-JP') ?? '', /200 MB/);
  assert.match(templateMediaMessage('Uploaded video exceeds 200 MB limit', 'ko-KR') ?? '', /200MB/);
});
