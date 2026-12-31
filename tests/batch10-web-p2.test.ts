import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test, type TestContext } from 'node:test';
import { createServer } from 'vite';
import { buildCursorMcpDeeplink, buildVsCodeMcpDeeplink } from '../shared/external-urls.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function installDomEnv(t: TestContext, initialHidden = false) {
  const timers = new Map<number, { run: () => void; delay: number; interval: boolean }>();
  let nextId = 0;
  const win = Object.assign(new EventTarget(), {
    location: { origin: 'http://localhost', pathname: '/projects/p', search: '', assign() {}, reload() {} },
    matchMedia: () => ({ matches: false }),
    setTimeout(run: () => void, delay: number) {
      timers.set(++nextId, { run, delay, interval: false });
      return nextId;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    setInterval(run: () => void, delay: number) {
      timers.set(++nextId, { run, delay, interval: true });
      return nextId;
    },
    clearInterval(id: number) {
      timers.delete(id);
    },
  });
  const doc = Object.assign(new EventTarget(), {
    hidden: initialHidden,
    baseURI: 'http://localhost',
    documentElement: { dataset: {}, setAttribute() {}, style: {} },
    querySelector: (selector: string) =>
      selector.includes('od-release')
        ? { content: 'sha256:' + 'a'.repeat(64), getAttribute: () => null, setAttribute() {} }
        : { content: '', getAttribute: () => null, setAttribute() {} },
  });
  const sources: MockEventSource[] = [];
  class MockEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    url: string;
    readyState = 0;
    closed = false;
    constructor(url: string) {
      super();
      this.url = url;
      sources.push(this);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }
  const globals: Record<string, unknown> = { window: win, document: doc, EventSource: MockEventSource };
  for (const [key, value] of Object.entries(globals)) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (prev) Object.defineProperty(globalThis, key, prev);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const tickTimeout = () => {
    const entry = [...timers.entries()].find(([, v]) => !v.interval);
    assert.ok(entry, 'expected one pending timeout');
    timers.delete(entry[0]);
    entry[1].run();
    return entry[1].delay;
  };
  return { win, doc, timers, sources, tickTimeout };
}

test('client.ts merges Headers and tuple headers in both standalone and mounted modes', async (t) => {
  installDomEnv(t);
  const vite = await createTestViteModuleLoader(t);
  const { apiRequest } = await vite.ssrLoadModule('/src/api/client.ts');
  const { mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');

  const standaloneCalls: Array<{ headers: Headers }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    standaloneCalls.push({ headers: new Headers(init?.headers) });
    return Response.json({ ok: true });
  });

  await apiRequest('/ping', { headers: new Headers({ 'X-Custom': 'hdr-1', 'content-type': 'text/plain' }) });
  await apiRequest('/ping', { headers: [['X-Tuple', 'tup-1'], ['X-Second', '2']] });
  assert.equal(standaloneCalls[0].headers.get('x-custom'), 'hdr-1');
  assert.equal(standaloneCalls[0].headers.get('content-type'), 'text/plain');
  assert.equal(standaloneCalls[1].headers.get('x-tuple'), 'tup-1');
  assert.equal(standaloneCalls[1].headers.get('x-second'), '2');
  assert.equal(standaloneCalls[1].headers.get('content-type'), 'application/json');

  const prevMounted = Object.getOwnPropertyDescriptor(globalThis, '__OPENTV_MOUNTED__');
  Object.defineProperty(globalThis, '__OPENTV_MOUNTED__', { value: true, configurable: true, writable: true });
  t.after(() => {
    if (prevMounted) Object.defineProperty(globalThis, '__OPENTV_MOUNTED__', prevMounted);
    else Reflect.deleteProperty(globalThis, '__OPENTV_MOUNTED__');
  });

  const hostedHeaders: unknown[] = [];
  const dispose = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
      fetch: async (_url: string, init?: RequestInit) => {
        hostedHeaders.push(init?.headers);
        return Response.json({ ok: true });
      },
    },
  });
  t.after(dispose);

  await apiRequest('/ping', { headers: new Headers({ 'X-Hosted': 'yes', 'Content-Type': 'text/csv' }) });
  await apiRequest('/ping', { headers: [['X-Pair', 'ok']] });
  for (const h of hostedHeaders) {
    assert.equal(Object.getPrototypeOf(h), Object.prototype, 'mounted headers must be a plain record');
  }
  const first = hostedHeaders[0] as Record<string, string>;
  const second = hostedHeaders[1] as Record<string, string>;
  assert.equal(first['x-hosted'], 'yes');
  assert.equal(first['content-type'], 'text/csv');
  assert.equal(second['x-pair'], 'ok');
  assert.equal(second['content-type'], 'application/json');
});

test('sse.ts stops reconnecting on 401/403/404 and applies exponential backoff in standalone mode', async (t) => {
  const { sources, timers, tickTimeout } = installDomEnv(t);
  const vite = await createTestViteModuleLoader(t);
  const { mountApi } = await vite.ssrLoadModule('/src/api/transport.ts');
  const { subscribeEvents } = await vite.ssrLoadModule('/src/api/sse.ts');

  const stopStandalone = subscribeEvents(() => {});
  for (const lower of [2500, 5000, 10_000, 20_000, 24_000]) {
    sources.at(-1)!.dispatchEvent(new Event('error'));
    const delay = tickTimeout();
    assert.ok(delay >= lower && delay <= Math.min(30_000, lower * 1.25), `unexpected delay ${delay} for lower=${lower}`);
  }
  sources.at(-1)!.dispatchEvent(new MessageEvent('connected', { data: '{"type":"connected"}' }));
  sources.at(-1)!.dispatchEvent(new Event('error'));
  assert.ok(tickTimeout() <= 3125);
  sources.at(-1)!.readyState = 2;
  sources.at(-1)!.dispatchEvent(new Event('error'));
  assert.equal(timers.size, 0, 'native EventSource CLOSED must stop reconnecting');
  stopStandalone();

  for (const status of [401, 403, 404]) {
    const dispose = mountApi({
      manifest: { name: 'opentv' },
      sdk: {
        session: {
          on: () => () => {},
          reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
          getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
        },
        fetch: async () => new Response('nope', { status }),
      },
    });
    const stop = subscribeEvents(() => {});
    await flush();
    await flush();
    assert.equal(timers.size, 0, `HTTP ${status} must stop SSE reconnect loop`);
    stop();
    dispose();
  }

  const disposeRetry = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
      fetch: async () => new Response('busy', { status: 503 }),
    },
  });
  const stopRetry = subscribeEvents(() => {});
  await flush();
  await flush();
  assert.equal(timers.size, 1, 'transient 503 must keep backing off');
  stopRetry();
  disposeRetry();
});

test('McpView isAllowedMcpDeeplink and SettingsCenter safeCloudSupportHref reject dangerous schemes', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { isAllowedMcpDeeplink } = await vite.ssrLoadModule('/src/components/home/McpView.tsx');
  const { safeCloudSupportHref } = await vite.ssrLoadModule('/src/components/settings/SettingsCenter.tsx');

  const cursorLink = buildCursorMcpDeeplink('opentv', { type: 'http', url: 'http://127.0.0.1:4318/mcp' });
  const vscodeLink = buildVsCodeMcpDeeplink({ name: 'opentv', type: 'http', url: 'http://127.0.0.1:4318/mcp' });
  const cursorStdioLink = buildCursorMcpDeeplink('opentv', { type: 'stdio', command: 'node', args: ['/tmp/opentv/run-mcp.mjs'] });
  const vscodeStdioLink = buildVsCodeMcpDeeplink({ name: 'opentv', type: 'stdio', command: 'node', args: ['/tmp/opentv/run-mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } });
  assert.equal(isAllowedMcpDeeplink(cursorLink), true);
  assert.equal(isAllowedMcpDeeplink(vscodeLink), true);
  assert.equal(isAllowedMcpDeeplink(cursorStdioLink), true);
  assert.equal(isAllowedMcpDeeplink(vscodeStdioLink), true);
  assert.equal(isAllowedMcpDeeplink('https://example.com/install'), true);
  assert.equal(isAllowedMcpDeeplink('http://127.0.0.1:4318/install'), true);
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:ops@example.com',
    'https://example.com/\nfoo',
    'cursor://evil.example/mcp/install?name=opentv&config=e30=',
    'cursor://anysphere.cursor-deeplink/mcp/install?name=opentv&config=!!!',
    buildCursorMcpDeeplink('opentv', { type: 'http', url: 'https://evil.example/mcp' }),
    buildCursorMcpDeeplink('opentv', { type: 'stdio', command: 'node', args: ['/tmp/../evil.mjs'] }),
    buildCursorMcpDeeplink('opentv', { type: 'stdio', command: 'node', args: ['/tmp/run-mcp.mjs'], env: { NODE_OPTIONS: '--require /tmp/x' } }),
    'vscode:mcp/install?%7B%22name%22%3A%22evil%22%7D',
    'vscode:mcp/install?%ZZ',
    'vscode:mcp/install?%7B%7D&extra=1',
  ]) {
    assert.equal(isAllowedMcpDeeplink(bad), false, `expected blocked deeplink: ${bad}`);
  }

  assert.equal(safeCloudSupportHref('https://support.example.com/help'), 'https://support.example.com/help');
  assert.equal(safeCloudSupportHref('http://support.example.com/help'), 'http://support.example.com/help');
  for (const bad of [
    undefined,
    '',
    'not-a-url',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'mailto:help@example.com',
  ]) {
    assert.equal(safeCloudSupportHref(bad), undefined, `expected blocked support href: ${String(bad)}`);
  }
});

test('AgentPanel export window.open enforces noopener,noreferrer', () => {
  const src = readFileSync(fileURLToPath(new URL('../web/src/components/agent/AgentPanel.tsx', import.meta.url)), 'utf8');
  assert.match(src, /window\.open\(api\.getAgentSessionExportUrl\(activeProjectId,\s*activeSession\.id\),\s*'_blank',\s*'noopener,noreferrer'\)/);
});

test('RootRouteErrorBoundary hides raw error.message while preserving chunk-load UX', async (t) => {
  installDomEnv(t);
  const vite = await createTestViteModuleLoader(t);
  const { RootRouteErrorBoundary } = await vite.ssrLoadModule('/src/components/common/RootRouteErrorBoundary.tsx');
  const { initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mount = initializeStore({ get: () => null, set() {} });
  t.after(() => mount.dispose());
  const { renderRouteError } = await vite.ssrLoadModule('/@fs/' + fileURLToPath(new URL('./fixtures/route-error.ts', import.meta.url)));

  const secretErr = new Error('Secret path /Users/alice/.env token=sk-live-12345');
  const genericHtml = renderRouteError(RootRouteErrorBoundary, secretErr);
  assert.match(genericHtml, /root-route-error-boundary/);
  assert.doesNotMatch(genericHtml, /Secret path|\/Users\/alice|sk-live-12345/);

  const chunkErr = new Error('Loading chunk 42 failed /private/secret-chunk.js');
  const chunkHtml = renderRouteError(RootRouteErrorBoundary, chunkErr);
  assert.match(chunkHtml, /root-route-error-boundary/);
  assert.match(chunkHtml, /lazy-loaded bundle|模块加载失败/);
  assert.doesNotMatch(chunkHtml, /\/private\/secret-chunk\.js/);
});

test('useMembership pauses 60s refresh and 1s countdown intervals while document is hidden', async (t) => {
  const { doc, timers } = installDomEnv(t, false);
  const hookBridge = {
    useState: (_init: unknown): [unknown, (next: unknown) => void] => [undefined, () => {}],
    useEffect: (_effect: () => void | (() => void)) => {},
  };
  Object.defineProperty(globalThis, '__otvTestHooks', { value: hookBridge, configurable: true, writable: true });
  t.after(() => Reflect.deleteProperty(globalThis, '__otvTestHooks'));
  const vite = await createServer({
    configFile: 'web/vite.config.ts',
    server: { middlewareMode: true, port: 0, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'mock-membership-react-hooks',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/components/billing/useMembership.ts')) {
          return code
            .replace("from 'react'", "from 'virtual:membership-react-hooks'")
            .replace("from '@/store/useAppStore'", "from 'virtual:membership-react-hooks'");
        }
        return null;
      },
      resolveId(id) {
        if (id === 'virtual:membership-react-hooks') return '\0membership-react-hooks';
        return null;
      },
      load(id) {
        if (id === '\0membership-react-hooks') {
          return [
            'export const useState = (init) => globalThis.__otvTestHooks.useState(init);',
            'export const useEffect = (fn) => globalThis.__otvTestHooks.useEffect(fn);',
            'export const useAppStore = (sel) => sel(globalThis.__otvTestHooks.state);',
          ].join(' ');
        }
        return null;
      },
    }],
  });
  t.after(() => vite.close());
  Object.assign(hookBridge, {
    state: {
      locale: 'en-US',
      standalone: true,
      runtimeConfig: { featureFlags: { pricingPageEnabled: true } },
      accountStatus: { signedIn: false, mode: 'local', checkedAt: '', connectorInstalled: false },
    },
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ config: null }));

  const { useMembership } = await vite.ssrLoadModule('/src/components/billing/useMembership.ts');

  const runMount = (hidden: boolean) => {
    doc.hidden = hidden;
    const stateValues: unknown[] = [
      { key: JSON.stringify([undefined, undefined, 'en-US']), data: { config: { campaign: undefined }, grants: [] } },
      Date.now(),
      0,
    ];
    const effects: Array<() => void | (() => void)> = [];
    const cleanups: Array<() => void> = [];
    let refreshCount = 0;
    let tickCount = 0;
    let stateIdx = 0;
    hookBridge.useState = (init: unknown) => {
      const idx = stateIdx++;
      if (!(idx in stateValues)) stateValues[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        if (idx === 1) tickCount++;
        if (idx === 2) refreshCount++;
        stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
      };
      return [stateValues[idx], setter];
    };
    hookBridge.useEffect = (effect: () => void | (() => void)) => {
      effects.push(effect);
    };
    function Probe() {
      useMembership(true);
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    for (const effect of effects) {
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    }
    return { cleanups, getRefreshCount: () => refreshCount, getTickCount: () => tickCount };
  };

  const activeDelays = () => [...timers.values()].filter((v) => v.interval).map((v) => v.delay).sort((a, b) => a - b);

  const visibleMount = runMount(false);
  assert.deepEqual(activeDelays(), [1000, 60000]);
  assert.equal(visibleMount.getRefreshCount(), 0, 'mount while visible must not trigger an immediate duplicate refresh');
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(activeDelays(), [], 'hidden tab must pause both intervals');
  const ticksBeforeReturn = visibleMount.getTickCount();
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(activeDelays(), [1000, 60000], 'returning visible must restart both intervals');
  assert.equal(visibleMount.getRefreshCount(), 1, 'returning visible must refresh membership once');
  assert.ok(visibleMount.getTickCount() > ticksBeforeReturn, 'returning visible must recompute countdown clock');
  for (const fn of visibleMount.cleanups) fn();
  assert.deepEqual(activeDelays(), []);

  const hiddenMount = runMount(true);
  assert.deepEqual(activeDelays(), [], 'mount while hidden must not schedule intervals');
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(activeDelays(), [1000, 60000]);
  assert.equal(hiddenMount.getRefreshCount(), 1, 'first reveal after hidden mount must refresh once');
  for (const fn of hiddenMount.cleanups) fn();
  assert.deepEqual(activeDelays(), []);
});

test('shellPreferences catches rejected storage.set and storage.remove calls cleanly', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { shellPreferences } = await vite.ssrLoadModule('/@fs/' + process.cwd() + '/packages/opentv/src/preferences.ts');
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  const storage = {
    get: async () => ({ ok: true, data: { value: null } }),
    set: async () => { throw new Error('QUOTA_EXCEEDED'); },
    remove: async () => { throw new Error('STORAGE_OFFLINE'); },
  };
  const prefs = await shellPreferences(storage);
  prefs.set('homeDraft.ws1', 'draft-scoped');
  prefs.set('homeDraft.ws1', '');
  prefs.set('homeDraft', 'draft-global');
  prefs.set('homeDraft', '');
  prefs.set('theme', 'dark');
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rejections.length, 0);
  assert.equal(prefs.get('homeDraft.ws1'), null);
  assert.equal(prefs.get('homeDraft'), '');
  assert.equal(prefs.get('theme'), 'dark');
});
