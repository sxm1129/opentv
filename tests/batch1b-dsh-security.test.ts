import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPlugin } from '../integrations/dsh/build.ts';
import {
  isTrustedStudioMessage,
  resolvePendingCardInteraction,
  validateLocalCardRequest,
} from '../integrations/dsh/plugin/src/security.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

function createMockReq(opts: {
  method: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}): IncomingMessage {
  const stream = Readable.from(opts.body !== undefined ? [Buffer.from(opts.body, 'utf8')] : []);
  return Object.assign(stream, {
    method: opts.method,
    headers: opts.headers ?? {},
  }) as unknown as IncomingMessage;
}

function createMockRes(): {
  res: ServerResponse;
  statusCode: () => number;
  json: () => Record<string, unknown>;
} {
  let code = 200;
  let body = '';
  const headers = new Map<string, string>();
  const res = {
    get statusCode() {
      return code;
    },
    set statusCode(next: number) {
      code = next;
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    flushHeaders() {
      return undefined;
    },
    write(chunk: string) {
      body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return this;
    },
  } as unknown as ServerResponse;
  return {
    res,
    statusCode: () => code,
    json: () => JSON.parse(body) as Record<string, unknown>,
  };
}

describe('DSH security helpers (integrations/dsh/plugin/src/security.ts)', () => {
  it('validates card-submit POST headers strictly against CSRF and DNS rebinding', () => {
    const valid = validateLocalCardRequest(
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3085',
          origin: 'http://127.0.0.1:3085',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json; charset=utf-8',
        },
      },
      { allowedMethod: 'POST', requireJsonContentType: true },
    );
    assert.deepEqual(valid, { ok: true });

    const validIpv6 = validateLocalCardRequest(
      {
        method: 'POST',
        headers: {
          Host: '[::1]:3085',
          Origin: 'http://[::1]:3085',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'APPLICATION/JSON;charset=UTF-8',
        },
      },
      { allowedMethod: 'POST', requireJsonContentType: true },
    );
    assert.deepEqual(validIpv6, { ok: true });

    const validReferer = validateLocalCardRequest(
      {
        method: 'POST',
        headers: {
          host: 'localhost:3085',
          referer: 'http://localhost:3085/sessions/1?tab=chat',
          'content-type': 'application/json',
        },
      },
      { allowedMethod: 'POST', requireJsonContentType: true },
    );
    assert.deepEqual(validReferer, { ok: true });

    const validDefaultPort = validateLocalCardRequest(
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1:80',
          'content-type': 'application/json',
        },
      },
      { allowedMethod: 'POST', requireJsonContentType: true },
    );
    assert.deepEqual(validDefaultPort, { ok: true });

    const cases: Array<{
      label: string;
      method: string;
      headers: Record<string, string | string[] | undefined>;
      status: number;
    }> = [
      {
        label: 'GET method',
        method: 'GET',
        headers: { host: '127.0.0.1:3085', 'content-type': 'application/json' },
        status: 405,
      },
      {
        label: 'missing host',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'foreign host',
        method: 'POST',
        headers: { host: 'evil.example:3085', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'host spoofing subdomain',
        method: 'POST',
        headers: { host: '127.0.0.1.evil.example:3085', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'host with path',
        method: 'POST',
        headers: { host: '127.0.0.1:3085/foo', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'host with port 0',
        method: 'POST',
        headers: { host: '127.0.0.1:0', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'host with port > 65535',
        method: 'POST',
        headers: { host: '127.0.0.1:70000', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'duplicate host header',
        method: 'POST',
        headers: { host: ['127.0.0.1:3085', 'evil.example:3085'], 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'cross-site fetch site',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'same-site fetch site',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'same-site', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'none fetch site on POST',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'none', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'foreign origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'https://evil.example', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'null origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'null', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'empty origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: '', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'mismatched loopback port in origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://127.0.0.1:41730', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'mismatched loopback host in origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://localhost:3085', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'https scheme in origin',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'https://127.0.0.1:3085', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'origin with path',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://127.0.0.1:3085/', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'foreign referer when origin absent',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', referer: 'http://evil.example/page', 'content-type': 'application/json' },
        status: 403,
      },
      {
        label: 'text/plain content-type',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://127.0.0.1:3085', 'content-type': 'text/plain' },
        status: 415,
      },
      {
        label: 'missing content-type',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://127.0.0.1:3085' },
        status: 415,
      },
      {
        label: 'application/jsonx content-type',
        method: 'POST',
        headers: { host: '127.0.0.1:3085', origin: 'http://127.0.0.1:3085', 'content-type': 'application/jsonx' },
        status: 415,
      },
    ];

    for (const tc of cases) {
      const result = validateLocalCardRequest(
        { method: tc.method, headers: tc.headers },
        { allowedMethod: 'POST', requireJsonContentType: true },
      );
      assert.equal(result.ok, false, `expected rejection for ${tc.label}`);
      if (!result.ok) {
        assert.equal(result.status, tc.status, `unexpected status for ${tc.label}`);
      }
    }
  });

  it('validates card-pending GET headers strictly', () => {
    assert.deepEqual(
      validateLocalCardRequest(
        {
          method: 'GET',
          headers: {
            host: '127.0.0.1:3085',
            origin: 'http://127.0.0.1:3085',
            'sec-fetch-site': 'same-origin',
          },
        },
        { allowedMethod: 'GET' },
      ),
      { ok: true },
    );
    assert.deepEqual(
      validateLocalCardRequest(
        { method: 'GET', headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'none' } },
        { allowedMethod: 'GET' },
      ),
      { ok: true },
    );
    const nonGet = validateLocalCardRequest(
      { method: 'POST', headers: { host: '127.0.0.1:3085' } },
      { allowedMethod: 'GET' },
    );
    assert.equal(nonGet.ok, false);
    if (!nonGet.ok) assert.equal(nonGet.status, 405);

    const foreignHost = validateLocalCardRequest(
      { method: 'GET', headers: { host: 'evil.example:3085' } },
      { allowedMethod: 'GET' },
    );
    assert.equal(foreignHost.ok, false);
    if (!foreignHost.ok) assert.equal(foreignHost.status, 403);

    const crossSite = validateLocalCardRequest(
      { method: 'GET', headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'cross-site' } },
      { allowedMethod: 'GET' },
    );
    assert.equal(crossSite.ok, false);
    if (!crossSite.ok) assert.equal(crossSite.status, 403);
  });

  it('requires exact non-empty callId in resolvePendingCardInteraction (no toolName fallback)', () => {
    let resolved: { cancelled?: boolean; payload?: Record<string, unknown> } | null = null;
    const pending = new Map([
      [
        'call-exact-1',
        {
          id: 'call-exact-1',
          toolName: 'opentv_dsh_quick_brief',
          resolve: (value: { cancelled?: boolean; payload?: Record<string, unknown> }) => {
            resolved = value;
          },
        },
      ],
    ]);

    assert.equal(
      resolvePendingCardInteraction(pending, {
        callId: '',
        ...({ toolName: 'opentv_dsh_quick_brief' } as Record<string, unknown>),
        payload: { approved: true },
      }),
      null,
    );
    assert.equal(
      resolvePendingCardInteraction(pending, {
        callId: '   ',
        ...({ toolName: 'opentv_dsh_quick_brief' } as Record<string, unknown>),
      }),
      null,
    );
    assert.equal(resolvePendingCardInteraction(pending, { callId: 'call-wrong' }), null);
    assert.equal(resolved, null);

    const matched = resolvePendingCardInteraction(pending, {
      callId: 'call-exact-1',
      cancelled: false,
      payload: { aspectRatio: '9:16' },
    });
    assert.equal(matched, 'call-exact-1');
    assert.deepEqual(resolved, { cancelled: false, payload: { aspectRatio: '9:16' } });
  });

  it('validates Studio postMessage origin and optional source strictly', () => {
    const expected = 'http://127.0.0.1:41730';
    const iframeWin = { kind: 'iframe' };
    const otherWin = { kind: 'other' };

    assert.equal(isTrustedStudioMessage({ origin: expected, source: iframeWin }, expected, iframeWin), true);
    assert.equal(isTrustedStudioMessage({ origin: expected, source: iframeWin }, expected), true);

    assert.equal(isTrustedStudioMessage({ origin: '', source: iframeWin }, expected, iframeWin), false);
    assert.equal(isTrustedStudioMessage({ origin: 'null', source: iframeWin }, expected, iframeWin), false);
    assert.equal(isTrustedStudioMessage({ origin: undefined, source: iframeWin }, expected, iframeWin), false);
    assert.equal(isTrustedStudioMessage({ origin: null, source: iframeWin }, expected, iframeWin), false);
    assert.equal(
      isTrustedStudioMessage({ origin: 'https://evil.example', source: iframeWin }, expected, iframeWin),
      false,
    );
    assert.equal(
      isTrustedStudioMessage({ origin: 'http://localhost:41730', source: iframeWin }, expected, iframeWin),
      false,
    );
    assert.equal(
      isTrustedStudioMessage({ origin: 'http://127.0.0.1:9999', source: iframeWin }, expected, iframeWin),
      false,
    );
    assert.equal(
      isTrustedStudioMessage({ origin: expected, source: iframeWin }, 'https://evil.example', iframeWin),
      false,
    );
    assert.equal(isTrustedStudioMessage({ origin: expected, source: otherWin }, expected, iframeWin), false);
    assert.equal(isTrustedStudioMessage({ origin: expected, source: iframeWin }, expected, null), false);
    assert.equal(isTrustedStudioMessage({ origin: expected, source: iframeWin }, expected, undefined), false);
    assert.equal(isTrustedStudioMessage({ origin: expected, source: null }, expected, null), false);
  });
});

describe('DSH compiled server & client bundle security enforcement', () => {
  const tempDirs: string[] = [];

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces CSRF guards and exact callId matching on built /opentv-dsh/card-submit and /opentv-dsh/card-pending routes', async (t) => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-sec-srv-'));
    tempDirs.push(tempOut);

    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });
    const dshBinDir = path.join(tempOut, 'dsh-host', 'bin');
    const dshMcpDir = path.join(tempOut, 'dsh-host', 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'lib');
    const dshToolsDir = path.join(tempOut, 'dsh-host', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib');
    await mkdir(dshBinDir, { recursive: true });
    await mkdir(dshMcpDir, { recursive: true });
    await mkdir(dshToolsDir, { recursive: true });
    const fakeEntry = path.join(dshBinDir, 'dsh.js');
    await writeFile(fakeEntry, '// stub entry\n', 'utf8');
    await writeFile(path.join(dshMcpDir, 'index.js'), 'export async function apply() {}\n', 'utf8');
    await writeFile(
      path.join(dshToolsDir, 'index.js'),
      'export function defineTool(def) { return def; }\n',
      'utf8',
    );

    const projectsDir = path.join(tempOut, 'projects');
    await mkdir(projectsDir, { recursive: true });

    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, projectsDir }));

    const routes = new Map<string, RouteHandler>();
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec?: { callId?: string }) => Promise<Record<string, unknown>> }>();
    const disposeListeners: Array<() => void> = [];

    const mockCtx = {
      logger: () => ({
        info: () => undefined,
        warn: () => undefined,
      }),
      webServer: {
        register: (route: { kind: 'exact' | 'prefix'; path: string; handler: RouteHandler }) => {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      tools: {
        register: (def: { name: string; execute: (args: Record<string, unknown>, exec?: { callId?: string }) => Promise<Record<string, unknown>> }) => {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      on: (event: string, listener: () => void) => {
        if (event === 'dispose') disposeListeners.push(listener);
      },
    };

    const prevArgv1 = process.argv[1];
    process.argv[1] = fakeEntry;
    try {
      const plugin = await import(pathToFileURL(result.serverEntry).href);
      await plugin.apply(mockCtx, { root: REPO_ROOT, port: 41730, projectsDir });
    } finally {
      process.argv[1] = prevArgv1;
    }

    const cardSubmit = routes.get('/opentv-dsh/card-submit');
    const cardPending = routes.get('/opentv-dsh/card-pending');
    const quickBrief = tools.get('opentv_dsh_quick_brief');
    assert.ok(cardSubmit, '/opentv-dsh/card-submit should be registered');
    assert.ok(cardPending, '/opentv-dsh/card-pending should be registered');
    assert.ok(quickBrief, 'opentv_dsh_quick_brief should be registered');

    const replyPromise = quickBrief.execute({}, { callId: 'call-brief-1' });

    const pendingBadMethod = createMockRes();
    await cardPending(createMockReq({ method: 'POST', headers: { host: '127.0.0.1:3085' } }), pendingBadMethod.res);
    assert.equal(pendingBadMethod.statusCode(), 405);

    const pendingBadHost = createMockRes();
    await cardPending(createMockReq({ method: 'GET', headers: { host: 'evil.example:3085' } }), pendingBadHost.res);
    assert.equal(pendingBadHost.statusCode(), 403);

    const pendingCrossSite = createMockRes();
    await cardPending(
      createMockReq({ method: 'GET', headers: { host: '127.0.0.1:3085', 'sec-fetch-site': 'cross-site' } }),
      pendingCrossSite.res,
    );
    assert.equal(pendingCrossSite.statusCode(), 403);

    const pendingOk = createMockRes();
    await cardPending(
      createMockReq({
        method: 'GET',
        headers: {
          host: '127.0.0.1:3085',
          origin: 'http://127.0.0.1:3085',
          'sec-fetch-site': 'same-origin',
        },
      }),
      pendingOk.res,
    );
    assert.equal(pendingOk.statusCode(), 200);
    assert.equal((pendingOk.json().pending as Array<{ id: string }>)[0]?.id, 'call-brief-1');

    const validHeaders = {
      host: '127.0.0.1:3085',
      origin: 'http://127.0.0.1:3085',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json; charset=utf-8',
    };

    const submitGet = createMockRes();
    await cardSubmit(createMockReq({ method: 'GET', headers: validHeaders }), submitGet.res);
    assert.equal(submitGet.statusCode(), 405);

    const submitBadHost = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, host: 'evil.example:3085' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitBadHost.res,
    );
    assert.equal(submitBadHost.statusCode(), 403);

    const submitCrossSite = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitCrossSite.res,
    );
    assert.equal(submitCrossSite.statusCode(), 403);

    const submitSameSite = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, 'sec-fetch-site': 'same-site' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitSameSite.res,
    );
    assert.equal(submitSameSite.statusCode(), 403);

    const submitForeignOrigin = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, origin: 'http://evil.example' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitForeignOrigin.res,
    );
    assert.equal(submitForeignOrigin.statusCode(), 403);

    const submitNullOrigin = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, origin: 'null' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitNullOrigin.res,
    );
    assert.equal(submitNullOrigin.statusCode(), 403);

    const submitTextPlain = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: { ...validHeaders, 'content-type': 'text/plain' },
        body: JSON.stringify({ callId: 'call-brief-1' }),
      }),
      submitTextPlain.res,
    );
    assert.equal(submitTextPlain.statusCode(), 415);

    const submitMissingCallId = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({ toolName: 'opentv_dsh_quick_brief', payload: { aspectRatio: '16:9' } }),
      }),
      submitMissingCallId.res,
    );
    assert.equal(submitMissingCallId.statusCode(), 404);

    const submitValid = createMockRes();
    await cardSubmit(
      createMockReq({
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({
          callId: 'call-brief-1',
          toolName: 'opentv_dsh_quick_brief',
          payload: { aspectRatio: '16:9', style: 'noir', computeRoute: 'local-h3' },
        }),
      }),
      submitValid.res,
    );
    assert.equal(submitValid.statusCode(), 200);
    assert.equal(submitValid.json().resolvedId, 'call-brief-1');

    const reply = await replyPromise;
    assert.equal(reply.ok, true);
    assert.equal(reply.aspectRatio, '16:9');
    assert.equal(reply.style, 'noir');

    for (const fn of disposeListeners) fn();
  });

  it('rejects untrusted postMessage origins and sources in built client.js', async () => {
    const tempOut = await mkdtemp(path.join(os.tmpdir(), 'opentv-dsh-sec-cli-'));
    tempDirs.push(tempOut);

    const result = await buildPlugin({ root: REPO_ROOT, outDir: tempOut });
    const clientCode = await readFile(result.clientEntry, 'utf8');

    const messageListeners: Array<(event: { origin?: unknown; source?: unknown; data?: unknown }) => void> = [];
    const openTabCalls: Array<{ kind: string; options?: Record<string, unknown> }> = [];
    const startSessionCalls: Array<Record<string, unknown> | undefined> = [];
    const effectListeners: Array<() => void> = [];
    let loadedModule: Record<string, any> | null = null;

    const fakeWindow: Record<string, any> = {
      innerWidth: 1440,
      addEventListener: (type: string, listener: (event: { origin?: unknown; source?: unknown; data?: unknown }) => void) => {
        if (type === 'message') messageListeners.push(listener);
      },
      removeEventListener: (type: string, listener: (event: { origin?: unknown; source?: unknown; data?: unknown }) => void) => {
        if (type === 'message') {
          const idx = messageListeners.indexOf(listener);
          if (idx >= 0) messageListeners.splice(idx, 1);
        }
      },
      __ModuleLoader__: {
        load: ({ factory }: { factory: (req: (spec: string) => unknown) => Record<string, any> }) => {
          loadedModule = factory((spec: string) => {
            if (spec === 'react') {
              return {
                default: { Fragment: Symbol('Fragment') },
                Fragment: Symbol('Fragment'),
                useEffect: (fn: () => void) => effectListeners.push(fn),
                useRef: () => ({ current: null }),
                useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
              };
            }
            if (spec === 'react/jsx-runtime') {
              return { Fragment: Symbol('Fragment'), jsx: () => null, jsxs: () => null };
            }
            if (spec === '@deepseek-ai/dsh-client-ui-sidebar-right') {
              return { useTabInfo: () => ({ tab: { visible: true, navigation: { params: {} } } }) };
            }
            throw new Error(`Unexpected require: ${spec}`);
          });
        },
      },
    };

    const evaluateClient = new Function('window', clientCode);
    evaluateClient(fakeWindow);
    assert.ok(loadedModule);

    const disposeListeners: Array<() => void> = [];
    (loadedModule as Record<string, any>).apply({
      effect: (cb: () => (() => void) | void) => {
        cb();
        return () => undefined;
      },
      slots: {
        inject: (_name: string, cb: () => (() => void) | void) => {
          cb();
          return () => undefined;
        },
        register: () => () => undefined,
      },
      sidebarRightTabs: { register: () => () => undefined },
      sidebarRight: {
        openTab: async (kind: string, options?: Record<string, unknown>) => {
          openTabCalls.push({ kind, options });
        },
      },
      uiWorkspace: {
        startSession: async (options?: Record<string, unknown>) => {
          startSessionCalls.push(options);
          return 'sess-1';
        },
      },
      actionCards: { register: () => () => undefined },
      on: (event: string, listener: () => void) => {
        if (event === 'dispose') disposeListeners.push(listener);
      },
    });

    assert.equal(messageListeners.length, 1, 'onStudioAgentPrompt should be registered');
    const onPrompt = messageListeners[0]!;
    const childWin = { frame: 'studio' };
    const payload = { source: 'opentv-studio', type: 'opentv:agent-prompt', prompt: 'Make shot 1', projectId: 'p1' };

    for (const badEvent of [
      { origin: '', source: childWin, data: payload },
      { origin: 'null', source: childWin, data: payload },
      { origin: undefined, source: childWin, data: payload },
      { origin: 'https://evil.example', source: childWin, data: payload },
      { origin: 'http://127.0.0.1:9999', source: childWin, data: payload },
      { origin: 'http://127.0.0.1:41730', source: null, data: payload },
      { origin: 'http://127.0.0.1:41730', source: fakeWindow, data: payload },
    ]) {
      onPrompt(badEvent);
    }
    await new Promise((r) => setImmediate(r));
    assert.equal(startSessionCalls.length, 0);
    assert.equal(openTabCalls.length, 0);

    onPrompt({ origin: 'http://127.0.0.1:41730', source: childWin, data: payload });
    await new Promise((r) => setImmediate(r));
    assert.equal(startSessionCalls.length, 1);
    assert.equal(openTabCalls.length, 1);

    assert.ok(clientCode.includes('isTrustedStudioMessage'), 'client bundle should include isTrustedStudioMessage');
    assert.ok(clientCode.includes('contentWindow'), 'opentv:state listener should verify iframe contentWindow');

    for (const fn of disposeListeners) fn();
    assert.equal(messageListeners.length, 0, 'dispose should remove message listener');
  });
});
