import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import type { CloudSession, CloudWalletSnapshot, CloudPatSummary } from '../web/src/api/cloud.ts';

function withCloudDom(enabled: boolean, fn: () => Promise<void> | void) {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  return (async () => {
    try {
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          dataset: enabled ? { opentvCloud: '1' } : {},
          setAttribute() {},
          style: {},
        },
      };
      (globalThis as { window?: unknown }).window = {
        location: { pathname: '/', search: '', assign() {} },
        matchMedia: () => ({ matches: false }),
      };
      await fn();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
    }
  })();
}

function makeMemoryPrefs(locale = 'en-US') {
  const map = new Map<string, string>([['locale', locale]]);
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function makeCloudSession(
  role: 'owner' | 'admin' | 'editor' | 'viewer',
): Extract<CloudSession, { cloudMode: true }> {
  return {
    cloudMode: true,
    user: { id: 'u1', email: 'u@example.com', displayName: 'User', role },
    workspace: { id: 'ws1', name: 'Workspace', kind: 'team' },
    csrfToken: 'csrf-token-123',
    capabilities: { remake: true, interactive: true, director3d: false },
    quota: { balanceMicro: '12500000', reservedMicro: '500000', dailyRemainingMicro: '5000000', currency: 'CNY' },
  };
}

function collectShape(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [prefix];
  const keys: string[] = [];
  for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
    const next = prefix ? `${prefix}.${key}` : key;
    keys.push(...collectShape((obj as Record<string, unknown>)[key], next));
  }
  return keys;
}

function assertNoCjk(obj: unknown, path = 'en-US'): void {
  if (typeof obj === 'string') {
    assert.doesNotMatch(obj, /[\u4e00-\u9fff]/, `Unexpected CJK literal at ${path}`);
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
      assertNoCjk(val, `${path}.${key}`);
    }
  }
}

class MockXhr {
  static instances: MockXhr[] = [];
  static handler: ((xhr: MockXhr) => void) | null = null;

  method = '';
  url = '';
  headers: Record<string, string> = {};
  status = 0;
  responseHeaders: Record<string, string> = {};
  aborted = false;
  body: unknown = undefined;
  upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    MockXhr.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }

  getResponseHeader(key: string): string | null {
    return this.responseHeaders[key] ?? this.responseHeaders[key.toLowerCase()] ?? null;
  }

  abort() {
    this.aborted = true;
    this.onabort?.();
  }

  send(body: unknown) {
    this.body = body;
    MockXhr.handler?.(this);
  }
}

test('cloud-studio.ts i18n dictionary maintains exact en-US/zh-CN parity with zero CJK in en-US', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { CLOUD_STUDIO_COPY, getCloudStudioCopy } = await vite.ssrLoadModule('/src/i18n/cloud-studio.ts');

  assert.deepEqual(collectShape(CLOUD_STUDIO_COPY['en-US']), collectShape(CLOUD_STUDIO_COPY['zh-CN']));
  assertNoCjk(CLOUD_STUDIO_COPY['en-US']);
  assert.equal(getCloudStudioCopy('zh-CN'), CLOUD_STUDIO_COPY['zh-CN']);
  assert.equal(getCloudStudioCopy('en-US'), CLOUD_STUDIO_COPY['en-US']);
  assert.equal(getCloudStudioCopy('ja-JP'), CLOUD_STUDIO_COPY['en-US']);
});

test('cloud API helpers handle wallet, checkout, and both PAT create response shapes', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const cloudApi = await vite.ssrLoadModule('/src/api/cloud.ts');
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');

  const prevFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = prevFetch;
    transport.resetCloudAuthRedirectForTest();
  });

  const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];

  await withCloudDom(true, async () => {
    transport.setCloudCsrfToken('csrf-test');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers, body: typeof init?.body === 'string' ? init.body : undefined });

      if (url.endsWith('/cloud/wallet')) {
        return new Response(JSON.stringify({ buckets: [], tariffs: [], recentOrders: [] }), { status: 200 });
      }
      if (url.endsWith('/cloud/billing/checkout')) {
        return new Response(
          JSON.stringify({
            orderId: 'ord_1',
            status: 'pending',
            currency: 'CNY',
            amountMinor: '2000',
            creditMicro: '20000000',
            checkoutConfigured: false,
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/cloud/pats') && method === 'GET') {
        return new Response(
          JSON.stringify({
            pats: [{
              id: 'pat_1',
              label: 'CLI',
              tokenPrefix: 'otv_pat_abc123',
              scopes: ['mcp:read'],
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              createdAt: '2026-12-31T00:00:00.000Z',
            }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/cloud/pats') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { label?: string };
        if (parsed.label === 'nested') {
          return new Response(
            JSON.stringify({
              pat: {
                id: 'pat_2',
                label: 'nested',
                tokenPrefix: 'otv_pat_xyz789',
                scopes: ['mcp:read'],
                expiresAt: null,
                revokedAt: null,
                lastUsedAt: null,
                createdAt: '2026-12-31T00:00:00.000Z',
                token: 'otv_pat_secret_nested_token_value',
              },
            }),
            { status: 201 },
          );
        }
        return new Response(
          JSON.stringify({
            pat: {
              id: 'pat_3',
              label: 'flat',
              tokenPrefix: 'otv_pat_qrs456',
              scopes: ['mcp:read', 'mcp:write'],
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              createdAt: '2026-12-31T00:00:00.000Z',
            },
            rawToken: 'otv_pat_secret_flat_token_value',
          }),
          { status: 201 },
        );
      }
      if (url.includes('/cloud/pats/pat%201') && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found', code: 'not_found' }), { status: 404 });
    }) as typeof fetch;

    const wallet = await cloudApi.getCloudWallet();
    assert.deepEqual(wallet, { buckets: [], tariffs: [], recentOrders: [] });

    const checkout = await cloudApi.createCloudCheckout({ amountMinor: 2000, currency: 'CNY', bucketKind: 'topup_nonexpiring' });
    assert.equal(checkout.orderId, 'ord_1');
    assert.equal(checkout.checkoutConfigured, false);
    assert.equal(calls[1]?.headers.get('X-CSRF-Token'), 'csrf-test');
    assert.ok(calls[1]?.headers.get('Idempotency-Key'));

    const pats = await cloudApi.listCloudPats();
    assert.equal(pats.length, 1);

    const nestedCreated = await cloudApi.createCloudPat({ label: 'nested', scopes: ['mcp:read'] });
    assert.equal(nestedCreated.rawToken, 'otv_pat_secret_nested_token_value');
    assert.equal('token' in nestedCreated.pat, false);

    const flatCreated = await cloudApi.createCloudPat({ label: 'flat', scopes: ['mcp:read', 'mcp:write'] });
    assert.equal(flatCreated.rawToken, 'otv_pat_secret_flat_token_value');

    const revoked = await cloudApi.revokeCloudPat('pat 1');
    assert.deepEqual(revoked, { ok: true });
  });
});

test('uploadAssetDirectCloud runs presign -> XHR PUT with progress -> commit, rejects unsafe URLs, supports abort and errors', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { uploadAssetDirectCloud, CloudUploadError } = await vite.ssrLoadModule('/src/api/cloud-upload.ts');
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');

  const prevFetch = globalThis.fetch;
  const prevXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  t.after(() => {
    globalThis.fetch = prevFetch;
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = prevXhr;
    MockXhr.instances = [];
    MockXhr.handler = null;
    transport.resetCloudAuthRedirectForTest();
  });

  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = MockXhr;

  await withCloudDom(true, async () => {
    transport.setCloudCsrfToken('csrf-upload');

    // 1. Happy path with nested { upload } presign payload + byte progress + ETag forwarding.
    let commitBody: Record<string, unknown> | undefined;
    let presignBody: Record<string, unknown> | undefined;
    MockXhr.instances = [];
    MockXhr.handler = (xhr) => {
      xhr.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
      xhr.upload.onprogress?.({ lengthComputable: true, loaded: 10, total: 10 });
      xhr.status = 200;
      xhr.responseHeaders = { ETag: '"etag-123"' };
      xhr.onload?.();
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/assets/presign')) {
        presignBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            upload: {
              uploadId: 'v_001',
              objectKey: 'workspaces/ws1/projects/p1/assets/clip.mp4/v_001',
              putUrl: 'https://s3.example.com/bucket/clip.mp4?sig=ok',
              expiresSec: 600,
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/assets/commit')) {
        commitBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            asset: { uploadId: 'v_001', sizeBytes: 10, state: 'live' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const progressEvents: Array<{ loaded: number; total: number; percent: number }> = [];
    const blob = new Blob(['0123456789'], { type: 'video/mp4' });
    const res = await uploadAssetDirectCloud({
      projectId: 'p1',
      file: blob,
      rel: 'assets/clip.mp4',
      mimeType: 'video/mp4',
      onProgress: (p: { loaded: number; total: number; percent: number }) => progressEvents.push(p),
    });

    assert.equal(res.uploadId, 'v_001');
    assert.equal(res.versionId, 'v_001');
    assert.equal(res.sizeBytes, 10);
    assert.equal(presignBody?.sizeBytes, 10);
    assert.equal(commitBody?.uploadId, 'v_001');
    assert.equal(commitBody?.etag, '"etag-123"');
    assert.equal(MockXhr.instances.length, 1);
    assert.equal(MockXhr.instances[0]?.method, 'PUT');
    assert.equal(MockXhr.instances[0]?.headers['Content-Type'], 'video/mp4');
    assert.deepEqual(progressEvents.slice(0, 2), [
      { loaded: 5, total: 10, percent: 50 },
      { loaded: 10, total: 10, percent: 100 },
    ]);

    // 2. Reject non-http(s) putUrl before opening XHR.
    MockXhr.instances = [];
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        uploadId: 'v_bad',
        objectKey: 'k',
        putUrl: 'javascript:alert(1)',
        expiresSec: 600,
      }),
      { status: 201 },
    )) as typeof fetch;

    await assert.rejects(
      () => uploadAssetDirectCloud({ projectId: 'p1', file: blob, rel: 'assets/a.mp4', mimeType: 'video/mp4' }),
      (err: unknown) => err instanceof CloudUploadError && (err as { code?: string }).code === 'INVALID_PUT_URL',
    );
    assert.equal(MockXhr.instances.length, 0);

    // 3. Reject non-2xx XHR PUT status.
    MockXhr.instances = [];
    MockXhr.handler = (xhr) => {
      xhr.status = 403;
      xhr.onload?.();
    };
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        uploadId: 'v_403',
        objectKey: 'k',
        putUrl: 'https://s3.example.com/bucket/a.mp4',
        expiresSec: 600,
      }),
      { status: 201 },
    )) as typeof fetch;

    await assert.rejects(
      () => uploadAssetDirectCloud({ projectId: 'p1', file: blob, rel: 'assets/a.mp4', mimeType: 'video/mp4' }),
      (err: unknown) => {
        const uploadErr = err as { code?: string; status?: number };
        return err instanceof CloudUploadError && uploadErr.code === 'UPLOAD_PUT_FAILED' && uploadErr.status === 403;
      },
    );

    // 4. AbortSignal aborts active XHR cleanly.
    MockXhr.instances = [];
    const controller = new AbortController();
    MockXhr.handler = () => {
      controller.abort();
    };
    await assert.rejects(
      () => uploadAssetDirectCloud({
        projectId: 'p1',
        file: blob,
        rel: 'assets/a.mp4',
        mimeType: 'video/mp4',
        signal: controller.signal,
      }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(MockXhr.instances[0]?.aborted, true);
  });
});

test('CloudBillingPanel renders buckets, tariffs markup, orders, and gates checkout by role', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { CloudBillingPanel } = await vite.ssrLoadModule('/src/components/settings/CloudBillingPanel.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession.ts');

  const snapshot: CloudWalletSnapshot = {
    buckets: [
      { id: 'b1', bucketKind: 'promo_trial', balanceMicro: '2500000', monthlyGrantMicro: '0', periodKey: null, expiresAt: '2027-01-15T00:00:00.000Z' },
      { id: 'b2', bucketKind: 'monthly_included', balanceMicro: '10000000', monthlyGrantMicro: '10000000', periodKey: '2026-12', expiresAt: '2027-01-01T00:00:00.000Z' },
      { id: 'b3', bucketKind: 'topup_nonexpiring', balanceMicro: '50000000', monthlyGrantMicro: '0', periodKey: null, expiresAt: null },
    ],
    tariffs: [
      {
        version: 'v2',
        modelId: 'lf/video-pro',
        modality: 'video',
        unit: 'second',
        currency: 'CNY',
        baseCnyPerUnit: '0.5',
        platformMarkupBps: 1500,
      },
    ],
    recentOrders: [
      {
        id: 'ord_1',
        provider: 'stripe',
        currency: 'CNY',
        amountMinor: '10000',
        creditMicro: '100000000',
        bucketKind: 'topup_nonexpiring',
        status: 'credited',
        createdAt: '2026-12-30T12:00:00.000Z',
      },
    ],
  };

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US' });

      useCloudSession.getState().setSession(makeCloudSession('owner'));
      const ownerHtml = renderToStaticMarkup(React.createElement(CloudBillingPanel, { initialData: snapshot, roleOverride: 'owner' }));
      assert.match(ownerHtml, /cloud-wallet-bucket-promo_trial/);
      assert.match(ownerHtml, /cloud-wallet-bucket-monthly_included/);
      assert.match(ownerHtml, /cloud-wallet-bucket-topup_nonexpiring/);
      assert.match(ownerHtml, /lf\/video-pro/);
      assert.match(ownerHtml, /15\.00%/);
      assert.match(ownerHtml, /¥100\.00/);
      assert.match(ownerHtml, /Credited/);
      assert.doesNotMatch(ownerHtml, /cloud-billing-role-notice/);

      useCloudSession.getState().setSession(makeCloudSession('viewer'));
      const viewerHtml = renderToStaticMarkup(React.createElement(CloudBillingPanel, { initialData: snapshot, roleOverride: 'viewer' }));
      assert.match(viewerHtml, /cloud-billing-role-notice/);
      assert.match(viewerHtml, /<button[^>]*disabled=""[^>]*data-testid="cloud-checkout-topup_cny_50"/);
    } finally {
      useCloudSession.getState().clearSession();
      mount.dispose();
    }
  });
});

test('CloudPatPanel displays one-time token warning, prefix/scopes, and enforces owner/admin role gating', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { CloudPatPanel } = await vite.ssrLoadModule('/src/components/settings/CloudPatPanel.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession.ts');

  const pats: CloudPatSummary[] = [
    {
      id: 'pat_active',
      label: 'Cursor Remote',
      tokenPrefix: 'otv_pat_abcd12',
      scopes: ['mcp:read', 'mcp:write'],
      expiresAt: '2027-06-01T00:00:00.000Z',
      revokedAt: null,
      lastUsedAt: null,
      createdAt: '2026-12-30T10:00:00.000Z',
    },
    {
      id: 'pat_revoked',
      label: 'Old Bot',
      tokenPrefix: 'otv_pat_efgh34',
      scopes: ['mcp:read'],
      expiresAt: null,
      revokedAt: '2026-12-31T01:00:00.000Z',
      lastUsedAt: null,
      createdAt: '2026-12-20T10:00:00.000Z',
    },
  ];

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US' });

      useCloudSession.getState().setSession(makeCloudSession('owner'));
      const ownerHtml = renderToStaticMarkup(
        React.createElement(CloudPatPanel, {
          initialPats: pats,
          initialCreatedToken: { label: 'New CLI', rawToken: 'otv_pat_once_only_value' },
          roleOverride: 'owner',
        }),
      );
      assert.match(ownerHtml, /cloud-pat-once-banner/);
      assert.match(ownerHtml, /otv_pat_once_only_value/);
      assert.match(ownerHtml, /cloud-pat-copy-btn/);
      assert.match(ownerHtml, /cloud-pat-dismiss-btn/);
      assert.match(ownerHtml, /otv_pat_abcd12/);
      assert.match(ownerHtml, /mcp:read/);
      assert.match(ownerHtml, /Revoked/);
      assert.doesNotMatch(ownerHtml, /cloud-pat-role-notice/);

      useCloudSession.getState().setSession(makeCloudSession('editor'));
      const editorHtml = renderToStaticMarkup(React.createElement(CloudPatPanel, { initialPats: pats, roleOverride: 'editor' }));
      assert.match(editorHtml, /cloud-pat-role-notice/);
      assert.match(editorHtml, /<button[^>]*disabled=""[^>]*data-testid="cloud-pat-create-btn"/);
      assert.match(editorHtml, /<button[^>]*disabled=""[^>]*data-testid="cloud-pat-revoke-pat_active"/);
    } finally {
      useCloudSession.getState().clearSession();
      mount.dispose();
    }
  });
});

test('CloudWorkspaceSection lazy-mounts billing and PAT panels and all new UI files obey repo hygiene rules', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { CloudWorkspaceSection } = await vite.ssrLoadModule('/src/components/settings/CloudWorkspaceSection.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US' });
      const html = renderToStaticMarkup(React.createElement(CloudWorkspaceSection));
      assert.match(html, /cloud-workspace-section/);
      assert.match(html, /cloud-settings-balance/);
      assert.match(html, /cloud-tab-overview/);
      assert.match(html, /cloud-tab-billing/);
      assert.match(html, /cloud-tab-pats/);
    } finally {
      mount.dispose();
    }
  });

  const sectionSrc = readFileSync('web/src/components/settings/CloudWorkspaceSection.tsx', 'utf8');
  assert.match(sectionSrc, /lazy\(\(\) => import\('\.\/CloudBillingPanel'\)\)/);
  assert.match(sectionSrc, /lazy\(\(\) => import\('\.\/CloudPatPanel'\)\)/);

  const tsxFiles = [
    'web/src/components/settings/CloudBillingPanel.tsx',
    'web/src/components/settings/CloudPatPanel.tsx',
    'web/src/components/settings/CloudWorkspaceSection.tsx',
  ];
  for (const file of tsxFiles) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /[\u4e00-\u9fff]/, `Unexpected CJK literal in ${file}`);
    assert.doesNotMatch(src, /locale\s*===?\s*['"]zh/, `Unexpected locale branch in ${file}`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `Unexpected raw fetch in ${file}`);
  }
});
