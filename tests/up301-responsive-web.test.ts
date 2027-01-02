import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CollabApiError,
  buildCollabEventsUrl,
  buildCollabPath,
  deleteCollabPresence,
  getCollabState,
  openCollabEventStream,
  postCollabOps,
  sanitizeClientPresencePeer,
  upsertCollabPresence,
  type EventSourceLike,
} from '../web/src/api/cloud-collab.ts';
import { resetCloudAuthRedirectForTest, setCloudCsrfToken } from '../web/src/api/transport.ts';
import { getCollabStudioCopy } from '../web/src/i18n/collab-studio.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;

function collectKeys(obj: object, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...collectKeys(value, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

function collectStrings(obj: object): string[] {
  const values: string[] = [];
  for (const value of Object.values(obj)) {
    if (typeof value === 'string') {
      values.push(value);
    } else if (typeof value === 'function') {
      const sample = (value as (n: unknown) => unknown)(typeof value === 'function' ? 3 : 'Alex');
      if (typeof sample === 'string') values.push(sample);
    } else if (value && typeof value === 'object') {
      values.push(...collectStrings(value));
    }
  }
  return values;
}

function mockDom(cloudMode: boolean, pathname = '/projects/p1/canvas/c1') {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const storageMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search: '', hash: '', origin: 'https://studio.opentv.test', assign: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: {
        dataset: cloudMode ? { opentvCloud: '1' } : {},
        setAttribute: () => {},
        style: {},
      },
    },
  });
  return () => {
    resetCloudAuthRedirectForTest();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  };
}

test('collab-studio i18n maintains zh-CN/en-US key parity and clean locale output', () => {
  const zh = getCollabStudioCopy('zh-CN');
  const en = getCollabStudioCopy('en-US');

  assert.deepEqual(collectKeys(zh), collectKeys(en));
  assert.ok(zh.presence.overflowLabel(3).includes('3'));
  assert.ok(en.presence.overflowLabel(3).includes('3'));
  assert.ok(zh.reviewCompanion.commentsCountLabel(5).includes('5'));
  assert.ok(en.reviewCompanion.commentsCountLabel(5).includes('5'));

  for (const s of collectStrings(en)) {
    assert.ok(s.trim().length > 0, `empty en string: ${s}`);
    assert.equal(CJK_RE.test(s), false, `unexpected CJK in en-US copy: ${s}`);
  }
  assert.equal(CJK_RE.test(zh.presence.connected), true);
  assert.equal(CJK_RE.test(zh.reviewCompanion.playbackTab), true);
});

test('cloud-collab URL builders encode path segments and optional sinceSeq', () => {
  assert.equal(
    buildCollabPath('proj/1', 'canvas 2', 'state'),
    '/cloud/collab/proj%2F1/canvas%202/state',
  );
  assert.equal(
    buildCollabEventsUrl('proj/1', 'canvas 2'),
    '/api/cloud/collab/proj%2F1/canvas%202/events',
  );
  assert.equal(
    buildCollabEventsUrl('proj/1', 'canvas 2', 42.9),
    '/api/cloud/collab/proj%2F1/canvas%202/events?sinceSeq=42',
  );
  assert.equal(
    buildCollabEventsUrl('proj/1', 'canvas 2', -5),
    '/api/cloud/collab/proj%2F1/canvas%202/events',
  );
});

test('sanitizeClientPresencePeer clamps coords, validates color, and strips PII', () => {
  const peer = sanitizeClientPresencePeer({
    actorId: 'u:1',
    displayName: 'Alex dev@example.com /Users/alice/secret.txt',
    role: 'editor',
    color: 'javascript:alert(1)',
    cursor: { x: 999999, y: -999999 },
    selectedNodeIds: ['n1', '', 'n2'],
  });
  assert.ok(peer);
  assert.equal(peer.displayName, 'Alex');
  assert.equal(peer.color, 'var(--otv-accent)');
  assert.deepEqual(peer.cursor, { x: 100000, y: -100000 });
  assert.deepEqual(peer.selectedNodeIds, ['n1', 'n2']);
  assert.equal(sanitizeClientPresencePeer({ displayName: 'NoId' }), null);
});

test('cloud-collab client endpoints propagate errors and pass CSRF headers', async () => {
  const restoreDom = mockDom(true);
  setCloudCsrfToken('csrf-test-token');
  const prevFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; csrf: string | null }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ url, method, csrf: headers.get('X-CSRF-Token') });

    if (url.endsWith('/state')) {
      return new Response(
        JSON.stringify({
          projectId: 'p/1',
          canvasId: 'c 1',
          serverSeq: 7,
          stateVector: { 'u:1': 3 },
          presence: [{ actorId: 'u:1', displayName: 'Mina', role: 'owner', color: '#22aa66', cursor: { x: 12, y: 24 } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/ops')) {
      return new Response(JSON.stringify({ code: 'forbidden', error: 'Viewer read only' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/presence') && method === 'POST') {
      return new Response(
        JSON.stringify({ presence: [{ actorId: 'u:1', displayName: 'Mina', role: 'owner', color: '#22aa66' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const state = await getCollabState('p/1', 'c 1');
    assert.equal(state.serverSeq, 7);
    assert.equal(state.presence.length, 1);
    assert.equal(state.presence[0].displayName, 'Mina');

    await assert.rejects(
      () => postCollabOps('p/1', 'c 1', [{ opId: 'op1', actorId: 'u:2', clock: 1, collection: 'nodes', key: 'n1' }]),
      (err: unknown) => err instanceof CollabApiError && err.status === 403 && err.code === 'forbidden',
    );

    const updated = await upsertCollabPresence('p/1', 'c 1', { actorId: 'u:1', displayName: 'Mina' });
    assert.equal(updated.length, 1);

    await deleteCollabPresence('p/1', 'c 1');

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        'GET /api/cloud/collab/p%2F1/c%201/state',
        'POST /api/cloud/collab/p%2F1/c%201/ops',
        'POST /api/cloud/collab/p%2F1/c%201/presence',
        'DELETE /api/cloud/collab/p%2F1/c%201/presence',
      ],
    );
    assert.equal(calls[1].csrf, 'csrf-test-token');
    assert.equal(calls[2].csrf, 'csrf-test-token');
    assert.equal(calls[3].csrf, 'csrf-test-token');
  } finally {
    globalThis.fetch = prevFetch;
    restoreDom();
  }
});

test('openCollabEventStream handles ops, presence, malformed frames, and abort cleanup', () => {
  const listeners = new Map<string, Set<(ev: MessageEvent | Event) => void>>();
  let closedCount = 0;
  let capturedUrl = '';
  const fakeEs: EventSourceLike = {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    close() {
      closedCount += 1;
    },
  };
  const emit = (type: string, data?: string) => {
    const ev = { data } as MessageEvent;
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  const ctrl = new AbortController();
  const receivedOps: number[] = [];
  const receivedPresence: number[] = [];
  let opened = 0;

  const unsubscribe = openCollabEventStream('proj-a', 'canv-b', {
    sinceSeq: 9,
    signal: ctrl.signal,
    createEventSource: (url) => {
      capturedUrl = url;
      return fakeEs;
    },
    onOpen: () => { opened += 1; },
    onOps: ({ serverSeq, ops }) => {
      receivedOps.push(serverSeq ?? ops.length);
    },
    onPresence: (peers) => {
      receivedPresence.push(peers.length);
    },
  });

  assert.equal(capturedUrl, '/api/cloud/collab/proj-a/canv-b/events?sinceSeq=9');
  emit('open');
  emit('ops', '{bad json');
  emit('ops', JSON.stringify({ serverSeq: 12, ops: [] }));
  emit('presence', JSON.stringify({ presence: [{ actorId: 'u:9', displayName: 'Bo', role: 'viewer' }] }));

  assert.equal(opened, 1);
  assert.deepEqual(receivedOps, [12]);
  assert.deepEqual(receivedPresence, [1]);

  ctrl.abort();
  unsubscribe();
  assert.equal(closedCount, 1);
  for (const set of listeners.values()) assert.equal(set.size, 0);
});

test('responsive CSS tokens, breakpoints, monolith caps, and lazy collab wiring hold', () => {
  const responsiveCss = readFileSync('web/src/styles/responsive-studio.css', 'utf8');
  const collabCss = readFileSync('web/src/components/canvas/collab-presence.css', 'utf8');
  const sculta = readFileSync('web/src/components/modals/ScultaStudioModal.tsx', 'utf8');
  const ve = readFileSync('web/src/components/workbenches/videoeditor/VideoEditorWorkbench.tsx', 'utf8');
  const canvas = readFileSync('web/src/components/canvas/CanvasWorkspace.tsx', 'utf8');
  const collabTsx = readFileSync('web/src/components/canvas/CollabPresenceBar.tsx', 'utf8');
  const collabCtrl = readFileSync('web/src/components/canvas/collabSyncController.ts', 'utf8');
  const collabApi = readFileSync('web/src/api/cloud-collab.ts', 'utf8');

  const reviewSrc = readFileSync('web/src/pages/ReviewPlayerPage.tsx', 'utf8');
  assert.match(responsiveCss, /@media\s*\(max-width:\s*780px\)/);
  assert.match(responsiveCss, /@media\s*\(max-width:\s*1024px\)/);
  assert.match(responsiveCss, /\.otv-sculta-grid/);
  assert.match(responsiveCss, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(responsiveCss, /\.otv-responsive-ve/);
  assert.match(responsiveCss, /\.otv-responsive-canvas/);
  assert.match(reviewSrc, /\.otv-review-companion-tabs/);
  assert.match(reviewSrc, /@media\s*\(max-width:\s*1024px\)/);
  assert.match(reviewSrc, /@media\s*\(max-width:\s*768px\)/);
  assert.equal(reviewSrc.includes('responsive-studio.css'), false);
  assert.equal(HEX_COLOR_RE.test(responsiveCss), false);
  assert.equal(HEX_COLOR_RE.test(collabCss), false);
  assert.match(collabCss, /prefers-reduced-motion:\s*reduce/);
  assert.match(collabCtrl, /if\s*\(actorId\s*&&\s*announced\)/);
  assert.match(collabCtrl, /unavailable\s*=\s*false;\s*needsCatchUp\s*=\s*true;[\s\S]{0,40}syncStatus\s*=\s*'offline'/);
  assert.match(collabTsx, /createCollabSyncController/);

  assert.equal(sculta.includes("gridTemplateColumns: 'minmax(350px, 430px)"), false);
  assert.match(sculta, /otv-sculta-grid/);
  assert.match(ve, /otv-responsive-ve/);
  assert.match(ve, /responsive-studio\.css\?inline/);
  assert.match(canvas, /otv-responsive-canvas/);
  assert.match(canvas, /React\.lazy\(\(\)\s*=>\s*import\('\.\/CollabPresenceBar'\)\)/);
  assert.match(canvas, /isCloudDomMarker\(\)\s*&&\s*cloudMode/);

  for (const src of [responsiveCss, collabCss, collabTsx, collabApi]) {
    assert.equal(CJK_RE.test(src), false);
  }
  assert.ok(sculta.split('\n').length - (sculta.endsWith('\n') ? 1 : 0) <= 975);
  assert.ok(ve.split('\n').length - (ve.endsWith('\n') ? 1 : 0) <= 1308);
  assert.ok(canvas.split('\n').length - (canvas.endsWith('\n') ? 1 : 0) <= 2519);
});

test('CollabPresenceBar and ReviewPlayerPage SSR states render cleanly', async (t) => {
  const restoreLocal = mockDom(false);
  t.after(restoreLocal);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const collabMod = await vite.ssrLoadModule('/src/components/canvas/CollabPresenceBar.tsx');
  assert.equal(
    renderToStaticMarkup(
      React.createElement(collabMod.CollabPresenceBar, { projectId: 'p1', canvasId: 'c1' }),
    ),
    '',
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(collabMod.CollabPresenceView, {
        locale: 'en-US',
        peers: [],
        syncStatus: 'offline',
        visible: false,
      }),
    ),
    '',
  );

  const peers = Array.from({ length: 6 }, (_, i) => ({
    actorId: `u:${i}`,
    displayName: `Peer ${i}`,
    role: i === 0 ? ('owner' as const) : ('editor' as const),
    color: 'var(--otv-accent)',
    cursor: i === 1 ? { x: 100, y: 200 } : null,
  }));
  const viewHtml = renderToStaticMarkup(
    React.createElement(collabMod.CollabPresenceView, {
      locale: 'en-US',
      peers,
      syncStatus: 'connected',
      isViewer: true,
      maxVisible: 3,
    }),
  );
  assert.match(viewHtml, /role="status"/);
  assert.match(viewHtml, /data-sync-status="connected"/);
  assert.match(viewHtml, /data-testid="collab-avatar-overflow"[^>]*>\+3</);
  assert.match(viewHtml, /data-testid="collab-viewer-badge"/);
  assert.match(viewHtml, /Read-only viewer/);
  assert.equal(CJK_RE.test(viewHtml), false);

  const cursorHtml = renderToStaticMarkup(
    React.createElement(collabMod.CollabCursorOverlay, {
      locale: 'en-US',
      peers,
      selfActorId: 'u:0',
    }),
  );
  assert.match(cursorHtml, /data-testid="collab-cursor-u:1"/);
  assert.match(cursorHtml, /translate3d\(100px, 200px, 0\)/);
  assert.match(cursorHtml, /pointer-events|otv-collab-cursors/);

  const reviewMod = await vite.ssrLoadModule('/src/pages/ReviewPlayerPage.tsx');
  const reviewHtml = renderToStaticMarkup(
    React.createElement(reviewMod.ReviewPlayerView, {
      token: 'tok-123',
      initialTab: 'details',
      initialDetail: {
        review: {
          id: 'r1',
          title: 'Episode 1 Cut',
          allowDownload: true,
          status: 'in_review',
          expiresAt: '2027-02-01T00:00:00Z',
          videoUrl: '/api/cloud/public/reviews/tok-123/media',
        },
        comments: [
          {
            id: 'c1',
            authorName: 'Director',
            timecodeMs: 5000,
            body: 'Tighten cut here',
            createdAt: '2027-01-01T00:00:00Z',
          },
        ],
        videoUrl: '/api/cloud/public/reviews/tok-123/media',
      },
    }),
  );
  assert.match(reviewHtml, /data-active-tab="details"/);
  assert.match(reviewHtml, /data-testid="review-companion-tabs"/);
  assert.match(reviewHtml, /role="tablist"/);
  const detailsTabTag = /<button[^>]*data-testid="review-tab-details"[^>]*>/.exec(reviewHtml)?.[0] ?? '';
  assert.match(detailsTabTag, /aria-selected="true"/);
  assert.match(reviewHtml, /data-testid="review-storyboard-strip"/);
  assert.match(reviewHtml, /href="\/apps"/);
  assert.match(reviewHtml, /href="\/"/);
});
