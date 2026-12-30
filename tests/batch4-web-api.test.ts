import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { hostedApiPrefix } from '../shared/api-prefix.ts';
import type { ApiError as ApiErrorType } from '../web/src/api/job-poll.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

function isApiError(err: unknown, ApiErrorCtor: unknown): err is ApiErrorType {
  return typeof ApiErrorCtor === 'function' && err instanceof ApiErrorCtor;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function setGlobal(t: TestContext, key: string, value: unknown) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, key, prev);
    else Reflect.deleteProperty(globalThis, key);
  });
}

interface MockXhrRecord {
  method: string;
  url: string;
  headers: Record<string, string>;
  withCredentials: boolean;
  body: unknown;
}

function installMockXhr(
  t: TestContext,
  respond: (rec: MockXhrRecord) => { status: number; responseText: string; progress?: Array<[number, number]> },
): MockXhrRecord[] {
  const records: MockXhrRecord[] = [];
  class MockXMLHttpRequest {
    method = '';
    url = '';
    headers: Record<string, string> = {};
    withCredentials = false;
    status = 0;
    responseText = '';
    upload: { onprogress: ((evt: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
      onprogress: null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(key: string, value: string) {
      this.headers[key.toLowerCase()] = value;
    }
    send(body: unknown) {
      const rec: MockXhrRecord = {
        method: this.method,
        url: this.url,
        headers: { ...this.headers },
        withCredentials: this.withCredentials,
        body,
      };
      records.push(rec);
      const reply = respond(rec);
      queueMicrotask(() => {
        for (const [loaded, total] of reply.progress ?? []) {
          this.upload.onprogress?.({ lengthComputable: true, loaded, total });
        }
        this.status = reply.status;
        this.responseText = reply.responseText;
        this.onload?.();
      });
    }
  }
  setGlobal(t, 'XMLHttpRequest', MockXMLHttpRequest);
  return records;
}

async function loadWebApi(t: TestContext) {
  const vite = await createTestViteModuleLoader(t);
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  const remake = await vite.ssrLoadModule('/src/api/remake.ts');
  const voiceCompanion = await vite.ssrLoadModule('/src/api/voiceCompanion.ts');
  const { ApiError } = await vite.ssrLoadModule('/src/api/job-poll.ts');
  return { transport, remake, voiceCompanion, ApiError };
}

function installCloudGlobals(t: TestContext, redirects: string[], cloud = true) {
  setGlobal(t, 'document', {
    documentElement: { dataset: cloud ? { opentvCloud: '1' } : {} },
  });
  setGlobal(t, 'window', {
    location: {
      pathname: '/adapt',
      search: '?tab=studio',
      assign: (url: string) => redirects.push(url),
    },
  });
}

test('remake.ts and OpenSkydiveSettingsSection.tsx contain zero raw fetch() calls', async () => {
  const remakeSrc = stripComments(await readFile(new URL('../web/src/api/remake.ts', import.meta.url), 'utf8'));
  const settingsSrc = stripComments(
    await readFile(new URL('../web/src/components/settings/OpenSkydiveSettingsSection.tsx', import.meta.url), 'utf8'),
  );
  assert.doesNotMatch(remakeSrc, /(?<![.\w$])fetch\s*\(/, 'remake.ts must route requests through apiFetch');
  assert.match(remakeSrc, /\bapiFetch\s*\(/);
  assert.match(remakeSrc, /\bapiUrl\s*\(/);
  assert.match(remakeSrc, /\bensureCloudCsrfToken\s*\(/);
  assert.match(remakeSrc, /\bhandleCloudAuthFailure\s*\(/);
  assert.doesNotMatch(settingsSrc, /(?<![.\w$])fetch\s*\(/, 'OpenSkydiveSettingsSection.tsx must not call raw fetch()');
  assert.doesNotMatch(settingsSrc, /\/api\/voice-companion\//, 'OpenSkydiveSettingsSection.tsx must use voiceCompanion helpers');
});

test('remake.ts request() routes through apiFetch with CSRF, tracking headers, 401 redirect, and mounted prefix', async (t) => {
  const { transport, remake, ApiError } = await loadWebApi(t);
  const redirects: string[] = [];
  let cleanups = 0;
  installCloudGlobals(t, redirects, true);
  t.after(() => transport.resetCloudAuthRedirectForTest());
  transport.registerCloudAuthBaseCleanup(() => { cleanups += 1; });

  const calls: Array<{ url: string; method: string; headers: Headers }> = [];
  setGlobal(t, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = String(url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    calls.push({ url: reqUrl, method, headers });
    if (reqUrl === '/api/cloud/session') {
      return new Response(JSON.stringify({ csrfToken: 'csrf-remake-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (reqUrl.startsWith('/api/remake/library')) {
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    }
    if (reqUrl === '/api/remake/cast/generate') {
      return new Response(JSON.stringify({ code: 'cloud_auth_required', error: 'Auth required' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200 });
  });

  // GET omits Content-Type and attaches tracking suppression header in Node/automated context
  const lib = await remake.remakeApi.listLibrary({ q: 'hero' });
  assert.deepEqual(lib, { items: [], total: 0 });
  assert.equal(calls[0].url, '/api/remake/library?q=hero');
  assert.equal(calls[0].headers.get('content-type'), null);
  assert.equal(calls[0].headers.get('x-opentv-dnt'), '1');
  assert.equal(calls[0].headers.get('x-csrf-token'), null);

  // POST lazily bootstraps X-CSRF-Token via /cloud/session and redirects + cleans up on 401 cloud_auth_required
  await assert.rejects(
    () => remake.remakeApi.generateCast({ description: 'detective' }),
    (err: unknown) => isApiError(err, ApiError) && err.status === 401,
  );
  assert.equal(calls[1].url, '/api/cloud/session');
  assert.equal(calls[2].url, '/api/remake/cast/generate');
  assert.equal(calls[2].headers.get('x-csrf-token'), 'csrf-remake-1');
  assert.equal(calls[2].headers.get('content-type'), 'application/json');
  assert.equal(calls[2].headers.get('x-opentv-dnt'), '1');
  assert.equal(cleanups, 1);
  assert.deepEqual(redirects, ['/auth/login?next=%2Fadapt%3Ftab%3Dstudio']);

  // Mounted mode routes through sdk.fetch with hostedApiPrefix and aborts after unmount
  const hostedUrls: string[] = [];
  const dispose = transport.mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      fetch: async (url: string) => {
        hostedUrls.push(url);
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      },
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
    },
  });
  await remake.remakeApi.listLibrary();
  assert.deepEqual(hostedUrls, [`${hostedApiPrefix}/remake/library`]);
  dispose();
  await assert.rejects(
    () => remake.remakeApi.listLibrary(),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});

test('remake.ts uploadForm() reuses apiUrl, X-CSRF-Token, tracking headers, progress, and 401 handling', async (t) => {
  const { transport, remake, ApiError } = await loadWebApi(t);
  const redirects: string[] = [];
  let cleanups = 0;
  installCloudGlobals(t, redirects, true);
  t.after(() => transport.resetCloudAuthRedirectForTest());
  transport.registerCloudAuthBaseCleanup(() => { cleanups += 1; });

  let sessionCalls = 0;
  setGlobal(t, 'fetch', async (url: RequestInfo | URL) => {
    if (String(url) === '/api/cloud/session') {
      sessionCalls += 1;
      return new Response(JSON.stringify({ csrfToken: 'csrf-xhr-7' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch to ${String(url)}`);
  });

  let mode: 'ok' | 'byok401' | 'cloud401' = 'ok';
  const xhrs = installMockXhr(t, () => {
    if (mode === 'ok') {
      return { status: 200, responseText: JSON.stringify({ photoUrl: '/ok.png' }), progress: [[5, 10], [10, 10]] };
    }
    if (mode === 'byok401') {
      return { status: 401, responseText: JSON.stringify({ code: 'byok_auth_failed', error: 'Bad key' }) };
    }
    return { status: 401, responseText: JSON.stringify({ code: 'cloud_auth_required', error: 'Expired' }) };
  });

  const file = new File(['abc'], 'cast.png', { type: 'image/png' });
  const uploaded = await remake.remakeApi.uploadAdaptCastImage('ana-1', file);
  assert.deepEqual(uploaded, { photoUrl: '/ok.png' });
  assert.equal(sessionCalls, 1);
  assert.equal(xhrs[0].method, 'POST');
  assert.equal(xhrs[0].url, '/api/remake/adapt/ana-1/upload-cast');
  assert.equal(xhrs[0].withCredentials, false);
  assert.equal(xhrs[0].headers['x-csrf-token'], 'csrf-xhr-7');
  assert.equal(xhrs[0].headers['x-opentv-dnt'], '1');

  // Progress callback works on analyzeReference with videoFile
  const progress: number[] = [];
  await remake.remakeApi.analyzeReference(
    { videoFile: new File(['video'], 'clip.mp4', { type: 'video/mp4' }) },
    { onUploadProgress: (f: number) => progress.push(f) },
  );
  assert.deepEqual(progress, [0.5, 1]);
  assert.equal(sessionCalls, 1, 'cached CSRF token must be reused without extra /cloud/session calls');

  // Provider 401 must NOT trigger cloud auth redirect
  mode = 'byok401';
  await assert.rejects(
    () => remake.remakeApi.uploadAdaptCastImage('ana-1', file),
    (err: unknown) => isApiError(err, ApiError) && err.status === 401,
  );
  assert.equal(redirects.length, 0);
  assert.equal(cleanups, 0);

  // Cloud 401 redirects once and runs cleanup
  mode = 'cloud401';
  await assert.rejects(
    () => remake.remakeApi.uploadAdaptCastImage('ana-1', file),
    (err: unknown) => isApiError(err, ApiError) && err.status === 401,
  );
  assert.equal(cleanups, 1);
  assert.deepEqual(redirects, ['/auth/login?next=%2Fadapt%3Ftab%3Dstudio']);

  // Lazy /cloud/session returning 401 cloud_auth_required skips dispatching XHR
  transport.resetCloudAuthRedirectForTest();
  redirects.length = 0;
  const beforeXhrCount = xhrs.length;
  setGlobal(t, 'fetch', async () => new Response(JSON.stringify({ code: 'cloud_auth_required' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  }));
  await assert.rejects(
    () => remake.remakeApi.uploadAdaptCastImage('ana-1', file),
    (err: unknown) => isApiError(err, ApiError) && err.status === 401,
  );
  assert.equal(xhrs.length, beforeXhrCount, 'XHR must not dispatch after /cloud/session 401 redirect');
  assert.deepEqual(redirects, ['/auth/login?next=%2Fadapt%3Ftab%3Dstudio']);

  // Mounted mode resolves hostedApiPrefix for XHR and reports 401 to shell session
  transport.resetCloudAuthRedirectForTest();
  const reported: Array<{ status: number; code?: string }> = [];
  const dispose = transport.mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      fetch: async () => new Response('{}', { status: 200 }),
      session: {
        on: () => () => {},
        reportAuthFailure: async (failure: { status: number; code?: string }) => {
          reported.push(failure);
          return { ok: true, data: { handled: false } };
        },
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
    },
  });
  await assert.rejects(
    () => remake.remakeApi.uploadAdaptCastImage('ana-m', file),
    (err: unknown) => isApiError(err, ApiError) && err.status === 401,
  );
  assert.equal(xhrs.at(-1)?.url, `${hostedApiPrefix}/remake/adapt/ana-m/upload-cast`);
  assert.deepEqual(reported, [{ status: 401, code: 'cloud_auth_required' }]);
  dispose();
});

test('voiceCompanion.ts helpers propagate HTTP 500/403 as ApiError and route through apiFetch', async (t) => {
  const { transport, voiceCompanion, ApiError } = await loadWebApi(t);
  const redirects: string[] = [];
  installCloudGlobals(t, redirects, true);
  t.after(() => transport.resetCloudAuthRedirectForTest());
  transport.setCloudCsrfToken('csrf-vc-1');

  const seen: Array<{ url: string; method: string; csrf: string | null }> = [];
  let nextStatus = 500;
  let nextBody = JSON.stringify({ ok: false, error: 'backend boom' });
  setGlobal(t, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({ url: String(url), method: init?.method ?? 'GET', csrf: h.get('x-csrf-token') });
    return new Response(nextBody, { status: nextStatus, headers: { 'Content-Type': 'application/json' } });
  });

  const checks: Array<[string, () => Promise<unknown>, string, string]> = [
    ['status', () => voiceCompanion.getVoiceCompanionStatus('en', { duplex: true }), '/api/voice-companion/status?locale=en&duplex=1', 'GET'],
    ['localModels', () => voiceCompanion.listVoiceLocalModels('zh-CN'), '/api/voice-companion/local-models?locale=zh-CN', 'GET'],
    ['osPerms', () => voiceCompanion.getVoiceOsPermissions(), '/api/voice-companion/os-permissions', 'GET'],
    ['start', () => voiceCompanion.startVoiceLocalModel('qwen2.5-vl-7b'), '/api/voice-companion/local-models/start', 'POST'],
    ['stop', () => voiceCompanion.stopVoiceLocalModel('qwen2.5-vl-7b'), '/api/voice-companion/local-models/stop', 'POST'],
    ['download', () => voiceCompanion.downloadVoiceLocalModel('sensevoice'), '/api/voice-companion/local-models/download', 'POST'],
    ['cancel', () => voiceCompanion.cancelVoiceLocalModel('sensevoice'), '/api/voice-companion/local-models/cancel', 'POST'],
    ['delete', () => voiceCompanion.deleteVoiceLocalModel('sensevoice'), '/api/voice-companion/local-models/sensevoice', 'DELETE'],
    ['requestPerm', () => voiceCompanion.requestVoiceOsPermission('screen'), '/api/voice-companion/request-os-permission', 'POST'],
  ];

  for (const [name, run, expectedUrl, expectedMethod] of checks) {
    nextStatus = 500;
    nextBody = JSON.stringify({ ok: false, error: `${name} failed` });
    await assert.rejects(
      run,
      (err: unknown) => {
        assert.ok(isApiError(err, ApiError), `${name} must reject with ApiError`);
        assert.equal(err.status, 500);
        assert.equal(err.message, `${name} failed`);
        return true;
      },
      `${name} must reject with ApiError(500)`,
    );
    const last = seen.at(-1)!;
    assert.equal(last.url, expectedUrl);
    assert.equal(last.method, expectedMethod);
    assert.equal(last.csrf, expectedMethod === 'GET' ? null : 'csrf-vc-1');
  }

  nextStatus = 403;
  nextBody = 'Forbidden plain text';
  await assert.rejects(
    () => voiceCompanion.stopVoiceLocalModel('qwen2.5-vl-7b'),
    (err: unknown) => {
      assert.ok(isApiError(err, ApiError));
      assert.equal(err.status, 403);
      assert.equal(err.message, 'HTTP 403');
      return true;
    },
  );

  // Confirm mounted prefix works via sdk.fetch
  const mountedUrls: string[] = [];
  const dispose = transport.mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      fetch: async (url: string) => {
        mountedUrls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      session: {
        on: () => () => {},
        reportAuthFailure: async () => ({ ok: true, data: { handled: false } }),
        getAccount: async () => ({ ok: true, data: { state: 'signed-in' } }),
      },
    },
  });
  const ok = await voiceCompanion.stopVoiceLocalModel('qwen2.5-vl-7b');
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(mountedUrls, [`${hostedApiPrefix}/voice-companion/local-models/stop`]);
  dispose();
});
