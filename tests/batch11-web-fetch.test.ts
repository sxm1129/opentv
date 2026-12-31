import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { BRAND, CURRENT_MAC_HELPER, DISPLAY_NAMES, LEGACY_MAC_HELPERS } from '../shared/brand.ts';
import {
  buildCursorMcpDeeplink,
  buildVsCodeMcpDeeplink,
  isAllowedExternalUrl,
} from '../shared/external-urls.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

function installBasicDom(t: TestContext) {
  const win = Object.assign(new EventTarget(), {
    location: { origin: 'http://localhost', href: 'http://localhost/', pathname: '/', search: '', assign() {} },
  });
  const doc = Object.assign(new EventTarget(), {
    baseURI: 'http://localhost',
    documentElement: { dataset: {} },
    querySelector: () => ({ content: 'sha256:' + 'a'.repeat(64) }),
  });
  for (const [key, value] of Object.entries({ window: win, document: doc })) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test('McpView stdio command allowlist matches shared/external-urls.ts without importing it', async (t) => {
  const mcpSrc = readFileSync(fileURLToPath(new URL('../web/src/components/home/McpView.tsx', import.meta.url)), 'utf8');
  assert.doesNotMatch(mcpSrc, /from\s+['"]@shared\/external-urls['"]/);
  assert.match(mcpSrc, /ALLOWED_STDIO_COMMAND_BASENAMES/);

  const vite = await createTestViteModuleLoader(t);
  const { isAllowedMcpDeeplink } = await vite.ssrLoadModule('/src/components/home/McpView.tsx');

  const allowedCommands = [
    'node',
    'NODE',
    '/usr/local/bin/node',
    'C:\\Program Files\\nodejs\\node.exe',
    ...DISPLAY_NAMES,
    CURRENT_MAC_HELPER,
    `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/Frameworks/${CURRENT_MAC_HELPER}.app/Contents/MacOS/${CURRENT_MAC_HELPER}`,
    ...LEGACY_MAC_HELPERS,
    'Electron Helper',
    BRAND.internal.linuxExecutableName,
    `${BRAND.internal.winExecutableName}.exe`,
    `C:\\Apps\\${BRAND.internal.winExecutableName}.EXE`,
    'electron',
    'electron.exe',
  ];
  for (const command of allowedCommands) {
    const cursor = buildCursorMcpDeeplink('opentv', { type: 'stdio', command, args: ['/tmp/opentv/run-mcp.mjs'] });
    const vscode = buildVsCodeMcpDeeplink({ name: 'opentv', type: 'stdio', command, args: ['/tmp/opentv/run-mcp.mjs'] });
    assert.equal(isAllowedExternalUrl(cursor), true, `shared should allow cursor cmd: ${command}`);
    assert.equal(isAllowedExternalUrl(vscode), true, `shared should allow vscode cmd: ${command}`);
    assert.equal(isAllowedMcpDeeplink(cursor), true, `McpView should allow cursor cmd: ${command}`);
    assert.equal(isAllowedMcpDeeplink(vscode), true, `McpView should allow vscode cmd: ${command}`);
  }

  const deniedCommands = [
    'bash',
    '/bin/sh',
    'curl',
    'python3',
    'powershell.exe',
    'cmd.exe',
    '/usr/bin/env',
    'node.sh',
    'node/',
    'node ',
    'C:\\evil\\bash.exe',
    `evil-${BRAND.internal.linuxExecutableName}`,
    '',
  ];
  for (const command of deniedCommands) {
    const cursor = buildCursorMcpDeeplink('opentv', { type: 'stdio', command, args: ['/tmp/opentv/run-mcp.mjs'] });
    const vscode = buildVsCodeMcpDeeplink({ name: 'opentv', type: 'stdio', command, args: ['/tmp/opentv/run-mcp.mjs'] });
    assert.equal(isAllowedExternalUrl(cursor), false, `shared should deny cursor cmd: ${command}`);
    assert.equal(isAllowedExternalUrl(vscode), false, `shared should deny vscode cmd: ${command}`);
    assert.equal(isAllowedMcpDeeplink(cursor), false, `McpView should deny cursor cmd: ${command}`);
    assert.equal(isAllowedMcpDeeplink(vscode), false, `McpView should deny vscode cmd: ${command}`);
  }
});

test('githubRepository routes relay through apiFetch in standalone/mounted modes and keeps GitHub API uncredentialed', async (t) => {
  installBasicDom(t);
  const vite = await createTestViteModuleLoader(t);
  const { mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');
  const { createRepositoryStarsReader } = await vite.ssrLoadModule('/src/utils/githubRepository.ts');

  const standaloneCalls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    standaloneCalls.push({ url, init });
    if (url === '/api/github-stars') return Response.json({ stars: 42 });
    return Response.json({ stargazers_count: 99 });
  });
  assert.equal(await createRepositoryStarsReader()(), 42);
  assert.equal(standaloneCalls[0].url, '/api/github-stars');
  assert.equal(standaloneCalls[0].init?.credentials, 'same-origin');

  const hostedCalls: Array<{ url: string; init?: RequestInit }> = [];
  const dispose = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
      fetch: async (url: string, init?: RequestInit) => {
        hostedCalls.push({ url, init });
        return Response.json({ stars: 77 });
      },
    },
  });
  assert.equal(await createRepositoryStarsReader()(), 77);
  assert.equal(hostedCalls[0].url, '/api/opentv/github-stars');
  assert.equal(hostedCalls[0].init?.mode, 'same-origin');
  assert.equal(hostedCalls[0].init?.credentials, 'same-origin');
  assert.equal(hostedCalls[0].init?.redirect, 'error');

  // After unmount, AbortError must not fall back to external api.github.com.
  dispose();
  const afterDisposeStart = standaloneCalls.length;
  assert.equal(await createRepositoryStarsReader()(), 6);
  assert.equal(standaloneCalls.length, afterDisposeStart);
});

test('githubRepository falls back to uncredentialed api.github.com when relay returns 404', async (t) => {
  installBasicDom(t);
  const vite = await createTestViteModuleLoader(t);
  const { createRepositoryStarsReader } = await vite.ssrLoadModule('/src/utils/githubRepository.ts');

  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === '/api/github-stars') return new Response('missing', { status: 404 });
    return Response.json({ stargazers_count: 88 });
  });

  assert.equal(await createRepositoryStarsReader()(), 88);
  assert.deepEqual(
    calls.map((c) => c.url),
    ['/api/github-stars', `https://api.github.com/repos/${BRAND.repositorySlug}`],
  );
  assert.equal(calls[1].init?.credentials, 'omit');
  assert.equal(calls[1].init?.referrerPolicy, 'no-referrer');
});

test('apiUrl and asset/video fetch guards avoid double prefixing and external routing through apiFetch', async (t) => {
  installBasicDom(t);
  const vite = await createTestViteModuleLoader(t);
  const { apiUrl, mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');

  const apiRoutePattern = /^\/api(?:[/?#]|$)/;
  const samples = [
    '/api/projects/p1/assets/file?path=script.txt',
    '/api/opentv/projects/p1/assets/file?path=script.txt',
    '/api/remake/sample-media/sample-neon-rain/video',
    '/api/opentv/examples/demo/preview.mp4',
  ];
  for (const s of samples) {
    assert.equal(apiRoutePattern.test(s), true, `expected API route: ${s}`);
    assert.doesNotMatch(apiUrl(s), /^\/api\/(?:api|opentv\/api)\//);
  }
  const dispose = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
      fetch: async () => Response.json({}),
    },
  });
  t.after(dispose);
  for (const s of samples) {
    assert.match(apiUrl(s), /^\/api\/opentv\//);
    assert.doesNotMatch(apiUrl(s), /^\/api\/opentv\/api\//);
  }
  for (const nonApi of [
    'https://s3.example.com/signed.txt?X-Amz-Signature=abc',
    'http://cdn.example.com/video.mp4',
    '/templates/demo.mp4',
    '/api-other/file.txt',
    'data:text/plain,hello',
    'blob:http://localhost/123',
  ]) {
    assert.equal(apiRoutePattern.test(nonApi), false, `expected non-API URL: ${nonApi}`);
  }

  const canvasSrc = readFileSync(fileURLToPath(new URL('../web/src/components/canvas/CanvasWorkspace.tsx', import.meta.url)), 'utf8');
  const drawerSrc = readFileSync(fileURLToPath(new URL('../web/src/components/drawers/AssetLibraryDrawer.tsx', import.meta.url)), 'utf8');
  const modalSrc = readFileSync(fileURLToPath(new URL('../web/src/components/home/TemplateDetailModal.tsx', import.meta.url)), 'utf8');
  assert.match(canvasSrc, /\/\^\\\/api\(\?:\[\/\?#\]\|\$\)\/\.test\(url\) \? apiFetch\(url\) : fetch\(url, \{ credentials: 'omit' \}\)/);
  assert.match(drawerSrc, /\/\^\\\/api\(\?:\[\/\?#\]\|\$\)\/\.test\(url\) \? apiFetch\(url\) : fetch\(url, \{ credentials: 'omit' \}\)/);
  assert.match(modalSrc, /\/\^\\\/api\(\?:\[\/\?#\]\|\$\)\/\.test\(video\) \? apiFetch\(video, \{ signal: controller\.signal \}\) : fetch\(video, \{ signal: controller\.signal \}\)/);
});
