import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectMetadata } from '../shared/types.ts';
import type { PublishedTemplateDetail, PublishedTemplateSummary } from '../shared/sync-and-apps.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function mockDom(cloudMode: boolean, pathname = '/apps') {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search: '', hash: '', origin: 'https://studio.opentv.test' },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: {
        dataset: cloudMode ? { opentvCloud: '1' } : {},
        setAttribute: () => {},
        style: {},
      },
    },
  });
  return () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  };
}

function assertDeepKeyParityAndNoCjkInEn(
  enObj: Record<string, unknown>,
  zhObj: Record<string, unknown>,
  prefix = '',
): void {
  const enKeys = Object.keys(enObj).sort();
  const zhKeys = Object.keys(zhObj).sort();
  assert.deepEqual(zhKeys, enKeys, `key mismatch at ${prefix || '<root>'}`);
  for (const key of enKeys) {
    const enVal = enObj[key];
    const zhVal = zhObj[key];
    const cur = prefix ? `${prefix}.${key}` : key;
    if (typeof enVal === 'string') {
      assert.ok(enVal.trim().length > 0, `empty en string at ${cur}`);
      assert.equal(CJK_RE.test(enVal), false, `unexpected CJK in en-US at ${cur}: ${enVal}`);
      assert.ok(typeof zhVal === 'string' && zhVal.trim().length > 0, `empty zh string at ${cur}`);
    } else if (typeof enVal === 'function') {
      assert.equal(typeof zhVal, 'function', `expected function at ${cur}`);
    } else if (typeof enVal === 'object' && enVal !== null) {
      assert.ok(typeof zhVal === 'object' && zhVal !== null, `expected object at ${cur}`);
      assertDeepKeyParityAndNoCjkInEn(
        enVal as Record<string, unknown>,
        zhVal as Record<string, unknown>,
        cur,
      );
    }
  }
}

const SAMPLE_TEMPLATES: PublishedTemplateSummary[] = [
  {
    id: 'tpl_public_app',
    slug: 'launch-teaser',
    workspaceId: 'ws_other',
    title: 'Launch Teaser App',
    summary: 'Turn a prompt into a 15s product teaser.',
    category: 'commerce',
    visibility: 'public',
    status: 'published',
    appMode: true,
    revenueShareBps: 500,
    runCount: 12,
    coverAssetRel: null,
    isOwner: false,
    inputSchema: [
      { key: 'headline', label: 'Headline', type: 'text', required: true },
      { key: 'brief', label: 'Brief', type: 'textarea', required: false },
      { key: 'mood', label: 'Mood', type: 'select', options: ['Warm', 'Neon'] },
      { key: 'refImage', label: 'Reference Image', type: 'image_url' },
      { key: 'ratio', label: 'Aspect Ratio', type: 'aspect_ratio', defaultValue: '9:16' },
      { key: 'shots', label: 'Shot Count', type: 'number', min: 1, max: 12, defaultValue: 4 },
    ],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  },
  {
    id: 'tpl_ws_only',
    slug: 'internal-drama',
    workspaceId: 'ws_mine',
    title: 'Internal Short Drama',
    summary: 'Workspace starter graph.',
    category: 'short-drama',
    visibility: 'workspace',
    status: 'published',
    appMode: false,
    revenueShareBps: 250,
    runCount: 3,
    coverAssetRel: null,
    isOwner: true,
    inputSchema: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  },
];

const SAMPLE_DETAIL: PublishedTemplateDetail = {
  ...SAMPLE_TEMPLATES[0],
  sanitizedCanvas: { id: 'c1', nodes: [], edges: [] },
};

function makeProject(): ProjectMetadata {
  return {
    id: 'proj-sync-1',
    name: 'Sync Project',
    kind: 'short-drama',
    rootDir: '/virtual/sync',
    aspectRatio: '9:16',
    activeCanvasId: 'canvas-1',
    canvases: [
      { id: 'canvas-1', name: 'Ep 1', file: 'canvas-1.json', order: 0, updatedAt: '2026-12-31T00:00:00.000Z' },
    ],
    totalCostUsd: 0,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

test('sync-apps i18n maintains exact en-US/zh-CN parity with zero CJK in en-US', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getSyncAppsCopy } = await vite.ssrLoadModule('/src/i18n/sync-apps.ts');
  const en = getSyncAppsCopy('en-US');
  const zh = getSyncAppsCopy('zh-CN');
  assertDeepKeyParityAndNoCjkInEn(en, zh);
  assert.match(en.appsPage.shareBpsLabel('5%'), /5%/);
  assert.match(zh.appsPage.shareBpsLabel('5%'), /5%/);
  assert.equal(CJK_RE.test(en.publishPanel.sanitizedCount(4)), false);
  assert.match(en.publishPanel.publishSuccess('Demo', 3), /Demo.*3/);
  assert.match(zh.syncBadge.ackSuccess(7), /r7/);
});

test('cloud-sync-apps API helpers send CSRF/idempotency headers, query filters, and surface error codes', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const api = await vite.ssrLoadModule('/src/api/cloud-sync-apps.ts');
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  transport.setCloudCsrfToken('csrf-up205');
  t.after(() => transport.resetCloudAuthRedirectForTest());

  assert.equal(api.formatShareBpsPercent(0), '0%');
  assert.equal(api.formatShareBpsPercent(500), '5%');
  assert.equal(api.formatShareBpsPercent(250), '2.5%');
  assert.equal(api.formatShareBpsPercent(1000), '10%');
  assert.equal(api.formatMicroCnyCompact('1250000'), '1.25');
  assert.equal(api.formatMicroCnyCompact('-500000'), '-0.50');
  assert.equal(api.formatMicroCnyCompact('invalid'), '0.00');

  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, headers, body });

    if (url.includes('/sync/manifest')) {
      return new Response(
        JSON.stringify({ projectId: 'p1', syncRevision: 4, canvasSha256: 'abc123', assets: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/sync/diff')) {
      return new Response(
        JSON.stringify({
          projectId: 'p1',
          syncRevision: 4,
          missingOnCloud: [],
          missingOnLocal: [],
          unchanged: [],
          reusableBySha256: [{ rel: 'a.png', sha256: '0'.repeat(64), sizeBytes: 12 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/sync/dedup')) {
      return new Response(
        JSON.stringify({ deduped: true, rel: 'a.png', sha256: '0'.repeat(64), sizeBytes: 12, versionId: 'v1' }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/sync/ack')) {
      return new Response(
        JSON.stringify({ code: 'SYNC_REVISION_CONFLICT', error: 'Revision conflict' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/cloud/templates?')) {
      return new Response(JSON.stringify({ templates: SAMPLE_TEMPLATES }), { status: 200 });
    }
    if (url.endsWith('/cloud/templates/tpl_public_app/run')) {
      const payload = (body ?? {}) as { inputs?: { headline?: string } };
      if (payload.inputs?.headline === 'broke') {
        return new Response(
          JSON.stringify({ code: 'INSUFFICIENT_BALANCE', error: 'Insufficient balance' }),
          { status: 402, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          run: {
            id: 'run_1',
            templateId: 'tpl_public_app',
            projectId: 'proj_draft_1',
            status: 'completed',
            chargeMicro: '1000000',
            creatorShareMicro: '50000',
            createdAt: '2026-12-31T00:00:00.000Z',
          },
          materializedCanvas: { id: 'canvas-main', nodes: [] },
          createdProjectId: 'proj_draft_1',
          canvasId: 'canvas-main',
        }),
        { status: 201 },
      );
    }
    if (url.endsWith('/cloud/templates/tpl_public_app')) {
      return new Response(JSON.stringify({ template: SAMPLE_DETAIL }), { status: 200 });
    }
    if (url.endsWith('/cloud/templates') && method === 'POST') {
      return new Response(
        JSON.stringify({ template: SAMPLE_TEMPLATES[0], strippedCount: 2 }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = prevFetch; });

  const manifest = await api.getProjectSyncManifest('p1');
  assert.equal(manifest.syncRevision, 4);

  const diff = await api.diffProjectSync('p1', [{ rel: 'a.png', sha256: '0'.repeat(64), sizeBytes: 12 }]);
  assert.equal(diff.reusableBySha256.length, 1);

  const dedup = await api.dedupProjectAsset('p1', { rel: 'a.png', sha256: '0'.repeat(64) });
  assert.equal(dedup.deduped, true);

  await assert.rejects(
    () => api.ackProjectSync('p1', { expectedRevision: 2 }),
    (err: unknown) => {
      if (!(err instanceof api.CloudSyncAppsApiError)) return false;
      const apiErr = err as { status?: number; code?: string };
      return apiErr.status === 409 && apiErr.code === 'SYNC_REVISION_CONFLICT';
    },
  );

  const list = await api.listCloudTemplates({ appMode: true, category: 'commerce', scope: 'workspace' });
  assert.equal(list.length, 2);
  assert.match(calls.find((c) => c.url.includes('/cloud/templates?'))!.url, /appMode=1/);
  assert.match(calls.find((c) => c.url.includes('/cloud/templates?'))!.url, /category=commerce/);
  assert.match(calls.find((c) => c.url.includes('/cloud/templates?'))!.url, /scope=workspace/);

  const detail = await api.getCloudTemplate('tpl_public_app');
  assert.equal(detail.id, 'tpl_public_app');

  const published = await api.publishCloudTemplate({
    title: 'Demo',
    category: 'commerce',
    visibility: 'public',
    appMode: true,
    revenueShareBps: 500,
    inputSchema: [],
    canvas: { nodes: [] },
  });
  assert.equal(published.strippedCount, 2);

  const run = await api.runCloudTemplateApp(
    'tpl_public_app',
    { headline: 'Launch' },
    { createProject: true },
  );
  assert.equal(run.run.creatorShareMicro, '50000');
  assert.equal(run.createdProjectId, 'proj_draft_1');
  assert.equal(run.canvasId, 'canvas-main');
  const runCall = calls.find((c) => c.url.endsWith('/cloud/templates/tpl_public_app/run'))!;
  assert.deepEqual(runCall.body, { inputs: { headline: 'Launch' }, createProject: true });

  await assert.rejects(
    () => api.runCloudTemplateApp('tpl_public_app', { headline: 'broke' }, { createProject: true }),
    (err: unknown) => {
      if (!(err instanceof api.CloudSyncAppsApiError)) return false;
      const apiErr = err as { status?: number; code?: string };
      return apiErr.status === 402 && apiErr.code === 'INSUFFICIENT_BALANCE';
    },
  );

  const dedupCall = calls.find((c) => c.url.includes('/sync/dedup'))!;
  assert.equal(dedupCall.headers.get('X-CSRF-Token'), 'csrf-up205');
  assert.ok(dedupCall.headers.get('Idempotency-Key'));
});

test('AiAppsPage renders cloud-only notice outside cloud mode, marketplace catalog, form view, and viewer gating', async (t) => {
  const restoreOff = mockDom(false);
  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });
  const { AiAppsPage } = await vite.ssrLoadModule('/src/pages/AiAppsPage.tsx');

  const offlineHtml = renderToStaticMarkup(React.createElement(AiAppsPage));
  restoreOff();
  assert.match(offlineHtml, /data-testid="ai-apps-cloud-only"/);

  const restoreOn = mockDom(true);
  t.after(restoreOn);

  const catalogHtml = renderToStaticMarkup(
    React.createElement(AiAppsPage, { initialTemplates: SAMPLE_TEMPLATES, roleOverride: 'editor' }),
  );
  assert.match(catalogHtml, /data-testid="ai-apps-tab-all"/);
  assert.match(catalogHtml, /data-testid="ai-apps-tab-apps"/);
  assert.match(catalogHtml, /data-testid="ai-apps-tab-workspace"/);
  assert.match(catalogHtml, /Launch Teaser App/);
  assert.match(catalogHtml, /Internal Short Drama/);
  assert.match(catalogHtml, /5%/);
  assert.doesNotMatch(catalogHtml, /data-testid="ai-apps-publish-toggle"[^>]*disabled=""/);

  const viewerFormHtml = renderToStaticMarkup(
    React.createElement(AiAppsPage, {
      initialTemplates: SAMPLE_TEMPLATES,
      initialSelected: SAMPLE_DETAIL,
      roleOverride: 'viewer',
    }),
  );
  assert.match(viewerFormHtml, /data-testid="ai-app-form-view"/);
  assert.doesNotMatch(viewerFormHtml, /react-flow/);
  for (const field of SAMPLE_DETAIL.inputSchema) {
    assert.match(viewerFormHtml, new RegExp(`data-testid="ai-app-field-${field.key}"`));
  }
  assert.match(viewerFormHtml, /data-testid="ai-app-share-badge"[^>]*>[^<]*5%/);
  assert.match(viewerFormHtml, /disabled=""[^>]*data-testid="ai-app-run-btn"|data-testid="ai-app-run-btn"[^>]*disabled=""/);
  assert.match(viewerFormHtml, /Viewers cannot run AI Apps/);

  const draftRunResult = {
    run: {
      id: 'run_draft_1',
      templateId: 'tpl_public_app',
      projectId: 'proj_draft_1',
      status: 'completed' as const,
      chargeMicro: '1000000',
      creatorShareMicro: '50000',
      createdAt: '2026-12-31T00:00:00.000Z',
    },
    materializedCanvas: { id: 'canvas-main', nodes: [] },
    createdProjectId: 'proj_draft_1',
    canvasId: 'canvas-main',
  };
  const draftCtaHtml = renderToStaticMarkup(
    React.createElement(AiAppsPage, {
      initialTemplates: SAMPLE_TEMPLATES,
      initialSelected: SAMPLE_DETAIL,
      initialRunResult: draftRunResult,
      roleOverride: 'editor',
    }),
  );
  assert.match(draftCtaHtml, /data-testid="open-draft-project-btn"/);
  assert.match(draftCtaHtml, /href="\/projects\/proj_draft_1\/canvas\/canvas-main"/);
  assert.match(draftCtaHtml, /Open draft project/);

  const noDraftHtml = renderToStaticMarkup(
    React.createElement(AiAppsPage, {
      initialTemplates: SAMPLE_TEMPLATES,
      initialSelected: SAMPLE_DETAIL,
      initialRunResult: {
        run: { ...draftRunResult.run, projectId: null },
        materializedCanvas: { id: 'canvas-main', nodes: [] },
      },
      roleOverride: 'editor',
    }),
  );
  assert.doesNotMatch(noDraftHtml, /data-testid="open-draft-project-btn"/);
});

test('HomeShell hides nav-apps outside cloud mode and renders nav-apps pointing to /apps in cloud mode', async (t) => {
  const restoreOff = mockDom(false, '/');
  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const req = createRequire(import.meta.url);
  const { MemoryRouter } = req(
    path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'),
  );
  const { HomeShell } = await vite.ssrLoadModule('/src/components/home/HomeShell.tsx');

  const nonCloudHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/'] },
      React.createElement(HomeShell, { hostChrome: false }),
    ),
  );
  restoreOff();
  assert.doesNotMatch(nonCloudHtml, /data-testid="nav-apps"/);

  const restoreOn = mockDom(true, '/apps');
  t.after(restoreOn);
  const cloudHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/apps'] },
      React.createElement(HomeShell, { hostChrome: false }),
    ),
  );
  assert.match(cloudHtml, /data-testid="nav-apps"/);
  assert.match(cloudHtml, /href="\/apps"/);
  assert.match(cloudHtml, /AI Apps/);
});

test('TemplatePublishPanel previews sanitized item count and disables publish for viewer', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });
  const { TemplatePublishPanel } = await vite.ssrLoadModule(
    '/src/components/canvas/TemplatePublishPanel.tsx',
  );

  const dirtyCanvas = {
    id: 'canvas-dirty',
    rootDir: '/Users/alice/projects/secret',
    apiKey: 'sk-live-secret-123',
    nodes: [
      {
        id: 'n1',
        data: {
          prompt: 'Load /Users/alice/ref.png',
          refUrl: 'file:///tmp/ref.png',
          outputAssets: ['renders/out.mp4'],
        },
      },
    ],
  };

  const editorHtml = renderToStaticMarkup(
    React.createElement(TemplatePublishPanel, {
      canvas: dirtyCanvas,
      defaultTitle: 'Sanitized Teaser',
      roleOverride: 'editor',
    }),
  );
  assert.match(editorHtml, /data-testid="template-publish-sanitize-preview"/);
  const strippedMatch = /data-testid="template-publish-stripped-count">(\d+)</.exec(editorHtml);
  assert.ok(strippedMatch && Number(strippedMatch[1]) >= 4, `expected >=4 stripped items, got ${strippedMatch?.[1]}`);
  assert.match(editorHtml, /data-testid="template-publish-visibility"/);
  assert.match(editorHtml, /data-testid="template-publish-revenue-share"/);
  assert.doesNotMatch(editorHtml, /disabled=""[^>]*data-testid="template-publish-submit"|data-testid="template-publish-submit"[^>]*disabled=""/);

  const viewerHtml = renderToStaticMarkup(
    React.createElement(TemplatePublishPanel, {
      canvas: dirtyCanvas,
      defaultTitle: 'Blocked',
      roleOverride: 'viewer',
    }),
  );
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="template-publish-submit"|data-testid="template-publish-submit"[^>]*disabled=""/);
  assert.match(viewerHtml, /Viewers cannot publish templates/);
});

test('CloudSyncBadge gates strictly on cloud mode + active project and renders revision pill', async (t) => {
  const restoreInitial = mockDom(false);
  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  const { CloudSyncBadge } = await vite.ssrLoadModule('/src/components/chrome/CloudSyncBadge.tsx');
  const { useAppStore } = storeMod;
  useAppStore.setState({ locale: 'en-US' });

  // 1. Non-cloud -> null even with project
  useAppStore.setState({ projects: [makeProject()], activeProjectId: 'proj-sync-1' });
  const nonCloudHtml = renderToStaticMarkup(React.createElement(CloudSyncBadge));
  restoreInitial();
  assert.equal(nonCloudHtml, '');

  // 2. Cloud mode without active project -> null
  const restoreOn = mockDom(true);
  t.after(restoreOn);
  useAppStore.setState({ projects: [], activeProjectId: null });
  const noProjectHtml = renderToStaticMarkup(React.createElement(CloudSyncBadge));
  assert.equal(noProjectHtml, '');

  // 3. Cloud mode with active project -> renders badge with revision
  useAppStore.setState({ projects: [makeProject()], activeProjectId: 'proj-sync-1' });
  const cloudHtml = renderToStaticMarkup(
    React.createElement(CloudSyncBadge, {
      initialManifest: {
        projectId: 'proj-sync-1',
        syncRevision: 3,
        canvasSha256: 'deadbeef0123456789',
        assets: [],
      },
      roleOverride: 'viewer',
    }),
  );
  assert.match(cloudHtml, /data-testid="cloud-sync-badge"/);
  assert.match(cloudHtml, /r3/);
});

test('router/index.tsx matches /apps under HomeShell and vite.config.ts excludes cloud-sync-apps.ts from opentv-api', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const req = createRequire(import.meta.url);
  const { matchRoutes } = req(
    path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'),
  );
  const routerMod = await vite.ssrLoadModule('/src/router/index.tsx');
  const matches = matchRoutes(routerMod.appRoutes, '/apps');
  assert.ok(matches && matches.length === 3, `expected /apps to match RootLayout -> HomeShell -> AiAppsPage, got ${matches?.length}`);
  assert.equal(matches[2].route.path, 'apps');

  const repoRoot = path.resolve(import.meta.dirname, '..');
  const lazySrc = readFileSync(path.join(repoRoot, 'web/src/router/lazyPages.ts'), 'utf8');
  const viteSrc = readFileSync(path.join(repoRoot, 'web/vite.config.ts'), 'utf8');

  assert.match(lazySrc, /export const AiAppsPage = mounted \? NotFoundPage : lazyWithRetry\(/);
  assert.match(viteSrc, /!normalized\.endsWith\('\/web\/src\/api\/cloud-sync-apps\.ts'\)/);
});
