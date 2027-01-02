// Native macOS permission status, real .app bundle drag-and-drop (webContents.startDrag),
// and always-on-top floating System Settings drag guide window (Freefall-style onboarding).

import { BRAND } from '../../shared/brand.ts';
import { app, BrowserWindow, desktopCapturer, nativeImage, screen, shell, systemPreferences } from 'electron';
import type {
  BrowserWindow as ElectronBrowserWindow,
  BrowserWindowConstructorOptions,
  IpcMainInvokeEvent,
  NativeImage,
  Screen,
  Shell,
  SystemPreferences,
  WebContents,
} from 'electron';
import { execFile } from 'node:child_process';
import type { CursorOverlayPayload } from './cursorOverlay.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import permissionGuideStrings from './permissionGuideCopy.json' with { type: 'json' };

export interface PermissionGuideElectronApi {
  BrowserWindow: new (options?: BrowserWindowConstructorOptions) => ElectronBrowserWindow;
  nativeImage: {
    createFromPath: (p: string) => NativeImage;
    createEmpty: () => NativeImage;
  };
  screen: Pick<Screen, 'getPrimaryDisplay'>;
  shell: Pick<Shell, 'openExternal'>;
  systemPreferences: Pick<SystemPreferences, 'isTrustedAccessibilityClient' | 'getMediaAccessStatus'>;
}

export type PermissionPane = 'accessibility' | 'screen';

export interface NativePermissionStatus {
  supported: boolean;
  accessibility: boolean;
  screenCapture: boolean;
  microphone: boolean;
  appPath: string | null;
}

let guideWindow: ElectronBrowserWindow | null = null;
let guideGeneration = 0;
let voiceGeneration = 0;
let closeOverlay: (() => void) | undefined;
let pollTimer: NodeJS.Timeout | null = null;
let autoCloseTimer: NodeJS.Timeout | null = null;
let activePane: PermissionPane = 'accessibility';
let alreadyGrantedAtOpen = { accessibility: false, screen: false };

// Walk up from process.execPath to locate the running .app bundle.
export function resolveMacAppBundlePath(): string | null {
  if (process.platform !== 'darwin') return null;
  let cur = process.execPath;
  for (let i = 0; i < 8; i++) {
    if (cur.endsWith('.app') && existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const current = BRAND.internal.macBundleBaseName + '.app';
  for (const bundle of new Set([current, ...BRAND.legacy.macBundleNames])) {
    for (const root of ['/Applications', path.join(app.getPath('home'), 'Applications')]) {
      const fallback = path.join(root, bundle);
      if (existsSync(fallback)) return fallback;
    }
  }
  return null;
}

export function readNativeMacPermissions(
  systemPreferences: PermissionGuideElectronApi['systemPreferences'],
): NativePermissionStatus {
  if (process.platform !== 'darwin') {
    return {
      supported: false,
      accessibility: false,
      screenCapture: false,
      microphone: false,
      appPath: null,
    };
  }
  let accessibility = false;
  let screenCapture = false;
  let microphone = false;
  try {
    accessibility = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
  } catch {
    accessibility = false;
  }
  try {
    screenCapture = systemPreferences.getMediaAccessStatus('screen') === 'granted';
  } catch {
    screenCapture = false;
  }
  try {
    microphone = systemPreferences.getMediaAccessStatus('microphone') === 'granted';
  } catch {
    microphone = false;
  }
  return {
    supported: true,
    accessibility,
    screenCapture,
    microphone,
    appPath: resolveMacAppBundlePath(),
  };
}

// Start a real macOS Finder/System Settings file drag carrying the .app bundle + crisp app icon.
export function startAppBundleDrag(
  webContents: WebContents,
  nativeImage: PermissionGuideElectronApi['nativeImage'],
  iconPath?: string,
): boolean {
  const appPath = resolveMacAppBundlePath();
  if (!appPath) return false;
  let icon = iconPath && existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (!icon.isEmpty()) {
    icon = icon.resize({ width: 52, height: 52 });
  }
  webContents.startDrag({ file: appPath, icon });
  return true;
}

export async function openMacPrivacySettings(
  pane: PermissionPane,
  shell: PermissionGuideElectronApi['shell'],
): Promise<void> {
  if (process.platform !== 'darwin') return;
  const url =
    pane === 'accessibility'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
  try {
    // Reliably brings System Settings to front and switches privacy panes even when already open on another pane.
    await new Promise<void>((resolve, reject) => {
      execFile('open', ['-a', 'System Settings', url], { timeout: 3000 }, (err) => (err ? reject(err) : resolve()));
    });
  } catch {
    // fail-open: fall back to URL scheme on macOS versions without System Settings (e.g. macOS 12).
    await shell.openExternal(url).catch(() => { /* fail-open: System Settings fallback is best-effort */ });
  }
}

export type GuideLocale = 'zh-CN' | 'en-US' | 'ja-JP' | 'ko-KR';

// The renderer passes its UI locale. Keep the old defaults (missing -> Chinese,
// any other text -> English copy) but never echo the raw value into the page.
export function normalizeGuideLocale(raw: unknown): GuideLocale {
  if (typeof raw !== 'string' || !raw.trim()) return 'zh-CN';
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  return base === 'zh' ? 'zh-CN' : base === 'ja' ? 'ja-JP' : base === 'ko' ? 'ko-KR' : 'en-US';
}

const normalizePane = (pane: unknown): PermissionPane => (pane === 'screen' ? 'screen' : 'accessibility');

// JSON for an inline <script>: no '<' can close the element and no line
// separator can end a string literal.
const scriptJson = (value: unknown) => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function buildGuideHtml(iconDataUrl: string, rawPane: PermissionPane, rawLocale?: unknown): string {
  const initialPane = normalizePane(rawPane);
  const locale = normalizeGuideLocale(rawLocale);
  const copy = permissionGuideStrings[locale];
  const html = `<!DOCTYPE html>
<html lang="${copy.lang}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="__GUIDE_CSP__" />
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: transparent; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    color: #f4f4f5;
  }
  .card {
    width: 100%; height: 100%;
    border-radius: 16px;
    background: rgba(20, 20, 23, 0.95);
    border: 1px solid rgba(255, 255, 255, 0.13);
    box-shadow: 0 18px 44px rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,255,255,0.08);
    display: flex; flex-direction: column;
    padding: 14px 16px;
  }
  .top {
    display: flex; align-items: center; justify-content: space-between;
    -webkit-app-region: drag;
    margin-bottom: 10px;
  }
  .title { font-size: 13px; font-weight: 600; color: #f4f4f5; }
  .close {
    -webkit-app-region: no-drag;
    width: 22px; height: 22px; border-radius: 999px; border: none;
    background: rgba(255,255,255,0.08); color: #a1a1aa;
    font-size: 14px; line-height: 1; cursor: pointer;
  }
  .close:hover { background: rgba(255,255,255,0.16); color: #fff; }
  .tabs {
    display: grid; grid-template-columns: 1fr 1fr; gap: 4px;
    padding: 2px; border-radius: 9px;
    background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08);
    margin-bottom: 12px;
  }
  .tab {
    border: none; border-radius: 7px; padding: 5px 8px;
    background: transparent; color: #a1a1aa; font-size: 11.5px; font-weight: 500;
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  }
  .tab.is-active { background: rgba(255,255,255,0.12); color: #fff; }
  .dot { width: 6px; height: 6px; border-radius: 999px; background: #52525b; }
  .dot.is-ok { background: #63fe13; box-shadow: 0 0 6px rgba(99,254,19,0.75); }
  .stage {
    flex: 1;
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 12px; border-radius: 12px;
    background: rgba(255,255,255,0.03); border: 1px dashed rgba(255,255,255,0.16);
  }
  .drag-tile {
    display: flex; flex-direction: column; align-items: center; gap: 5px;
    padding: 8px 10px; border-radius: 11px;
    background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14);
    cursor: grab; transition: transform 140ms ease, border-color 140ms ease;
    flex-shrink: 0;
  }
  .drag-tile:hover { transform: translateY(-1px); border-color: rgba(99,254,19,0.6); }
  .drag-tile:active { cursor: grabbing; transform: scale(0.96); }
  .drag-tile img { width: 42px; height: 42px; border-radius: 10px; pointer-events: none; }
  .drag-name { font-size: 10.5px; font-weight: 600; color: #f4f4f5; }
  .hint {
    flex: 1; display: flex; flex-direction: column; gap: 4px;
    font-size: 11.5px; line-height: 1.45; color: #a1a1aa;
  }
  .hint strong { color: #f4f4f5; font-weight: 600; }
  .arrow {
    color: #63fe13; font-size: 11px; font-weight: 600;
    display: inline-flex; align-items: center; gap: 4px;
  }
  .done-banner {
    margin-top: 8px; font-size: 11px; color: #63fe13; text-align: center; min-height: 22px;
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .status-text {
    flex: 1; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .status-text.is-warn { color: #fbbf24; white-space: normal; line-height: 1.3; }
  .banner-actions { display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; }
  .relaunch-btn {
    border: none; border-radius: 999px; padding: 3px 9px;
    background: #f4f4f5; color: #09090b; font-size: 10.5px; font-weight: 600; cursor: pointer;
  }
  .relaunch-btn:hover { background: #ffffff; }
  .back-btn {
    border: 1px solid rgba(255,255,255,0.16); border-radius: 999px; padding: 3px 8px;
    background: rgba(255,255,255,0.07); color: #e4e4e7; font-size: 10.5px; font-weight: 500; cursor: pointer;
  }
  .back-btn:hover { background: rgba(255,255,255,0.15); color: #fff; }
</style>
</head>
<body>
  <div class="card">
    <div class="top">
      <span class="title">${copy.title}</span>
      <button class="close" id="btnClose" title="${copy.closeTitle}">×</button>
    </div>
    <div class="tabs">
      <button class="tab ${initialPane === 'accessibility' ? 'is-active' : ''}" id="tabAx">
        <span class="dot" id="dotAx"></span>${copy.tabAx}
      </button>
      <button class="tab ${initialPane === 'screen' ? 'is-active' : ''}" id="tabSc">
        <span class="dot" id="dotSc"></span>${copy.tabSc}
      </button>
    </div>
    <div class="stage">
      <div class="drag-tile" id="dragTile" draggable="true" title="${copy.dragTitle}">
        <img src="${iconDataUrl}" alt="${BRAND.displayName}" />
        <span class="drag-name">${BRAND.displayName}</span>
      </div>
      <div class="hint">
        <span class="arrow">${copy.arrow}</span>
        <div>${copy.hintHtml}</div>
      </div>
    </div>
    <div class="done-banner" id="statusLine">
      <span class="status-text" id="statusText">${copy.stDefault}</span>
      <span class="banner-actions">
        <button class="relaunch-btn" id="btnRelaunch" style="display:none">${copy.relaunch}</button>
        <button class="back-btn" id="btnBack">${copy.backToApp}</button>
      </span>
    </div>
  </div>
  <script>
    const bridge = window.__OPENTV_PERMISSION_GUIDE__;
    const currentLocale = ${scriptJson(locale)};
    const COPY = ${scriptJson({
      stBoth: copy.stBoth,
      stAxDone: copy.stAxDone,
      stAxReturning: copy.stAxReturning,
      stScDone: copy.stScDone,
      stScReturning: copy.stScReturning,
      stScWait: copy.stScWait,
      stDefault: copy.stDefault,
      stStaleHint: copy.stStaleHint,
    })};
    let currentPane = ${scriptJson(initialPane)};
    let staleHintActive = false;
    let staleTimer = null;
    let hasStatus = false;
    let lastStatus = { accessibility: false, screenCapture: false, returning: false };
    const tile = document.getElementById('dragTile');
    const clearStaleHint = () => {
      if (staleTimer) { clearTimeout(staleTimer); staleTimer = null; }
      staleHintActive = false;
      document.getElementById('statusText').classList.remove('is-warn');
    };
    tile.addEventListener('dragstart', (e) => {
      e.preventDefault();
      bridge?.startAppDrag?.();
      clearStaleHint();
      staleTimer = setTimeout(() => {
        const granted = currentPane === 'accessibility' ? lastStatus.accessibility : lastStatus.screenCapture;
        if (!granted) {
          staleHintActive = true;
          const text = document.getElementById('statusText');
          text.textContent = COPY.stStaleHint;
          text.classList.add('is-warn');
        }
      }, 3500);
    });
    document.getElementById('btnClose').addEventListener('click', () => {
      bridge?.closePermissionGuide?.(false);
    });
    document.getElementById('btnBack').addEventListener('click', () => {
      bridge?.closePermissionGuide?.(true);
    });
    document.getElementById('btnRelaunch').addEventListener('click', () => {
      bridge?.relaunchApp?.();
    });
    const renderStatus = (st) => {
      document.getElementById('dotAx').classList.toggle('is-ok', Boolean(st.accessibility));
      document.getElementById('dotSc').classList.toggle('is-ok', Boolean(st.screenCapture));
      const text = document.getElementById('statusText');
      const currentGranted = currentPane === 'accessibility' ? Boolean(st.accessibility) : Boolean(st.screenCapture);
      if (currentGranted || (st.accessibility && st.screenCapture)) {
        clearStaleHint();
      }
      if (st.accessibility && st.screenCapture) {
        text.textContent = COPY.stBoth;
        document.getElementById('btnRelaunch').style.display = 'none';
      } else if (st.accessibility && currentPane === 'accessibility') {
        text.textContent = st.returning ? COPY.stAxReturning : COPY.stAxDone;
      } else if (st.screenCapture && currentPane === 'screen') {
        text.textContent = st.returning ? COPY.stScReturning : COPY.stScDone;
        document.getElementById('btnRelaunch').style.display = 'none';
      } else if (staleHintActive) {
        text.textContent = COPY.stStaleHint;
        text.classList.add('is-warn');
      } else if (currentPane === 'screen') {
        text.textContent = COPY.stScWait;
      } else {
        text.textContent = COPY.stDefault;
      }
    };
    const setActive = (pane) => {
      currentPane = pane;
      clearStaleHint();
      document.getElementById('tabAx').classList.toggle('is-active', pane === 'accessibility');
      document.getElementById('tabSc').classList.toggle('is-active', pane === 'screen');
      document.getElementById('btnRelaunch').style.display =
        pane === 'screen' && !lastStatus.screenCapture ? 'inline-block' : 'none';
      if (hasStatus) renderStatus({ ...lastStatus, returning: false });
    };
    window.__SET_GUIDE_PANE__ = setActive;
    setActive(currentPane);
    document.getElementById('tabAx').addEventListener('click', () => {
      setActive('accessibility');
      bridge?.openPermissionGuide?.('accessibility', currentLocale);
    });
    document.getElementById('tabSc').addEventListener('click', () => {
      setActive('screen');
      bridge?.openPermissionGuide?.('screen', currentLocale);
    });
    window.__UPDATE_GUIDE_STATUS__ = (st) => {
      hasStatus = true;
      lastStatus = st || lastStatus;
      renderStatus(lastStatus);
    };
  </script>
</body>
</html>`;
  // Pin the only inline script by hash; the page may load nothing but its
  // inline styles and the data: app icon.
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`,
    "style-src 'unsafe-inline'",
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return html.replace('__GUIDE_CSP__', () => csp);
}

// Only the guide's own top-level frame, still on the generated data: document.
// Subframes, a navigated page or an unidentifiable frame are rejected.
export function isPermissionGuideSender(event: PermissionIpcEvent): boolean {
  const win = guideWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return Boolean(frame && frame === win.webContents.mainFrame && frame.url.startsWith('data:text/html'));
}

// The guide only ever shows its generated page: no navigation, popups or webviews.
function lockGuideContents(contents: WebContents): void {
  const block = (event: { preventDefault(): void }) => event.preventDefault();
  contents.on('will-navigate', block);
  contents.on('will-redirect', block);
  contents.on('will-frame-navigate', block);
  contents.on('will-attach-webview', block);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

export function stopVoiceWindows(): void {
  voiceGeneration++;
  closeOverlay?.();
  closePermissionGuideWindow();
}

export function closePermissionGuideWindow(): void {
  // A policy close can arrive while System Settings is opening, before a window exists.
  guideGeneration++;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (autoCloseTimer) {
    clearTimeout(autoCloseTimer);
    autoCloseTimer = null;
  }
  if (guideWindow && !guideWindow.isDestroyed()) {
    guideWindow.close();
  }
  guideWindow = null;
}

export async function openPermissionGuideWindow(options: {
  pane: PermissionPane;
  preloadPath: string;
  electronApi: PermissionGuideElectronApi;
  iconPath?: string;
  locale?: unknown;
  onBothGranted?: () => void;
  openSettings?: (pane: PermissionPane) => Promise<void>;
  pollIntervalMs?: number;
  autoCloseDelayMs?: number;
}): Promise<NativePermissionStatus> {
  const { BrowserWindow, screen, shell, systemPreferences } = options.electronApi;
  const pane = normalizePane(options.pane);
  const before = readNativeMacPermissions(systemPreferences);
  activePane = pane;
  alreadyGrantedAtOpen = {
    accessibility: before.accessibility,
    screen: before.screenCapture,
  };
  if (autoCloseTimer) {
    clearTimeout(autoCloseTimer);
    autoCloseTimer = null;
  }

  // Register the exact currently running signed binary with macOS TCC so stale entries
  // from earlier/different builds do not silently shadow a drag-and-drop grant.
  if (process.platform === 'darwin' && pane === 'accessibility' && !before.accessibility) {
    try {
      systemPreferences.isTrustedAccessibilityClient(true);
    } catch {
      // fail-open: the TCC prompt is best effort; the guide still opens Settings.
    }
  }

  const generation = guideGeneration;
  await (options.openSettings ? options.openSettings(pane) : openMacPrivacySettings(pane, shell));
  if (generation !== guideGeneration) return before;

  if (guideWindow && !guideWindow.isDestroyed()) {
    void guideWindow.webContents
      .executeJavaScript(`window.__SET_GUIDE_PANE__ && window.__SET_GUIDE_PANE__(${JSON.stringify(pane)}); true;`)
      .catch(() => undefined); // fail-open: guide window may close before script runs
    guideWindow.showInactive();
    guideWindow.moveTop?.();
    return readNativeMacPermissions(systemPreferences);
  }

  let iconDataUrl = '';
  if (options.iconPath && existsSync(options.iconPath)) {
    const b64 = readFileSync(options.iconPath).toString('base64');
    iconDataUrl = `data:image/png;base64,${b64}`;
  }

  const workArea = screen.getPrimaryDisplay().workArea;
  const width = 340;
  const height = 232;
  const x = Math.max(workArea.x + 20, workArea.x + workArea.width - width - 36);
  const y = Math.max(workArea.y + 40, workArea.y + Math.round((workArea.height - height) * 0.32));

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  lockGuideContents(win.webContents);

  try {
    win.setAlwaysOnTop(true, 'floating');
    // CRITICAL on macOS: keep the app in Foreground mode so opening the floating
    // permission guide never hides the Dock icon or drops the main window behind other apps.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  } catch {
    // fail-open: floating-window flags are cosmetic on unsupported OS states.
  }

  guideWindow = win;
  const html = buildGuideHtml(iconDataUrl, pane, options.locale);
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  if (win !== guideWindow || win.isDestroyed()) return before;
  win.showInactive();

  const pollIntervalMs = options.pollIntervalMs ?? 800;
  const autoCloseDelayMs = options.autoCloseDelayMs ?? 650;

  const pushStatus = () => {
    if (!guideWindow || guideWindow.isDestroyed()) return;
    const st = readNativeMacPermissions(systemPreferences);
    const newlyGrantedActive =
      (activePane === 'accessibility' && st.accessibility && !alreadyGrantedAtOpen.accessibility) ||
      (activePane === 'screen' && st.screenCapture && !alreadyGrantedAtOpen.screen);
    const allGranted = st.accessibility && st.screenCapture;
    const returning = allGranted || newlyGrantedActive;
    // Booleans only: the page needs no paths or other native details.
    const view = { accessibility: st.accessibility, screenCapture: st.screenCapture, returning };
    void guideWindow.webContents
      .executeJavaScript(`window.__UPDATE_GUIDE_STATUS__ && window.__UPDATE_GUIDE_STATUS__(${JSON.stringify(view)}); true;`)
      .catch(() => undefined); // fail-open: guide window may close before status update runs
    if (returning && !autoCloseTimer) {
      autoCloseTimer = setTimeout(() => {
        autoCloseTimer = null;
        closePermissionGuideWindow();
        options.onBothGranted?.();
      }, autoCloseDelayMs);
    }
  };

  pushStatus();
  pollTimer = setInterval(pushStatus, pollIntervalMs);

  win.on('closed', () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
    if (guideWindow === win) guideWindow = null;
  });

  return readNativeMacPermissions(systemPreferences);
}

export interface PermissionIpcHost {
  mainWindow: () => ElectronBrowserWindow | null;
  // Whether the sender is the verified app main frame on the current UI origin.
  fromMain: (event: PermissionIpcEvent) => unknown;
  preloadPath: string;
  iconPath: () => string | undefined;
  focusMain: (win: ElectronBrowserWindow) => void;
}

export type PermissionIpcEvent = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;

export async function captureWindowJpeg(win: ElectronBrowserWindow | null): Promise<string | null> {
  if (!win || win.isDestroyed()) return null;
  try {
    let img = await win.webContents.capturePage();
    if (!img || img.isEmpty()) return null;
    const size = img.getSize();
    if (size.width > 1280) {
      img = img.resize({ width: 1280, quality: 'good' });
    }
    const buf = img.toJPEG(82);
    if (!buf || buf.length === 0) return null;
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    // fail-open: capturePage may fail if window is hidden or closing; caller falls back gracefully.
    return null;
  }
}

function sanitizeCursorOverlayPayload(raw: unknown): CursorOverlayPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const action = obj.action;
  if (action !== 'move' && action !== 'click' && action !== 'guide' && action !== 'hide') return null;
  const payload: CursorOverlayPayload = { action };
  if (obj.space === 'viewport' || obj.space === 'screen') payload.space = obj.space;
  if (typeof obj.x === 'number' && Number.isFinite(obj.x)) payload.x = obj.x;
  if (typeof obj.y === 'number' && Number.isFinite(obj.y)) payload.y = obj.y;
  if (typeof obj.label === 'string') payload.label = obj.label.slice(0, 80);
  if (obj.mode === 'drive' || obj.mode === 'guide' || obj.mode === 'dry-run') payload.mode = obj.mode;
  if (typeof obj.autoHideMs === 'number' && Number.isFinite(obj.autoHideMs) && obj.autoHideMs >= 0) {
    payload.autoHideMs = Math.min(obj.autoHideMs, 30_000);
  }
  if (obj.rect && typeof obj.rect === 'object') {
    const r = obj.rect as Record<string, unknown>;
    if (
      typeof r.x === 'number' && Number.isFinite(r.x) &&
      typeof r.y === 'number' && Number.isFinite(r.y) &&
      typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0 &&
      typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0
    ) {
      payload.rect = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
  }
  return payload;
}

const MAIN_ONLY_PERMISSION_CHANNELS = new Set(['get-native-permissions', 'capture-window', 'cursor-overlay']);

// Native permission status, the floating System Settings guide and the .app
// drag. Only the verified app main frame may call these; the guide window may
// call everything except the status read, capture and cursor overlay.
export function handlePermissionIpc(
  host: PermissionIpcHost,
  channel: string,
  event: PermissionIpcEvent,
  args: unknown[],
): unknown {
  if (!host.fromMain(event) && (MAIN_ONLY_PERMISSION_CHANNELS.has(channel) || !isPermissionGuideSender(event))) return;
  const generation = voiceGeneration;
  switch (channel) {
    case 'get-native-permissions':
      return readNativeMacPermissions(systemPreferences);
    case 'capture-window':
      return captureWindowJpeg(host.mainWindow()).then(frame => generation === voiceGeneration ? frame : null);
    case 'cursor-overlay': {
      const payload = sanitizeCursorOverlayPayload(args[0]);
      if (!payload) return;
      return import('./cursorOverlay.ts').then(mod => {
        if (generation !== voiceGeneration) return;
        closeOverlay = mod.closeCursorOverlayWindow;
        return mod.updateSystemCursorOverlay(payload, host.mainWindow());
      });
    }
    case 'open-permission-guide': {
      const [pane, locale] = args as [PermissionPane | undefined, string | undefined];
      const opened = openPermissionGuideWindow({
        pane: pane === 'screen' ? 'screen' : 'accessibility',
        locale,
        preloadPath: host.preloadPath,
        electronApi: { BrowserWindow, nativeImage, screen, shell, systemPreferences },
        iconPath: host.iconPath(),
        onBothGranted: () => {
          const main = host.mainWindow();
          if (main && !main.isDestroyed()) host.focusMain(main);
        },
      });
      // Only the app window reads native status; the guide just switches panes.
      return host.fromMain(event) ? opened : opened.then(() => undefined);
    }
    case 'close-permission-guide': {
      const [returnToApp] = args as [boolean | undefined];
      closePermissionGuideWindow();
      if (returnToApp) {
        const main = host.mainWindow();
        if (main && !main.isDestroyed()) host.focusMain(main);
      }
      return;
    }
    case 'start-app-drag':
      startAppBundleDrag(event.sender, nativeImage, host.iconPath());
      return;
    case 'relaunch-app':
      closePermissionGuideWindow();
      app.relaunch();
      app.exit(0);
  }
}

// Called only for requests secureWindow already accepted from the trusted main frame.
export function answerMediaPermission(permission: 'media' | 'display-capture', callback: (granted: boolean) => void) {
  if (process.platform === 'darwin' && permission === 'media') {
    systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
    return;
  }
  callback(true);
}

export function pickDisplaySource(
  callback: (streams: { video?: unknown }) => void,
  expectedSourceId?: string,
) {
  // Ignore a Promise executor's `reject` callback when callers pass `new Promise(pickDisplaySource)`.
  const hasExpectedId = expectedSourceId !== undefined && typeof (expectedSourceId as unknown) !== 'function';
  desktopCapturer.getSources({ types: ['window', 'screen'] }).then(sources => {
    const chosen = hasExpectedId
      ? sources.find(s => typeof expectedSourceId === 'string' && expectedSourceId.length > 0 && s.id === expectedSourceId)
      : (() => {
        const names = [...new Set([BRAND.displayName, ...BRAND.legacy.displayNames])].map(name => name.toLowerCase());
        return sources.find(s =>
          (!s.id || s.id.startsWith('window:')) &&
          typeof s.name === 'string' &&
          names.some(name => s.name.toLowerCase().includes(name)),
        );
      })();
    callback(chosen ? { video: chosen } : {});
  }, () => callback({}));
}
