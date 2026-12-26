import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parse } from 'yaml';
import { BRAND } from '../shared/brand.ts';
import { OFFICIAL_DESKTOP_FEED_BASE, OFFICIAL_RELEASES_URL, getDesktopDownloadUrl, getUpdateFeedManifestUrl } from '../cli/update-check.ts';
import { feedUrl, manualInstaller, trustedUpdateUrl, validPayload } from '../desktop/src/updateFeed.ts';
import { sanitizeInitialVisionSpec } from '../web/src/components/voice/openSkydivePrefs.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

test('Batch 6 (B-06): desktop and CLI auto-updater target sxm1129/opentv GitHub Releases with strict channel boundaries', async () => {
  const expectedBase = `https://github.com/${BRAND.repositorySlug}/releases/latest/download/`;
  assert.equal(feedUrl('stable'), expectedBase);
  assert.equal(OFFICIAL_DESKTOP_FEED_BASE, expectedBase.slice(0, -1));
  assert.equal(getUpdateFeedManifestUrl('darwin'), `${expectedBase}latest-mac.yml`);
  assert.equal(manualInstaller('stable', 'darwin', 'arm64'), OFFICIAL_RELEASES_URL);
  assert.equal(getDesktopDownloadUrl('darwin', 'arm64'), OFFICIAL_RELEASES_URL);
  assert.equal(
    getDesktopDownloadUrl('darwin', 'arm64', '0.2.1'),
    `https://github.com/${BRAND.repositorySlug}/releases/download/v0.2.1/${BRAND.artifactPrefix}-0.2.1-mac-arm64.dmg`,
  );

  // electron-builder.yml points stable publish feed to sxm1129/opentv GitHub Releases
  const builderCfg = parse(readFileSync(new URL('../desktop/electron-builder.yml', import.meta.url), 'utf8'));
  assert.equal(builderCfg.publish.url, expectedBase);
  assert.equal(builderCfg.publish.provider, 'generic');

  // resolverSourceUrl defaults to sxm1129/opentv GitHub Releases tag URL
  const { resolverSourceUrl } = await import(new URL('../desktop/scripts/stage-resolver.mjs', import.meta.url).href);
  assert.equal(
    resolverSourceUrl('0.2.1', {}),
    `https://github.com/${BRAND.repositorySlug}/releases/download/v0.2.1/resolver-sources.tar`,
  );

  // Strict redirect & payload validation for GitHub Releases
  assert.equal(trustedUpdateUrl(`${expectedBase}latest-mac.yml`, 'stable'), true);
  assert.equal(trustedUpdateUrl(`https://github.com/${BRAND.repositorySlug}/releases/download/v0.2.1/OpenTV-0.2.1-mac-arm64.zip`, 'stable'), true);
  assert.equal(trustedUpdateUrl('https://release-assets.githubusercontent.com/github-production-release-asset/1501536807/item?sp=r&sig=abc%3D', 'stable'), true);
  assert.equal(trustedUpdateUrl('https://objects.githubusercontent.com/github-production-release-asset/1501536807/item', 'stable'), true);
  assert.equal(trustedUpdateUrl(`https://github.com/${BRAND.repositorySlug}/releases/download/v0.2.1-test.0/OpenTV-0.2.1-test.0-mac-arm64.zip`, 'stable'), false);
  assert.equal(trustedUpdateUrl('https://github.com/evil/opentv/releases/latest/download/latest-mac.yml', 'stable'), false);
  assert.equal(trustedUpdateUrl('https://release-assets.githubusercontent.com/item', 'test'), false);
  assert.equal(trustedUpdateUrl('https://release-assets.githubusercontent.com/item', 'none'), false);

  assert.equal(validPayload('OpenTV-0.2.1-mac-arm64.zip', '0.2.1', 'darwin'), true);
  assert.equal(validPayload('OpenTV-0.2.1-mac-x64.zip', '0.2.1', 'darwin'), true);
  assert.equal(validPayload('OpenTV-0.2.0-mac-arm64.zip', '0.2.1', 'darwin'), false);
  assert.equal(validPayload('https://evil.example/OpenTV-0.2.1-mac-arm64.zip', '0.2.1', 'darwin'), false);
});

test('Batch 6 (R3 P2): sanitizeInitialVisionSpec rejects blocked providers, Ark IDs, and malformed prefixes in maasOnly', () => {
  assert.equal(sanitizeInitialVisionSpec('provider:aiapbot:lf/vision-pro', true), 'provider:aiapbot:lf/vision-pro');
  assert.equal(sanitizeInitialVisionSpec('builtin-local:qwen2.5-vl-7b', true), 'builtin-local:qwen2.5-vl-7b');
  assert.equal(sanitizeInitialVisionSpec('ollama:llava', true), 'ollama:llava');
  assert.equal(sanitizeInitialVisionSpec('local:custom-vlm', true), 'local:custom-vlm');

  for (const blocked of [
    '',
    'amr:deepseek-v4-flash-vision-exp',
    'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
    'provider:atlascloud:qwen-vl',
    'provider:openrouter:openai/gpt-4o',
    'provider:volcengine-ark:doubao-1.5',
    'provider:ark-cn:doubao-1.5',
    'provider:aiapbot:fal:flux',
    'deepseek-v4-flash-vision-exp',
  ]) {
    assert.equal(sanitizeInitialVisionSpec(blocked, true), '', `must clear "${blocked}" in maasOnly`);
  }
  assert.equal(
    sanitizeInitialVisionSpec('', false),
    'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
  );
});

test('Batch 6 (C-P1-7): EditorNode dock disables Quick Stitch when no visual clips or upstream video incomplete', async (t) => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1' },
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
        dataset: {
          runtimeConfig: JSON.stringify({
            schemaVersion: 1,
            channel: 'stable',
            fetchedAt: '2026-01-01T00:00:00.000Z',
            source: 'fallback',
            verified: false,
            featureFlags: { maasOnly: true, pricingPageEnabled: false, communityContentReady: false, hostedSkillsCatalogEnabled: false },
            notices: [],
          }),
        },
        setAttribute: () => {},
        style: {},
      },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
  });

  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mounted = initializeStore({ get: () => null, set() {} });
  t.after(() => mounted.dispose());
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot());

  const { NodeParamDock } = await vite.ssrLoadModule('/src/components/canvas/NodeParamDock.tsx');
  const editorNode = {
    id: 'ed1',
    type: 'editor',
    position: { x: 400, y: 0 },
    data: { label: 'Editor', nodeType: 'editor', status: 'idle' },
  };
  const readyVideoNode = {
    id: 'v1',
    type: 'video',
    position: { x: 0, y: 0 },
    data: {
      label: 'Shot 1',
      nodeType: 'video',
      status: 'completed',
      outputAssets: [{ id: 'a1', name: 'v1.mp4', relativePath: 'assets/v1.mp4', kind: 'video', mimeType: 'video/mp4', createdAt: '' }],
    },
  };
  const emptyVideoNode = {
    id: 'v2',
    type: 'video',
    position: { x: 0, y: 200 },
    data: { label: 'Shot 2', nodeType: 'video', status: 'idle', outputAssets: [] },
  };

  // 1) No clips -> Quick Stitch button MUST be disabled
  useAppStore.setState({
    activeProjectId: 'p1',
    activeCanvasId: 'c1',
    canvases: { 'p1:c1': { id: 'c1', projectId: 'p1', name: 'Main', createdAt: '', updatedAt: '', nodes: [editorNode], edges: [] } },
  });
  const emptyHtml = renderToStaticMarkup(React.createElement(NodeParamDock, { node: editorNode }));
  assert.match(emptyHtml, /data-testid="dock-run-btn"[^>]*disabled=""|disabled=""[^>]*data-testid="dock-run-btn"/);

  // 2) Incomplete upstream video -> Quick Stitch button MUST stay disabled
  useAppStore.setState({
    canvases: {
      'p1:c1': {
        id: 'c1', projectId: 'p1', name: 'Main', createdAt: '', updatedAt: '',
        nodes: [editorNode, readyVideoNode, emptyVideoNode],
        edges: [{ id: 'e1', source: 'v1', target: 'ed1' }, { id: 'e2', source: 'v2', target: 'ed1' }],
      },
    },
  });
  const incompleteHtml = renderToStaticMarkup(React.createElement(NodeParamDock, { node: editorNode }));
  assert.match(incompleteHtml, /data-testid="dock-run-btn"[^>]*disabled=""|disabled=""[^>]*data-testid="dock-run-btn"/);

  // 3) Ready upstream video -> Quick Stitch button MUST be enabled and show 1 clip (even with an empty saved timeline)
  useAppStore.setState({
    canvases: {
      'p1:c1': {
        id: 'c1', projectId: 'p1', name: 'Main', createdAt: '', updatedAt: '',
        nodes: [
          { ...editorNode, data: { ...editorNode.data, editorTimeline: { aspectRatio: '9:16', resolution: '720p', fps: 30, clips: [], subtitles: [] } } },
          readyVideoNode,
        ],
        edges: [{ id: 'e1', source: 'v1', target: 'ed1' }],
      },
    },
  });
  const readyHtml = renderToStaticMarkup(React.createElement(NodeParamDock, {
    node: { ...editorNode, data: { ...editorNode.data, editorTimeline: { aspectRatio: '9:16', resolution: '720p', fps: 30, clips: [], subtitles: [] } } },
  }));
  assert.match(readyHtml, /1 片段|1 clips/);
  assert.doesNotMatch(readyHtml, /data-testid="dock-run-btn"[^>]*disabled=""|disabled=""[^>]*data-testid="dock-run-btn"/);
});
