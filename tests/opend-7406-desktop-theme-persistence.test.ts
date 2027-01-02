import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import {
  readPersistedDesktopPreferences,
  resolveDesktopConfigPath,
  resolveDesktopStartupTheme,
} from '../desktop/src/preferences.ts';
import { createServer } from '../server/index.ts';
import { ProviderService } from '../server/providers/store.ts';
import { readLocalEnvValues, resolveOpenTvConfigPath } from '../server/config-path.ts';
import type { UserSettingsConfig } from '../shared/types.ts';
import {
  extractConfigUiPreferences,
  injectUiPreferencesIntoHtml,
  parseBootstrappedUiPreferences,
  resolveUiPreferenceValue,
  UI_PREFERENCES_BOOTSTRAP_ELEMENT_ID,
  UI_PREFERENCES_SYNCED_STORAGE_KEY,
} from '../shared/ui-preferences.ts';
import { localPreferences, storagePrefix } from '../web/src/store/preferences.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

async function waitForCondition(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createMemoryPreferences(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    preferences: {
      get(key: string) { return store.get(key) ?? null; },
      set(key: string, value: string) { store.set(key, value); },
    },
  };
}

async function loadUiPreferencesSync(t: TestContext) {
  const server = await createTestViteModuleLoader(t);
  t.after(async () => {
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  Object.assign(globalThis, {
    document: { documentElement: { setAttribute() {}, style: {} } },
    window: { matchMedia: () => ({ matches: false }), setTimeout() {}, clearTimeout() {} },
  });
  const { createUiPreferencesSync } = await server.ssrLoadModule('/src/store/uiPreferencesSync.ts');
  const { api } = await server.ssrLoadModule('/src/api/client.ts');
  return { createUiPreferencesSync, api, server };
}

function bootstrapDocument(values: Record<string, unknown>, sources: Record<string, string> = {}) {
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { setAttribute() {}, style: {} },
    getElementById(id: string) {
      if (id !== UI_PREFERENCES_BOOTSTRAP_ELEMENT_ID) return null;
      return { textContent: JSON.stringify({ values, sources }) };
    },
  };
}

function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => existsSync(p)) ?? null;
}

describe('OPEND-7406: cross-port UI preference persistence & legacy migration', () => {
  it('resolves server vs local preference precedence cleanly across ports and overrides', () => {
    // 1. Fresh port (empty localStorage) uses server value whether explicit or migrated
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'light',
        serverSource: 'explicit',
        localValue: null,
        syncedValue: undefined,
      }),
      { value: 'light', origin: 'server' },
    );
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'light',
        serverSource: 'migrated',
        localValue: null,
        syncedValue: undefined,
      }),
      { value: 'light', origin: 'server' },
    );

    // 2. Returning to a stale port whose localStorage still matches last synced value takes newer server value
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'dark',
        serverSource: 'explicit',
        localValue: 'light',
        syncedValue: 'light',
      }),
      { value: 'dark', origin: 'server' },
    );

    // 3. Returning to a pre-fix port (no synced marker) after explicit toggle on another port takes server value
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'dark',
        serverSource: 'explicit',
        localValue: 'light',
        syncedValue: undefined,
      }),
      { value: 'dark', origin: 'server' },
    );

    // 4. Direct localStorage override after sync (e.g. external script / test) is preserved
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'en-US',
        serverSource: 'migrated',
        localValue: 'zh-CN',
        syncedValue: 'en-US',
      }),
      { value: 'zh-CN', origin: 'local' },
    );

    // 5. Fresh context with explicit localStorage wins over a passively migrated server value
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'dark',
        serverSource: 'migrated',
        localValue: 'light',
        syncedValue: undefined,
      }),
      { value: 'light', origin: 'local' },
    );

    // 6. Equal local and server values resolve to 'server' so sync marker self-heals after keepalive unload
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: 'light',
        serverSource: 'explicit',
        localValue: 'light',
        syncedValue: 'dark',
      }),
      { value: 'light', origin: 'server' },
    );

    // 7. Legacy upgrade (no server value yet) keeps localStorage value for backfill
    assert.deepEqual(
      resolveUiPreferenceValue({
        serverValue: undefined,
        serverSource: undefined,
        localValue: 'light',
        syncedValue: undefined,
      }),
      { value: 'light', origin: 'local' },
    );
  });

  it('injects persisted UI preferences into HTML before the boot script and updates first-paint attributes', () => {
    const sampleHtml = [
      '<!doctype html>',
      '<html lang="zh-CN" data-od-ui data-theme="dark">',
      '<head>',
      '  <meta name="theme-color" content="#0d0d10" data-dark="#0d0d10" data-light="#f7f8fa" />',
      '  <script data-otv-theme-boot>(function(){})();</script>',
      '</head>',
      '<body></body>',
      '</html>',
    ].join('\n');

    const injected = injectUiPreferencesIntoHtml(sampleHtml, {
      values: { theme: 'light', locale: 'en-US' },
      sources: { theme: 'explicit', locale: 'explicit' },
    });

    assert.match(injected, /<html lang="en" data-od-ui data-theme="light">/);
    assert.match(injected, /<meta name="theme-color" content="#f7f8fa"/);
    const jsonTagIdx = injected.indexOf(`id="${UI_PREFERENCES_BOOTSTRAP_ELEMENT_ID}"`);
    const bootScriptIdx = injected.indexOf('<script data-otv-theme-boot>');
    assert.ok(jsonTagIdx > 0 && bootScriptIdx > jsonTagIdx, 'JSON bootstrap tag must precede inline theme boot script');

    const match = injected.match(
      new RegExp(`<script type="application/json" id="${UI_PREFERENCES_BOOTSTRAP_ELEMENT_ID}">([^<]+)</script>`),
    );
    assert.ok(match, 'Expected JSON script tag');
    assert.deepEqual(parseBootstrappedUiPreferences(JSON.parse(match[1])), {
      values: { theme: 'light', locale: 'en-US' },
      sources: { theme: 'explicit', locale: 'explicit' },
    });

    // System theme leaves default data-theme attribute to the inline matchMedia script
    const systemInjected = injectUiPreferencesIntoHtml(sampleHtml, {
      values: { theme: 'system', locale: 'ja-JP' },
      sources: { theme: 'explicit', locale: 'explicit' },
    });
    assert.match(systemInjected, /<html lang="ja-JP" data-od-ui data-theme="dark">/);
    assert.ok(systemInjected.includes('"theme":"system"'));

    // Missing </head> fallback still preserves rewritten html attributes
    const headlessHtml = '<html lang="zh-CN" data-theme="dark"><body>ok</body></html>';
    const headlessInjected = injectUiPreferencesIntoHtml(headlessHtml, {
      values: { theme: 'light', locale: 'ko-KR' },
      sources: { theme: 'explicit', locale: 'explicit' },
    });
    assert.match(headlessInjected, /<html lang="ko-KR" data-theme="light">/);
  });

  it('migrates legacy OpenTV and OpenDesign localStorage keys into canonical od.opentv.v1.*', () => {
    for (const legacyPrefix of [
      'opentv.',
      'opentv_',
      'opendesign.',
      'opendesign_',
      'opendesign-tv.',
      'od.opendesign.v1.',
      'od.opendesign-tv.v1.',
    ]) {
      const store = new Map<string, string>([
        [`${legacyPrefix}theme`, 'light'],
        [`${legacyPrefix}locale`, 'en-US'],
      ]);
      const prefs = localPreferences({
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, val) => { store.set(key, val); },
        removeItem: (key) => { store.delete(key); },
      });

      assert.equal(prefs.get('theme'), 'light', `Expected migration from ${legacyPrefix}theme`);
      assert.equal(prefs.get('locale'), 'en-US', `Expected migration from ${legacyPrefix}locale`);
      assert.equal(store.get(`${storagePrefix}theme`), 'light');
      assert.equal(store.get(`${storagePrefix}locale`), 'en-US');
      assert.equal(store.has(`${legacyPrefix}theme`), false);
      assert.equal(store.has(`${legacyPrefix}locale`), false);
    }
  });

  it('preserves the web default and precedence of saved desktop language choices', async (t) => {
    const { createUiPreferencesSync, server } = await loadUiPreferencesSync(t);
    const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
    function initial(local: Record<string, string> = {}) {
      const { preferences } = createMemoryPreferences(local);
      return createUiPreferencesSync({
        preferences,
        storageKeys: {
          theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
          canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
          drawerPinned: 'drawerPinned',
        },
        signal: AbortSignal.abort(),
        onPersistedUiPrefs: assert.fail,
      }).initial.languagePreference;
    }
    bootstrapDocument({});
    assert.equal(initial(), 'zh-CN');
    t.after(bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: { platform: 'linux' } })));
    assert.equal(initial({ locale: 'zh-CN' }), 'zh-CN');
    bootstrapDocument({ locale: 'ja-JP' }, { locale: 'explicit' });
    assert.equal(initial(), 'ja-JP');
    bootstrapDocument({ locale: 'en-US' }, { locale: 'migrated' });
    assert.equal(initial({ locale: 'ko-KR' }), 'ko-KR');
  });

  for (const [name, startupLocale, previous, expected] of [
    ['old config without locale keeps Chinese', 'zh-CN', {}, 'zh-CN'],
    ['clean English launch saves English', 'en-US', {}, 'en-US'],
    ['clean Chinese launch saves Chinese', 'zh-CN', {}, 'zh-CN'],
    ['resumed launch keeps pinned English despite incidental local data', 'en-US', { 'opentv.theme': 'light' }, 'en-US'],
    ['unrelated old local data preserves Chinese', 'en-US', { 'opentv.homeDrafts': '[]' }, 'zh-CN'],
    ['pre-7406 explicit English beats the upgrade fallback', 'zh-CN', { 'opentv.locale': 'en-US' }, 'en-US'],
    ['a legacy prefix preserves a manual Japanese choice', 'zh-CN', { 'opendesign-tv_locale': 'ja' }, 'ja-JP'],
    ['a current local preference wins over the fallback', 'zh-CN', { [storagePrefix + 'locale']: 'ko-KR' }, 'ko-KR'],
    ['unsupported primary OS language uses native English fallback despite a Chinese secondary', 'en-US', {}, 'en-US'],
  ] as const) {
    it(name + ' and survives restart on another port', async t => {
      const { createUiPreferencesSync, api, server } = await loadUiPreferencesSync(t);
      const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
      if (name.startsWith('unsupported')) {
        t.mock.getter(navigator, 'languages', () => ['fr-FR', 'zh-CN']);
        t.mock.getter(navigator, 'language', () => 'fr-FR');
      }
      const home = await mkdtemp(path.join(os.tmpdir(), 'opentv 语言-'));
      t.after(() => rm(home, { recursive: true, force: true }));
      const configPath = path.join(home, 'config.json');
      const service = new ProviderService(configPath);
      if (name.startsWith('old config')) {
        await writeFile(configPath, JSON.stringify({ settings: { theme: 'light', futureField: 42 } }));
      }
      const original = api.updateSettings;
      t.after(() => { api.updateSettings = original; });
      const updates = t.mock.method(service, 'updateUserSettings');
      api.updateSettings = service.updateUserSettings.bind(service);
      const menu: string[] = [];
      const start = async (locale: string, data: Record<string, string>) => {
        const store = new Map(Object.entries(data));
        const storage = {
          get length() { return store.size; },
          getItem(key: string) { return store.get(key) ?? null; },
          setItem(key: string, value: string) { store.set(key, value); },
          removeItem(key: string) { store.delete(key); },
        };
        const preferences = localPreferences(storage);
        const boot = await service.getBootstrappedUiPreferences();
        bootstrapDocument({ ...boot.values }, boot.sources);
        const unbind = bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: {
          platform: 'linux', startupLocale: locale, resumeLocale: name.startsWith('resumed'), async setLocale(value: string) { menu.push(value); },
        } }));
        const persisted: string[] = [];
        const sync = createUiPreferencesSync({
          preferences,
          storageKeys: {
            theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
            canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
            drawerPinned: 'drawerPinned',
          },
          signal: new AbortController().signal,
          onPersistedUiPrefs: (value: UserSettingsConfig) => { if (value.locale) persisted.push(value.locale); },
        });
        assert.equal(sync.initial.languagePreference, expected);
        if (locale !== expected) assert.equal(menu.at(-1), expected);
        sync.reconcileSettings(await service.getUserSettings(), {
          applyPatch: assert.fail, applyTheme: assert.fail, applyLocale: assert.fail,
        });
        // Locale initialization and legacy theme migration write independently.
        // Finish both before reading the config, restarting or removing the fixture.
        await Promise.all(updates.mock.calls.map(call => call.result));
        if (!boot.values.locale) await waitForCondition(() => persisted.includes(expected), 'missing locale write');
        assert.equal(preferences.get('locale'), expected);
        unbind();
      };
      await start(startupLocale, previous);
      const saved = JSON.parse(await readFile(configPath, 'utf8'));
      assert.equal(saved.settings.locale, expected);
      assert.equal(saved.uiPreferenceSources.locale, 'explicit');
      if ('opentv.theme' in previous) assert.equal(saved.settings.theme, previous['opentv.theme']);
      if (name.startsWith('old config')) assert.equal(saved.settings.futureField, 42);
      assert.equal(readPersistedDesktopPreferences({ configPath }).locale, expected);
      await start(expected, {});
    });
  }

  async function checkLegacyPort(t: TestContext, manual: string) {
    const { createUiPreferencesSync, api, server } = await loadUiPreferencesSync(t);
    const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-port-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'config.json');
    const service = new ProviderService(file);
    const original = api.updateSettings;
    t.after(() => { api.updateSettings = original; });
    api.updateSettings = service.updateUserSettings.bind(service);
    const start = async (store: Map<string, string>, expected: string, expectWrite = false) => {
      const { values, sources } = await service.getBootstrappedUiPreferences();
      bootstrapDocument({ ...values }, sources);
      const preferences = localPreferences({
        getItem: key => store.get(key) ?? null,
        setItem: (key, value) => { store.set(key, value); },
        removeItem: key => { store.delete(key); },
        get length() { return store.size; },
      });
      const unbind = bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: {
        platform: 'linux', startupLocale: values.locale ?? 'zh-CN',
      } }));
      const persisted: string[] = [];
      const sync = createUiPreferencesSync({
        preferences,
        storageKeys: {
          theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
          canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
          drawerPinned: 'drawerPinned',
        },
        signal: new AbortController().signal,
        onPersistedUiPrefs: (value: UserSettingsConfig) => { if (value.locale) persisted.push(value.locale); },
      });
      assert.equal(sync.initial.languagePreference, expected);
      sync.reconcileSettings(await service.getUserSettings(), {
        applyPatch: assert.fail, applyTheme: assert.fail, applyLocale: assert.fail,
      });
      if (expectWrite || values.locale !== expected) await waitForCondition(() => persisted.includes(expected), 'expected cross-port write');
      assert.equal(readPersistedDesktopPreferences({ configPath: file }).locale, expected);
      assert.equal(preferences.get('locale'), expected);
      unbind();
    };
    const temporary = new Map<string, string>();
    await start(temporary, 'zh-CN');
    await service.updateUserSettings({ theme: 'dark' });
    await start(new Map([['opentv.locale', manual]]), manual, true);
    assert.equal((await service.getBootstrappedUiPreferences()).sources.locale, 'explicit');
    await start(temporary, manual);
    await start(new Map([['opentv.locale', 'en-US']]), manual);
  }

  it('preserves a manual legacy choice discovered after upgrade on a temporary port', t => checkLegacyPort(t, 'ja-JP'));
  it('confirms an unsynced legacy choice matching the inferred default', t => checkLegacyPort(t, 'zh-CN'));

  it('does not promote a rediscovered legacy language over a newer manual choice', async t => {
    const { createUiPreferencesSync, api, server } = await loadUiPreferencesSync(t);
    const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
    t.after(bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: { platform: 'linux', startupLocale: 'zh-CN' } })));
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-race-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = new ProviderService(path.join(dir, 'config.json'));
    await service.updateUserSettings({ locale: 'zh-CN' }, { uiPreferenceSource: 'initial-locale' });
    const { values, sources } = await service.getBootstrappedUiPreferences();
    bootstrapDocument({ ...values }, sources);
    const { preferences } = createMemoryPreferences({ locale: 'ja-JP' });
    const original = api.updateSettings;
    t.after(() => { api.updateSettings = original; });
    api.updateSettings = service.updateUserSettings.bind(service);
    const persisted: string[] = [];
    const sync = createUiPreferencesSync({
      preferences,
      storageKeys: {
        theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
        canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
        drawerPinned: 'drawerPinned',
      },
      signal: new AbortController().signal,
      onPersistedUiPrefs(value: UserSettingsConfig) { if (value.locale) persisted.push(value.locale); },
    });
    assert.equal(sync.initial.languagePreference, 'ja-JP');
    const stale = await service.getUserSettings();
    await service.updateUserSettings({ locale: 'en-US' });
    const applied: string[] = [];
    sync.reconcileSettings(stale, {
      applyPatch() {}, applyTheme: assert.fail, applyLocale(value: string) { applied.push(value); },
    });
    await waitForCondition(() => persisted.length > 0, 'expected a confirmed language');
    assert.equal((await service.getUserSettings()).locale, 'en-US');
    assert.deepEqual(applied, ['en-US']);
    assert.equal(preferences.get('locale'), 'en-US');
    assert.equal(JSON.parse(preferences.get(UI_PREFERENCES_SYNCED_STORAGE_KEY)!).locale, 'en-US');
  });

  for (const phase of ['settings load', 'initial write']) {
    it('respects a manual language saved elsewhere during ' + phase, async t => {
      const { createUiPreferencesSync, api, server } = await loadUiPreferencesSync(t);
      const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
      t.after(bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: { platform: 'linux', startupLocale: 'en-US' } })));
      bootstrapDocument({});
      const { preferences } = createMemoryPreferences();
      const writes: unknown[] = [];
      const original = api.updateSettings;
      t.after(() => { api.updateSettings = original; });
      api.updateSettings = async (patch: unknown) => { writes.push(patch); return { locale: 'ja-JP' }; };
      const sync = createUiPreferencesSync({
        preferences,
        storageKeys: {
          theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
          canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
          drawerPinned: 'drawerPinned',
        },
        signal: new AbortController().signal,
        onPersistedUiPrefs() {},
      });
      assert.equal(preferences.get('locale'), null);
      const applied: string[] = [];
      sync.reconcileSettings(phase === 'settings load' ? { locale: 'ja-JP' } : {}, {
        applyPatch() {}, applyTheme: assert.fail, applyLocale(value: string) { applied.push(value); },
      });
      await waitForCondition(() => applied.includes('ja-JP'), 'expected the concurrent choice to win');
      assert.equal(preferences.get('locale'), 'ja-JP');
      assert.equal(JSON.parse(preferences.get(UI_PREFERENCES_SYNCED_STORAGE_KEY)!).locale, 'ja-JP');
      assert.deepEqual(writes, phase === 'settings load' ? [] : [{ locale: 'en-US' }]);
    });
  }

  it('desktop locale initialization leaves corrupt config and concurrent manual selections intact', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-locale-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'config.json');
    const service = new ProviderService(file);
    const initialize = () => service.updateUserSettings({ locale: 'zh-CN' }, { uiPreferenceSource: 'initial-locale' });
    for (const raw of ['{bad', '[]', '{"settings":"bad"}', '{"settings":{"locale":"ko-KR"}}', '{"preferences":{"language":"ja"}}']) {
      await writeFile(file, raw);
      await initialize();
      assert.equal(await readFile(file, 'utf8'), raw);
    }
  });

  it('schedules an explicit PATCH when a local preference wins over a migrated server value', async (t) => {
    const { createUiPreferencesSync, api } = await loadUiPreferencesSync(t);
    bootstrapDocument({ theme: 'light' }, { theme: 'migrated' });
    const { preferences } = createMemoryPreferences({ theme: 'dark' });

    const calls: Array<{ patch: Partial<UserSettingsConfig>; options: unknown }> = [];
    let serverTheme = 'light';
    const originalUpdateSettings = api.updateSettings;
    api.updateSettings = async (patch: Partial<UserSettingsConfig>, options?: { keepalive?: boolean; uiPreferenceSource?: 'explicit' | 'migrated' }) => {
      calls.push({ patch, options });
      if (patch.theme) serverTheme = patch.theme;
      return { theme: serverTheme } as UserSettingsConfig;
    };
    t.after(() => { api.updateSettings = originalUpdateSettings; });

    const persisted: UserSettingsConfig[] = [];
    const sync = createUiPreferencesSync({
      preferences,
      storageKeys: {
        theme: 'theme',
        locale: 'locale',
        canvasInputMode: 'canvasInputMode',
        canvasScrollbarMode: 'canvasScrollbarMode',
        canvasMinimapVisible: 'canvasMinimapVisible',
        drawerPinned: 'drawerPinned',
      },
      signal: new AbortController().signal,
      onPersistedUiPrefs: (value: UserSettingsConfig) => persisted.push(value),
    });

    assert.equal(sync.initial.theme, 'dark');
    sync.reconcileSettings({ theme: 'light' }, {
      applyPatch() {},
      applyTheme() {},
      applyLocale() {},
    });

    await waitForCondition(() => calls.length === 1, 'expected explicit PATCH for winning local theme');
    assert.deepEqual(calls[0].patch, { theme: 'dark' });
    assert.deepEqual(calls[0].options, { keepalive: true, uiPreferenceSource: 'explicit' });
    await waitForCondition(() => persisted.some((value) => value.theme === 'dark'), 'expected confirmed UI preference');
    await waitForCondition(() => {
      const raw = preferences.get(UI_PREFERENCES_SYNCED_STORAGE_KEY);
      return raw !== null && JSON.parse(raw).theme === 'dark';
    }, 'expected __syncedUiPrefs to record the explicit PATCH');
  });

  it('retries a divergent local preference after an unconfirmed PATCH during reconcileSettings', async (t) => {
    const { createUiPreferencesSync, api } = await loadUiPreferencesSync(t);
    bootstrapDocument({ theme: 'dark' }, { theme: 'explicit' });
    const { preferences } = createMemoryPreferences({
      theme: 'light',
      [UI_PREFERENCES_SYNCED_STORAGE_KEY]: JSON.stringify({ theme: 'dark' }),
    });

    const calls: Array<{ patch: Partial<UserSettingsConfig>; options: unknown }> = [];
    const originalUpdateSettings = api.updateSettings;
    api.updateSettings = async (patch: Partial<UserSettingsConfig>, options?: { keepalive?: boolean; uiPreferenceSource?: 'explicit' | 'migrated' }) => {
      calls.push({ patch, options });
      return { ...patch } as UserSettingsConfig;
    };
    t.after(() => { api.updateSettings = originalUpdateSettings; });

    const persisted: UserSettingsConfig[] = [];
    const sync = createUiPreferencesSync({
      preferences,
      storageKeys: {
        theme: 'theme',
        locale: 'locale',
        canvasInputMode: 'canvasInputMode',
        canvasScrollbarMode: 'canvasScrollbarMode',
        canvasMinimapVisible: 'canvasMinimapVisible',
        drawerPinned: 'drawerPinned',
      },
      signal: new AbortController().signal,
      onPersistedUiPrefs: (value: UserSettingsConfig) => persisted.push(value),
    });

    assert.equal(sync.initial.theme, 'light');
    sync.reconcileSettings({ theme: 'dark' }, {
      applyPatch() {},
      applyTheme() {},
      applyLocale() {},
    });

    await waitForCondition(() => calls.length === 1, 'expected explicit PATCH for divergent local theme');
    assert.deepEqual(calls[0].patch, { theme: 'light' });
    assert.deepEqual(calls[0].options, { keepalive: true, uiPreferenceSource: 'explicit' });
    await waitForCondition(() => persisted.some((value) => value.theme === 'light'), 'expected confirmed local theme');
    await waitForCondition(() => {
      const raw = preferences.get(UI_PREFERENCES_SYNCED_STORAGE_KEY);
      return raw !== null && JSON.parse(raw).theme === 'light';
    }, 'expected __syncedUiPrefs to converge on the local theme');
  });

  it('retries a desktop language edit without bootstrap data when the last PATCH failed', async t => {
    const { createUiPreferencesSync, api, server } = await loadUiPreferencesSync(t);
    const { bindHost, createStandaloneHost } = await server.ssrLoadModule('/src/host.ts');
    t.after(bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: { platform: 'linux', startupLocale: 'en-US' } })));
    const { preferences } = createMemoryPreferences({
      locale: 'ja-JP',
      [UI_PREFERENCES_SYNCED_STORAGE_KEY]: JSON.stringify({ locale: 'en-US' }),
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-locale-retry-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const service = new ProviderService(path.join(dir, 'config.json'));
    await service.updateUserSettings({ locale: 'en-US' });
    const original = api.updateSettings;
    t.after(() => { api.updateSettings = original; });
    api.updateSettings = service.updateUserSettings.bind(service);
    const confirmed: string[] = [];
    const sync = createUiPreferencesSync({
      preferences,
      storageKeys: {
        theme: 'theme', locale: 'locale', canvasInputMode: 'canvasInputMode',
        canvasScrollbarMode: 'canvasScrollbarMode', canvasMinimapVisible: 'canvasMinimapVisible',
        drawerPinned: 'drawerPinned',
      },
      signal: new AbortController().signal,
      onPersistedUiPrefs(value: UserSettingsConfig) { if (value.locale) confirmed.push(value.locale); },
    });
    assert.equal(sync.initial.languagePreference, 'ja-JP');
    sync.reconcileSettings(await service.getUserSettings(), {
      applyPatch() {}, applyTheme: assert.fail, applyLocale() {},
    });
    await waitForCondition(() => confirmed.length > 0, 'expected confirmation of a locale write');
    assert.equal((await service.getUserSettings()).locale, 'ja-JP');
    assert.equal(preferences.get('locale'), 'ja-JP');
    assert.equal(JSON.parse(preferences.get(UI_PREFERENCES_SYNCED_STORAGE_KEY)!).locale, 'ja-JP');
  });

  it('handles unconfirmed local preference divergence without an SSR bootstrap payload (dev mode)', async (t) => {
    const { createUiPreferencesSync, api } = await loadUiPreferencesSync(t);
    const { preferences } = createMemoryPreferences({
      theme: 'light',
      [UI_PREFERENCES_SYNCED_STORAGE_KEY]: JSON.stringify({ theme: 'dark' }),
    });

    const calls: Array<{ patch: Partial<UserSettingsConfig>; options: unknown }> = [];
    const originalUpdateSettings = api.updateSettings;
    api.updateSettings = async (patch: Partial<UserSettingsConfig>, options?: { keepalive?: boolean; uiPreferenceSource?: 'explicit' | 'migrated' }) => {
      calls.push({ patch, options });
      return { ...patch } as UserSettingsConfig;
    };
    t.after(() => { api.updateSettings = originalUpdateSettings; });

    const sync = createUiPreferencesSync({
      preferences,
      storageKeys: {
        theme: 'theme',
        locale: 'locale',
        canvasInputMode: 'canvasInputMode',
        canvasScrollbarMode: 'canvasScrollbarMode',
        canvasMinimapVisible: 'canvasMinimapVisible',
        drawerPinned: 'drawerPinned',
      },
      signal: new AbortController().signal,
      onPersistedUiPrefs() {},
    });

    assert.equal(sync.initial.theme, 'light');
    sync.reconcileSettings({ theme: 'dark' }, {
      applyPatch() {},
      applyTheme() {},
      applyLocale() {},
    });

    await waitForCondition(() => calls.length === 1, 'expected explicit PATCH in dev-mode reconcile');
    assert.deepEqual(calls[0].patch, { theme: 'light' });
  });

  it('resolves desktop and server config paths identically from env files', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-7406-env-path-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));

    await writeFile(path.join(tmpDir, '.env'), 'OPENTV_CONFIG_PATH="./from-env.json"\n', 'utf8');
    await writeFile(path.join(tmpDir, '.env.local'), [
      '# comment',
      'OPENTV_CONFIG_PATH = "./from-env-local.json"',
      'OTHER="quoted value"',
    ].join('\n'), 'utf8');

    const localValues = readLocalEnvValues(tmpDir);
    assert.equal(localValues.OPENTV_CONFIG_PATH, './from-env-local.json');
    assert.equal(localValues.OTHER, 'quoted value');

    const expectedLocal = path.resolve(tmpDir, 'from-env-local.json');
    assert.equal(
      resolveOpenTvConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: {}, appRoot: tmpDir }),
      expectedLocal,
    );
    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: {}, appRoot: tmpDir }),
      expectedLocal,
    );

    const processOverride = path.join(tmpDir, 'from-process.json');
    assert.equal(
      resolveOpenTvConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: { OPENTV_CONFIG_PATH: processOverride }, appRoot: tmpDir }),
      processOverride,
    );
    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: { OPENTV_CONFIG_PATH: processOverride }, appRoot: tmpDir }),
      processOverride,
    );

    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: { OPENTV_CONFIG_PATH: './relative.json' }, appRoot: tmpDir }),
      path.resolve(tmpDir, 'relative.json'),
    );
    assert.equal(
      resolveDesktopConfigPath({ candidateHome: path.join(tmpDir, 'cand'), env: { OPENTV_CONFIG_PATH: './ignored.json' }, appRoot: tmpDir }),
      path.join(tmpDir, 'cand', 'config.json'),
    );

    const emptyDir = path.join(tmpDir, 'empty');
    await mkdir(emptyDir, { recursive: true });
    assert.equal(
      resolveDesktopConfigPath({ homedir: emptyDir, apiEnv: 'prod', env: {}, appRoot: emptyDir }),
      path.join(emptyDir, '.opentv', 'config.json'),
    );
    assert.equal(
      resolveOpenTvConfigPath({ homedir: emptyDir, apiEnv: 'test', env: {}, appRoot: emptyDir }),
      path.join(emptyDir, '.opentv', 'test', 'config.json'),
    );

    await writeFile(expectedLocal, JSON.stringify({ settings: { theme: 'light' } }), 'utf8');
    assert.equal(
      readPersistedDesktopPreferences({ homedir: tmpDir, apiEnv: 'prod', env: {}, appRoot: tmpDir }).theme,
      'light',
    );
  });

  it('persists UI preferences in ProviderService, migrates legacy config shapes, and preserves corrupt fail-closed behavior', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-7406-cfg-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    const configPath = path.join(tmpDir, 'config.json');
    const service = new ProviderService(configPath);

    // 1. Fresh config leaves UI preferences undefined (never masquerades defaults as saved settings)
    const initial = await service.getUserSettings();
    assert.equal(initial.theme, undefined);
    assert.equal(initial.locale, undefined);

    // 2. Passive migrated backfill fills unset keys
    const migrated = await service.updateUserSettings(
      { theme: 'light', locale: 'en-US', canvasMinimapVisible: true },
      { uiPreferenceSource: 'migrated' },
    );
    assert.equal(migrated.theme, 'light');
    assert.equal(migrated.locale, 'en-US');
    assert.equal(migrated.canvasMinimapVisible, true);
    assert.deepEqual(await service.getBootstrappedUiPreferences(), {
      values: { theme: 'light', locale: 'en-US', canvasMinimapVisible: true },
      sources: { theme: 'migrated', locale: 'migrated', canvasMinimapVisible: 'migrated' },
    });

    // 3. Subsequent passive migrated backfill must NOT overwrite already-persisted keys
    const secondMigrated = await service.updateUserSettings(
      { theme: 'dark', drawerPinned: true },
      { uiPreferenceSource: 'migrated' },
    );
    assert.equal(secondMigrated.theme, 'light');
    assert.equal(secondMigrated.drawerPinned, true);

    // 4. Explicit update overrides migrated preference and marks source explicit (and concurrent migrated backfill returns latest state)
    const [explicit, concurrentMigrated] = await Promise.all([
      service.updateUserSettings(
        { theme: 'dark', locale: 'system', canvasInputMode: 'trackpad', canvasScrollbarMode: 'always' },
        { uiPreferenceSource: 'explicit' },
      ),
      service.updateUserSettings(
        { theme: 'light' },
        { uiPreferenceSource: 'migrated' },
      ),
    ]);
    assert.equal(explicit.theme, 'dark');
    assert.equal(explicit.locale, 'system');
    assert.equal(explicit.canvasInputMode, 'trackpad');
    assert.equal(explicit.canvasScrollbarMode, 'always');
    assert.equal(concurrentMigrated.theme, 'dark', 'Concurrent no-op migrated backfill must return latest serialized state');
    const bootAfterExplicit = await service.getBootstrappedUiPreferences();
    assert.equal(bootAfterExplicit.values.theme, 'dark');
    assert.equal(bootAfterExplicit.sources.theme, 'explicit');
    assert.equal(bootAfterExplicit.values.locale, 'system');
    assert.equal(bootAfterExplicit.sources.locale, 'explicit');

    // 5. Legacy config shapes (top-level theme/locale or settings.appearance) are extracted cleanly
    assert.deepEqual(
      extractConfigUiPreferences({
        theme: 'light',
        locale: 'en-US',
        settings: { appearance: 'system' },
      }),
      { theme: 'system', locale: 'en-US' },
    );
    const legacyPath = path.join(tmpDir, 'legacy-config.json');
    await writeFile(legacyPath, JSON.stringify({ theme: 'light', locale: 'en-US' }), 'utf8');
    const legacyService = new ProviderService(legacyPath);
    const legacySettings = await legacyService.getUserSettings();
    assert.equal(legacySettings.theme, 'light');
    assert.equal(legacySettings.locale, 'en-US');

    // 6. Corrupt config.json must not be overwritten by passive migrated backfill and stays telemetryEnabled=false
    const corruptPath = path.join(tmpDir, 'corrupt-config.json');
    await writeFile(corruptPath, '{corrupt json', 'utf8');
    const corruptService = new ProviderService(corruptPath);
    const corruptAfterMigrated = await corruptService.updateUserSettings(
      { theme: 'light' },
      { uiPreferenceSource: 'migrated' },
    );
    assert.equal(corruptAfterMigrated.telemetryEnabled, false);
    assert.equal(await readFile(corruptPath, 'utf8'), '{corrupt json');
  });

  it('restores desktop startup theme from config.json and preserves system themeSource', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-7406-desktop-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));

    // Path resolution matches server/providers/store.ts across release, test, candidate, and env override
    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, apiEnv: 'prod', env: {} }),
      path.join(tmpDir, '.opentv', 'config.json'),
    );
    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, apiEnv: 'test', env: {} }),
      path.join(tmpDir, '.opentv', 'test', 'config.json'),
    );
    assert.equal(
      resolveDesktopConfigPath({ candidateHome: path.join(tmpDir, 'cand'), env: { OPENTV_CONFIG_PATH: '/ignored' } }),
      path.join(tmpDir, 'cand', 'config.json'),
    );
    assert.equal(
      resolveDesktopConfigPath({ homedir: tmpDir, env: { OPENTV_CONFIG_PATH: path.join(tmpDir, 'custom.json') } }),
      path.join(tmpDir, 'custom.json'),
    );

    const cfgPath = path.join(tmpDir, 'config.json');
    assert.equal(readPersistedDesktopPreferences({ configPath: cfgPath }).theme, undefined);

    await writeFile(cfgPath, JSON.stringify({ settings: { theme: 'light' } }), 'utf8');
    assert.equal(readPersistedDesktopPreferences({ configPath: cfgPath }).theme, 'light');

    await writeFile(cfgPath, JSON.stringify({ theme: 'system' }), 'utf8');
    assert.equal(readPersistedDesktopPreferences({ configPath: cfgPath }).theme, 'system');

    await writeFile(cfgPath, '{invalid', 'utf8');
    assert.equal(readPersistedDesktopPreferences({ configPath: cfgPath }).theme, undefined);

    // Startup theme resolution prevents dark flash when user selected light on dark OS,
    // and keeps nativeTheme.themeSource='system' when system or unset.
    assert.deepEqual(resolveDesktopStartupTheme('light', true), { resolved: 'light', themeSource: 'light' });
    assert.deepEqual(resolveDesktopStartupTheme('dark', false), { resolved: 'dark', themeSource: 'dark' });
    assert.deepEqual(resolveDesktopStartupTheme('system', true), { resolved: 'dark', themeSource: 'system' });
    assert.deepEqual(resolveDesktopStartupTheme('system', false), { resolved: 'light', themeSource: 'system' });
    assert.deepEqual(resolveDesktopStartupTheme(undefined, false), { resolved: 'dark', themeSource: 'system' });
  });

  it('persists light theme across random-port restarts and migrates legacy OpenTV localStorage keys in real headless Chrome', async (t) => {
    const chromePath = resolveChromeBinary();
    if (!chromePath) {
      t.skip('No Chrome/Chromium binary found on host');
      return;
    }
    assert.ok(existsSync(path.join(WEB_DIST_DIR, 'index.html')), 'web/dist/index.html must exist (run npm run build)');

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-7406-e2e-'));
    t.after(() => rm(tmpRoot, { recursive: true, force: true }));
    const projectsDir = path.join(tmpRoot, 'projects');
    const configPath = path.join(tmpRoot, 'config.json');
    await mkdir(projectsDir, { recursive: true });

    const captureDir = process.env.OPEND_7406_CAPTURE_DIR?.trim() || '';
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
    }

    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });

    const startIsolatedServer = async (cfgFile: string) => {
      const handle = await createServer({
        port: 0,
        host: '127.0.0.1',
        projectsDir,
        configPath: cfgFile,
        webDistDir: WEB_DIST_DIR,
        enableWatcher: false,
      });
      const listened = await handle.listen(0, '127.0.0.1');
      return { handle, ...listened };
    };

    const preparePage = async (context: Awaited<ReturnType<typeof browser.createBrowserContext>>) => {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const reqUrl = req.url();
        if (reqUrl.startsWith('https://api.github.com/')) {
          void req.respond({
            status: 200,
            contentType: 'application/json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ stargazers_count: 100 }),
          });
          return;
        }
        if (new URL(reqUrl).pathname === '/api/account/status') {
          void req.respond({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ account: { signedIn: false, connectorInstalled: true, mode: 'byok' } }),
          });
          return;
        }
        void req.continue();
      });
      return page;
    };

    // ---- Flow 1: User toggles Light mode on random Port A -> server restarts on random Port B -> Light mode persists with zero flash ----
    const s1 = await startIsolatedServer(configPath);
    let portA = s1.port;
    try {
      const ctx1 = await browser.createBrowserContext();
      try {
        const page1 = await preparePage(ctx1);
        await page1.goto(s1.url, { waitUntil: 'domcontentloaded' });
        await page1.waitForSelector('[data-testid="home-view"]', { visible: true });

        // Fresh install starts in dark mode
        const initialTheme = await page1.evaluate(() => document.documentElement.getAttribute('data-theme'));
        assert.equal(initialTheme, 'dark');
        if (captureDir) {
          await page1.evaluate(() => document.fonts.ready);
          await page1.screenshot({ path: path.join(captureDir, '01-initial-dark-port-a.png') });
        }

        // Toggle Light mode in sidebar popover
        await page1.click('[data-testid="sidebar-user-btn"]');
        await page1.waitForSelector('[data-slot="dark-mode-option"][data-mode="light"]', { visible: true });
        await page1.click('[data-slot="dark-mode-option"][data-mode="light"]');
        await page1.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'light');

        // Wait until config.json on disk persists theme: 'light'
        const deadline = Date.now() + 8_000;
        let persisted: { settings?: { theme?: string } } = {};
        while (Date.now() < deadline) {
          try {
            persisted = JSON.parse(await readFile(configPath, 'utf8')) as { settings?: { theme?: string } };
            if (persisted.settings?.theme === 'light') break;
          } catch {
            // fail-open: retry polling until atomic config rename completes
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(persisted.settings?.theme, 'light', 'Expected config.json to persist theme="light"');

        if (captureDir) {
          await page1.keyboard.press('Escape');
          await page1.evaluate(() => document.fonts.ready);
          await page1.screenshot({ path: path.join(captureDir, '02-switched-light-port-a.png') });
        }
      } finally {
        await ctx1.close();
      }
    } finally {
      await s1.handle.close();
    }

    // Restart on a brand-new random Port B with the same config.json
    const s2 = await startIsolatedServer(configPath);
    try {
      assert.notEqual(s2.port, portA, 'Restarted sidecar must bind a different random port');

      // Raw HTML from Port B must already carry data-theme="light" and bootstrapped JSON
      const rawHtml = await (await fetch(s2.url)).text();
      assert.match(rawHtml, /<html[^>]*data-theme="light"/, 'Server HTML must inject first-paint data-theme="light"');
      assert.ok(rawHtml.includes(`id="${UI_PREFERENCES_BOOTSTRAP_ELEMENT_ID}"`));

      const ctx2 = await browser.createBrowserContext();
      try {
        const page2 = await preparePage(ctx2);
        // Observe every data-theme value from the earliest document element parse to detect any dark flash
        await page2.evaluateOnNewDocument(() => {
          const seen: string[] = [];
          const record = () => {
            const val = document.documentElement?.getAttribute('data-theme');
            if (val && seen[seen.length - 1] !== val) seen.push(val);
          };
          record();
          const observer = new MutationObserver(record);
          observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-theme'] });
          (window as unknown as { __observedThemes: string[] }).__observedThemes = seen;
        });

        await page2.goto(s2.url, { waitUntil: 'domcontentloaded' });
        await page2.waitForSelector('[data-testid="home-view"]', { visible: true });
        await page2.evaluate(() => document.fonts.ready);

        const stateOnPortB = await page2.evaluate((prefix) => ({
          dataTheme: document.documentElement.getAttribute('data-theme'),
          themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '',
          localStorageTheme: localStorage.getItem(`${prefix}theme`),
          observedThemes: (window as unknown as { __observedThemes?: string[] }).__observedThemes ?? [],
        }), storagePrefix);

        assert.equal(stateOnPortB.dataTheme, 'light', 'Light theme must persist on new random port');
        assert.equal(stateOnPortB.themeColor, '#f7f8fa');
        assert.equal(stateOnPortB.localStorageTheme, 'light');
        assert.deepEqual(
          stateOnPortB.observedThemes,
          ['light'],
          `Expected zero dark flash on first paint, observed: ${JSON.stringify(stateOnPortB.observedThemes)}`,
        );

        if (captureDir) {
          await page2.screenshot({ path: path.join(captureDir, '03-restarted-light-port-b.png') });
        }
      } finally {
        await ctx2.close();
      }
    } finally {
      await s2.handle.close();
    }

    // ---- Flow 2: Legacy OpenTV localStorage keys (empty config.json) auto-migrate -> survive next random-port restart ----
    const legacyConfigPath = path.join(tmpRoot, 'legacy-upgrade-config.json');
    const sLegacy1 = await startIsolatedServer(legacyConfigPath);
    try {
      const ctxLegacy1 = await browser.createBrowserContext();
      try {
        const page = await preparePage(ctxLegacy1);
        await page.evaluateOnNewDocument(() => {
          localStorage.setItem('opentv.theme', 'light');
          localStorage.setItem('opentv.locale', 'en-US');
        });
        await page.goto(sLegacy1.url, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="home-view"]', { visible: true });

        const migratedState = await page.evaluate((prefix) => ({
          dataTheme: document.documentElement.getAttribute('data-theme'),
          lang: document.documentElement.getAttribute('lang'),
          canonicalTheme: localStorage.getItem(`${prefix}theme`),
          legacyThemeRemoved: localStorage.getItem('opentv.theme') === null,
        }), storagePrefix);
        assert.equal(migratedState.dataTheme, 'light');
        assert.equal(migratedState.lang, 'en');
        assert.equal(migratedState.canonicalTheme, 'light');
        assert.equal(migratedState.legacyThemeRemoved, true);

        // Wait for passive backfill into config.json
        const deadline = Date.now() + 8_000;
        let backfilled: { settings?: { theme?: string; locale?: string } } = {};
        while (Date.now() < deadline) {
          try {
            backfilled = JSON.parse(await readFile(legacyConfigPath, 'utf8')) as {
              settings?: { theme?: string; locale?: string };
            };
            if (backfilled.settings?.theme === 'light' && backfilled.settings?.locale === 'en-US') break;
          } catch {
            // fail-open: retry polling until backfill PATCH persists valid JSON
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(backfilled.settings?.theme, 'light');
        assert.equal(backfilled.settings?.locale, 'en-US');
      } finally {
        await ctxLegacy1.close();
      }
    } finally {
      await sLegacy1.handle.close();
    }

    // Restart legacy-migrated server on a DIFFERENT random port (empty localStorage) -> stays light + en-US
    const sLegacy2 = await startIsolatedServer(legacyConfigPath);
    try {
      assert.notEqual(sLegacy2.port, sLegacy1.port);
      const ctxLegacy2 = await browser.createBrowserContext();
      try {
        const page = await preparePage(ctxLegacy2);
        await page.evaluateOnNewDocument(() => {
          Object.assign(window, {
            __OPENTV_DESKTOP__: {
              platform: 'darwin',
              async setLocale(locale: string) { document.documentElement.dataset.nativeLocale = locale; },
            },
          });
        });
        await page.goto(sLegacy2.url, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="home-view"]', { visible: true });
        await page.evaluate(() => document.fonts.ready);

        const afterUpgradeRestart = await page.evaluate(() => ({
          dataTheme: document.documentElement.getAttribute('data-theme'),
          lang: document.documentElement.getAttribute('lang'),
          themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '',
        }));
        assert.equal(afterUpgradeRestart.dataTheme, 'light');
        assert.equal(afterUpgradeRestart.lang, 'en');
        assert.equal(afterUpgradeRestart.themeColor, '#f7f8fa');

        assert.equal(await page.evaluate(() => document.documentElement.dataset.nativeLocale), 'en-US');
        if (captureDir) {
          await page.screenshot({ path: path.join(captureDir, '04-legacy-migrated-light-en-port-d.png') });
        }

        // Both the initial preference and subsequent changes reach the desktop preload.
        await page.click('[data-testid="sidebar-user-btn"]');
        await page.waitForSelector('[data-testid="locale-zh-btn"]', { visible: true });
        await page.click('[data-testid="locale-zh-btn"]');
        await page.waitForFunction(() => document.documentElement.dataset.nativeLocale === 'zh-CN');

        // The preference stays on System while the resolved language changes.
        await page.evaluateOnNewDocument(() => {
          Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US'] });
        });
        await page.goto(new URL('?lang=system', sLegacy2.url).href, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="home-view"]', { visible: true });
        for (const language of ['zh-CN', 'en-US']) {
          await page.evaluate((next) => {
            Object.defineProperty(navigator, 'languages', { configurable: true, value: [next] });
            window.dispatchEvent(new Event('languagechange'));
          }, language);
          await page.waitForFunction((lang) => document.documentElement.dataset.nativeLocale === lang, {}, language);
          assert.equal(await page.evaluate(() => document.documentElement.lang), language === 'en-US' ? 'en' : language);
        }
      } finally {
        await ctxLegacy2.close();
      }
    } finally {
      await sLegacy2.handle.close();
    }
  });
});
