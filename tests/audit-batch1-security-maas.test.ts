import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from './fixtures/server.ts';
import { safeReadProjectFileContent } from '../server/projects/safe-file-read.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { assetFileSecurityHeaders } from '../server/routes/asset-security.ts';
import { createFreefallCommandStream } from '../server/freefall-engine.ts';
import { resolveVoiceAmrConfig, voiceCompanionRoutes } from '../server/voice-companion.ts';

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('B-01: maasOnly short-circuits withWorkflowAccount, getCanvasDraftScope, and getAgentSessionIdentity', async (t) => {
  await withTempDir('opentv-b01-', async (dir) => {
    const env = { HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROVIDER_MODE: 'maas-only', OPENTV_TELEMETRY: '0' };
    t.mock.property(process, 'env', env);
    const providers = new ProviderService(path.join(dir, 'config.json'), undefined, undefined, env);
    assert.equal(providers.isMaasOnly(), true);
    let ran = false;
    const value = await providers.withWorkflowAccount('local', async () => {
      ran = true;
      return 'ok';
    });
    assert.equal(ran, true);
    assert.equal(value, 'ok');
    assert.equal(await providers.getCanvasDraftScope(), 'local');
    assert.equal(await providers.getAgentSessionIdentity(), undefined);
  });
});

test('B-02: GET /api/projects/:id/assets/file sandboxes active HTML/SVG assets and sets nosniff', async (t) => {
  await withTempDir('opentv-b02-', async (dir) => {
    const htmlHeaders = assetFileSecurityHeaders('text/html; charset=utf-8');
    assert.equal(htmlHeaders['X-Content-Type-Options'], 'nosniff');
    assert.equal(htmlHeaders['Content-Security-Policy'], "default-src 'none'; sandbox");

    const svgHeaders = assetFileSecurityHeaders('image/svg+xml');
    assert.equal(svgHeaders['Content-Security-Policy'], "default-src 'none'; sandbox");

    const pngHeaders = assetFileSecurityHeaders('image/png');
    assert.equal(pngHeaders['X-Content-Type-Options'], 'nosniff');
    assert.equal(pngHeaders['Content-Security-Policy'], undefined);

    const env = { HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROVIDER_MODE: 'maas-only', OPENTV_TELEMETRY: '0' };
    t.mock.property(process, 'env', env);
    const srv = await createServer({
      projectsDir: path.join(dir, 'projects'),
      configPath: path.join(dir, 'config.json'),
      enableWatcher: false,
      writeRuntimeState: false,
      prismCatalog: { env: 'off' },
      tracking: { spmA: null },
    });
    t.after(() => srv.close());
    const { project } = await srv.store.createProject({ name: 'XSS Check' });
    const htmlAsset = await srv.store.saveAssetBuffer(project.id, {
      filename: 'poc.html',
      buffer: Buffer.from('<script>alert(1)</script>'),
    });
    const res = await srv.app.request(
      `http://127.0.0.1:41730/api/projects/${project.id}/assets/file?path=${encodeURIComponent(htmlAsset.relativePath)}`,
      { headers: { Host: '127.0.0.1:41730' } },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  });
});

test('B-03: safeReadProjectFileContent blocks symlink escapes and caps memory reads', async () => {
  await withTempDir('opentv-b03-', async (dir) => {
    const projectDir = path.join(dir, 'proj');
    const outsideFile = path.join(dir, 'secret.txt');
    await mkdir(projectDir, { recursive: true });
    await writeFile(outsideFile, 'TOP_SECRET_DATA', 'utf8');
    await symlink(outsideFile, path.join(projectDir, 'leak.txt'));

    await assert.rejects(
      () => safeReadProjectFileContent(projectDir, 'leak.txt'),
      /symbolic links|escapes/i,
    );

    const bigFile = path.join(projectDir, 'big.txt');
    await writeFile(bigFile, 'A'.repeat(250_000), 'utf8');
    const result = await safeReadProjectFileContent(projectDir, 'big.txt', 1024);
    assert.equal(result.truncated, true);
    assert.equal(result.size, 250_000);
    assert.ok(result.content.startsWith('A'.repeat(1024)));
  });
});

test('B-04: saveAssetBuffer refuses writing through an assets symlink pointing outside project root', async () => {
  await withTempDir('opentv-b04-', async (dir) => {
    const projectsDir = path.join(dir, 'projects');
    const outsideDir = path.join(dir, 'outside');
    const linkedDir = path.join(dir, 'linked-proj');
    await mkdir(projectsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(linkedDir, { recursive: true });
    await symlink(outsideDir, path.join(linkedDir, 'assets'));

    const store = new ProjectStore(projectsDir);
    const { project } = await store.linkFolder(linkedDir, { name: 'Linked Symlink Test' });
    await assert.rejects(
      () => store.saveAssetBuffer(project.id, { filename: 'escape.png', buffer: Buffer.from('1234') }),
      /outside project root|symlink|Unsafe/i,
    );
  });
});

test('B-05 & A-8: Freefall blocks non-loopback customLocalUrl SSRF and voice-companion disables AMR in maasOnly', async (t) => {
  const endpoint = 'https://amr.example.com/v1/chat/completions';
  assert.notEqual(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: endpoint, OPENDESIGN_AMR_API_KEY: 'k' }, false), null);
  assert.equal(resolveVoiceAmrConfig({ OPENTV_VOICE_AMR_ENDPOINT: endpoint, OPENDESIGN_AMR_API_KEY: 'k' }, true), null);

  await withTempDir('opentv-b05-', async (dir) => {
    const env = { HOME: dir, USERPROFILE: dir, OPENTV_HOME: path.join(dir, '.opentv'), OPENTV_PROVIDER_MODE: 'maas-only', OPENTV_TELEMETRY: '0' };
    t.mock.property(process, 'env', env);
    const providers = new ProviderService(path.join(dir, 'config.json'), undefined, undefined, env);
    const stream = createFreefallCommandStream({
      transcript: '打开设置',
      jpegBase64: 'AA==',
      elements: [],
      mode: 'drive',
      modelSpec: 'local:gpt-4o',
      customLocalUrl: 'http://169.254.169.254/latest/meta-data/',
      history: [],
      round: 1,
      previousSteps: [],
      dexterReady: false,
      amrEndpoint: '',
      amrApiKey: null,
      providers,
    });
    const text = await new Response(stream).text();
    assert.match(text, /127\.0\.0\.1|localhost|::1/);

    const routes = voiceCompanionRoutes(providers, {
      OPENTV_VOICE_AMR_ENDPOINT: endpoint,
      OPENDESIGN_AMR_API_KEY: 'k',
    });
    const statusRes = await routes.request('http://127.0.0.1/status');
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { amrReady: boolean };
    assert.equal(status.amrReady, false);

    const ffRes = await routes.request('http://127.0.0.1/freefall-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: '打开设置', jpegBase64: 'AA==' }),
    });
    assert.equal(ffRes.status, 200);
    const ffText = await ffRes.text();
    assert.doesNotMatch(ffText, /External cloud provider "opendesign-account"/);
    assert.match(ffText, /Aiapbot vision model is not configured/);
  });
});
