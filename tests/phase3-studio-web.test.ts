import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasDocument, ProjectMetadata, StoryEntity } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const SAMPLE_ENTITIES: StoryEntity[] = [
  {
    id: 'ent-char-1',
    name: 'Lin Ye',
    kind: 'character',
    description: 'Lead detective',
    visualPrompt: 'Neo-noir detective in trench coat',
    voiceId: 'Zephyr',
    refAssetPath: 'assets/lin-ye.png',
  },
];

function makeProject(entities: StoryEntity[] = SAMPLE_ENTITIES): ProjectMetadata {
  return {
    id: 'proj-p3-1',
    name: 'Phase 3 Drama',
    kind: 'short-drama',
    rootDir: '/virtual/p3',
    aspectRatio: '9:16',
    activeCanvasId: 'canvas-p3-1',
    canvases: [{ id: 'canvas-p3-1', name: 'Ep 1', file: 'canvas-p3-1.json', order: 0, updatedAt: '2026-01-01T00:00:00.000Z' }],
    totalCostUsd: 0,
    entities,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeCanvas(withEditor: boolean): CanvasDocument {
  return {
    id: 'canvas-p3-1',
    projectId: 'proj-p3-1',
    name: 'Ep 1',
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: withEditor
      ? [
          {
            id: 'node-editor-1',
            type: 'editor',
            position: { x: 100, y: 100 },
            data: { label: 'Main Timeline', nodeType: 'editor', status: 'idle' },
          },
        ]
      : [
          {
            id: 'node-video-1',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Shot 1', nodeType: 'video', status: 'idle' },
          },
        ],
    edges: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function mockDom(cloudMode: boolean, pathname = '/projects/proj-p3-1/canvas/canvas-p3-1') {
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

function assertDeepKeyParity(a: Record<string, unknown>, b: Record<string, unknown>, path = ''): void {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  assert.deepEqual(bKeys, aKeys, `key mismatch at ${path || '<root>'}`);
  for (const key of aKeys) {
    const aVal = a[key];
    const bVal = b[key];
    const nextPath = path ? `${path}.${key}` : key;
    if (typeof aVal === 'string') {
      assert.ok(aVal.trim().length > 0, `empty en string at ${nextPath}`);
      assert.ok(typeof bVal === 'string' && bVal.trim().length > 0, `empty zh string at ${nextPath}`);
    } else if (typeof aVal === 'object' && aVal !== null && !Array.isArray(aVal)) {
      assert.ok(typeof bVal === 'object' && bVal !== null, `object expected at ${nextPath}`);
      assertDeepKeyParity(aVal as Record<string, unknown>, bVal as Record<string, unknown>, nextPath);
    } else if (typeof aVal === 'function') {
      assert.equal(typeof bVal, 'function', `function expected at ${nextPath}`);
    }
  }
}

test('review-studio i18n dictionary maintains exact en-US and zh-CN parity', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getReviewStudioCopy } = await vite.ssrLoadModule('/src/i18n/review-studio.ts');
  const en = getReviewStudioCopy('en-US');
  const zh = getReviewStudioCopy('zh-CN');
  assertDeepKeyParity(en, zh);
  assert.match(en.reviewPlayer.addCommentAt('01:23'), /01:23/);
  assert.match(zh.reviewPlayer.addCommentAt('01:23'), /01:23/);
  assert.match(en.seriesDam.savedCount(2), /2/);
  assert.match(zh.seriesDam.importedCount(3), /3/);
});

test('cloud-studio helpers format timecodes, sanitize media URLs, and convert review expiryDays to expiresInHours', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const api = await vite.ssrLoadModule('/src/api/cloud-studio.ts');
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  transport.setCloudCsrfToken('csrf-test-token');
  t.after(() => transport.resetCloudAuthRedirectForTest());

  assert.equal(api.formatReviewTimecode(0), '00:00');
  assert.equal(api.formatReviewTimecode(65_400), '01:05');
  assert.equal(api.formatReviewTimecode(3_661_000), '1:01:01');
  assert.equal(api.safeReviewMediaUrl('javascript:alert(1)'), undefined);
  assert.equal(api.safeReviewMediaUrl('data:text/html,hi'), undefined);
  assert.equal(api.safeReviewMediaUrl('//evil.example/video.mp4'), undefined);
  assert.equal(api.safeReviewMediaUrl('https://cdn.example.com/ep1.mp4'), 'https://cdn.example.com/ep1.mp4');
  assert.equal(api.safeReviewMediaUrl('/api/cloud/public/reviews/abc/media'), '/api/cloud/public/reviews/abc/media');

  let capturedUrl = '';
  let capturedBody: Record<string, unknown> = {};
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    return new Response(
      JSON.stringify({
        review: {
          id: 'rev_1',
          projectId: 'proj-p3-1',
          title: 'Ep 1 Cut',
          assetRel: 'exports/ep1.mp4',
          hasPassword: true,
          allowDownload: false,
          status: 'in_review',
          expiresAt: '2027-01-07T00:00:00.000Z',
          createdAt: '2026-12-31T00:00:00.000Z',
          token: 'rvt_secret_once',
        },
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = prevFetch; });

  const result = await api.createProjectReview('proj-p3-1', {
    title: 'Ep 1 Cut',
    assetRel: 'exports/ep1.mp4',
    password: 'secret-pass',
    expiryDays: 7,
    allowDownload: false,
  });
  assert.match(capturedUrl, /\/cloud\/projects\/proj-p3-1\/reviews$/);
  assert.equal(capturedBody.expiresInHours, 168);
  assert.equal(capturedBody.password, 'secret-pass');
  assert.equal(result.token, 'rvt_secret_once');
  assert.equal(result.shareUrl, '/review/rvt_secret_once');
  assert.equal('token' in result.review, false);
});

test('transport skips CSRF bootstrap and auth redirect only for exact public review paths', async (t) => {
  const restoreDom = mockDom(true, '/review/rvt_public_1');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const transport = await vite.ssrLoadModule('/src/api/transport.ts');
  transport.resetCloudAuthRedirectForTest();
  t.after(() => transport.resetCloudAuthRedirectForTest());

  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/rvt_abc123'), true);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/rvt_abc123/comments'), true);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/rvt_abc123/status'), true);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/../projects'), false);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/..'), false);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/rvt_a%2f..%2fprojects'), false);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/public/reviews/rvt_a/extra'), false);
  assert.equal(transport.isPublicCloudReviewPath('/cloud/projects/p1/reviews'), false);

  const calledUrls: string[] = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calledUrls.push(url);
    if (url.endsWith('/cloud/session')) {
      return new Response(JSON.stringify({ code: 'cloud_auth_required' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/cloud/public/reviews/rvt_abc123')) {
      return new Response(JSON.stringify({ comment: { id: 'c1', authorName: 'A', timecodeMs: 0, body: 'ok', createdAt: '2026-12-31T00:00:00.000Z' } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = prevFetch; });

  // Public review POST must NOT hit /cloud/session for CSRF
  const pubRes = await transport.apiFetch('/cloud/public/reviews/rvt_abc123/comments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ authorName: 'A', timecodeMs: 0, body: 'ok' }),
  });
  assert.equal(pubRes.status, 201);
  assert.equal(calledUrls.some((u) => u.endsWith('/cloud/session')), false);

  // Traversal path must remain guarded by CSRF bootstrap (/cloud/session)
  let assignedUrl: string | undefined;
  Object.defineProperty(globalThis.window.location, 'assign', {
    configurable: true,
    value: (next: string) => { assignedUrl = next; },
  });
  const blockedRes = await transport.apiFetch('/cloud/public/../projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(blockedRes.status, 401);
  assert.equal(calledUrls.some((u) => u.endsWith('/cloud/session')), true);
  assert.match(assignedUrl ?? '', /^\/auth\/login\?next=/);
});

test('SeriesDamActions gates rendering to cloud mode and disables mutations for viewers', async (t) => {
  const restoreLocal = mockDom(false);
  let restoredLocal = false;
  t.after(() => { if (!restoredLocal) restoreLocal(); });

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const cloudStoreMod = await vite.ssrLoadModule('/src/store/cloudSession.ts');
  const damMod = await vite.ssrLoadModule('/src/components/canvas/SeriesDamActions.tsx');

  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());

  storeMod.useAppStore.setState({ locale: 'en-US' });

  // Local mode: hidden
  const localHtml = renderToStaticMarkup(
    React.createElement(damMod.SeriesDamActions, { projectId: 'proj-p3-1', entities: SAMPLE_ENTITIES }),
  );
  restoreLocal();
  restoredLocal = true;
  assert.equal(localHtml, '');

  // Cloud viewer mode: rendered with disabled mutating controls
  const restoreCloud = mockDom(true);
  t.after(restoreCloud);
  cloudStoreMod.useCloudSession.setState({
    loaded: true,
    session: {
      cloudMode: true,
      user: { id: 'u1', email: 'v@example.com', displayName: 'Viewer', role: 'viewer' },
      workspace: { id: 'ws1', name: 'Team', kind: 'team' },
      csrfToken: 'csrf',
      capabilities: { remake: false, interactive: false, director3d: false },
      quota: { balanceMicro: '0', reservedMicro: '0', dailyRemainingMicro: '0', currency: 'CNY' },
    },
  });
  const viewerHtml = renderToStaticMarkup(
    React.createElement(damMod.SeriesDamActions, { projectId: 'proj-p3-1', entities: SAMPLE_ENTITIES }),
  );
  assert.match(viewerHtml, /data-testid="series-dam-section"/);
  assert.match(viewerHtml, /data-testid="series-dam-viewer-hint"/);
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="series-dam-save-all-btn"/);
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="series-dam-save-ent-char-1"/);

  // Cloud editor mode: save button enabled, helper merges without dropping refNodeId
  cloudStoreMod.useCloudSession.setState({
    session: {
      cloudMode: true,
      user: { id: 'u2', email: 'e@example.com', displayName: 'Editor', role: 'editor' },
      workspace: { id: 'ws1', name: 'Team', kind: 'team' },
      csrfToken: 'csrf',
      capabilities: { remake: false, interactive: false, director3d: false },
      quota: { balanceMicro: '0', reservedMicro: '0', dailyRemainingMicro: '0', currency: 'CNY' },
    },
  });
  const editorHtml = renderToStaticMarkup(
    React.createElement(damMod.SeriesDamActions, { projectId: 'proj-p3-1', entities: SAMPLE_ENTITIES }),
  );
  assert.doesNotMatch(editorHtml, /data-testid="series-dam-viewer-hint"/);
  assert.doesNotMatch(editorHtml, /disabled=""[^>]*data-testid="series-dam-save-all-btn"/);

  const merged = damMod.mergeDamEntitiesIntoProject(
    [{ ...SAMPLE_ENTITIES[0], refNodeId: 'node-ref-1' }],
    [{ id: 'ent-char-1', kind: 'character', name: 'Lin Ye v2', description: 'Updated', promptAnchor: 'Coat v2', referenceAssets: ['assets/v2.png'] }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].name, 'Lin Ye v2');
  assert.equal(merged[0].visualPrompt, 'Coat v2');
  assert.equal(merged[0].refNodeId, 'node-ref-1');
  assert.equal(merged[0].refAssetPath, 'assets/v2.png');

  // CastBibleDrawer stays within 800-line cap
  const drawerLines = readFileSync('web/src/components/canvas/CastBibleDrawer.tsx', 'utf8').split('\n').length;
  assert.ok(drawerLines <= 800, `CastBibleDrawer.tsx must stay <= 800L, got ${drawerLines}`);
});

test('ReviewShareModal renders create form, one-time token banner, active links, and viewer gating', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const cloudStoreMod = await vite.ssrLoadModule('/src/store/cloudSession.ts');
  const modalMod = await vite.ssrLoadModule('/src/components/modals/ReviewShareModal.tsx');

  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });
  cloudStoreMod.useCloudSession.setState({
    loaded: true,
    session: {
      cloudMode: true,
      user: { id: 'u2', email: 'e@example.com', displayName: 'Editor', role: 'editor' },
      workspace: { id: 'ws1', name: 'Team', kind: 'team' },
      csrfToken: 'csrf',
      capabilities: { remake: false, interactive: false, director3d: false },
      quota: { balanceMicro: '0', reservedMicro: '0', dailyRemainingMicro: '0', currency: 'CNY' },
    },
  });

  const review = {
    id: 'rev-1',
    projectId: 'proj-p3-1',
    title: 'Ep 1 Fine Cut',
    assetRel: 'exports/ep1.mp4',
    allowDownload: false,
    hasPassword: true,
    status: 'in_review',
    expiresAt: '2027-01-10T00:00:00.000Z',
    createdAt: '2026-12-31T00:00:00.000Z',
  };
  const html = renderToStaticMarkup(
    React.createElement(modalMod.ReviewShareModal, {
      projectId: 'proj-p3-1',
      defaultTitle: 'Ep 1 Fine Cut',
      defaultAssetRel: 'exports/ep1.mp4',
      onClose: () => {},
      initialReviews: [review],
      initialCreated: { review, token: 'rvt_once_abc', shareUrl: '/review/rvt_once_abc' },
    }),
  );
  assert.match(html, /data-testid="review-share-one-time"/);
  assert.match(html, /rvt_once_abc/);
  assert.match(html, /https:\/\/studio\.opentv\.test\/review\/rvt_once_abc/);
  assert.match(html, /data-testid="review-share-item-rev-1"/);
  assert.match(html, /Password/);
  assert.match(html, /No download/);
  assert.match(html, /data-testid="review-share-revoke-rev-1"/);
});

test('ReviewPlayerView renders password gate, timecode comments, status controls, and download gating', async (t) => {
  const restoreDom = mockDom(true, '/review/rvt_demo');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const playerMod = await vite.ssrLoadModule('/src/pages/ReviewPlayerPage.tsx');

  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const gateHtml = renderToStaticMarkup(
    React.createElement(playerMod.ReviewPlayerView, {
      token: 'rvt_demo',
      initialPasswordRequired: true,
    }),
  );
  assert.match(gateHtml, /data-testid="review-password-gate"/);
  assert.match(gateHtml, /data-testid="review-password-input"/);
  assert.match(gateHtml, /data-testid="review-password-submit-btn"/);

  const detail = {
    review: {
      id: 'rev-1',
      title: 'Ep 1 Final',
      allowDownload: true,
      status: 'in_review',
      expiresAt: '2027-01-15T00:00:00.000Z',
      videoUrl: 'https://cdn.example.com/ep1-final.mp4',
    },
    comments: [
      { id: 'c1', authorName: 'Producer', timecodeMs: 12_000, body: 'Trim fade-in', createdAt: '2026-12-31T00:00:00.000Z' },
    ],
  };
  const unlockedHtml = renderToStaticMarkup(
    React.createElement(playerMod.ReviewPlayerView, {
      token: 'rvt_demo',
      initialDetail: detail,
      initialTimecodeMs: 12_000,
    }),
  );
  assert.match(unlockedHtml, /data-testid="review-player-video"/);
  assert.match(unlockedHtml, /data-testid="review-comment-seek-c1"/);
  assert.match(unlockedHtml, /00:12/);
  assert.match(unlockedHtml, /Add Comment at 00:12/);
  assert.match(unlockedHtml, /data-testid="review-approve-btn"/);
  assert.match(unlockedHtml, /data-testid="review-request-changes-btn"/);
  assert.match(unlockedHtml, /data-testid="review-download-btn"/);

  const noDlHtml = renderToStaticMarkup(
    React.createElement(playerMod.ReviewPlayerView, {
      token: 'rvt_demo',
      initialDetail: { ...detail, review: { ...detail.review, allowDownload: false } },
    }),
  );
  assert.doesNotMatch(noDlHtml, /data-testid="review-download-btn"/);
  assert.match(noDlHtml, /data-testid="review-download-disabled"/);

  // Download link appends download=1 without clobbering existing signed query params
  const signedHtml = renderToStaticMarkup(
    React.createElement(playerMod.ReviewPlayerView, {
      token: 'rvt_demo',
      initialDetail: {
        ...detail,
        videoUrl: '/api/cloud/public/reviews/rvt_demo/media?exp=9999999999&sig=abc',
        review: { ...detail.review, allowDownload: true },
      },
    }),
  );
  assert.match(signedHtml, /href="\/api\/cloud\/public\/reviews\/rvt_demo\/media\?exp=9999999999&amp;sig=abc&amp;download=1"/);
});

test('ReviewShareTrigger is cloud-only and cloudDirectUpload validates candidates, builds safe rel paths, and renders progress bar', async (t) => {
  const restoreNonCloud = mockDom(false);
  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());

  const project = makeProject();
  storeMod.useAppStore.setState({ locale: 'en-US', projects: [project], activeProjectId: project.id });

  const triggerMod = await vite.ssrLoadModule('/src/components/chrome/ReviewShareTrigger.tsx');
  const hiddenHtml = renderToStaticMarkup(React.createElement(triggerMod.ReviewShareTrigger));
  restoreNonCloud();
  assert.equal(hiddenHtml, '');

  const restoreCloud = mockDom(true);
  t.after(restoreCloud);
  const shownHtml = renderToStaticMarkup(React.createElement(triggerMod.ReviewShareTrigger));
  assert.match(shownHtml, /data-testid="review-share-trigger"/);

  const uploadMod = await vite.ssrLoadModule('/src/components/drawers/cloudDirectUpload.tsx');
  assert.equal(uploadMod.isDirectUploadCandidate({ size: 128, type: 'video/mp4', name: 'cut.mp4' }), true);
  assert.equal(uploadMod.isDirectUploadCandidate({ size: 128, type: 'text/plain', name: 'script.txt' }), false);
  assert.equal(uploadMod.isDirectUploadCandidate({ size: 0, type: 'video/mp4', name: 'empty.mp4' }), false);
  assert.match(uploadMod.buildDirectUploadRel({ name: '../evil\\shot 1.mp4' }, 42), /^assets\/uploads\/42-shot_1\.mp4$/);
  assert.equal(uploadMod.formatUploadBytes(1536), '1.5 KB');

  const progressHtml = renderToStaticMarkup(
    React.createElement(uploadMod.CloudUploadProgressBar, {
      locale: 'en-US',
      state: { fileName: 'ep01.mp4', loaded: 512, total: 1024, percent: 50, active: true },
      onCancel: () => {},
    }),
  );
  assert.match(progressHtml, /data-testid="cloud-upload-progress"/);
  assert.match(progressHtml, /role="progressbar"/);
  assert.match(progressHtml, /aria-valuenow="50"/);
  assert.match(progressHtml, /50% · 512 B \/ 1\.0 KB/);
  assert.match(progressHtml, /data-testid="cloud-upload-cancel-btn"/);
});

test('router exposes public /review/:token outside RootLayout and CanvasBottomBar renders view-tab-timeline with viewer gating', async (t) => {
  const restoreDom = mockDom(true);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const req = createRequire(import.meta.url);
  const { MemoryRouter, matchRoutes } = req(path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'));
  const routerMod = await vite.ssrLoadModule('/src/router/index.tsx');
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const cloudStoreMod = await vite.ssrLoadModule('/src/store/cloudSession.ts');
  const barMod = await vite.ssrLoadModule('/src/components/canvas/CanvasBottomBar.tsx');

  // Public /review/:token matches top-level route outside RootLayout
  const matches = matchRoutes(routerMod.appRoutes, '/review/rvt_public_123');
  assert.ok(matches && matches.length === 1, 'expected /review/:token to match top-level standalone route');
  assert.equal(matches[0].params.token, 'rvt_public_123');

  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());

  const project = makeProject();
  const renderBar = (withEditor: boolean, role: 'editor' | 'viewer') => {
    const canvas = makeCanvas(withEditor);
    storeMod.useAppStore.setState({
      locale: 'en-US',
      projects: [project],
      activeProjectId: project.id,
      activeCanvasId: canvas.id,
      canvases: { [`${project.id}:${canvas.id}`]: canvas },
      viewMode: 'canvas',
    });
    cloudStoreMod.useCloudSession.setState({
      loaded: true,
      session: {
        cloudMode: true,
        user: { id: 'u', email: 'u@example.com', displayName: 'User', role },
        workspace: { id: 'ws1', name: 'Team', kind: 'team' },
        csrfToken: 'csrf',
        capabilities: { remake: false, interactive: false, director3d: false },
        quota: { balanceMicro: '0', reservedMicro: '0', dailyRemainingMicro: '0', currency: 'CNY' },
      },
    });
    return renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/projects/proj-p3-1/canvas/canvas-p3-1'] },
        React.createElement(barMod.CanvasBottomBar, {
          workflowDisabledReasonFor: () => undefined,
          activeTool: 'select',
          zoomPercent: 100,
          onSetZoom: () => {},
          onFitView: () => {},
          onAutoLayout: () => {},
        }),
      ),
    );
  };

  // Viewer without editor node: timeline tab disabled to prevent creation
  const viewerNoEditor = renderBar(false, 'viewer');
  assert.match(viewerNoEditor, /data-testid="view-tab-timeline"/);
  assert.match(viewerNoEditor, /disabled=""[^>]*data-testid="view-tab-timeline"/);

  // Viewer with existing editor node: timeline tab enabled to inspect
  const viewerWithEditor = renderBar(true, 'viewer');
  assert.match(viewerWithEditor, /data-testid="view-tab-timeline"/);
  assert.doesNotMatch(viewerWithEditor, /disabled=""[^>]*data-testid="view-tab-timeline"/);

  // Editor without editor node: timeline tab enabled to create & open
  const editorNoEditor = renderBar(false, 'editor');
  assert.match(editorNoEditor, /data-testid="view-tab-timeline"/);
  assert.doesNotMatch(editorNoEditor, /disabled=""[^>]*data-testid="view-tab-timeline"/);
});
