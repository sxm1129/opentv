import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { BUILD_VERSION } from '../shared/app-version.ts';
import {
  computeEstimatedCostUsd,
  findCuratedModel,
  getCostSavingsBadge,
  resolveModelAlias,
} from '../shared/model-presets.ts';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import {
  classifyDiagnosticError,
  createDiagnosticsZip,
  DiagnosticsRecorder,
  healthVersion,
} from '../server/diagnostics.ts';
import { ProviderService } from '../server/providers/store.ts';
import { pollJob } from '../web/src/api/job-poll.ts';
import { createServer } from './fixtures/server.ts';
import { ProjectStore } from '../server/projects/store.ts';
import {
  getMediaToolStatus,
  probeMedia,
  resolveMediaBinaries,
  videoEncoderArgs,
  stitchClips,
} from '../server/media/ffmpeg.ts';

const execFileAsync = promisify(execFile);

describe('OpenDesign TV Stage B Unit Tests', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('normalizes camera uploads and reports fallback without losing the original video', async () => {
    const root = await makeTempDir('opentv-camera-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'), enableWatcher: false,
    });
    try {
      const { url } = await handle.listen(0);
      const { project } = await handle.store.createProject({ name: 'Camera' });
      const upload = async (file: File) => {
        const body = new FormData();
        body.append('file', file);
        body.append('transcodeToMp4', '1');
        return pollJob<{ asset: { relativePath: string; mimeType: string }; transcodeFailed?: boolean }>(
          async (route, init) => {
            const response = await fetch(url + '/api' + route, init);
            assert.equal(response.status, init.method === 'POST' ? 202 : 200);
            return response.json();
          },
          `/projects/${project.id}/assets`, { method: 'POST', body },
        );
      };

      const { ffmpeg } = await resolveMediaBinaries();
      assert.ok(ffmpeg);
      const input = path.join(root, 'move.mov');
      await execFileAsync(ffmpeg, ['-f', 'lavfi', '-i', 'color=s=396x218:r=30:d=0.3', '-c:v', 'mpeg4', input]);
      const converted = await upload(new File([await readFile(input)], 'move.mov', { type: 'video/quicktime' }));
      assert.equal(converted.transcodeFailed, undefined);
      assert.equal(converted.asset.mimeType, 'video/mp4');
      const media = await probeMedia(path.join(project.rootDir, converted.asset.relativePath));
      assert.deepEqual([media.videoCodec, media.width, media.height, media.fps], ['h264', 1280, 704, 24]);

      const original = 'invalid video';
      const fallback = await upload(new File([original], 'move.webm', { type: 'video/webm' }));
      assert.equal(fallback.transcodeFailed, true);
      assert.equal(fallback.asset.mimeType, 'video/webm');
      assert.equal(await readFile(path.join(project.rootDir, fallback.asset.relativePath), 'utf8'), original);
    } finally {
      await handle.close();
    }
  });

  it('uses the root package version for web builds and the running version for desktop health', async () => {
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(BUILD_VERSION, version);
    assert.equal(healthVersion({ OPENTV_APP_VERSION: '0.0.9' }), version);
    assert.equal(healthVersion({ OPENTV_DESKTOP_APP: '1', OPENTV_APP_VERSION: ' 0.0.9 ' }), '0.0.9');
    assert.equal(healthVersion({ OPENTV_DESKTOP_APP: '1', OPENTV_APP_VERSION: ' ' }), version);
    const dir = await makeTempDir('opentv-health-');
    const handle = await createServer({
      projectsDir: path.join(dir, 'projects'), configPath: path.join(dir, 'config.json'), enableWatcher: false,
    });
    try {
      const response = await handle.app.request('/api/health');
      assert.equal((await response.json()).version, version);
    } finally {
      await handle.close();
    }
  });

  it('keeps numbered test releases in diagnostics but excludes free-form build labels', async (t) => {
    const root = await makeTempDir('opentv-diagnostics-version-');
    const service = new ProviderService(path.join(root, 'config.json'));
    t.mock.method(service, 'getAccountStatus', async () => ({ signedIn: false }));
    const media = { ffmpegAvailable: false, ffprobeAvailable: false };
    for (const [version, expected] of [
      ['0.1.3-test.1', '0.1.3-test.1'],
      ['0.1.3-test.private', 'unknown'],
      ['0.1.3-test.1+private', 'unknown'],
      ['0.1.3-test.1234567890', 'unknown'],
    ]) {
      const zip = await JSZip.loadAsync(await createDiagnosticsZip(service, media, [], [], {
        env: { OPENTV_DESKTOP_APP: '1', OPENTV_APP_VERSION: version },
      }));
      const health = JSON.parse(await zip.file('health.json')!.async('string'));
      assert.equal(health.version, expected, version);
    }
  });

  it('limits every diagnostics ZIP entry to public support metadata', async (t) => {
    const root = await makeTempDir('opentv-diagnostics-');
    const configPath = path.join(root, 'config.json');
    const url = 'https://private-user:private-password@example.invalid/private-output?signature=private-signature';
    const headers = { Authorization: 'Bearer private-token', Cookie: 'session=private-cookie' };
    const ids = ['atlascloud', 'fal', 'wavespeed', 'openai-compatible', 'comfyui'];
    const providers = ids.map(id => ({
      id, kind: id === 'comfyui' ? 'openai-compatible' : id, name: 'private-name',
      enabled: true, apiKey: 'private-key-' + id, baseUrl: url, defaultImageModel: 'private-model',
    }));
    await writeFile(configPath, JSON.stringify({
      providers: [...providers, { id: 'private-id', kind: 'private-kind', enabled: false }],
      settings: {
        defaultAgent: { agentId: 'private-agent', modelId: 'private-model' },
        defaultModels: { text: 'private-model' },
        customAgentModels: { 'private-agent': ['private-model'] },
        defaultResolution: 'private-invalid', autoGenerateMultimodal: headers,
      },
      mcpServers: { local: { env: { KEY: 'private-env' }, headers } },
    }));
    const service = new ProviderService(configPath);
    t.mock.method(service, 'getAccountStatus', async () => ({
      signedIn: true, mode: 'hybrid', connectorInstalled: true,
      email: 'private-user@example.invalid', userId: 'private-user', displayName: 'private-name',
      controlKey: 'private-control', runtimeKey: 'private-runtime', authUrl: url,
      plan: 'private-plan', connectorVersion: 'private-version',
    }));
    const bin = path.join(os.homedir(), 'private-folder', 'bin');
    const agent = {
      id: 'private-agent', label: 'private-label', bin, installed: true, isCustom: true,
      supportsMcp: true, models: ['private-model'], argsTemplate: Object.values(headers),
      description: 'private-description', discoveryError: url, version: 'private-version',
      credentials: { apiKey: 'private-model-key' }, env: { KEY: 'private-env' }, headers,
    };
    const buffer = await createDiagnosticsZip(service, {
      ffmpegAvailable: true, ffprobeAvailable: true, ffmpegPath: bin, ffprobePath: bin,
    }, [agent], [{
      id: 'private-job', projectId: 'private-project', canvasId: 'private-canvas',
      kind: 'node', status: 'error', progress: 10, startedAt: 'private-date',
      message: 'private-prompt', error: url,
    }]);
    const zip = await JSZip.loadAsync(buffer);
    assert.deepEqual(Object.keys(zip.files).sort(), [
      'account-redacted.json', 'agents.json', 'health.json', 'jobs.json', 'providers-redacted.json', 'settings.json',
    ]);
    const read = async (name: string) => JSON.parse(await zip.file(name)!.async('string'));
    for (const name of Object.keys(zip.files)) {
      assert.doesNotMatch(await zip.file(name)!.async('string'), /private-|Authorization|Cookie|Bearer|https?:\/\//);
    }
    const health = await read('health.json');
    assert.equal(health.version, BUILD_VERSION);
    assert.equal(health.ffmpegPath, '~');
    assert.equal(health.ffprobePath, '~');
    assert.equal(health.surface, 'standalone');
    assert.equal(health.apiEnv, 'prod');
    assert.equal(typeof health.cpuCount, 'number');
    assert.equal(typeof health.totalMemoryGB, 'number');
    assert.deepEqual(await read('agents.json'), [
      { id: 'custom', installed: true, supportsMcp: true, bin: '~', hasDiscoveryError: true },
    ]);
    assert.deepEqual(await read('account-redacted.json'), { signedIn: true, mode: 'hybrid', connectorInstalled: true });
    assert.deepEqual(await read('jobs.json'), [{ kind: 'node', status: 'error', errorCategory: 'unknown_error' }]);
    assert.equal((await read('settings.json')).defaultResolution, undefined);
    const summaries = await read('providers-redacted.json');
    assert.deepEqual(summaries.slice(0, ids.length), providers.map(p => ({
      kind: p.kind, enabled: true, hasApiKey: true, hasBaseUrl: true,
    })));
    assert.deepEqual(summaries[ids.length], {
      kind: 'unknown', enabled: false, hasApiKey: false, hasBaseUrl: false,
    });
  });

  it('captures structured error categories, recent server events, subsystems, and sanitized client diagnostics without leaking private data', async (t) => {
    const root = await makeTempDir('opentv-diagnostics-rich-');
    const configPath = path.join(root, 'config.json');
    await writeFile(configPath, JSON.stringify({ providers: [], settings: {} }));
    const service = new ProviderService(configPath);
    t.mock.method(service, 'getAccountStatus', async () => ({
      signedIn: true,
      mode: 'opendesign',
      connectorInstalled: true,
      connectorVersion: '1.4.2',
      reauthRequired: true,
      workspaceType: 'team',
      workspaces: [{ id: 'ws-private', name: 'Secret Team', type: 'team' }],
      billingSyncWarning: 'private-warning https://secret.example/billing',
      error: 'private-account-error Bearer sk-secret',
    }));

    const recorder = new DiagnosticsRecorder(10);
    recorder.record({
      scope: 'http',
      method: 'POST',
      route: '/api/projects/proj_secret_123/nodes/node_abc/run?token=private-tok',
      status: 402,
      durationMs: 128.6,
      code: 'insufficient_balance',
      errorCategory: 'insufficient_balance',
    });
    recorder.record({
      scope: 'server_error',
      method: 'POST',
      route: '/api/projects/proj_secret_123/export',
      status: 500,
      code: 'https://private-url.invalid',
      errorName: 'CustomPrivateError',
      errorCategory: 'upstream_error',
      stack: 'Error: private-secret\n    at exportProject (/Users/private-user/repo/server/projects/archive.ts:496:11)',
    });

    assert.deepEqual(classifyDiagnosticError('HTTP 409 request_state_unknown for private-job'), {
      category: 'conflict_or_unknown_state',
      httpStatus: 409,
    });
    assert.deepEqual(classifyDiagnosticError('FFmpeg exited with code 1 on /Users/private/a.mp4'), {
      category: 'media_error',
      httpStatus: undefined,
    });

    const buffer = await createDiagnosticsZip(
      service,
      { ffmpegAvailable: true, ffprobeAvailable: true },
      [{
        id: 'codex',
        label: 'Codex',
        bin: 'codex',
        installed: true,
        auth: 'ready',
        supportsMcp: true,
        models: [],
        version: 'v0.12.3',
      }],
      [{
        id: 'job-private',
        projectId: 'proj-private',
        canvasId: 'canvas-private',
        kind: 'node',
        status: 'error',
        progress: 50,
        startedAt: '2026-12-16T12:00:00.000Z',
        finishedAt: '2026-12-16T12:00:04.250Z',
        queueReason: 'video_slot',
        error: 'HTTP 402 Insufficient balance for https://private.example/pay',
      }],
      {
        events: recorder.list(),
        subsystems: {
          scultaAvailable: true,
          scultaMode: 'native',
          templatesSource: 'prism',
          templatesCount: 12,
          templatesSyncOk: true,
          appTranslocated: false,
        },
        client: {
          routeTemplate: '/projects/proj_secret_123/canvas/canvas_secret_9?secret=1',
          locale: 'zh-CN',
          theme: 'dark',
          online: true,
          viewport: { width: 1440, height: 900, dpr: 2 },
          errors: [
            {
              ts: '2026-12-16T12:01:00.000Z',
              kind: 'api_error',
              routeTemplate: '/projects/proj_secret_123/canvas/canvas_secret_9',
              errorName: 'ApiError',
              status: 402,
              code: 'insufficient_balance',
            },
            {
              ts: 'private-bad-ts',
              kind: 'window_error',
              errorName: 'private-error',
            },
          ],
        },
        env: { OPENTV_DESKTOP_APP: '1', OPENTV_APP_VERSION: '0.1.2', OPENTV_API_ENV: 'test' },
      },
    );

    const zip = await JSZip.loadAsync(buffer);
    assert.deepEqual(Object.keys(zip.files).sort(), [
      'account-redacted.json', 'agents.json', 'client.json', 'health.json',
      'jobs.json', 'providers-redacted.json', 'recent-events.json', 'settings.json',
    ]);
    for (const name of Object.keys(zip.files)) {
      assert.doesNotMatch(
        await zip.file(name)!.async('string'),
        /private|Secret Team|ws-private|sk-secret|Bearer|https?:\/\//i,
        `Unexpected private data in ${name}`,
      );
    }

    const read = async (name: string) => JSON.parse(await zip.file(name)!.async('string'));
    const health = await read('health.json');
    assert.equal(health.version, '0.1.2');
    assert.equal(health.surface, 'desktop');
    assert.equal(health.apiEnv, 'test');
    assert.deepEqual(health.subsystems, {
      scultaAvailable: true,
      scultaMode: 'native',
      templatesSource: 'prism',
      templatesCount: 12,
      templatesSyncOk: true,
      appTranslocated: false,
    });

    assert.deepEqual(await read('account-redacted.json'), {
      signedIn: true,
      mode: 'opendesign',
      connectorInstalled: true,
      connectorVersion: '1.4.2',
      reauthRequired: true,
      workspaceType: 'team',
      workspaceCount: 1,
      hasBillingSyncWarning: true,
      hasAccountError: true,
    });

    assert.deepEqual(await read('jobs.json'), [{
      kind: 'node',
      status: 'error',
      startedAt: '2026-12-16T12:00:00.000Z',
      finishedAt: '2026-12-16T12:00:04.250Z',
      durationMs: 4250,
      queueReason: 'video_slot',
      errorCategory: 'insufficient_balance',
      errorHttpStatus: 402,
    }]);

    const events = await read('recent-events.json');
    assert.equal(events.length, 2);
    assert.equal(events[0].route, '/api/projects/:id/nodes/:id/run');
    assert.equal(events[0].status, 402);
    assert.equal(events[0].code, 'insufficient_balance');
    assert.equal(events[1].code, undefined);
    assert.equal(events[1].errorName, 'Error');
    assert.equal(events[1].frame, 'server/projects/archive.ts:496');

    const client = await read('client.json');
    assert.equal(client.routeTemplate, '/projects/:id/canvas/:id');
    assert.equal(client.errors.length, 1);
    assert.equal(client.errors[0].status, 402);
    assert.equal(client.errors[0].routeTemplate, '/projects/:id/canvas/:id');
  });

  it('serves timestamped diagnostics ZIP via GET and POST /api/diagnostics/export including captured HTTP 4xx events', async () => {
    const root = await makeTempDir('opentv-diag-http-');
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
      tracking: { spmA: null },
    });
    try {
      // Trigger a real 404 on a private project ID to verify route sanitization and event capture.
      const missingRes = await handle.app.request('/api/projects/secret-proj-xyz/canvases');
      assert.equal(missingRes.status, 404);

      const postRes = await handle.app.request('/api/diagnostics/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client: {
            routeTemplate: '/projects/secret-proj-xyz/canvas/secret-canvas-1',
            locale: 'zh-CN',
            theme: 'dark',
            online: true,
            errors: [
              {
                ts: '2026-12-16T12:10:00.000Z',
                kind: 'api_error',
                routeTemplate: '/projects/secret-proj-xyz/canvas/secret-canvas-1',
                status: 404,
              },
            ],
          },
        }),
      });
      assert.equal(postRes.status, 200);
      const disp = postRes.headers.get('content-disposition') ?? '';
      assert.match(disp, new RegExp(`^attachment; filename="${BRAND.slug}-diagnostics-\\d{8}-\\d{6}\\.zip"$`));
      const zip = await JSZip.loadAsync(Buffer.from(await postRes.arrayBuffer()));
      const events = JSON.parse(await zip.file('recent-events.json')!.async('string')) as Array<Record<string, unknown>>;
      assert.ok(events.some(e => e.scope === 'http' && e.status === 404 && e.route === '/api/projects/:id/canvases'));
      const client = JSON.parse(await zip.file('client.json')!.async('string')) as { routeTemplate: string };
      assert.equal(client.routeTemplate, '/projects/:id/canvas/:id');
      for (const entry of Object.values(zip.files)) {
        assert.doesNotMatch(await entry.async('string'), /secret-proj-xyz|secret-canvas-1/);
      }

      const getRes = await handle.app.request('/api/diagnostics/export');
      assert.equal(getRes.status, 200);
      assert.match(
        getRes.headers.get('content-disposition') ?? '',
        new RegExp(`^attachment; filename="${BRAND.slug}-diagnostics-\\d{8}-\\d{6}\\.zip"$`),
      );
    } finally {
      await handle.close();
    }
  });

  it('exports diagnostics safely with malformed provider fields and unavailable home lookup', async (t) => {
    const root = await makeTempDir('opentv-diagnostics-invalid-');
    const configPath = path.join(root, 'config.json');
    const invalid = [123, { token: 'private-token' }, ['private-value'], '   '];
    await writeFile(configPath, JSON.stringify({
      providers: invalid.map((value, index) => ({
        id: 'private-provider-' + index, kind: 'fal', enabled: true, apiKey: value, baseUrl: value,
      })),
    }));
    const service = new ProviderService(configPath);
    t.mock.method(service, 'getAccountStatus', async () => null);
    const home = t.mock.method(os, 'homedir', () => { throw new Error('private-home-error'); });
    const media = {
      ffmpegAvailable: 'private-flag', ffprobeAvailable: 1,
      ffmpegPath: path.join(root, 'private-file'), ffprobePath: { value: 'private-path' },
    };
    const agents = [null, { bin: ['private-bin'], isCustom: true }];
    // @ts-expect-error Simulate malformed discovery data crossing the runtime boundary.
    const zip = await JSZip.loadAsync(await createDiagnosticsZip(service, media, agents, [null]));
    assert.ok(home.mock.callCount() > 0);
    const read = async (name: string) => JSON.parse(await zip.file(name)!.async('string'));
    for (const entry of Object.values(zip.files)) {
      assert.doesNotMatch(await entry.async('string'), /private-|apiKeyLength|baseUrlLength/);
    }
    assert.deepEqual((await read('providers-redacted.json')).slice(0, invalid.length), invalid.map(() => ({
      kind: 'fal', enabled: true, hasApiKey: false, hasBaseUrl: false,
    })));
    const health = await read('health.json');
    assert.equal(health.ffmpegAvailable, false);
    assert.equal(health.ffprobeAvailable, false);
    assert.equal(health.ffmpegPath, undefined);
    assert.equal(health.ffprobePath, undefined);
    assert.deepEqual(await read('account-redacted.json'), { signedIn: false, connectorInstalled: false });
    assert.deepEqual(await read('agents.json'), [{ id: 'custom', installed: false, supportsMcp: false }]);
    assert.deepEqual(await read('jobs.json'), []);

    // @ts-expect-error Simulate missing results and a non-array agent snapshot.
    const missing = await JSZip.loadAsync(await createDiagnosticsZip(service, null, {}, null));
    assert.equal(JSON.parse(await missing.file('health.json')!.async('string')).ffmpegAvailable, false);
    assert.deepEqual(JSON.parse(await missing.file('agents.json')!.async('string')), []);
    assert.deepEqual(JSON.parse(await missing.file('jobs.json')!.async('string')), []);
  });

  it('returns a stable 400 for a default image run without AtlasCloud credentials', async (t) => {
    const root = await makeTempDir('opentv-unit-no-key-');
    const handle = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(() => handle.close());
    const model = findCuratedModel('google/nano-banana-3/text-to-image');
    assert.ok(model);
    // Isolate this request from any account or environment credentials on the test host.
    t.mock.method(handle.providers, 'resolveModel', async () => ({
      model,
      provider: { id: 'atlascloud', kind: 'atlascloud', name: 'AtlasCloud', enabled: true, apiKey: '  ' },
    }));
    const { project, canvas } = await handle.store.createProject({ name: 'No key' });
    await handle.store.updateCanvas(project.id, canvas.id, {
      nodes: [{
        id: 'image', type: 'image', position: { x: 0, y: 0 },
        data: { label: 'Image', nodeType: 'image', status: 'idle', model: model.id, prompt: 'Lake' },
      }],
    });
    const response = await handle.app.request(
      `/api/projects/${project.id}/canvases/${canvas.id}/nodes/image/run?wait=1`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'missing_provider_credentials');
  });

  it('performs local-folder project & multi-canvas JSON CRUD', async () => {
    const root = await makeTempDir('opentv-unit-proj-');
    const store = new ProjectStore(root);

    const { project, canvas: c1 } = await store.createProject({
      name: '霓虹短剧测试',
      kind: 'short-drama',
      aspectRatio: '9:16',
    });

    assert.ok(project.id);
    assert.equal(project.aspectRatio, '9:16');
    assert.equal(project.canvases.length, 1);
    assert.equal(c1.id, 'canvas-1');
    assert.ok(existsSync(path.join(project.rootDir, 'project.json')));
    assert.ok(existsSync(path.join(project.rootDir, 'canvases', 'canvas-1.canvas.json')));

    const listed = await store.listProjects();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, project.id);

    const updatedProj = await store.updateProject(project.id, {
      name: '霓虹雨夜 Ep1',
      tags: ['short-drama', '9:16'],
    });
    assert.equal(updatedProj.name, '霓虹雨夜 Ep1');

    // Multi-canvas CRUD
    const c2 = await store.createCanvas(project.id, { name: '分镜画布 2' });
    const canvases = await store.listCanvases(project.id);
    assert.equal(canvases.length, 2);

    const { node: textNode } = await store.addNode(project.id, c2.id, {
      type: 'text',
      position: { x: 100, y: 120 },
      data: { label: '剧本', prompt: '暴雨夜霓虹街头，女主回头。' },
    });
    const { node: imgNode } = await store.addNode(project.id, c2.id, {
      type: 'image',
      position: { x: 420, y: 120 },
      data: { label: '首帧图', model: 'google/nano-banana-3/text-to-image' },
    });
    const { edge } = await store.connectNodes(project.id, c2.id, {
      source: textNode.id,
      target: imgNode.id,
    });
    assert.equal(edge.source, textNode.id);
    assert.equal(edge.target, imgNode.id);

    const fetchedC2 = await store.getCanvas(project.id, c2.id);
    assert.equal(fetchedC2.nodes.length, 2);
    assert.equal(fetchedC2.edges.length, 1);

    const dup = await store.duplicateCanvas(project.id, c2.id, '分镜画布 2 副本');
    assert.equal(dup.nodes.length, 2);
    assert.equal(dup.edges.length, 1);

    const delRes = await store.deleteCanvas(project.id, dup.id);
    assert.ok(delRes.activeCanvasId);

    const afterDelete = await store.listCanvases(project.id);
    assert.equal(afterDelete.length, 2);

    // Asset saving + traversal protection
    const sampleBuf = Buffer.from('fake-png-bytes');
    const savedAsset = await store.saveAssetBuffer(project.id, {
      buffer: sampleBuf,
      filename: 'hero-frame.png',
      kind: 'image',
      category: 'character',
      role: 'first_frame',
      source: 'uploaded',
    });
    assert.ok(savedAsset.relativePath.startsWith('assets/characters/'));
    const absAsset = await store.resolveAssetAbsolutePath(project.id, savedAsset.relativePath);
    assert.deepEqual(await readFile(absAsset), sampleBuf);

    await assert.rejects(
      () => store.resolveAssetAbsolutePath(project.id, '../project.json'),
      /Unsafe|assets/,
    );
    await assert.rejects(
      () => store.resolveAssetAbsolutePath(project.id, '/etc/passwd'),
      /Unsafe/,
    );
  });

  it('links an external local folder as an OpenDesign TV project', async () => {
    const root = await makeTempDir('opentv-unit-root-');
    const externalDir = await makeTempDir('opentv-external-folder-');
    await writeFile(path.join(externalDir, 'script.txt'), 'Cyber ChangAn Episode 1', 'utf8');

    const store = new ProjectStore(root);
    const { project, canvas } = await store.linkFolder(externalDir, {
      name: 'External Cyber Folder',
      kind: 'comic-drama',
      aspectRatio: '16:9',
    });

    assert.equal(project.linkedExternal, true);
    assert.equal(project.rootDir, path.resolve(externalDir));
    assert.equal(canvas.id, 'canvas-1');
    assert.ok(existsSync(path.join(externalDir, 'project.json')));
    assert.ok(existsSync(path.join(externalDir, 'assets', 'videos')));

    const projects = await store.listProjects();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].id, project.id);
  });

  it('exports and imports .opendesign-tv.zip preserving canvases and assets', async () => {
    const root1 = await makeTempDir('opentv-zip-src-');
    const root2 = await makeTempDir('opentv-zip-dst-');
    const store1 = new ProjectStore(root1);
    const store2 = new ProjectStore(root2);

    const { project } = await store1.createProject({
      name: 'Exportable Drama',
      kind: 'short-drama',
      aspectRatio: '9:16',
    });
    await store1.addNode(project.id, 'canvas-1', {
      type: 'director',
      data: { label: '总导演台', prompt: '霓虹雨夜双人对手戏' },
    });
    const asset = await store1.saveAssetBuffer(project.id, {
      buffer: Buffer.from('hello-opentv-asset'),
      filename: 'ref.png',
      kind: 'image',
    });

    const { buffer, filename } = await exportProjectZip(store1, project.id);
    assert.ok(filename.endsWith('.opendesign-tv.zip'));
    assert.ok(buffer.length > 100);

    const imported = await importProjectZip(store2, buffer, { name: 'Imported Drama' });
    assert.equal(imported.project.name, 'Imported Drama');
    assert.equal(imported.canvas.nodes.length, 1);
    assert.equal(imported.canvas.nodes[0].type, 'director');

    const importedAssets = await store2.listProjectAssets(imported.project.id);
    assert.equal(importedAssets.length, 1);
    const absImportedAsset = await store2.resolveAssetAbsolutePath(
      imported.project.id,
      asset.relativePath,
    );
    assert.equal((await readFile(absImportedAsset)).toString('utf8'), 'hello-opentv-asset');
  });

  it('removes local paths from exported metadata and ignores legacy roots on import', async () => {
    const home = await makeTempDir('opentv-zip-home-');
    const store = new ProjectStore(path.join(home, 'Projects'));
    const { project } = await store.createProject({ name: 'Portable', kind: 'video', aspectRatio: '16:9' });
    const prompt = '/imagine Visit https://example.org/story/1 and use /api/projects/demo';
    await store.addNode(project.id, 'canvas-1', {
      type: 'text',
      data: { label: 'Story', prompt, errorMessage: 'Read failed: ' + project.rootDir },
    });
    await store.saveAssetBuffer(project.id, {
      filename: 'still.png',
      kind: 'image',
      buffer: Buffer.from('still'),
      prompt: 'From ' + path.join(home, 'Downloads', 'still.png'),
    });
    await writeFile(path.join(project.rootDir, 'sessions', 'one.json'), JSON.stringify({
      messages: [{
        toolCalls: [{
          arguments: { filePath: 'C:\\Users\\windows-user\\clip.mp4' },
          resultSummary: JSON.stringify({ rootDir: '/Users/other/project', project: project.rootDir }),
        }],
      }],
    }));

    const previousHome = process.env.HOME;
    const previousProfile = process.env.USERPROFILE;
    process.env.HOME = process.env.USERPROFILE = home;
    const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions').finally(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
    });
    const zip = await JSZip.loadAsync(buffer);
    assert.ok(zip.file('portable/sessions/one.json'));
    assert.ok(zip.file('portable/assets-index.json'));
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const contents = await entry.async('string');
      assert.ok(!contents.includes(home) && !contents.includes(JSON.stringify(home).slice(1, -1)), entry.name);
      assert.doesNotMatch(contents, /windows-user|\/Users\/other/, entry.name);
    }
    const metaPath = 'portable/project.json';
    const meta = JSON.parse(await zip.file(metaPath)!.async('string'));
    assert.ok(!('rootDir' in meta));
    const source = JSON.parse(await readFile(path.join(project.rootDir, 'project.json'), 'utf8'));
    assert.equal(source.rootDir, project.rootDir);

    zip.file(metaPath, JSON.stringify({ ...meta, rootDir: project.rootDir, linkedExternal: true }));
    const destination = await makeTempDir('opentv-legacy-import-');
    const legacy = await zip.generateAsync({ type: 'nodebuffer' });
    const imported = await importProjectZip(new ProjectStore(destination), legacy);
    const expected = path.join(destination, project.id);
    assert.equal(imported.project.rootDir, expected);
    assert.equal(imported.project.linkedExternal, false);
    assert.equal(imported.canvas.nodes[0].data.prompt, prompt);
    assert.equal(JSON.parse(await readFile(path.join(expected, 'project.json'), 'utf8')).rootDir, expected);
  });

  it('redacts local paths in text and file mentions without rewriting web or markup syntax', async () => {
    const store = new ProjectStore(await makeTempDir('opentv-zip-paths-'));
    const { project } = await store.createProject({ name: 'Paths' });
    const keep = [
      'See https://example.com/watch?next=/series/ep1 and https://example.com/watch?next=/home/a',
      '/v1/videos/generations /r/filmmaking /shot-\\d+/g /api/projects/demo',
      'LaTeX \\\\alpha and Markdown \\\\ or escaped \\\\ words',
    ];
    const cases = [
      ['路径：C:\\Users\\John Doe\\clip.mp4', '路径：[local]'],
      ['来源（/Users/other/a.mp4）', '来源（[local]）'],
      ['[c:/Users/John Doe/clip.mp4]', '[[local]]'],
      ['</Volumes/Alice SSD/a.mp4>', '<[local]>'],
      ['来源：/Volumes/Alice Shared SSD/a.mp4', '来源：[local]'],
      ['see,\\\\server\\Alice Share\\a.mp4', 'see,[local]'],
      ['「/mnt/external/test.png」', '「[local]」'],
    ];
    await store.addNode(project.id, 'canvas-1', {
      type: 'text',
      data: { label: 'Test', prompt: cases[2][0], errorMessage: cases[0][0] },
    });
    await writeFile(path.join(project.rootDir, 'sessions', 'paths.json'), JSON.stringify({
      messages: [
        ...keep.map((content) => ({ content })),
        ...cases.map(([content]) => ({ content })),
      ],
      mentions: [{ kind: 'file', id: '/custom/name here.txt', value: '/custom/name here.txt' }],
      arguments: { cwd: '/custom/dir', src: '/custom/file.jpg', target: 'node-1' },
    }));

    const { buffer } = await exportProjectZip(store, project.id, 'backup-with-sessions');
    const zip = await JSZip.loadAsync(buffer);
    const session = JSON.parse(await zip.file('paths/sessions/paths.json')!.async('string'));
    assert.deepEqual(session.messages, [
      ...keep.map((content) => ({ content })),
      ...cases.map(([, content]) => ({ content })),
    ]);
    assert.deepEqual(session.mentions, [{ kind: 'file', id: '[local]', value: '[local]' }]);
    assert.deepEqual(session.arguments, { cwd: '[local]', src: '[local]', target: 'node-1' });
    const canvas = JSON.parse(await zip.file('paths/canvases/canvas-1.canvas.json')!.async('string'));
    assert.equal(canvas.nodes[0].data.prompt, cases[2][1]);
    assert.equal(canvas.nodes[0].data.errorMessage, cases[0][1]);
  });

  it('skips malformed optional JSON without exporting its raw contents', async () => {
    const store = new ProjectStore(await makeTempDir('opentv-zip-corrupt-'));
    const { project } = await store.createProject({ name: 'Corrupt' });
    for (const file of ['sessions/broken.json', 'assets-index.json']) {
      await writeFile(path.join(project.rootDir, file), '{"path":"/home/someone/file"');
    }
    const zip = await JSZip.loadAsync((await exportProjectZip(store, project.id, 'backup-with-sessions')).buffer);
    assert.ok(zip.file('corrupt/project.json'));
    assert.equal(zip.file('corrupt/sessions/broken.json'), null);
    assert.equal(zip.file('corrupt/assets-index.json'), null);
  });

  it('resolves model aliases and 1/10-cost pricing helpers accurately', () => {
    assert.equal(resolveModelAlias('h3'), 'minimax/h3/image-to-video');
    assert.equal(resolveModelAlias('happywan'), 'alibaba/happywan/image-to-video');
    assert.equal(resolveModelAlias('magi2'), 'sand-ai/magi-2/image-to-video');
    assert.equal(resolveModelAlias('nano-banana-3'), 'google/nano-banana-3/text-to-image');
    assert.equal(resolveModelAlias('gpt-6.3-astra'), 'openai/gpt-6.3-astra-codex');

    const h3Cost = computeEstimatedCostUsd('minimax/h3-developer/image-to-video', { durationSec: 5 });
    assert.equal(h3Cost, 0.075);

    const badge = getCostSavingsBadge('budget-10x', 0.015, 'video');
    assert.equal(badge, '1/5~1/10 价');
  });

  it('cancels publication of staged video and restores any original subtitles', async (t) => {
    const dir = await makeTempDir('opentv-abort-stitch-');
    const clip = path.join(dir, 'clip.mp4');
    const outputPath = path.join(dir, 'final.mp4');
    const sidecar = path.join(dir, 'final.srt');
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    await execFileAsync(ffmpeg, ['-f', 'lavfi', '-i', 'color=s=320x180:d=0.3', ...await videoEncoderArgs(ffmpeg, 320, 180, 25), clip]);
    for (const existing of [false, true]) {
      if (existing) {
        await writeFile(outputPath, 'previous movie');
        await writeFile(sidecar, 'previous subtitles');
      }
      const controller = new AbortController();
      const { signal } = controller;
      const check = signal.throwIfAborted.bind(signal);
      t.mock.method(signal, 'throwIfAborted', () => {
        if (existsSync(sidecar) && readFileSync(sidecar, 'utf8').includes('new caption')) controller.abort();
        check();
      });
      await assert.rejects(stitchClips({
        clips: [{ path: clip }], subtitles: [{ startSec: 0, endSec: 0.2, text: 'new caption' }],
        width: 320, height: 180, outputPath, signal,
      }), { name: 'AbortError' });
      assert.deepEqual(readdirSync(dir).sort(), existing ? ['clip.mp4', 'final.mp4', 'final.srt'] : ['clip.mp4']);
      if (existing) {
        assert.equal(await readFile(outputPath, 'utf8'), 'previous movie');
        assert.equal(await readFile(sidecar, 'utf8'), 'previous subtitles');
      }
    }
  });

  it('stitches synthetic video + audio clips with FFmpeg and probes valid MP4 output', async () => {
    const status = await getMediaToolStatus();
    assert.equal(status.ffmpegAvailable, true, 'ffmpeg must be available');
    assert.equal(status.ffprobeAvailable, true, 'ffprobe must be available');

    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);

    const workDir = await makeTempDir('opentv-ffmpeg-test-');
    const clip1 = path.join(workDir, 'clip1.mp4');
    const clip2 = path.join(workDir, 'clip2.mp4');
    const ttsWav = path.join(workDir, 'tts.wav');
    const finalMp4 = path.join(workDir, 'out', 'final.mp4');

    // Generate two 1-second 720x1280 test clips (one silent, one with sine audio) + a TTS wav
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=#112244:s=720x1280:d=1.0:r=24',
      ...await videoEncoderArgs(ffmpeg, 720, 1280, 24),
      '-pix_fmt', 'yuv420p',
      clip1,
    ]);
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=#441122:s=720x1280:d=1.0:r=24',
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=1.0',
      ...await videoEncoderArgs(ffmpeg, 720, 1280, 24),
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      clip2,
    ]);
    await execFileAsync(ffmpeg, [
      '-y',
      '-f', 'lavfi',
      '-i', 'sine=frequency=660:duration=1.5',
      ttsWav,
    ]);

    const result = await stitchClips({
      clips: [{ path: clip1 }, { path: clip2 }],
      audioTracks: [{ path: ttsWav, role: 'voiceover', volume: 0.9 }],
      outputPath: finalMp4,
      width: 720,
      height: 1280,
      fps: 24,
    });

    assert.equal(result.width, 720);
    assert.equal(result.height, 1280);
    assert.equal(result.hasAudio, true);
    assert.ok(result.durationSec >= 1.8);
    assert.ok(result.sizeBytes > 1000);

    const probed = await probeMedia(finalMp4);
    assert.equal(probed.hasVideo, true);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.videoCodec, 'h264');
    assert.equal(probed.audioCodec, 'aac');
    assert.equal(probed.width, 720);
    assert.equal(probed.height, 1280);
    assert.ok(probed.durationSec >= 1.8);

    // Video-only project automatically extracts a first-frame JPEG cover under assets/thumbnails/
    // without polluting the project's asset library listing.
    const coverStore = new ProjectStore(await makeTempDir('opentv-video-cover-'));
    const { project: videoProj } = await coverStore.createProject({ name: 'Video Only Cover Test' });
    assert.equal(videoProj.coverAssetPath, undefined);
    await coverStore.importAssetFile(videoProj.id, clip1, {
      filename: 'shot-01.mp4',
      kind: 'video',
      source: 'generated',
    });
    const updatedProj = await coverStore.getProject(videoProj.id);
    assert.ok(updatedProj.coverAssetPath?.startsWith('assets/thumbnails/cover-'));
    assert.ok(updatedProj.coverAssetPath?.endsWith('.jpg'));
    const coverAbs = await coverStore.resolveAssetAbsolutePath(videoProj.id, updatedProj.coverAssetPath!);
    const coverStat = await stat(coverAbs);
    assert.ok(coverStat.size > 500, 'extracted JPEG cover should be a valid non-empty image');
    const listedAssets = await coverStore.listProjectAssets(videoProj.id);
    assert.equal(listedAssets.length, 1, 'thumbnail cover should not pollute listProjectAssets');
    assert.equal(listedAssets[0]?.kind, 'video');
  });
});
