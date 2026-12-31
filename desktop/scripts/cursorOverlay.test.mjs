import { BRAND } from '../../shared/brand.ts';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

test('permissionGuide capture-window is main-frame only and guide sets skipTransformProcessType', async t => {
  const url = new URL('../src/permissionGuide.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), {
    loader: 'ts', format: 'cjs', platform: 'node',
  });
  const guideWindows = [];
  class MockGuideWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.workspaceCalls = [];
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: '' }, setWindowOpenHandler() {}, executeJavaScript: async () => true,
      });
      guideWindows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces(visible, opts) { this.workspaceCalls.push({ visible, opts }); }
    async loadURL(url) { this.webContents.mainFrame.url = url; }
    showInactive() {}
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
      isTrustedAccessibilityClient: () => false,
      getMediaAccessStatus: () => 'not-determined',
    },
  };
  const electronMock = { ...electronApi, app: { relaunch() {}, exit() {}, getPath: homedir }, desktopCapturer: { getSources: async () => [] } };
  const mod = { exports: {} };
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'electron' ? electronMock : require(id)),
    process: { platform: 'darwin', execPath: `/Applications/${BRAND.internal.macBundleBaseName}.app/Contents/MacOS/${BRAND.internal.macExecutableName}` },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const { openPermissionGuideWindow, closePermissionGuideWindow, handlePermissionIpc } = mod.exports;
  t.after(() => closePermissionGuideWindow());

  await openPermissionGuideWindow({
    pane: 'accessibility',
    preloadPath: '/tmp/preload.cjs',
    electronApi,
    openSettings: async () => {},
    pollIntervalMs: 50,
    autoCloseDelayMs: 50,
  });
  assert.equal(guideWindows[0].workspaceCalls[0]?.opts?.skipTransformProcessType, true);
  const sender = guideWindows[0].webContents;
  assert.ok(mod.exports.isPermissionGuideSender({ sender, senderFrame: sender.mainFrame }));

  const mainWithCapture = {
    isDestroyed: () => false,
    webContents: {
      capturePage: async () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 1600, height: 900 }),
        resize: () => ({ toJPEG: () => Buffer.from('fake-jpeg') }),
        toJPEG: () => Buffer.from('fake-jpeg'),
      }),
    },
  };
  const captureHost = {
    mainWindow: () => mainWithCapture,
    fromMain: ev => ev.sender === 'main-frame',
    preloadPath: '/tmp/preload.cjs',
    iconPath: () => undefined,
    focusMain: () => {},
  };
  assert.equal(
    await handlePermissionIpc(captureHost, 'capture-window', { sender: 'main-frame', senderFrame: null }, []),
    'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64'),
  );
  assert.equal(
    await handlePermissionIpc(captureHost, 'capture-window', { sender, senderFrame: sender.mainFrame }, []),
    undefined,
  );
  assert.equal(
    await handlePermissionIpc(captureHost, 'capture-window', { sender: guideWindows[0].webContents, senderFrame: null }, []),
    undefined,
  );
});

test('system cursor overlay preserves macOS Foreground activation policy (skipTransformProcessType)', async t => {
  const url = new URL('../src/cursorOverlay.ts', import.meta.url);
  const require = createRequire(url);
  const { code } = transformSync(await readFile(url, 'utf8'), {
    loader: 'ts', format: 'cjs', platform: 'node',
  });
  const created = [];
  class MockOverlayWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.visible = false;
      this.workspaceCalls = [];
      this.webContents = { on() {}, setWindowOpenHandler() {}, executeJavaScript: async () => true };
      created.push(this);
    }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces(visible, opts) { this.workspaceCalls.push({ visible, opts }); }
    setBounds() {}
    async loadURL() {}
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
  const { updateSystemCursorOverlay, closeCursorOverlayWindow } = mod.exports;
  t.after(() => closeCursorOverlayWindow());
  await updateSystemCursorOverlay(
    { action: 'click', x: 120, y: 180, label: 'Focus', autoHideMs: 0 },
    { isDestroyed: () => false, getContentBounds: () => ({ x: 50, y: 40, width: 1200, height: 800 }) },
    electronApi,
  );
  assert.equal(created.length, 1);
  assert.equal(created[0].workspaceCalls[0]?.visible, true);
  assert.equal(created[0].workspaceCalls[0]?.opts?.visibleOnFullScreen, true);
  assert.equal(created[0].workspaceCalls[0]?.opts?.skipTransformProcessType, true);
});
