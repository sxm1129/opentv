import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { BRAND } from '../../shared/brand.ts';
import { guardCanvasLeave } from '../src/canvasLeave.ts';
import { trustedUpdateUrl } from '../src/updateFeed.ts';

const prefix = BRAND.internal.updateFeedPrefix;

test('trustedUpdateUrl strictly anchors R2 CDN paths to the product prefix and channel', () => {
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/test/foo.dmg`, 'test'), true);
  assert.equal(trustedUpdateUrl(`https://releases-cn.open-design.ai/${prefix}/test/foo.dmg`, 'test'), true);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/stable/foo.dmg`, 'stable'), true);
  assert.equal(trustedUpdateUrl('https://releases.open-design.ai/other-product/test/evil.exe', 'test'), false);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/stable/foo.dmg`, 'test'), false);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/test-extra/foo.dmg`, 'test'), false);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/test/../stable/foo.dmg`, 'test'), false);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/test/stable/foo.dmg`, 'test'), false);
  assert.equal(trustedUpdateUrl(`https://releases.open-design.ai/${prefix}/stable/test/foo.dmg`, 'stable'), false);
});

async function loadPermissionGuide({ sources = [], execImpl } = {}) {
  const url = new URL('../src/permissionGuide.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', platform: 'node' });
  const windows = [];
  const openExternalCalls = [];
  const execCalls = [];
  class MockGuideWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = {
        mainFrame: { url: '' },
        on() {},
        setWindowOpenHandler() {},
        executeJavaScript: async () => true,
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
    BrowserWindow: MockGuideWindow,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    shell: { openExternal: async u => { openExternalCalls.push(u); } },
    systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' },
  };
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: id => {
      if (id === 'electron') {
        return {
          ...electronApi,
          app: { relaunch() {}, exit() {}, getPath: () => os.homedir() },
          desktopCapturer: { getSources: async () => sources },
        };
      }
      if (id === 'node:child_process') {
        return {
          execFile: (cmd, args, opts, cb) => {
            execCalls.push({ cmd, args, opts });
            if (execImpl) execImpl(cmd, args, opts, cb);
            else cb(null);
          },
        };
      }
      return require(id);
    },
    process: { platform: 'darwin', execPath: `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}` },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return { ...mod.exports, electronApi, windows, openExternalCalls, execCalls };
}

const pick = (guide, expectedSourceId) => new Promise(resolve => {
  if (expectedSourceId === undefined) guide.pickDisplaySource(resolve);
  else guide.pickDisplaySource(resolve, expectedSourceId);
});

test('pickDisplaySource matches expectedSourceId strictly and never falls back to sources[0]', async () => {
  const sources = [
    { id: 'screen:1:0', name: 'Entire Screen' },
    { id: 'screen:2:0', name: `${BRAND.displayName} External Display` },
    { id: 'window:42:0', name: 'Unrelated Browser' },
  ];
  const guide = await loadPermissionGuide({ sources });
  assert.deepEqual({ ...(await pick(guide)) }, {});
  assert.deepEqual({ ...(await pick(guide, 'window:99:0')) }, {});
  assert.deepEqual({ ...(await pick(guide, '')) }, {});
  assert.equal((await pick(guide, 'window:42:0')).video, sources[2]);
  assert.equal((await pick(guide, 'screen:1:0')).video, sources[0]);

  const matchingWindow = { id: 'window:77:0', name: `${BRAND.displayName} — Project` };
  const guideWithWindow = await loadPermissionGuide({ sources: [...sources, matchingWindow] });
  assert.equal((await pick(guideWithWindow)).video, matchingWindow);
  assert.deepEqual({ ...(await pick(guideWithWindow, 'window:999:0')) }, {});
});

test('buildGuideHtml renders Japanese for ja-JP and Korean for ko-KR without English fallback', async t => {
  const copy = JSON.parse(await readFile(new URL('../src/permissionGuideCopy.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(copy['ja-JP']).sort(), Object.keys(copy['en-US']).sort());
  assert.deepEqual(Object.keys(copy['ko-KR']).sort(), Object.keys(copy['en-US']).sort());

  const guide = await loadPermissionGuide();
  t.after(() => guide.closePermissionGuideWindow());
  for (const [locale, expected] of [['ja-JP', copy['ja-JP']], ['ko-KR', copy['ko-KR']]]) {
    await guide.openPermissionGuideWindow({
      pane: 'accessibility',
      preloadPath: path.join(os.tmpdir(), 'permission-guide-preload.cjs'),
      electronApi: guide.electronApi,
      locale,
      openSettings: async () => {},
      pollIntervalMs: 10_000,
      autoCloseDelayMs: 10_000,
    });
    const win = guide.windows.at(-1);
    const html = decodeURIComponent(win.url.slice(win.url.indexOf(',') + 1));
    assert.match(html, new RegExp(`<html lang="${expected.lang}">`));
    assert.ok(html.includes(expected.title));
    assert.ok(html.includes(expected.tabAx));
    assert.ok(html.includes(expected.tabSc));
    assert.ok(!html.includes(copy['en-US'].title));
    assert.ok(!html.includes(copy['en-US'].stDefault));
    guide.closePermissionGuideWindow();
  }
});

test('openMacPrivacySettings falls back to shell.openExternal when execFile fails', async () => {
  const failing = await loadPermissionGuide({
    execImpl: (_cmd, _args, _opts, cb) => cb(new Error('Unable to find application named System Settings')),
  });
  await failing.openMacPrivacySettings('screen', failing.electronApi.shell);
  assert.equal(failing.execCalls.length, 1);
  assert.deepEqual(failing.openExternalCalls, [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  ]);

  const succeeding = await loadPermissionGuide({
    execImpl: (_cmd, _args, _opts, cb) => cb(null),
  });
  await succeeding.openMacPrivacySettings('accessibility', succeeding.electronApi.shell);
  assert.equal(succeeding.execCalls.length, 1);
  assert.deepEqual(succeeding.openExternalCalls, []);
});

function createLeaveWindow(flush) {
  const win = new EventEmitter();
  const web = new EventEmitter();
  let destroyed = false;
  Object.assign(win, {
    webContents: Object.assign(web, { executeJavaScript: flush }),
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; },
    close: () => {
      win.emit('close', { preventDefault() {} });
    },
  });
  return win;
}

test('canvasLeave does not drop a quit arriving during an active close or reload save check', async () => {
  // Active close cancelled by Stay -> queued quit runs.
  {
    const flushGate = Promise.withResolvers();
    let flushes = 0;
    const win = createLeaveWindow(async () => {
      flushes++;
      return flushes === 1 ? flushGate.promise : true;
    });
    const leave = guardCanvasLeave(win, () => false, async () => false);
    const events = [];
    const first = leave('close', () => { events.push('close'); });
    const queuedQuit = leave('quit', () => { events.push('quit'); });
    flushGate.resolve(false);
    await Promise.all([first, queuedQuit]);
    assert.deepEqual(events, ['quit']);
    assert.equal(flushes, 2);
  }

  // Active reload completes -> queued quit still runs after checking finishes.
  {
    const flushGate = Promise.withResolvers();
    let flushes = 0;
    const win = createLeaveWindow(async () => {
      flushes++;
      return flushes === 1 ? flushGate.promise : true;
    });
    const leave = guardCanvasLeave(win, () => false, async () => false);
    const events = [];
    const first = leave('reload', () => { events.push('reload'); });
    const queuedQuit = leave('quit', () => { events.push('quit'); });
    flushGate.resolve(true);
    await Promise.all([first, queuedQuit]);
    assert.deepEqual(events, ['reload', 'quit']);
    assert.equal(flushes, 2);
  }

  // If the active close approves closing, the queued quit must not double-invoke.
  const closeGate = Promise.withResolvers();
  const win = createLeaveWindow(() => closeGate.promise);
  const leave = guardCanvasLeave(win, () => false, async () => true);
  const events = [];
  const first = leave('close', () => { events.push('close'); });
  const queuedQuit = leave('quit', () => { events.push('quit'); });
  closeGate.resolve(false);
  await Promise.all([first, queuedQuit]);
  assert.deepEqual(events, ['close']);
});

test('cursorOverlay HTML enforces strict CSP and locks down window navigation/popups', async t => {
  const url = new URL('../src/cursorOverlay.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', platform: 'node' });
  const created = [];
  class MockOverlayWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.visible = false;
      this.listeners = {};
      this.openHandler = undefined;
      this.webContents = {
        on: (name, fn) => { (this.listeners[name] ??= []).push(fn); },
        setWindowOpenHandler: fn => { this.openHandler = fn; },
        executeJavaScript: async () => true,
      };
      created.push(this);
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    async loadURL(u) { this.url = u; }
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    moveTop() {}
    hide() { this.visible = false; }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('closed'); }
  }
  const electronApi = {
    BrowserWindow: MockOverlayWindow,
    screen: {
      getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
      getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
    },
  };
  const electronMock = { ...electronApi, app: new EventEmitter() };
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'electron' ? electronMock : require(id)),
    setTimeout, clearTimeout,
  });
  t.after(() => mod.exports.closeCursorOverlayWindow());
  await mod.exports.updateSystemCursorOverlay({ action: 'move', x: 10, y: 20, autoHideMs: 0 }, null, electronApi);
  assert.equal(created.length, 1);
  const win = created[0];
  const html = decodeURIComponent(win.url.slice(win.url.indexOf(',') + 1));
  assert.ok(
    html.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />`),
  );
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<style>'));
  assert.deepEqual({ ...win.openHandler({ url: 'https://example.com' }) }, { action: 'deny' });
  assert.equal(win.listeners['will-navigate']?.length, 1);
  let prevented = false;
  win.listeners['will-navigate'][0]({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
});
