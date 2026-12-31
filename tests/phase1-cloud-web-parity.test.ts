import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CloudSession } from '../web/src/api/cloud.ts';
import type { ProjectMetadata } from '../shared/types.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const req = createRequire(import.meta.url);
const { MemoryRouter } = req(path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'));

function stripStyles(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/g, '');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function mockSsrLiveStore(t: { mock: { method: typeof import('node:test').mock.method } }) {
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot());
}

function withCloudDom<T>(enabled: boolean, fn: () => Promise<T> | T): Promise<T> {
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
        visibilityState: 'visible',
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => null,
      };
      (globalThis as { window?: unknown }).window = {
        location: { pathname: '/', search: '', assign() {} },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
        setTimeout: () => 0,
        clearTimeout() {},
      };
      return await fn();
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
  overrides: Partial<Extract<CloudSession, { cloudMode: true }>> = {},
): Extract<CloudSession, { cloudMode: true }> {
  return {
    cloudMode: true,
    user: { id: 'u1', email: 'u@example.com', displayName: 'User', role: 'owner' },
    workspace: { id: 'ws1', name: 'Workspace', kind: 'team' },
    csrfToken: 'csrf-token',
    capabilities: { remake: false, interactive: false, director3d: false },
    quota: { balanceMicro: '1000000', reservedMicro: '0', dailyRemainingMicro: '1000000', currency: 'CNY' },
    ...overrides,
  };
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, key));
    } else {
      assert.equal(typeof v, 'string', `Expected string at cloud.${key}`);
      assert.ok((v as string).trim().length > 0, `Expected non-empty copy at cloud.${key}`);
      out.push(key);
    }
  }
  return out.sort();
}

function makeSeedProject(): ProjectMetadata {
  const now = '2026-12-31T00:00:00.000Z';
  return {
    id: 'p1',
    name: 'Parity Project',
    kind: 'short-drama',
    aspectRatio: '9:16',
    rootDir: '/tmp/parity-project',
    createdAt: now,
    updatedAt: now,
    activeCanvasId: 'c1',
    canvases: [{ id: 'c1', name: 'Canvas 1', file: 'canvas-c1.json', order: 0, nodeCount: 3, updatedAt: now }],
    totalCostUsd: 0,
  };
}

test('en.cloud and zh.cloud have full leaf key parity', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');
  const { zh } = await vite.ssrLoadModule('/src/i18n/zh.ts');

  const enKeys = collectLeafKeys(en.cloud);
  const zhKeys = collectLeafKeys(zh.cloud);
  assert.deepEqual(enKeys, zhKeys);
});

test('CloudRouteGuard renders localized capability-disabled notice card instead of silent redirect', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { CloudRouteGuard } = await vite.ssrLoadModule('/src/components/common/CloudRouteGuard.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');
  const { zh } = await vite.ssrLoadModule('/src/i18n/zh.ts');

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useCloudSession.setState({ loaded: false, session: null });
      const loadingHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, { capability: 'remake' }, React.createElement('div', null, 'OK')),
        ),
      );
      assert.equal(loadingHtml, '');

      useCloudSession.setState({ loaded: true, session: null });
      const noSessionHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, { capability: 'remake' }, React.createElement('div', null, 'OK')),
        ),
      );
      assert.match(noSessionHtml, /data-testid="cloud-route-disabled"/);
      assert.match(noSessionHtml, /data-testid="cloud-route-back-home"/);
      assert.match(noSessionHtml, /href="\/"/);
      assert.ok(noSessionHtml.includes(en.cloud.routeDisabledTitle));
      assert.ok(noSessionHtml.includes(en.cloud.routeDisabledRemake));
      assert.doesNotMatch(noSessionHtml, />OK</);

      useCloudSession.setState({ loaded: true, session: makeCloudSession() });
      const mcpHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, null, React.createElement('div', null, 'MCP_OK')),
        ),
      );
      assert.match(mcpHtml, /data-testid="cloud-route-disabled"/);
      assert.ok(mcpHtml.includes(en.cloud.routeDisabledDesc));
      assert.doesNotMatch(mcpHtml, /MCP_OK/);

      const interactiveHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, { capability: 'interactive' }, React.createElement('div', null, 'INT_OK')),
        ),
      );
      assert.ok(interactiveHtml.includes(en.cloud.routeDisabledInteractive));

      useAppStore.setState({ locale: 'zh-CN' });
      const zhDirectorHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, { capability: 'director3d' }, React.createElement('div', null, '3D_OK')),
        ),
      );
      assert.ok(zhDirectorHtml.includes(zh.cloud.routeDisabledTitle));
      assert.ok(zhDirectorHtml.includes(zh.cloud.routeDisabledDirector3d));
      assert.ok(zhDirectorHtml.includes(zh.cloud.backToHome));

      useCloudSession.setState({
        loaded: true,
        session: makeCloudSession({
          capabilities: { remake: true, interactive: false, director3d: false },
        }),
      });
      const allowedHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(CloudRouteGuard, { capability: 'remake' }, React.createElement('div', null, 'ALLOWED_OK')),
        ),
      );
      assert.ok(allowedHtml.includes('ALLOWED_OK'));
      assert.doesNotMatch(allowedHtml, /cloud-route-disabled/);
    } finally {
      mount.dispose();
    }
  });

  const guardSrc = readFileSync('web/src/components/common/CloudRouteGuard.tsx', 'utf8');
  assert.doesNotMatch(guardSrc, /\bNavigate\b/);
});

test('SkillsView is read-only in Cloud mode and preserves full mutations locally', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { SkillsView } = await vite.ssrLoadModule('/src/components/home/SkillsView.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useSkillsStore } = await vite.ssrLoadModule('/src/store/useSkillsStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');

  const seedSkill = {
    id: 'sk-1',
    origin: 'custom',
    category: 'short-drama',
    executionBoundary: 'canvas-confirm',
    slashCommand: '/drama',
    titleZh: '短剧技能',
    titleEn: 'Drama Skill',
    summaryZh: '摘要',
    summaryEn: 'Summary',
    tags: ['drama'],
    enabled: true,
    installedHosts: [],
    entryFile: 'SKILL.md',
  };

  const renderSkills = (cloud: boolean) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({ standalone: true, locale: 'en-US' });
        Object.assign(useSkillsStore.getState(), { skills: [seedSkill], skillsLoaded: true, skillsLoading: false, skillsError: null });
        useCloudSession.setState({ loaded: true, session: cloud ? makeCloudSession() : null });
        return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(SkillsView)));
      } finally {
        mount.dispose();
      }
    });

  const cloudHtml = await renderSkills(true);
  assert.match(cloudHtml, /data-testid="skill-card-sk-1"/);
  assert.match(cloudHtml, /data-testid="skill-detail-btn-sk-1"/);
  assert.doesNotMatch(cloudHtml, /data-testid="skills-import-btn"/);
  assert.doesNotMatch(cloudHtml, /data-testid="skills-more-menu"/);
  assert.match(cloudHtml, /aria-label="Refresh"/);

  const localHtml = await renderSkills(false);
  assert.match(localHtml, /data-testid="skills-import-btn"/);
  assert.match(localHtml, /data-testid="skills-more-menu"/);

  const src = readFileSync('web/src/components/home/SkillsView.tsx', 'utf8');
  assert.match(src, /const canMutateSkills = standalone && !isCloudDomMarker\(\)/);
  assert.equal((src.match(/if \(!canMutateSkills/g) ?? []).length, 4);
  assert.equal((src.match(/\{canMutateSkills (?:\?|&&)/g) ?? []).length, 4);
});

test('CommunityView and InteractiveHubView hide refresh buttons in Cloud mode', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { CommunityView } = await vite.ssrLoadModule('/src/components/home/CommunityView.tsx');
  const { InteractiveHubView } = await vite.ssrLoadModule('/src/components/interactive/InteractiveHubView.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');

  const renderCommunity = (cloud: boolean) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({ locale: 'en-US', projectsLoaded: true, templates: [] });
        return renderToStaticMarkup(
          React.createElement(MemoryRouter, null, React.createElement(CommunityView, { mode: 'featured' })),
        );
      } finally {
        mount.dispose();
      }
    });

  const renderHub = (cloud: boolean) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({ locale: 'en-US', projects: [], standalone: true });
        return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(InteractiveHubView)));
      } finally {
        mount.dispose();
      }
    });

  assert.doesNotMatch(await renderCommunity(true), /data-testid="featured-refresh-btn"/);
  assert.match(await renderCommunity(false), /data-testid="featured-refresh-btn"/);
  assert.doesNotMatch(await renderHub(true), /data-testid="interactive-refresh-templates"/);
  assert.match(await renderHub(false), /data-testid="interactive-refresh-templates"/);

  const communitySrc = readFileSync('web/src/components/home/CommunityView.tsx', 'utf8');
  assert.match(communitySrc, /if \(!isCloudDomMarker\(\)\) void refreshTemplates\(\)/);
  assert.match(communitySrc, /if \(isCloudDomMarker\(\) \|\| refreshingRef\.current\) return;/);

  const hubSrc = readFileSync('web/src/components/interactive/InteractiveHubView.tsx', 'utf8');
  assert.match(hubSrc, /if \(isCloudDomMarker\(\) \|\| refreshingTemplates\) return;/);
});

test('StoryboardView hides all Chat quote buttons when cloud agent is disabled', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { StoryboardView } = await vite.ssrLoadModule('/src/components/storyboard/StoryboardView.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');

  const now = '2026-12-31T00:00:00.000Z';
  const project = makeSeedProject();
  const canvas = {
    id: 'c1',
    projectId: 'p1',
    name: 'Canvas 1',
    updatedAt: now,
    nodes: [
      { id: 'na', type: 'audio', position: { x: 0, y: 0 }, data: { label: 'VO 1', nodeType: 'audio', status: 'idle' } },
      { id: 'ni', type: 'image', position: { x: 100, y: 0 }, data: { label: 'Frame 1', nodeType: 'image', status: 'idle' } },
      { id: 'nv', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip 1', nodeType: 'video', status: 'idle' } },
    ],
    edges: [],
  };

  const renderStoryboard = (cloud: boolean, agentEnabled = false) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({
          locale: 'en-US',
          projects: [project],
          activeProjectId: 'p1',
          activeCanvasId: 'c1',
          canvases: { 'p1:c1': canvas },
          projectAssets: { p1: [] },
        });
        useCloudSession.setState({
          loaded: true,
          session: cloud
            ? makeCloudSession({
                capabilities: {
                  remake: false,
                  interactive: false,
                  director3d: false,
                  ...(agentEnabled ? { agent: true } : {}),
                } as Extract<CloudSession, { cloudMode: true }>['capabilities'],
              })
            : null,
        });
        return stripStyles(renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(StoryboardView))));
      } finally {
        mount.dispose();
      }
    });

  const cloudDisabledHtml = await renderStoryboard(true, false);
  assert.doesNotMatch(cloudDisabledHtml, /otv-sb-row-chat-btn/);
  assert.doesNotMatch(cloudDisabledHtml, /otv-sb-card-chat-pill/);
  assert.doesNotMatch(cloudDisabledHtml, /has-chat-action/);

  const cloudEnabledHtml = await renderStoryboard(true, true);
  assert.match(cloudEnabledHtml, /otv-sb-row-chat-btn/);
  assert.equal((cloudEnabledHtml.match(/otv-sb-card-chat-pill/g) ?? []).length, 2);

  const localHtml = await renderStoryboard(false);
  assert.match(localHtml, /otv-sb-row-chat-btn/);
  assert.equal((localHtml.match(/otv-sb-card-chat-pill/g) ?? []).length, 2);

  const src = readFileSync('web/src/components/storyboard/StoryboardView.tsx', 'utf8');
  assert.match(src, /const handleQuoteItem = \(item: MediaBrowserItem\) => \{\s*if \(cloudAgentDisabled\) return;/);
  assert.equal((src.match(/!cloudAgentDisabled && \(/g) ?? []).length, 4);
});

test('SettingsCenter hides Agent-only controls and shows PG+S3 Cloud copy in Cloud mode', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { SettingsCenter } = await vite.ssrLoadModule('/src/components/settings/SettingsCenter.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');

  const renderSection = (section: string, cloud: boolean, agentEnabled = false) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({
          locale: 'en-US',
          standalone: true,
          settingsSection: section,
          models: [],
          providers: [],
        });
        useCloudSession.setState({
          loaded: true,
          session: cloud
            ? makeCloudSession({
                capabilities: {
                  remake: false,
                  interactive: false,
                  director3d: false,
                  ...(agentEnabled ? { agent: true } : {}),
                } as Extract<CloudSession, { cloudMode: true }>['capabilities'],
              })
            : null,
        });
        return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(SettingsCenter)));
      } finally {
        mount.dispose();
      }
    });

  const defaultsCloud = await renderSection('defaults', true, false);
  assert.doesNotMatch(defaultsCloud, /settings-default-agent-picker/);
  assert.ok(defaultsCloud.includes(en.cloud.defaultModelsTitle), `Expected "${en.cloud.defaultModelsTitle}" in: ${defaultsCloud.slice(0, 600)}`);
  assert.ok(defaultsCloud.includes(en.cloud.defaultModelsDesc));
  assert.doesNotMatch(defaultsCloud, /BYOK/);

  const defaultsCloudAgent = await renderSection('defaults', true, true);
  assert.match(defaultsCloudAgent, /settings-default-agent-picker/);

  const defaultsLocal = await renderSection('defaults', false);
  assert.match(defaultsLocal, /settings-default-agent-picker/);
  assert.match(defaultsLocal, /Default Agent &amp; models/);

  const generalCloud = await renderSection('general', true, false);
  assert.doesNotMatch(generalCloud, /Follow-up behavior/);
  assert.doesNotMatch(generalCloud, /Auto-generate multimodal assets/);

  const generalLocal = await renderSection('general', false);
  assert.match(generalLocal, /Follow-up behavior/);
  assert.match(generalLocal, /Auto-generate multimodal assets/);

  const privacyCloud = await renderSection('privacy', true, false);
  assert.ok(privacyCloud.includes(en.cloud.privacyStorageDesc));
  assert.doesNotMatch(privacyCloud, /stay on your local disk/i);

  const privacyLocal = await renderSection('privacy', false);
  assert.match(privacyLocal, /stay on your local disk/i);

  const aboutCloud = await renderSection('about', true, false);
  assert.ok(aboutCloud.includes(escapeHtml(en.cloud.aboutDesc)));
  assert.ok(aboutCloud.includes(escapeHtml(en.cloud.aboutRuntime)));
  assert.doesNotMatch(aboutCloud, /Open-source local infinite-canvas/);

  const aboutLocal = await renderSection('about', false);
  assert.match(aboutLocal, /Open-source local infinite-canvas/);
  assert.match(aboutLocal, /Local Node \+ ReactFlow \+ FFmpeg \+ MCP/);
});

test('AssetsView uses Cloud storage copy in Cloud mode and preserves local copy locally', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { AssetsView } = await vite.ssrLoadModule('/src/components/home/AssetsView.tsx');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');

  const renderAssets = (cloud: boolean) =>
    withCloudDom(cloud, () => {
      const mount = initializeStore(makeMemoryPrefs('en-US'));
      try {
        useAppStore.setState({ locale: 'en-US', allAssets: [] });
        return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(AssetsView)));
      } finally {
        mount.dispose();
      }
    });

  const cloudHtml = await renderAssets(true);
  assert.ok(cloudHtml.includes(escapeHtml(en.cloud.assetsSubtitle)));
  assert.ok(cloudHtml.includes(escapeHtml(en.cloud.assetsEmpty)));
  assert.doesNotMatch(cloudHtml, /locally generated/i);
  assert.doesNotMatch(cloudHtml, /project folder/i);

  const localHtml = await renderAssets(false);
  assert.match(localHtml, /locally generated/i);
  assert.ok(localHtml.includes(escapeHtml(en.assets.empty)));
});

test('ExportModal replaces local-service copy in Cloud mode and gates Share Agent chat history', () => {
  const src = readFileSync('web/src/components/modals/ExportModal.tsx', 'utf8');
  assert.match(src, /const cloudMode = isCloudDomMarker\(\)/);
  assert.match(src, /const cloudAgentDisabled = useIsCloudAgentDisabled\(\)/);
  assert.equal((src.match(/cloudMode \? t\.cloud\.exportSaveFailed :/g) ?? []).length, 2);
  assert.match(src, /cloudMode \? t\.cloud\.exportFailed :/);
  assert.match(src, /cloudMode\s*\?\s*t\.cloud\.exportBundleNote/);
  assert.match(src, /\{!cloudAgentDisabled && \(\s*<div className="otv-export-bundle-switch-row" data-testid="export-bundle-sessions-row">/);
  assert.match(src, /exportOptions=\{\{ mode: bundleMode, includeSessions: cloudAgentDisabled \? false : includeSessions \}\}/);
});
