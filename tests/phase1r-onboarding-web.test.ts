import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import type { CloudSession } from '../web/src/api/cloud.ts';

const req = createRequire(import.meta.url);
const { MemoryRouter } = req(path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'));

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

function makeCloudSession(role: 'owner' | 'admin' | 'editor' | 'viewer'): Extract<CloudSession, { cloudMode: true }> {
  return {
    cloudMode: true,
    user: { id: 'u1', email: 'u@example.com', displayName: 'User', role },
    workspace: { id: 'ws1', name: 'Workspace', kind: 'team' },
    csrfToken: 'csrf-token',
    capabilities: { remake: true, interactive: true, director3d: false },
    quota: { balanceMicro: '1000000', reservedMicro: '0', dailyRemainingMicro: '1000000', currency: 'CNY' },
  };
}

test('cloud-onboarding leaf dictionary maintains en/zh parity and clean copy', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { getCloudOnboardingCopy } = await vite.ssrLoadModule('/src/i18n/cloud-onboarding.ts') as {
    getCloudOnboardingCopy: (locale: string) => Record<string, string>;
  };

  const en = getCloudOnboardingCopy('en-US');
  const zh = getCloudOnboardingCopy('zh-CN');
  const ja = getCloudOnboardingCopy('ja-JP');

  assert.deepEqual(Object.keys(en).sort(), ['sampleCta', 'sampleHint', 'samplePrompt', 'sampleTitle']);
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.deepEqual(ja, en);

  for (const [k, v] of Object.entries(en)) {
    assert.equal(typeof v, 'string');
    assert.ok(v.length > 0, `Empty en copy for ${k}`);
    assert.doesNotMatch(v, /[\u4e00-\u9fff]/, `Unexpected CJK in en.${k}`);
  }
  for (const [k, v] of Object.entries(zh)) {
    assert.equal(typeof v, 'string');
    assert.ok(v.length > 0, `Empty zh copy for ${k}`);
  }
});

function mockSsrLiveStore(t: { mock: { method: typeof import('node:test').mock.method } }) {
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot());
}

test('HomeView gates cloud-sample-project-btn on Cloud + non-viewer + 0 projects', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { HomeView } = await vite.ssrLoadModule('/src/components/home/HomeView.tsx');
  const { ProjectActionsProvider } = await vite.ssrLoadModule('/src/components/chrome/ProjectActions.tsx');
  const { getCloudOnboardingCopy } = await vite.ssrLoadModule('/src/i18n/cloud-onboarding.ts');
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { useCloudSession } = await vite.ssrLoadModule('/src/store/cloudSession');

  const renderHome = () =>
    renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(ProjectActionsProvider, null, React.createElement(HomeView)),
      ),
    );

  // Cloud + non-viewer + 0 projects -> visible.
  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useCloudSession.getState().setSession(makeCloudSession('owner'));
      useAppStore.setState({ locale: 'en-US', projects: [] });
      const html = renderHome();
      const copy = getCloudOnboardingCopy('en-US');
      assert.match(html, /data-testid="cloud-sample-project-btn"/);
      assert.ok(html.includes(copy.sampleCta));
      assert.ok(html.includes(copy.sampleHint));

      // zh-CN localized CTA copy renders when locale is zh-CN.
      useAppStore.setState({ locale: 'zh-CN', projects: [] });
      const zhHtml = renderHome();
      const zhCopy = getCloudOnboardingCopy('zh-CN');
      assert.ok(zhHtml.includes(zhCopy.sampleCta));
      assert.ok(zhHtml.includes(zhCopy.sampleHint));
      useAppStore.setState({ locale: 'en-US' });

      // Cloud + non-viewer + >=1 project -> hidden.
      useAppStore.setState({
        projects: [{
          id: 'p1',
          name: 'Existing',
          kind: 'short-drama',
          aspectRatio: '9:16',
          rootDir: '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          activeCanvasId: 'c1',
          canvases: [],
          totalCostUsd: 0,
        }],
      });
      assert.doesNotMatch(renderHome(), /cloud-sample-project-btn/);

      // Cloud + viewer + 0 projects -> hidden.
      useCloudSession.getState().setSession(makeCloudSession('viewer'));
      useAppStore.setState({ projects: [] });
      assert.doesNotMatch(renderHome(), /cloud-sample-project-btn/);
      useCloudSession.getState().clearSession();
    } finally {
      mount.dispose();
    }
  });

  // Local (non-Cloud) + 0 projects -> hidden.
  await withCloudDom(false, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({ locale: 'en-US', projects: [] });
      assert.doesNotMatch(renderHome(), /cloud-sample-project-btn/);
    } finally {
      mount.dispose();
    }
  });

  const src = readFileSync('web/src/components/home/HomeView.tsx', 'utf8');
  const lineCount = src.split('\n').length;
  assert.ok(lineCount <= 1392, `HomeView.tsx exceeded 1392L budget: ${lineCount}`);
  assert.match(src, /isCloudDomMarker\(\) && !isViewer && projects\.length === 0/);
  assert.match(src, /kind:\s*'short-drama',\s*aspectRatio:\s*'9:16'[\s\S]*?initialPrompt:\s*sampleCopy\.samplePrompt,\s*starterDagPrompt:\s*sampleCopy\.samplePrompt,\s*launchAgent:\s*false/);
});
