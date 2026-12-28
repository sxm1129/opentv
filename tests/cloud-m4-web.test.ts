import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { HttpJobs } from '../server/workflows/http-jobs.ts';
import type { JobSchedulerAdapter } from '../server/cloud-contracts.ts';
import { shouldRedirectCloudAuth, resetCloudAuthRedirectForTest, apiFetch, withCloudIdempotency } from '../web/src/api/transport.ts';
import { getCloudSession } from '../web/src/api/cloud.ts';
import { localPreferences, storagePrefix } from '../web/src/store/preferences.ts';
import { registerAssetUploadRoutes } from '../server/routes/asset-upload.ts';
import {
  clearCloudLocalDrafts,
  cloudScopeKey,
  formatMicroCnyDisplay,
  performCloudLogout,
} from '../web/src/store/cloudSession.ts';

function withDomCloudMarker(enabled: boolean, fn: () => Promise<void> | void) {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevFetch = globalThis.fetch;
  return (async () => {
    try {
      (globalThis as { document?: unknown }).document = {
        documentElement: { dataset: enabled ? { opentvCloud: '1' } : {} },
      };
      await fn();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
      globalThis.fetch = prevFetch;
      resetCloudAuthRedirectForTest();
    }
  })();
}

test('shouldRedirectCloudAuth matches only exact 401 cloud_auth_required outside /auth/*', () => {
  assert.equal(shouldRedirectCloudAuth(401, 'cloud_auth_required', '/'), true);
  assert.equal(shouldRedirectCloudAuth(401, 'cloud_auth_required', '/projects/abc'), true);
  assert.equal(shouldRedirectCloudAuth(401, 'cloud_auth_required', '/auth/login'), false);
  assert.equal(shouldRedirectCloudAuth(401, 'byok_auth_failed', '/'), false);
  assert.equal(shouldRedirectCloudAuth(401, undefined, '/'), false);
  assert.equal(shouldRedirectCloudAuth(402, 'cloud_auth_required', '/'), false);
  assert.equal(shouldRedirectCloudAuth(503, 'cloud_auth_required', '/'), false);
});

test('formatMicroCnyDisplay formats bigint micro strings without floating-point loss', () => {
  assert.equal(formatMicroCnyDisplay('1000000'), '¥1.00');
  assert.equal(formatMicroCnyDisplay('1234500'), '¥1.2345');
  assert.equal(formatMicroCnyDisplay('0'), '¥0.00');
  assert.equal(formatMicroCnyDisplay('-500000'), '-¥0.50');
  assert.equal(formatMicroCnyDisplay('9999999999999990000'), '¥9999999999999.99');
  assert.equal(formatMicroCnyDisplay('not-a-number'), '—');
});

test('cloudScopeKey and clearCloudLocalDrafts purge cloud homeDrafts via preferences wrapper', () => {
  assert.equal(cloudScopeKey('u1', 'ws1'), 'cloud:u1:ws1');
  const map = new Map<string, string>();
  const storage = {
    get length() { return map.size; },
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  const prefs = localPreferences(storage);
  prefs.set('theme', 'dark');
  storage.setItem(`${storagePrefix}homeDraft`, 'local plain draft');
  prefs.set('homeDraft.cloud:u1:ws1', 'alice draft');
  prefs.set('homeDraft.adapt.cloud:u1:ws1', 'alice adapt draft');
  prefs.set('homeDraft.local', 'local draft');
  clearCloudLocalDrafts(prefs);
  assert.equal(prefs.get('homeDraft.cloud:u1:ws1'), null);
  assert.equal(prefs.get('homeDraft.adapt.cloud:u1:ws1'), null);
  assert.equal(prefs.get('homeDraft.local'), 'local draft');
  assert.equal(storage.getItem(`${storagePrefix}homeDraft`), 'local plain draft');
  assert.equal(prefs.get('theme'), 'dark');
});

test('performCloudLogout clears drafts synchronously before fetch, handles throwing storage, and suppresses concurrent 401 redirect', async () => {
  await withDomCloudMarker(true, async () => {
    const events: string[] = [];
    const redirects: string[] = [];
    (globalThis as { window?: unknown }).window = {
      location: { pathname: '/projects/p1', search: '', assign: (url: string) => redirects.push(url) },
    };
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      events.push(`fetch:${String(url)}`);
      if (String(url) === '/auth/logout') {
        await apiFetch('/projects'); // concurrent 401 must not redirect mid-logout
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 'cloud_auth_required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    const throwingPrefs = {
      get: () => null,
      set: () => {},
      clearDraftsByPrefix: () => { events.push('clearDrafts'); throw new Error('SecurityError'); },
    };
    await performCloudLogout(throwingPrefs, () => events.push('clearMemory'), () => events.push('beforeLogout'));
    assert.deepEqual(events.slice(0, 3), ['beforeLogout', 'clearDrafts', 'fetch:/auth/logout']);
    assert.ok(events.includes('clearMemory'));
    assert.deepEqual(redirects, ['/auth/login']);
  });
});

test('withCloudIdempotency returns plain enumerable headers preserving Idempotency-Key and X-OpenTV-Account-Scope across object spread', async () => {
  await withDomCloudMarker(true, () => {
    const init = withCloudIdempotency({ method: 'POST', headers: { 'X-OpenTV-Account-Scope': 'cloud:u1:ws1' } });
    const spread: Record<string, string> = { 'Content-Type': 'application/json', ...(init?.headers as Record<string, string>) };
    assert.equal(spread['x-opentv-account-scope'], 'cloud:u1:ws1');
    assert.ok(spread['idempotency-key'] && spread['idempotency-key'].length >= 16);
    assert.equal(init?.headers instanceof Headers, false);
    const preserved = withCloudIdempotency({ method: 'POST', headers: new Headers([['Idempotency-Key', 'custom-key'], ['X-OpenTV-Account-Scope', 'cloud:u2:ws2']]) });
    const spread2 = { ...(preserved?.headers as Record<string, string>) };
    assert.equal(spread2['idempotency-key'], 'custom-key');
    assert.equal(spread2['x-opentv-account-scope'], 'cloud:u2:ws2');
    const expInit = withCloudIdempotency({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const merged = new Headers({ 'Content-Type': 'application/json' });
    new Headers(expInit?.headers).forEach((v, k) => merged.set(k, v));
    assert.equal(merged.get('content-type'), 'application/json');
    assert.ok(merged.get('idempotency-key'));
  });
});

test('registerAssetUploadRoutes maps uploadLimiter 429 to HTTP 429 with Retry-After', async () => {
  const app = new Hono();
  registerAssetUploadRoutes(app, {
    store: {} as never,
    jobs: {} as never,
    uploadLimiter: {
      acquire: async () => {
        throw Object.assign(new Error('Too many concurrent uploads'), { status: 429, code: 'upload_capacity_reached' });
      },
    },
  });
  const res = await app.request('/projects/p1/assets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '2');
  assert.equal((await res.json()).code, 'upload_capacity_reached');
});

test('getCloudSession performs zero network calls when data-opentv-cloud is absent', async () => {
  let called = 0;
  await withDomCloudMarker(false, async () => {
    globalThis.fetch = (async () => {
      called += 1;
      return new Response('{}');
    }) as typeof fetch;
    const res = await getCloudSession();
    assert.deepEqual(res, { cloudMode: false });
    assert.equal(called, 0);
  });
});

test('apiFetch redirects once on 401 cloud_auth_required and ignores provider 401 / 402 / 503', async () => {
  await withDomCloudMarker(true, async () => {
    const redirects: string[] = [];
    (globalThis as { window?: unknown }).window = {
      location: {
        pathname: '/projects/p1',
        search: '?tab=canvas',
        assign: (url: string) => redirects.push(url),
      },
    };
    const responses = [
      new Response(JSON.stringify({ code: 'byok_auth_failed' }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
      new Response(JSON.stringify({ code: 'QUOTA_EXCEEDED' }), { status: 402, headers: { 'Content-Type': 'application/json' } }),
      new Response(JSON.stringify({ code: 'unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } }),
      new Response(JSON.stringify({ code: 'cloud_auth_required' }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
      new Response(JSON.stringify({ code: 'cloud_auth_required' }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
    ];
    let idx = 0;
    globalThis.fetch = (async () => responses[idx++]) as typeof fetch;

    await apiFetch('/models');
    await apiFetch('/models');
    await apiFetch('/models');
    assert.equal(redirects.length, 0);

    await apiFetch('/projects');
    await apiFetch('/projects');
    assert.deepEqual(redirects, ['/auth/login?next=%2Fprojects%2Fp1%3Ftab%3Dcanvas']);
  });
});

test('HttpJobs passes through QueueCapacityError (429) with Retry-After: 2', async () => {
  const scheduler: JobSchedulerAdapter = {
    hasQueueCapacity: async () => true,
    accept: async () => {
      throw Object.assign(new Error('Workspace queue full'), { status: 429, code: 'queue_capacity_reached' });
    },
    enqueueAndAcquire: async () => { throw new Error('unused'); },
    finish: async () => true,
    lookupPersistedJob: async () => undefined,
    cancel: async () => { throw new Error('unused'); },
  };
  const fakeExecutor = {
    submitJob: () => { throw new Error('unused'); },
    reportProgress: () => undefined,
    cancelJob: () => false,
    getJob: () => undefined,
    listJobs: () => [],
  };
  const jobs = new HttpJobs(fakeExecutor as never, {
    scheduler,
    getJobScope: () => ({ tenantWorkspaceId: 'ws_1', userId: 'u_1', projectId: 'p_1' }),
  });
  const app = new Hono();
  app.post('/submit', (c) => jobs.run(c, { kind: 'node', projectId: 'p_1' }, async () => ({})));
  const res = await app.request('/submit', { method: 'POST', headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '2');
  const body = await res.json();
  assert.equal(body.code, 'queue_capacity_reached');
});

test('formatUserError maps cloud ApiError.body.code without blaming Aiapbot for generic PAYLOAD_TOO_LARGE', async () => {
  const { formatUserError } = await import('../web/src/utils/errorDisplay.ts');
  const { ApiError } = await import('../web/src/api/job-poll.ts');
  const codes = [
    ['QUOTA_EXCEEDED', /余额不足/],
    ['DAILY_QUOTA_EXCEEDED', /今日消费限额/],
    ['MODEL_NOT_PRICED', /计费单价/],
    ['STORAGE_QUOTA_EXCEEDED', /存储容量/],
    ['queue_capacity_reached', /队列繁忙/],
    ['upload_capacity_reached', /并发上传/],
    ['idempotency_conflict', /参数与原任务不一致/],
    ['PAYLOAD_TOO_LARGE', /请求内容超出大小限制/],
    ['payload_too_large', /请求内容超出大小限制/],
    ['root_dir_forbidden', /本地目录/],
    ['route_disabled_in_cloud', /云端部署中不可用/],
    ['catalog_read_only', /不支持修改/],
    ['catalog_refresh_disabled', /全局目录刷新/],
    ['capability_disabled', /未启用该能力/],
    ['cloud_async_required', /异步执行/],
    ['cloud_auth_required', /登录状态已失效/],
    ['CSRF_INVALID', /安全校验/],
    ['OTP_RATE_LIMIT', /过于频繁/],
    ['RATE_LIMITED', /过于频繁/],
  ] as const;
  for (const [code, re] of codes) {
    const msg = formatUserError(new ApiError('raw', 400, { code }), 'zh-CN', { context: 'toast' });
    assert.match(msg, re, `Expected ${code} -> ${re}, got ${msg}`);
    if (code.toLowerCase() === 'payload_too_large') {
      assert.doesNotMatch(msg, /200MB|Aiapbot/i);
    }
  }
  assert.match(formatUserError('Job queue capacity reached', 'zh-CN'), /队列繁忙/);
  assert.match(formatUserError('Job capacity reached', 'zh-CN'), /队列繁忙/);
  assert.doesNotMatch(formatUserError('Job capacity reached', 'zh-CN'), /正在运行/);
  assert.match(
    formatUserError(new ApiError('Video file (205.0MB) exceeds the 200MB limit', 413, { code: 'PAYLOAD_TOO_LARGE' }), 'zh-CN', { context: 'toast' }),
    /200MB/,
  );
  assert.doesNotMatch(formatUserError(new ApiError('raw', 401, { code: 'cloud_auth_required' }), 'zh-CN'), /草稿已保留/);
  assert.match(formatUserError(new ApiError('raw', 401, { code: 'cloud_auth_required' }), 'zh-CN'), /清理本地未保存草稿/);
});

test('createCanvasSaves generation counter prevents stale drain from deleting newer save after cancelAll', async () => {
  const { createCanvasSaves } = await import('../web/src/store/canvasSaves.ts');
  const saves = createCanvasSaves();
  let resolveOld!: () => void;
  saves.enqueue('c1', () => new Promise<void>((r) => { resolveOld = r; }));
  const oldFlush = saves.flush('c1');
  saves.cancelAll?.();
  let newWrites = 0;
  saves.enqueue('c1', async () => { newWrites += 1; });
  assert.equal(saves.hasUnsavedChanges('c1'), true);
  resolveOld();
  await oldFlush;
  assert.equal(saves.hasUnsavedChanges('c1'), true);
  await saves.flush('c1');
  assert.equal(newWrites, 1);
  assert.equal(saves.hasUnsavedChanges('c1'), false);
});

test('registerCloudAuthCleanup disposer only clears matching slot and falls back to base cleanup', async () => {
  const { apiFetch, registerCloudAuthBaseCleanup, registerCloudAuthCleanup, hasCloudAuthCleanup, resetCloudAuthRedirectForTest } = await import('../web/src/api/transport.ts');
  resetCloudAuthRedirectForTest();
  let baseRuns = 0;
  let pillRuns = 0;
  registerCloudAuthBaseCleanup(() => { baseRuns += 1; });
  assert.equal(hasCloudAuthCleanup(), true);
  const h1 = () => { pillRuns += 1; };
  const h2 = () => {};
  const dispose1 = registerCloudAuthCleanup(h1);
  const dispose2 = registerCloudAuthCleanup(h2);
  dispose1();
  assert.equal(hasCloudAuthCleanup(), true);
  dispose2();
  assert.equal(hasCloudAuthCleanup(), true, 'Base cleanup remains active after pill unmount');
  await withDomCloudMarker(true, async () => {
    (globalThis as { window?: unknown }).window = { location: { pathname: '/settings', search: '', assign: () => {} } };
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 'cloud_auth_required' }), { status: 401, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    await apiFetch('/settings');
  });
  assert.equal(baseRuns, 1);
  assert.equal(pillRuns, 0);
});

test('clearCloudLocalDrafts clears account-bound shared-browser keys', async () => {
  const { localPreferences, storagePrefix } = await import('../web/src/store/preferences.ts');
  const { clearCloudLocalDrafts } = await import('../web/src/store/cloudSession.ts');
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    get length() { return store.size; },
  };
  const prefs = localPreferences(mockStorage);
  prefs.set('homeDraft.cloud:u1:ws1', 'secret draft');
  prefs.set('homeDraft.adapt.cloud:u1:ws1', '{"sourceTab":"story"}');
  prefs.set('homeDraft.local-keep', 'keep local');
  prefs.set('agent.favorites.v1', '["a"]');
  prefs.set('agent.memory.v1', '{"x":1}');
  store.set('opentv_adapt_active_id', 'ana-1');
  store.set('opentv.agent.readTurnIds.v1', '["t1"]');
  store.set('opentv.agent.lastSelection.v1', '{"agentId":"opentv-native"}');
  store.set('opentv.firstExportUpgradeDismissed', '1');
  store.set('od.opentv.v1.defaultModel.video', 'm1');
  store.set('unrelated_key', 'keep');

  clearCloudLocalDrafts(prefs);
  assert.equal(prefs.get('homeDraft.cloud:u1:ws1'), null);
  assert.equal(prefs.get('homeDraft.adapt.cloud:u1:ws1'), null);
  assert.equal(prefs.get('homeDraft.local-keep'), 'keep local');
  assert.equal(store.has(`${storagePrefix}agent.favorites.v1`), false);
  assert.equal(store.has(`${storagePrefix}agent.memory.v1`), false);
  assert.equal(store.has('opentv_adapt_active_id'), false);
  assert.equal(store.has('opentv.agent.readTurnIds.v1'), false);
  assert.equal(store.has('opentv.agent.lastSelection.v1'), false);
  assert.equal(store.has('opentv.firstExportUpgradeDismissed'), false);
  assert.equal(store.has('od.opentv.v1.defaultModel.video'), false);
  assert.equal(store.get('unrelated_key'), 'keep');
});

test('apiFetch attaches X-CSRF-Token on mutating cloud requests when set', async () => {
  const { apiFetch, setCloudCsrfToken, resetCloudAuthRedirectForTest } = await import('../web/src/api/transport.ts');
  resetCloudAuthRedirectForTest();
  setCloudCsrfToken('csrf-tok-99');
  let sentPostCsrf: string | null = null;
  let sentGetCsrf: string | null = null;
  await withDomCloudMarker(true, async () => {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      if (init?.method === 'POST') sentPostCsrf = h.get('x-csrf-token');
      else sentGetCsrf = h.get('x-csrf-token');
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await apiFetch('/projects', { method: 'POST', body: '{}' });
    await apiFetch('/projects');
  });
  assert.equal(sentPostCsrf, 'csrf-tok-99');
  assert.equal(sentGetCsrf, null);

  // Lazy singleflight CSRF bootstrap before mutating cloud request when token not yet cached
  resetCloudAuthRedirectForTest();
  let sessionFetches = 0;
  let lazyPostCsrf: string | null = null;
  await withDomCloudMarker(true, async () => {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/cloud/session')) {
        sessionFetches += 1;
        return new Response(JSON.stringify({ csrfToken: 'lazy-csrf-77' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      lazyPostCsrf = new Headers(init?.headers).get('x-csrf-token');
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await apiFetch('/projects', { method: 'POST', body: '{}' });
  });
  assert.equal(sessionFetches, 1);
  assert.equal(lazyPostCsrf, 'lazy-csrf-77');

  // Stale flight must NOT overwrite token cleared/rotated mid-flight
  resetCloudAuthRedirectForTest();
  let resolveOldSession!: (res: Response) => void;
  let afterRaceCsrf: string | null = null;
  await withDomCloudMarker(true, async () => {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/cloud/session')) {
        return new Promise<Response>((resolve) => { resolveOldSession = resolve; });
      }
      afterRaceCsrf = new Headers(init?.headers).get('x-csrf-token');
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const inflightWrite = apiFetch('/projects', { method: 'POST', body: '{}' });
    await Promise.resolve();
    setCloudCsrfToken('csrf-rotated');
    resolveOldSession(new Response(JSON.stringify({ csrfToken: 'csrf-stale-old' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await inflightWrite;
    await apiFetch('/projects', { method: 'POST', body: '{}' });
  });
  assert.equal(afterRaceCsrf, 'csrf-rotated');

  // Lazy /cloud/session returning 401 cloud_auth_required redirects and skips dispatching mutation
  resetCloudAuthRedirectForTest();
  const prevWin = (globalThis as { window?: unknown }).window;
  let redirectTarget = '';
  let mutationDispatched = false;
  (globalThis as { window?: unknown }).window = {
    location: {
      pathname: '/projects/p1',
      search: '',
      assign: (target: string) => { redirectTarget = target; },
    },
  };
  try {
    await withDomCloudMarker(true, async () => {
      globalThis.fetch = (async (url: unknown) => {
        if (String(url).includes('/cloud/session')) {
          return new Response(JSON.stringify({ code: 'cloud_auth_required' }), { status: 401, headers: { 'content-type': 'application/json' } });
        }
        mutationDispatched = true;
        return new Response('{}', { status: 200 });
      }) as typeof fetch;
      const res = await apiFetch('/projects', { method: 'POST', body: '{}' });
      assert.equal(res.status, 401);
    });
  } finally {
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWin;
  }
  assert.equal(mutationDispatched, false);
  assert.match(redirectTarget, /^\/auth\/login\?next=/);
});

test('bootstrapCloudAccount skips committing stale session when shouldApply returns false', async () => {
  const { bootstrapCloudAccount, useCloudSession } = await import('../web/src/store/cloudSession.ts');
  useCloudSession.setState({ session: null, loaded: false });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    cloudMode: true,
    user: { id: 'u-stale', email: 'stale@example.com', displayName: 'Stale', role: 'user' },
    workspace: { id: 'ws-stale', name: 'Stale WS' },
    csrfToken: 'csrf-stale',
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    const res = await bootstrapCloudAccount(undefined, () => false);
    assert.deepEqual(res, []);
    assert.equal(useCloudSession.getState().session, null);
    assert.equal(useCloudSession.getState().loaded, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
