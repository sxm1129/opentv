import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssetItem, CanvasDocument, ProjectMetadata } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

function mockDom(cloudMode: boolean, pathname = '/assets') {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const storageMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search: '', hash: '', origin: 'https://studio.opentv.test' },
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

function makeAssets(): AssetItem[] {
  return [
    {
      id: 'a1',
      projectId: 'proj-1',
      projectName: 'Neon Alley',
      canvasId: 'canvas-1',
      kind: 'image',
      name: 'hero-frame.png',
      relativePath: 'assets/images/hero-frame.png',
      model: 'nano-banana-3',
      prompt: 'rainy cyber rooftop',
      source: 'generated',
      createdAt: '2026-12-31T00:00:00.000Z',
    },
    {
      id: 'a2',
      projectId: 'proj-2',
      projectName: 'Tea House',
      canvasId: 'canvas-2',
      kind: 'video',
      name: 'ep1-final.mp4',
      relativePath: 'assets/videos/ep1-final.mp4',
      category: 'final',
      model: 'happywan-2.1',
      prompt: 'warm sunrise dialogue',
      source: 'generated',
      createdAt: '2026-12-31T00:00:00.000Z',
    },
    {
      id: 'a3',
      projectId: 'proj-1',
      projectName: 'Neon Alley',
      canvasId: 'canvas-1',
      kind: 'audio',
      name: 'lead-vo.wav',
      relativePath: 'assets/audio/lead-vo.wav',
      model: 'minimax-tts',
      prompt: 'urgent whisper line',
      source: 'generated',
      createdAt: '2026-12-31T00:00:00.000Z',
    },
  ];
}

function makeProject(): ProjectMetadata {
  return {
    id: 'proj-loc-1',
    name: 'Localization Project',
    kind: 'short-drama',
    rootDir: '/virtual/loc',
    aspectRatio: '9:16',
    activeCanvasId: 'canvas-loc-1',
    canvases: [
      { id: 'canvas-loc-1', name: 'Ep 1', file: 'canvas-loc-1.json', order: 0, updatedAt: '2026-12-31T00:00:00.000Z' },
    ],
    totalCostUsd: 0,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

function makeCanvas(): CanvasDocument {
  return {
    id: 'canvas-loc-1',
    projectId: 'proj-loc-1',
    name: 'Ep 1',
    edges: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    nodes: [
      {
        id: 'n-script',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'script',
          status: 'completed',
          label: 'Opening',
          outputText: 'Welcome to the rooftop.\nWe leave at dawn.',
        },
      },
      {
        id: 'n-audio',
        type: 'audio',
        position: { x: 200, y: 0 },
        data: {
          nodeType: 'audio',
          status: 'completed',
          label: 'VO',
          prompt: 'Warm narrator voice',
        },
      },
      {
        id: 'n-video',
        type: 'video',
        position: { x: 400, y: 0 },
        data: {
          nodeType: 'video',
          status: 'completed',
          label: 'Shot 1',
          subtitleText: 'Dawn breaks over the skyline.',
        },
      },
    ],
  };
}

test('dam-localization i18n maintains exact en-US/zh-CN parity with zero CJK in en-US', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getDamLocalizationCopy } = await vite.ssrLoadModule('/src/i18n/dam-localization.ts');
  const en = getDamLocalizationCopy('en-US');
  const zh = getDamLocalizationCopy('zh-CN');
  assertDeepKeyParityAndNoCjkInEn(en, zh);
  assert.equal(CJK_RE.test(en.dam.batchDeletePartial(2, 1)), false);
  assert.match(en.dam.confirmDeleteSelected(3), /3/);
  assert.match(zh.localization.pipelineQueued(4), /4/);
});

test('damHelpers validate safe download URLs, isolate corrupt storage fail-open, and filter DAM assets', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const dam = await vite.ssrLoadModule('/src/components/home/damHelpers.ts');

  assert.equal(dam.safeAssetDownloadUrl('/api/projects/p1/assets/a.png'), '/api/projects/p1/assets/a.png');
  assert.equal(dam.safeAssetDownloadUrl('https://cdn.example.com/clip.mp4'), 'https://cdn.example.com/clip.mp4');
  assert.equal(dam.safeAssetDownloadUrl('http://127.0.0.1:4173/vo.wav'), 'http://127.0.0.1:4173/vo.wav');
  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    '//evil.example/payload.mp4',
    '/api/assets\\..\\secret',
    '/api/assets\nheader',
  ]) {
    assert.equal(dam.safeAssetDownloadUrl(bad), null, `expected rejection for ${String(bad)}`);
  }

  const buckets = new Map<string, string>();
  const storage = {
    getItem: (k: string) => buckets.get(k) ?? null,
    setItem: (k: string, v: string) => { buckets.set(k, v); },
  };
  const throwingStorage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('quota'); },
  };

  // Fail-open on corrupt/malformed/blocked storage.
  buckets.set(dam.damStorageKey('ws-corrupt'), '{not-valid-json');
  assert.deepEqual(dam.loadWorkspaceDamMeta('ws-corrupt', storage), {});
  buckets.set(dam.damStorageKey('ws-array'), '[1,2,3]');
  assert.deepEqual(dam.loadWorkspaceDamMeta('ws-array', storage), {});
  assert.deepEqual(dam.loadWorkspaceDamMeta('ws-blocked', throwingStorage), {});
  assert.equal(dam.saveWorkspaceDamMeta('ws-blocked', {}, throwingStorage), false);

  // Per-workspace isolation + tag normalization + favorite toggling.
  const assets = makeAssets();
  const k1 = dam.damAssetKey(assets[0]);
  const k2 = dam.damAssetKey(assets[1]);
  let metaA = dam.addAssetTag({}, k1, ' #Hero  Shot ');
  metaA = dam.addAssetTag(metaA, k1, 'hero shot');
  metaA = dam.toggleAssetFavorite(metaA, k1);
  metaA = dam.setAssetsFavorite(metaA, [k2], true);
  assert.equal(dam.saveWorkspaceDamMeta('ws-a', metaA, storage), true);
  assert.deepEqual(dam.loadWorkspaceDamMeta('ws-b', storage), {});
  const loadedA = dam.loadWorkspaceDamMeta('ws-a', storage);
  assert.deepEqual(loadedA[k1], { favorite: true, tags: ['Hero Shot'] });
  assert.deepEqual(loadedA[k2], { favorite: true, tags: [] });

  assert.deepEqual(dam.collectDamModels(assets), ['happywan-2.1', 'minimax-tts', 'nano-banana-3']);
  assert.deepEqual(dam.collectDamTags(assets, loadedA), ['Hero Shot']);

  assert.equal(
    dam.filterDamAssets(assets, { kind: 'all', model: 'happywan-2.1', tag: 'all', favoritesOnly: false, query: '', meta: loadedA }).length,
    1,
  );
  assert.equal(
    dam.filterDamAssets(assets, { kind: 'all', model: 'all', tag: 'hero shot', favoritesOnly: true, query: '', meta: loadedA }).length,
    1,
  );
  assert.equal(
    dam.filterDamAssets(assets, { kind: 'all', model: 'all', tag: 'all', favoritesOnly: false, query: 'minimax-tts', meta: loadedA }).length,
    1,
  );
  assert.equal(
    dam.filterDamAssets(assets, { kind: 'all', model: 'all', tag: 'all', favoritesOnly: false, query: 'hero shot', meta: loadedA }).length,
    1,
  );
  assert.equal(
    dam.filterDamAssets(assets, { kind: 'all', model: 'all', tag: 'all', favoritesOnly: false, query: 'cyber rooftop', meta: loadedA }).length,
    1,
  );

  const removed = dam.removeAssetTag(loadedA, k1, 'HERO SHOT');
  assert.deepEqual(removed[k1], { favorite: true, tags: [] });
});

test('AssetsView renders DAM filters, batch controls, preserves selectors, and disables delete for viewer', async (t) => {
  const restoreDom = mockDom(true, '/assets');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  const req = createRequire(import.meta.url);
  const { MemoryRouter } = req(
    path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'),
  );
  const { AssetsView } = await vite.ssrLoadModule('/src/components/home/AssetsView.tsx');
  const dam = await vite.ssrLoadModule('/src/components/home/damHelpers.ts');

  const assets = makeAssets();
  const k1 = dam.damAssetKey(assets[0]);
  const initialMeta = { [k1]: { favorite: true, tags: ['KeyArt'] } };
  storeMod.useAppStore.setState({ locale: 'en-US', allAssets: assets });

  const renderWithRole = (role: 'viewer' | 'editor') =>
    renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AssetsView, {
          roleOverride: role,
          initialMeta,
          initialSelectedKeys: [k1],
        }),
      ),
    );

  const viewerHtml = renderWithRole('viewer');
  assert.match(viewerHtml, /data-testid="assets-view"/);
  assert.match(viewerHtml, /data-testid="dam-model-filter"/);
  assert.match(viewerHtml, /nano-banana-3/);
  assert.match(viewerHtml, /data-testid="dam-favorites-filter"/);
  assert.match(viewerHtml, /data-testid="dam-tag-filter-KeyArt"/);
  assert.match(viewerHtml, /data-testid="dam-batch-bar"/);
  assert.match(viewerHtml, /data-testid="dam-batch-download"/);
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="dam-batch-delete"|data-testid="dam-batch-delete"[^>]*disabled=""/);
  assert.match(
    viewerHtml,
    new RegExp(`disabled=""[^>]*data-testid="dam-delete-${k1}"|data-testid="dam-delete-${k1}"[^>]*disabled=""`),
  );

  // Search input must remain the first <input> inside assets-view for router-spa.test.ts compatibility.
  const firstInputTag = /<input[^>]*>/.exec(viewerHtml)?.[0] ?? '';
  assert.match(firstInputTag, /type="text"/);
  // Asset name div remains direct titled child inside otv-asset-body.
  assert.match(viewerHtml, /class="otv-asset-body"><div[^>]*title="hero-frame\.png"/);

  const editorHtml = renderWithRole('editor');
  assert.doesNotMatch(editorHtml, /disabled=""[^>]*data-testid="dam-batch-delete"|data-testid="dam-batch-delete"[^>]*disabled=""/);
  assert.doesNotMatch(
    editorHtml,
    new RegExp(`disabled=""[^>]*data-testid="dam-delete-${k1}"|data-testid="dam-delete-${k1}"[^>]*disabled=""`),
  );
});

test('LocalizationExportModal previews locale plans, disables queue for viewer, and exports subtitle blobs', async (t) => {
  const restoreDom = mockDom(true, '/projects/proj-loc-1/canvas/canvas-loc-1');
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  storeMod.useAppStore.setState({ locale: 'en-US' });

  const locModal = await vite.ssrLoadModule('/src/components/modals/LocalizationExportModal.tsx');
  const { LocalizationExportModal, downloadSubtitleBlob } = locModal;
  const canvas = makeCanvas();

  const viewerHtml = renderToStaticMarkup(
    React.createElement(LocalizationExportModal, {
      onClose: () => {},
      initialSelectedLocales: ['en-US', 'ja-JP'],
      canvasOverride: canvas,
      roleOverride: 'viewer',
    }),
  );

  for (const loc of ['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'es-ES', 'fr-FR', 'de-DE', 'pt-BR']) {
    assert.match(viewerHtml, new RegExp(`data-testid="loc-locale-${loc}"`));
  }
  assert.match(viewerHtml, /data-testid="loc-plan-en-US"/);
  assert.match(viewerHtml, /data-testid="loc-plan-ja-JP"/);
  assert.match(viewerHtml, /subtitles-en-US\.srt/);
  assert.match(viewerHtml, /subtitles-ja-JP\.vtt/);
  assert.match(viewerHtml, /Translate script/);
  assert.match(viewerHtml, /Dub TTS/);
  assert.match(viewerHtml, /Lip sync/);
  assert.match(viewerHtml, /Burn subtitles/);
  assert.doesNotMatch(viewerHtml, /disabled=""[^>]*data-testid="loc-download-srt-en-US"|data-testid="loc-download-srt-en-US"[^>]*disabled=""/);
  assert.match(viewerHtml, /disabled=""[^>]*data-testid="loc-queue-pipeline-btn"|data-testid="loc-queue-pipeline-btn"[^>]*disabled=""/);

  const editorHtml = renderToStaticMarkup(
    React.createElement(LocalizationExportModal, {
      onClose: () => {},
      initialSelectedLocales: ['en-US'],
      canvasOverride: canvas,
      roleOverride: 'editor',
    }),
  );
  assert.doesNotMatch(editorHtml, /disabled=""[^>]*data-testid="loc-queue-pipeline-btn"|data-testid="loc-queue-pipeline-btn"[^>]*disabled=""/);

  // Verify Blob + URL.createObjectURL + anchor click + URL.revokeObjectURL lifecycle.
  let clickedDownload = '';
  let clickedHref = '';
  let removed = false;
  const revokedUrls: string[] = [];
  const createdBlobs: Blob[] = [];
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  const prevDoc = globalThis.document;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    if (obj instanceof Blob) createdBlobs.push(obj);
    return 'blob:opentv-test-sub';
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        href: '',
        download: '',
        style: { display: '' },
        click(this: { href: string; download: string }) {
          clickedHref = this.href;
          clickedDownload = this.download;
        },
        remove() {
          removed = true;
        },
      }),
      body: {
        appendChild: () => {},
      },
    },
  });
  try {
    const ok = downloadSubtitleBlob('subtitles-en-US.vtt', 'WEBVTT\n\n', 'text/vtt;charset=utf-8');
    assert.equal(ok, true);
    assert.equal(createdBlobs.length, 1);
    assert.equal(createdBlobs[0].type, 'text/vtt;charset=utf-8');
    assert.equal(clickedHref, 'blob:opentv-test-sub');
    assert.equal(clickedDownload, 'subtitles-en-US.vtt');
    assert.equal(removed, true);
    assert.deepEqual(revokedUrls, ['blob:opentv-test-sub']);
  } finally {
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  }
});

test('LocalizationTrigger gates on active project and active canvas', async (t) => {
  const restoreDom = mockDom(false);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = storeMod.initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_s: unknown, snap: () => unknown) => snap());
  const { LocalizationTrigger } = await vite.ssrLoadModule('/src/components/chrome/LocalizationTrigger.tsx');

  storeMod.useAppStore.setState({ locale: 'en-US', projects: [], activeProjectId: null, activeCanvasId: null, canvases: {} });
  assert.equal(renderToStaticMarkup(React.createElement(LocalizationTrigger)), '');

  const project = makeProject();
  storeMod.useAppStore.setState({
    projects: [project],
    activeProjectId: project.id,
    activeCanvasId: 'canvas-loc-1',
    canvases: {},
  });
  assert.equal(renderToStaticMarkup(React.createElement(LocalizationTrigger)), '');

  const canvas = makeCanvas();
  storeMod.useAppStore.setState({
    canvases: { [`${project.id}:${canvas.id}`]: canvas },
  });
  const html = renderToStaticMarkup(React.createElement(LocalizationTrigger));
  assert.match(html, /data-testid="localization-trigger"/);
  assert.match(html, /Localize/);
});
