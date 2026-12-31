import { BRAND } from '../../shared/brand.ts';
import os from 'node:os';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

test('macOS permission guide registers TCC, auto-returns on active permission grant, and supports Back to App', async t => {
  const url = new URL('../src/permissionGuide.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), {
    loader: 'ts', format: 'cjs', platform: 'node', supported: { 'dynamic-import': false },
  });
  let accessibility = false;
  let screenCapture = false;
  const axPromptCalls = [];
  const openedPanes = [];
  const guideWindows = [];
  class MockGuideWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.scripts = [];
      this.webContents = {
        mainFrame: { url: '' },
        on() {},
        setWindowOpenHandler() {},
        executeJavaScript: async script => { this.scripts.push(script); return true; },
      };
      guideWindows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    async loadURL(u) { this.url = u; this.webContents.mainFrame.url = u; }
    showInactive() { this.shown = true; }
    moveTop() {}
    isDestroyed() { return this.destroyed; }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const electronApi = {
    BrowserWindow: MockGuideWindow,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    shell: { openExternal: async () => {} },
    systemPreferences: {
      isTrustedAccessibilityClient(prompt) {
        if (prompt) axPromptCalls.push(true);
        return accessibility;
      },
      getMediaAccessStatus: kind => (kind === 'screen' && screenCapture ? 'granted' : 'not-determined'),
    },
  };
  let sources = [];
  const electronMock = {
    ...electronApi, app: { relaunch() {}, exit() {}, getPath: () => os.homedir() },
    desktopCapturer: { getSources: async () => sources },
  };
  const mod = { exports: {} };
  let overlayVisible = false;
  const overlay = {
    updateSystemCursorOverlay() { overlayVisible = true; },
    closeCursorOverlayWindow() { overlayVisible = false; },
  };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: id => id === './cursorOverlay.ts' ? overlay : id === 'electron' ? electronMock : require(id),
    process: { platform: 'darwin', execPath: `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}` },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const { openPermissionGuideWindow, closePermissionGuideWindow, handlePermissionIpc } = mod.exports;
  t.after(() => closePermissionGuideWindow());
  for (const name of [BRAND.displayName, ...BRAND.legacy.displayNames]) {
    sources = [{ name: 'Other' }, { name: name.toUpperCase() + ' — Project' }];
    assert.equal((await new Promise(mod.exports.pickDisplaySource)).video, sources[1]);
  }

  let returned = 0;
  await openPermissionGuideWindow({
    pane: 'accessibility',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'zh-CN',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  assert.deepEqual(axPromptCalls, [true]);
  assert.deepEqual(openedPanes, ['accessibility']);
  assert.equal(guideWindows.length, 1);
  assert.equal(guideWindows[0].isDestroyed(), false);
  assert.ok(decodeURIComponent(guideWindows[0].url).includes(BRAND.displayName));

  // Flipping Accessibility alone should close the guide and bring the main app back.
  accessibility = true;
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(guideWindows[0].isDestroyed(), true);
  assert.equal(returned, 1);
  assert.ok(guideWindows[0].scripts.some(s => s.includes('"returning":true')));

  // Opening Screen Recording while Accessibility is already granted must not auto-close,
  // even if the user peeks back at the already-granted Accessibility tab.
  await openPermissionGuideWindow({
    pane: 'screen',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'en-US',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  assert.equal(axPromptCalls.length, 1);
  await openPermissionGuideWindow({
    pane: 'accessibility',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    locale: 'en-US',
    openSettings: async pane => { openedPanes.push(pane); },
    pollIntervalMs: 15,
    autoCloseDelayMs: 25,
    onBothGranted: () => { returned++; },
  });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(guideWindows[1].isDestroyed(), false);
  assert.equal(returned, 1);

  // Back to App passes returnToApp=true and focuses the main window; close (×) passes false.
  const focused = [];
  const mainWin = { isDestroyed: () => false };
  const host = {
    mainWindow: () => mainWin,
    fromMain: () => false,
    preloadPath: '/tmp/preload.cjs',
    iconPath: () => undefined,
    focusMain: win => focused.push(win),
  };
  const guideEvent = { sender: guideWindows[1].webContents, senderFrame: guideWindows[1].webContents.mainFrame };
  handlePermissionIpc(host, 'close-permission-guide', guideEvent, [true]);
  assert.equal(guideWindows[1].isDestroyed(), true);
  assert.deepEqual(focused, [mainWin]);

  await openPermissionGuideWindow({
    pane: 'screen',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    openSettings: async () => {},
    pollIntervalMs: 50,
    autoCloseDelayMs: 50,
  });
  const guideEvent2 = { sender: guideWindows[2].webContents, senderFrame: guideWindows[2].webContents.mainFrame };
  handlePermissionIpc(host, 'close-permission-guide', guideEvent2, [false]);
  assert.equal(guideWindows[2].isDestroyed(), true);
  assert.equal(focused.length, 1);

  await t.test('a policy close cancels a guide still opening settings or loading its page', async () => {
    const options = { pane: 'screen', preloadPath: host.preloadPath, electronApi };
    const opening = openPermissionGuideWindow({ ...options, openSettings: async () => {} });
    closePermissionGuideWindow();
    await opening;
    assert.equal(guideWindows.length, 3);

    class InterruptedWindow extends MockGuideWindow {
      async loadURL() { closePermissionGuideWindow(); }
    }
    await openPermissionGuideWindow({
      ...options, electronApi: { ...electronApi, BrowserWindow: InterruptedWindow }, openSettings: async () => {},
    });
    assert.equal(guideWindows[3].isDestroyed(), true);
    assert.equal(guideWindows[3].shown, undefined);
  });
  await t.test('disabling voice revokes a pending window capture and closes or cancels cursor overlays', async () => {
    mainWin.webContents = { capturePage: async () => ({
      isEmpty: () => false, getSize: () => ({ width: 100 }), toJPEG: () => Buffer.from('image'),
    }) };
    const verified = { ...host, fromMain: () => true };
    const show = () => handlePermissionIpc(verified, 'cursor-overlay', guideEvent, [{ action: 'move' }]);
    await show();
    assert.equal(overlayVisible, true);
    const frame = handlePermissionIpc(verified, 'capture-window', guideEvent, []);
    const pending = show();
    mod.exports.stopVoiceWindows();
    await pending;
    assert.equal(overlayVisible, false);
    assert.equal(await frame, null);
  });
});

async function loadGuideModule({ electron = {} } = {}) {
  const url = new URL('../src/permissionGuide.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', platform: 'node' });
  const windows = [];
  const execCalls = [];
  class HardenedGuideWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.scripts = [];
      const listeners = {};
      const mainFrame = { url: '' };
      this.listeners = listeners;
      this.webContents = {
        mainFrame,
        on: (name, fn) => { (listeners[name] ??= []).push(fn); },
        setWindowOpenHandler: fn => { this.openHandler = fn; },
        executeJavaScript: async script => { this.scripts.push(script); return true; },
      };
      windows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    async loadURL(u) { this.url = u; this.webContents.mainFrame.url = u; }
    showInactive() {}
    moveTop() {}
    isDestroyed() { return this.destroyed; }
    close() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
  }
  const electronApi = {
    BrowserWindow: HardenedGuideWindow,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    shell: { openExternal: async () => {} },
    systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' },
  };
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod, exports: mod.exports,
    require: id => {
      if (id === 'electron') {
        return { ...electronApi, app: { relaunch() {}, exit() {}, getPath: () => os.homedir() }, desktopCapturer: { getSources: async () => [] }, ...electron };
      }
      // Never open the real System Settings from a test.
      if (id === 'node:child_process') return { execFile: (...args) => { execCalls.push(args.slice(0, 2)); args.at(-1)(); } };
      return require(id);
    },
    process: { platform: 'darwin', execPath: '/Applications/OpenDesign TV.app/Contents/MacOS/OpenDesign TV' },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const open = (overrides = {}) => mod.exports.openPermissionGuideWindow({
    pane: 'accessibility', preloadPath: '/tmp/permission-guide-preload.cjs', electronApi,
    openSettings: async () => {}, pollIntervalMs: 10_000, autoCloseDelayMs: 10_000, ...overrides,
  });
  return { ...mod.exports, windows, open, execCalls };
}

const guideHtml = win => decodeURIComponent(win.url.slice(win.url.indexOf(',') + 1));

test('permission guide normalizes the locale and cannot be broken out of its inline script', async t => {
  const guide = await loadGuideModule();
  t.after(() => guide.closePermissionGuideWindow());
  const hostile = '</script><script>window.pwned=1</script><!--';
  await guide.open({ locale: hostile });
  const html = guideHtml(guide.windows[0]);
  assert.equal(html.match(/<script\b/gi).length, 1);
  assert.equal(html.match(/<\/script>/gi).length, 1);
  assert.doesNotMatch(html, /pwned/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /const currentLocale = "en-US";/);
  guide.closePermissionGuideWindow();
  for (const [locale, lang, current] of [[undefined, 'zh-CN', 'zh-CN'], ['zh-TW', 'zh-CN', 'zh-CN'], ['zh_CN', 'zh-CN', 'zh-CN'],
    ['ja-JP', 'ja', 'ja-JP'], ['ko-KR', 'ko', 'ko-KR'], [42, 'zh-CN', 'zh-CN']]) {
    await guide.open({ locale });
    const page = guideHtml(guide.windows.at(-1));
    assert.match(page, new RegExp(`<html lang="${lang}">`), String(locale));
    assert.match(page, new RegExp(`const currentLocale = "${current}";`), String(locale));
    guide.closePermissionGuideWindow();
  }
  // Pane switches reuse the window and only ever inject a known pane id.
  await guide.open({ pane: 'screen' });
  await guide.open({ pane: '");window.pwned=1;("' });
  assert.ok(guide.windows.at(-1).scripts.some(s => s.includes('__SET_GUIDE_PANE__("accessibility")')));
  assert.ok(guide.windows.at(-1).scripts.every(s => !s.includes('pwned') && !s.includes('appPath')));
});

test('permission guide pins its only inline script with a strict CSP', async t => {
  const guide = await loadGuideModule();
  t.after(() => guide.closePermissionGuideWindow());
  await guide.open({ locale: 'en-US' });
  const html = guideHtml(guide.windows[0]);
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  assert.ok(csp, 'missing CSP meta');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const hash = createHash('sha256').update(script).digest('base64');
  const directives = Object.fromEntries(csp.split(';').map(d => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['script-src'], [`'sha256-${hash}'`]);
  assert.deepEqual(directives['img-src'], ['data:']);
  assert.deepEqual(directives['base-uri'], ["'none'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  // The CSP must precede every other element that could load or run something.
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<style>'));
});

test('permission guide window uses its own preload and blocks navigation, popups and webviews', async t => {
  const guide = await loadGuideModule();
  t.after(() => guide.closePermissionGuideWindow());
  await guide.open();
  const win = guide.windows[0];
  assert.equal(win.options.webPreferences.preload, '/tmp/permission-guide-preload.cjs');
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.webviewTag, false);
  for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate', 'will-attach-webview']) {
    assert.ok(win.listeners[name]?.length, `no ${name} guard`);
    for (const url of ['https://example.com/', 'data:text/html,<p>x</p>', 'file:///etc/passwd']) {
      let prevented = 0;
      for (const fn of win.listeners[name]) fn({ url, preventDefault: () => { prevented++; } });
      assert.ok(prevented > 0, `${name} allowed ${url}`);
    }
  }
  for (const url of ['https://example.com/', 'javascript:alert(1)', 'about:blank']) {
    assert.deepEqual({ ...win.openHandler({ url }) }, { action: 'deny' });
  }
});

test('permission guide IPC trusts only the guide main frame on its data document', async t => {
  const guide = await loadGuideModule();
  t.after(() => guide.closePermissionGuideWindow());
  await guide.open();
  const win = guide.windows[0];
  const { mainFrame } = win.webContents;
  assert.match(mainFrame.url, /^data:text\/html;/);
  assert.equal(guide.isPermissionGuideSender({ sender: win.webContents, senderFrame: mainFrame }), true);
  assert.equal(guide.isPermissionGuideSender({ sender: win.webContents, senderFrame: null }), false);
  assert.equal(guide.isPermissionGuideSender({ sender: win.webContents, senderFrame: { url: mainFrame.url } }), false);
  assert.equal(guide.isPermissionGuideSender({ sender: {}, senderFrame: mainFrame }), false);
  const host = {
    mainWindow: () => null, fromMain: () => false, preloadPath: '/tmp/permission-guide-preload.cjs',
    iconPath: () => undefined, focusMain() {},
  };
  // A subframe or a navigated document of the guide cannot close it.
  guide.handlePermissionIpc(host, 'close-permission-guide', { sender: win.webContents, senderFrame: { url: mainFrame.url } }, [false]);
  assert.equal(win.isDestroyed(), false);
  mainFrame.url = 'https://example.com/';
  assert.equal(guide.isPermissionGuideSender({ sender: win.webContents, senderFrame: mainFrame }), false);
  guide.handlePermissionIpc(host, 'close-permission-guide', { sender: win.webContents, senderFrame: mainFrame }, [false]);
  assert.equal(win.isDestroyed(), false);
  mainFrame.url = win.url;
  guide.handlePermissionIpc(host, 'close-permission-guide', { sender: win.webContents, senderFrame: mainFrame }, [false]);
  assert.equal(win.isDestroyed(), true);
});

test('permission guide IPC returns native status to the app window only', async t => {
  const guide = await loadGuideModule();
  t.after(() => guide.closePermissionGuideWindow());
  await guide.open();
  const win = guide.windows[0];
  const host = main => ({
    mainWindow: () => null, fromMain: () => main, preloadPath: '/tmp/permission-guide-preload.cjs',
    iconPath: () => undefined, focusMain() {},
  });
  const guideEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  // The guide switches panes through the same channel but gets nothing back.
  assert.equal(await guide.handlePermissionIpc(host(false), 'open-permission-guide', guideEvent, ['screen', 'en-US']), undefined);
  assert.ok(win.scripts.some(s => s.includes('__SET_GUIDE_PANE__("screen")')));
  const status = await guide.handlePermissionIpc(host(true), 'open-permission-guide', {}, ['accessibility', 'en-US']);
  assert.equal(status.supported, true);
  assert.equal(typeof status.accessibility, 'boolean');
  assert.equal(guide.windows.length, 1);
  assert.equal(guide.execCalls.length, 2);
});

test('permission guide preload exposes only the guide actions', async () => {
  const url = new URL('../src/permissionGuidePreload.ts', import.meta.url);
  const { code } = transformSync(await readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', platform: 'node' });
  const exposed = {};
  const calls = [];
  const ipcRenderer = {
    invoke: (...args) => { calls.push(['invoke', ...args]); return Promise.resolve({ appPath: '/Applications/X.app' }); },
    send: (...args) => { calls.push(['send', ...args]); },
  };
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod, exports: mod.exports,
    require: id => {
      assert.equal(id, 'electron');
      return { ipcRenderer, contextBridge: { exposeInMainWorld: (key, api) => { exposed[key] = api; } } };
    },
  });
  assert.deepEqual(Object.keys(exposed), ['__OPENTV_PERMISSION_GUIDE__']);
  const api = exposed.__OPENTV_PERMISSION_GUIDE__;
  assert.deepEqual(Object.keys(api).sort(), ['closePermissionGuide', 'openPermissionGuide', 'relaunchApp', 'startAppDrag']);
  assert.equal(await api.openPermissionGuide('screen', 'en-US'), undefined);
  api.openPermissionGuide({ toString: () => 'screen' }, { evil: true });
  api.closePermissionGuide(1);
  api.startAppDrag('ignored');
  api.relaunchApp('ignored');
  assert.deepEqual(calls, [
    ['invoke', 'opentv:open-permission-guide', 'screen', 'en-US'],
    ['invoke', 'opentv:open-permission-guide', 'accessibility', undefined],
    ['invoke', 'opentv:close-permission-guide', true],
    ['send', 'opentv:start-app-drag'],
    ['invoke', 'opentv:relaunch-app'],
  ]);
  // The build emits the dedicated preload, and the main process hands it to the guide.
  assert.match(await readFile(new URL('./build.mjs', import.meta.url), 'utf8'), /src\/permissionGuidePreload\.ts/);
  assert.match(await readFile(new URL('../src/main.ts', import.meta.url), 'utf8'),
    /preloadPath: path\.join\(srcDir, 'permission-guide-preload\.cjs'\)/);
});
