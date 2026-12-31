import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasDocument, ProjectMetadata, StoryEntity } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const SAMPLE_ENTITIES: StoryEntity[] = [
  {
    id: 'ent-char-1',
    name: 'Detective Lin Ye',
    kind: 'character',
    description: 'Sharp-eyed lead investigator in a dark trench coat.',
    visualPrompt: 'East Asian detective, rain-soaked trench coat, neo-noir key light',
    voiceId: 'Zephyr',
    refAssetPath: 'assets/lin-ye-sheet.png',
  },
  {
    id: 'ent-scene-1',
    name: 'Neon Rain Alley',
    kind: 'scene',
    description: 'Primary establishing backdrop.',
    visualPrompt: 'Wet cobblestone alley with teal and amber neon reflections',
    refNodeId: 'node-ref-scene',
  },
  {
    id: 'ent-prop-1',
    name: 'Holo Drive',
    kind: 'prop',
    description: 'Encrypted storage key.',
    visualPrompt: 'Translucent cobalt data chip glowing softly',
  },
];

function makeProject(entities: StoryEntity[] = SAMPLE_ENTITIES): ProjectMetadata {
  return {
    id: 'proj-cast-1',
    name: 'Rain Case',
    kind: 'short-drama',
    rootDir: '/virtual/rain-case',
    aspectRatio: '9:16',
    activeCanvasId: 'canvas-1',
    canvases: [{ id: 'canvas-1', name: 'Ep 1', file: 'canvas-1.json', order: 0, updatedAt: '2026-01-01T00:00:00.000Z' }],
    totalCostUsd: 0,
    entities,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeCanvas(opts?: { locked?: boolean; characterIds?: string[]; stylePrompt?: string }): CanvasDocument {
  return {
    id: 'canvas-1',
    projectId: 'proj-cast-1',
    name: 'Ep 1',
    viewport: { x: 0, y: 0, zoom: 1 },
    consistencyLock: {
      locked: opts?.locked ?? false,
      characterIds: opts?.characterIds ?? [],
      stylePrompt: opts?.stylePrompt,
      styleId: 'mat-noir',
    },
    nodes: [
      {
        id: 'node-script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Ep 1 Script',
          nodeType: 'script',
          status: 'idle',
          prompt: 'Lin Ye enters the Neon Rain Alley with the Holo Drive.',
          scriptShots: [
            {
              id: 'shot-1',
              index: 1,
              title: 'Cold Open',
              scene: 'Rainy neon street',
              visualPrompt: 'Wide shot of Lin Ye under umbrella',
              dialogue: 'Three minutes left.',
              durationSec: 4,
            },
          ],
        },
      },
      {
        id: 'node-ref-scene',
        type: 'image',
        position: { x: 240, y: 0 },
        data: {
          label: 'Alley Keyframe',
          nodeType: 'image',
          status: 'completed',
          outputAssets: [
            {
              id: 'asset-alley-1',
              kind: 'image',
              name: 'alley.png',
              relativePath: 'outputs/alley.png',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      },
      {
        id: 'node-video-ignore',
        type: 'video',
        position: { x: 480, y: 0 },
        data: {
          label: 'Ignored Video',
          nodeType: 'video',
          status: 'idle',
          prompt: 'should not be collected as script text',
        },
      },
    ],
    edges: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function mockDom(cloudMode: boolean) {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname: '/projects/proj-cast-1/canvas/canvas-1', search: '', hash: '', origin: 'http://127.0.0.1:4310' },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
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

test('cast-bible dictionary keeps exact en-US/zh-CN key parity with non-empty copy', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getCastBibleCopy } = await vite.ssrLoadModule('/src/i18n/cast-bible.ts');
  const en = getCastBibleCopy('en-US');
  const zh = getCastBibleCopy('zh-CN');
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.deepEqual(Object.keys(zh.kindLabel).sort(), ['character', 'prop', 'scene']);
  assert.deepEqual(Object.keys(en.kindLabel).sort(), ['character', 'prop', 'scene']);
  for (const key of Object.keys(en)) {
    const enVal = en[key];
    const zhVal = zh[key];
    if (typeof enVal === 'string') {
      assert.ok(enVal.trim().length > 0, `empty en string for ${key}`);
      assert.ok(typeof zhVal === 'string' && zhVal.trim().length > 0, `empty zh string for ${key}`);
    }
  }
  assert.match(en.badgeAria(true, 3), /Locked.*3/);
  assert.match(zh.badgeAria(false, 2), /未锁定.*2/);
  assert.match(en.lockedCountSummary(1, 3), /1 \/ 3/);
  assert.match(zh.lockedCountSummary(1, 3), /1 \/ 3/);
});

test('CastLockBadge and CastBibleDrawerContent render states, previews, voices, and viewer disabled controls', async (t) => {
  const restoreDom = mockDom(false);
  t.after(restoreDom);

  const vite = await createTestViteModuleLoader(t);
  const storeMod = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const cloudStoreMod = await vite.ssrLoadModule('/src/store/cloudSession.ts');
  const badgeMod = await vite.ssrLoadModule('/src/components/chrome/CastLockBadge.tsx');
  const drawerMod = await vite.ssrLoadModule('/src/components/canvas/CastBibleDrawer.tsx');

  const { initializeStore, useAppStore } = storeMod;
  const mounted = initializeStore({
    get: () => null,
    set() {},
  });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot());
  const { useCloudSession } = cloudStoreMod;
  const { CastLockBadge } = badgeMod;
  const { CastBibleDrawerContent, collectCanvasScriptText, resolveEntityPreview } = drawerMod;

  const project = makeProject();
  const unlockedCanvas = makeCanvas({ locked: false, characterIds: [] });
  const lockedCanvas = makeCanvas({
    locked: true,
    characterIds: ['ent-char-1', 'ent-scene-1'],
    stylePrompt: '35mm anamorphic neo-noir rain',
  });

  // 1. Unlocked badge with 3 entities
  useAppStore.setState({
    locale: 'en-US',
    projects: [project],
    activeProjectId: project.id,
    activeCanvasId: unlockedCanvas.id,
    canvases: { [`${project.id}:${unlockedCanvas.id}`]: unlockedCanvas },
  });
  const unlockedHtml = renderToStaticMarkup(React.createElement(CastLockBadge));
  assert.match(unlockedHtml, /data-testid="cast-lock-badge"/);
  assert.match(unlockedHtml, /data-locked="false"/);
  assert.match(unlockedHtml, /data-entity-count="3"/);
  assert.match(unlockedHtml, /Cast &amp; Lock/);

  // 2. Locked badge in zh-CN
  useAppStore.setState({
    locale: 'zh-CN',
    canvases: { [`${project.id}:${lockedCanvas.id}`]: lockedCanvas },
  });
  const lockedHtml = renderToStaticMarkup(React.createElement(CastLockBadge));
  assert.match(lockedHtml, /data-locked="true"/);
  assert.match(lockedHtml, /data-entity-count="3"/);
  assert.match(lockedHtml, /角色圣经/);

  // 3. Helper extraction ignores video nodes and resolves refAssetPath + refNodeId image fallback
  const collected = collectCanvasScriptText(lockedCanvas);
  assert.match(collected, /Lin Ye enters the Neon Rain Alley/);
  assert.match(collected, /Cold Open/);
  assert.doesNotMatch(collected, /should not be collected/);

  const charPreview = resolveEntityPreview(SAMPLE_ENTITIES[0], project.id, lockedCanvas);
  assert.ok(charPreview.url?.includes('lin-ye-sheet.png'));
  const scenePreview = resolveEntityPreview(SAMPLE_ENTITIES[1], project.id, lockedCanvas);
  assert.ok(scenePreview.url?.includes('alley.png'));
  assert.equal(scenePreview.refNodeLabel, 'Alley Keyframe');

  // 4. Drawer populated content (editor mode)
  useAppStore.setState({
    locale: 'en-US',
    projects: [project],
    activeProjectId: project.id,
    activeCanvasId: lockedCanvas.id,
    canvases: { [`${project.id}:${lockedCanvas.id}`]: lockedCanvas },
  });
  const populatedHtml = renderToStaticMarkup(
    React.createElement(CastBibleDrawerContent, { open: true, onClose: () => {} }),
  );
  assert.match(populatedHtml, /Cast &amp; Consistency Bible/);
  assert.match(populatedHtml, /Detective Lin Ye/);
  assert.match(populatedHtml, /Neon Rain Alley/);
  assert.match(populatedHtml, /Holo Drive/);
  assert.match(populatedHtml, /data-testid="cast-entity-voice-ent-char-1"/);
  assert.match(populatedHtml, /Zephyr/);
  assert.match(populatedHtml, /2 \/ 3 entities locked/);
  assert.match(populatedHtml, /mat-noir/);
  assert.match(populatedHtml, /lin-ye-sheet\.png/);
  assert.match(populatedHtml, /alley\.png/);
  assert.doesNotMatch(populatedHtml, /data-testid="cast-bible-readonly-notice"/);

  // 5. Drawer empty state
  useAppStore.setState({
    projects: [makeProject([])],
  });
  const emptyHtml = renderToStaticMarkup(
    React.createElement(CastBibleDrawerContent, { open: true, onClose: () => {} }),
  );
  assert.match(emptyHtml, /data-testid="cast-bible-empty"/);
  assert.match(emptyHtml, /No story entities yet/);

  // 6. Cloud viewer read-only mode disables all mutation controls
  const restoreCloud = mockDom(true);
  t.after(restoreCloud);
  useAppStore.setState({
    projects: [project],
  });
  useCloudSession.setState({
    session: {
      cloudMode: true,
      user: { id: 'u-viewer', email: 'viewer@example.com', role: 'viewer' },
      workspace: { id: 'ws-1', name: 'Demo' },
    } as never,
  });
  const viewerHtml = renderToStaticMarkup(
    React.createElement(CastBibleDrawerContent, { open: true, onClose: () => {} }),
  );
  assert.match(viewerHtml, /data-testid="cast-bible-readonly-notice"/);
  for (const testId of [
    'cast-lock-toggle-btn',
    'cast-style-prompt-input',
    'cast-style-save-btn',
    'cast-extract-toggle-btn',
    'cast-add-entity-btn',
    'cast-entity-lock-ent-char-1',
    'cast-entity-edit-ent-char-1',
    'cast-entity-delete-ent-char-1',
  ]) {
    const tagMatch = viewerHtml.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`));
    assert.ok(tagMatch, `missing control ${testId}`);
    assert.match(tagMatch[0], /\sdisabled=""/, `expected ${testId} to be disabled for viewer`);
  }
});

test('CanvasSubBar and Cast Bible files satisfy hygiene, line cap, and import invariants', () => {
  const subBar = readFileSync('web/src/components/chrome/CanvasSubBar.tsx', 'utf8');
  assert.ok(subBar.split('\n').length <= 1215, 'CanvasSubBar.tsx exceeded 1215-line cap');
  assert.match(subBar, /<CastLockBadge\s*\/>/);

  for (const file of [
    'web/src/components/canvas/CastBibleDrawer.tsx',
    'web/src/components/chrome/CastLockBadge.tsx',
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /[\u4e00-\u9fff]/, `CJK literal found in ${file}`);
    assert.doesNotMatch(src, /locale\s*===\s*['"]zh/, `locale branch found in ${file}`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `raw fetch found in ${file}`);
    assert.doesNotMatch(src, /['"]lucide-react['"]|['"]@remixicon/, `non-odui icon import in ${file}`);
  }
  const badge = readFileSync('web/src/components/chrome/CastLockBadge.tsx', 'utf8');
  assert.match(badge, /lazyWithRetry\(/, 'CastLockBadge must lazy-load CastBibleDrawer');
});
