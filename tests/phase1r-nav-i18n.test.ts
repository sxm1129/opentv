import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultRuntimeConfig } from '../shared/runtime-config.ts';
import type { LanguagePreference } from '../web/src/i18n/locale.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

const req = createRequire(import.meta.url);
const { MemoryRouter } = req(
  path.join(path.dirname(req.resolve('react-router/package.json')), 'dist/development/index.js'),
);

function stripStyles(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/g, '');
}

function mockSsrLiveStore(t: { mock: { method: typeof import('node:test').mock.method } }) {
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, getSnapshot: () => unknown) =>
    getSnapshot(),
  );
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

async function withCloudDom<T>(enabled: boolean, fn: () => Promise<T> | T): Promise<T> {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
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
      location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1', assign() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      setTimeout: () => 0,
      clearTimeout() {},
    };
    return await fn();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
  }
}

test('PUBLIC_LOCALES gates experimental locales while ALL_LOCALES and getTranslations retain ja-JP/ko-KR', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { ALL_LOCALES, PUBLIC_LOCALES, getTranslations, navigationOverrides } =
    await vite.ssrLoadModule('/src/i18n/index.ts');

  assert.deepEqual([...PUBLIC_LOCALES], ['zh-CN', 'en-US']);
  assert.deepEqual([...ALL_LOCALES], ['zh-CN', 'en-US', 'ja-JP', 'ko-KR']);
  assert.equal(PUBLIC_LOCALES.includes('ja-JP'), false);
  assert.equal(PUBLIC_LOCALES.includes('ko-KR'), false);

  for (const locale of ['ja-JP', 'ko-KR'] as const) {
    const dict = getTranslations(locale);
    assert.equal(dict.app.settings, navigationOverrides[locale].settings);
    assert.equal(dict.app.language, navigationOverrides[locale].language);
    assert.ok(dict.app.home.length > 0);
  }
});

test('LanguageSelect defaults to PUBLIC_LOCALES and preserves stored ja-JP/ko-KR preferences', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { LanguageSelect, visibleLanguageLocales } = await vite.ssrLoadModule(
    '/src/components/common/LanguageSelect.tsx',
  );
  const { languageNames, systemLanguageLabel } = await vite.ssrLoadModule('/src/i18n/locale.ts');

  assert.deepEqual([...visibleLanguageLocales('en-US')], ['zh-CN', 'en-US']);
  assert.deepEqual([...visibleLanguageLocales('zh-CN')], ['zh-CN', 'en-US']);
  assert.deepEqual([...visibleLanguageLocales('system')], ['zh-CN', 'en-US']);
  assert.deepEqual([...visibleLanguageLocales('ja-JP')], ['zh-CN', 'en-US', 'ja-JP']);
  assert.deepEqual([...visibleLanguageLocales('ko-KR')], ['zh-CN', 'en-US', 'ko-KR']);
  assert.deepEqual([...visibleLanguageLocales('en-US', true)], ['zh-CN', 'en-US', 'ja-JP', 'ko-KR']);
  assert.deepEqual(
    [...visibleLanguageLocales('fr-FR' as LanguagePreference)],
    ['zh-CN', 'en-US'],
  );

  await withCloudDom(false, () => {
    const mount = initializeStore(makeMemoryPrefs('ja-JP'));
    try {
      useAppStore.setState({ standalone: true, languagePreference: 'ja-JP', locale: 'ja-JP' });
      const jaHtml = renderToStaticMarkup(React.createElement(LanguageSelect, {}));
      assert.match(jaHtml, /data-testid="settings-language-select"/);
      assert.match(jaHtml, /data-value="ja-JP"/);
      assert.ok(jaHtml.includes(languageNames['ja-JP']));

      useAppStore.setState({ standalone: false, languagePreference: 'ko-KR', locale: 'ko-KR' });
      const koHtml = renderToStaticMarkup(React.createElement(LanguageSelect, {}));
      assert.match(koHtml, /data-value="ko-KR"/);
      assert.ok(koHtml.includes(languageNames['ko-KR']));

      useAppStore.setState({ standalone: true, languagePreference: 'system', locale: 'ja-JP' });
      const sysJaHtml = renderToStaticMarkup(React.createElement(LanguageSelect, {}));
      assert.match(sysJaHtml, /data-value="system"/);
      assert.ok(sysJaHtml.includes(systemLanguageLabel['ja-JP']));
    } finally {
      mount.dispose();
    }
  });
});

test('HomeShell hides Academy and Challenge nav items until communityContentReady is true', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { HomeShell } = await vite.ssrLoadModule('/src/components/home/HomeShell.tsx');
  const { en } = await vite.ssrLoadModule('/src/i18n/en.ts');

  await withCloudDom(false, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({
        locale: 'en-US',
        runtimeConfig: {
          ...defaultRuntimeConfig,
          featureFlags: { ...defaultRuntimeConfig.featureFlags, communityContentReady: false },
        },
      });
      const hiddenHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(HomeShell, {})),
        ),
      );
      assert.match(hiddenHtml, /data-testid="nav-featured"/);
      assert.match(hiddenHtml, /data-testid="nav-skills"/);
      assert.doesNotMatch(hiddenHtml, /data-testid="nav-academy"/);
      assert.doesNotMatch(hiddenHtml, /data-testid="nav-challenge"/);

      const hiddenHostHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(
            MemoryRouter,
            { initialEntries: ['/featured'] },
            React.createElement(HomeShell, { hostChrome: true }),
          ),
        ),
      );
      assert.ok(hiddenHostHtml.includes(en.app.featured));
      assert.ok(!hiddenHostHtml.includes(en.app.academy));
      assert.ok(!hiddenHostHtml.includes(en.app.challenge));

      useAppStore.setState({
        runtimeConfig: {
          ...defaultRuntimeConfig,
          featureFlags: { ...defaultRuntimeConfig.featureFlags, communityContentReady: true },
        },
      });
      const visibleHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(HomeShell, {})),
        ),
      );
      assert.match(visibleHtml, /data-testid="nav-academy"/);
      assert.match(visibleHtml, /data-testid="nav-challenge"/);

      const visibleHostHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(
            MemoryRouter,
            { initialEntries: ['/featured'] },
            React.createElement(HomeShell, { hostChrome: true }),
          ),
        ),
      );
      assert.ok(visibleHostHtml.includes(en.app.academy));
      assert.ok(visibleHostHtml.includes(en.app.challenge));
    } finally {
      mount.dispose();
    }
  });
});

test('PluginsView omits unshipped placeholder stubs when communityContentReady is false or in Cloud mode', async (t) => {
  mockSsrLiveStore(t);
  const vite = await createTestViteModuleLoader(t);
  const { initializeStore, useAppStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const { PluginsView } = await vite.ssrLoadModule('/src/components/home/PluginsView.tsx');

  await withCloudDom(false, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({
        locale: 'en-US',
        runtimeConfig: {
          ...defaultRuntimeConfig,
          featureFlags: { ...defaultRuntimeConfig.featureFlags, communityContentReady: false },
        },
      });
      const gatedHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(MemoryRouter, { initialEntries: ['/plugins'] }, React.createElement(PluginsView, {})),
        ),
      );
      assert.match(gatedHtml, /data-testid="plugins-view"/);
      assert.match(gatedHtml, /data-testid="plugins-link-folder-btn"/);
      assert.match(gatedHtml, /data-testid="plugins-import-zip-btn"/);
      assert.ok(gatedHtml.includes('opentv-director'));
      assert.ok(gatedHtml.includes('opentv-short-drama'));
      assert.ok(gatedHtml.includes('opentv-comic-drama'));
      assert.ok(gatedHtml.includes('opentv-3d-sculta'));
      assert.doesNotMatch(gatedHtml, /otv-plugins-upcoming/);
      assert.ok(!gatedHtml.includes('Coming soon'));
      assert.ok(!gatedHtml.includes('Feishu / Lark Doc Importer'));
      assert.ok(!gatedHtml.includes('Web &amp; Markdown Importer'));

      useAppStore.setState({
        runtimeConfig: {
          ...defaultRuntimeConfig,
          featureFlags: { ...defaultRuntimeConfig.featureFlags, communityContentReady: true },
        },
      });
      const readyHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(MemoryRouter, { initialEntries: ['/plugins'] }, React.createElement(PluginsView, {})),
        ),
      );
      assert.match(readyHtml, /otv-plugins-upcoming/);
      assert.ok(readyHtml.includes('Coming soon'));
      assert.ok(readyHtml.includes('Feishu / Lark Doc Importer'));
      assert.ok(readyHtml.includes('Web &amp; Markdown Importer'));
    } finally {
      mount.dispose();
    }
  });

  await withCloudDom(true, () => {
    const mount = initializeStore(makeMemoryPrefs('en-US'));
    try {
      useAppStore.setState({
        locale: 'en-US',
        runtimeConfig: {
          ...defaultRuntimeConfig,
          featureFlags: { ...defaultRuntimeConfig.featureFlags, communityContentReady: true },
        },
      });
      const cloudHtml = stripStyles(
        renderToStaticMarkup(
          React.createElement(MemoryRouter, { initialEntries: ['/plugins'] }, React.createElement(PluginsView, {})),
        ),
      );
      assert.match(cloudHtml, /data-testid="plugins-import-zip-btn"/);
      assert.doesNotMatch(cloudHtml, /data-testid="plugins-link-folder-btn"/);
      assert.doesNotMatch(cloudHtml, /otv-plugins-upcoming/);
      assert.ok(!cloudHtml.includes('Coming soon'));
    } finally {
      mount.dispose();
    }
  });
});
