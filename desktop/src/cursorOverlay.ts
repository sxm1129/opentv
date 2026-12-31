// System-level always-on-top click-through OpenSkydive cursor overlay.
// Renders across the full OS display (including other apps like Chrome/Feishu)
// using an Electron transparent non-focusable BrowserWindow with Hyperframes-inspired
// Dart + Agent kinetic choreography: camera-depth dive-in, curved arc flight,
// nose-first heading rotation, directional SVG motion-blur smear, dynamic altitude shadow,
// squash click, and live-typing edge-aware OpenSkydive badge with dot-to-check morph.

import { app, BrowserWindow, screen } from 'electron';
import type { BrowserWindow as ElectronBrowserWindow, BrowserWindowConstructorOptions, Screen } from 'electron';

export type CursorOverlayMode = 'drive' | 'guide' | 'dry-run';

export interface CursorOverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CursorOverlayPayload {
  action: 'move' | 'click' | 'guide' | 'hide';
  /** Coordinate space: 'viewport' maps relative to mainWindow content bounds; 'screen' uses raw OS screen DIPs. */
  space?: 'viewport' | 'screen';
  x?: number;
  y?: number;
  label?: string;
  mode?: CursorOverlayMode;
  rect?: CursorOverlayRect;
  autoHideMs?: number;
}

export interface CursorOverlayElectronApi {
  BrowserWindow: new (options?: BrowserWindowConstructorOptions) => ElectronBrowserWindow;
  screen: Pick<Screen, 'getDisplayNearestPoint' | 'getPrimaryDisplay'>;
}

let overlayWin: ElectronBrowserWindow | null = null;
let overlayReady: Promise<void> | null = null;
let overlayBounds: { x: number; y: number; width: number; height: number } | null = null;
let hideTimer: NodeJS.Timeout | null = null;
let quitHookAttached = false;

function buildCursorOverlayHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: transparent; overflow: hidden; pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", Inter, system-ui, sans-serif;
  }
  #stage { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }

  /* Subtle target ring for guide mode */
  .target-box {
    position: fixed; pointer-events: none;
    border-radius: 10px;
    border: 1.5px solid rgba(22, 163, 74, 0.72);
    background: rgba(22, 163, 74, 0.06);
    opacity: 0;
    transform: scale(0.97);
    transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1), left 160ms ease, top 160ms ease, width 160ms ease, height 160ms ease;
  }
  .target-box.is-visible { opacity: 1; transform: scale(1); }
  .target-box.is-guide {
    border-color: rgba(14, 165, 233, 0.85);
    background: rgba(14, 165, 233, 0.07);
  }

  /* Click confirmation ring */
  .hf-ring {
    position: fixed; width: 14px; height: 14px;
    margin-left: -7px; margin-top: -7px;
    border-radius: 999px; pointer-events: none;
    border: 2px solid #22c55e;
    animation: hfRingPop 480ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }
  @keyframes hfRingPop {
    0% { transform: scale(0.35); opacity: 0.95; }
    100% { transform: scale(3.4); opacity: 0; }
  }

  /* Hyperframes Dart Cursor SVG rig (tip sits at SVG origin 0,0) */
  .dc-cursor {
    position: fixed; left: 0; top: 0; width: 0; height: 0;
    pointer-events: none;
    will-change: transform, opacity;
    opacity: 0;
    transition: opacity 180ms ease;
    z-index: 30;
  }
  .dc-cursor.is-visible { opacity: 1; }
  .dc-svg {
    position: absolute; left: -120px; top: -120px;
    width: 240px; height: 240px;
    overflow: visible;
  }
  .dc-outline {
    fill: #ffffff;
    stroke: #ffffff;
    stroke-width: 22;
    stroke-linejoin: round;
  }
  .dc-body {
    fill: #0b0b0c;
    stroke: #0b0b0c;
    stroke-width: 3;
    stroke-linejoin: round;
  }

  /* Hyperframes Agent live-typing status badge */
  .ag-tag {
    position: fixed; left: 0; top: 0;
    display: inline-flex; align-items: center; gap: 6px;
    max-width: 280px;
    padding: 5px 10px 5px 8px;
    border-radius: 7px;
    background: #16a34a;
    border: 1.5px solid rgba(255, 255, 255, 0.28);
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.34);
    color: #ffffff;
    font-size: 12px; line-height: 1.2;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    pointer-events: none;
    z-index: 28;
    opacity: 0;
    will-change: transform, opacity;
    transition: opacity 160ms ease, background 180ms ease;
  }
  .ag-tag.is-visible { opacity: 1; }
  .ag-tag.is-guide { background: #0284c7; }
  .ag-mark { position: relative; width: 12px; height: 12px; flex: none; }
  .ag-dot, .ag-check {
    position: absolute; inset: 0; border-radius: 999px; background: #ffffff;
    transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
  }
  .ag-dot { transform: scale(0.55); }
  .ag-check {
    opacity: 0; transform: scale(0.4);
    display: flex; align-items: center; justify-content: center;
  }
  .ag-tag.is-done .ag-dot { opacity: 0; transform: scale(0.2); }
  .ag-tag.is-done .ag-check { opacity: 1; transform: scale(1); }
  .ag-name { font-weight: 700; color: #ffffff; }
  .ag-sep { color: rgba(255, 255, 255, 0.65); }
  .ag-status { font-weight: 500; color: #ffffff; }
</style>
</head>
<body>
  <div id="stage">
    <div id="targetBox" class="target-box"></div>
    <div class="dc-cursor" id="dcCursor" aria-hidden="true">
      <svg class="dc-svg" id="dcSvg" viewBox="-120 -120 240 240">
        <defs>
          <filter id="dcSmear" x="-100%" y="-100%" width="300%" height="300%" color-interpolation-filters="sRGB">
            <feGaussianBlur id="dcSmearFe" stdDeviation="0 0" />
          </filter>
        </defs>
        <g id="dcSpin">
          <g id="dcHeading" filter="url(#dcSmear)">
            <g id="dcUnheading">
              <g id="dcShape" transform="scale(1.09 1)">
                <polygon class="dc-outline" points="-5,1 -14,82 -11,83 6,64 20,58 34,57 53,62 49,52 0,0" />
                <polygon class="dc-body" points="-5,1 -14,82 -11,83 6,64 20,58 34,57 53,62 49,52 0,0" />
              </g>
            </g>
          </g>
        </g>
      </svg>
    </div>
    <div class="ag-tag" id="agTag">
      <span class="ag-mark">
        <span class="ag-dot"></span>
        <span class="ag-check">
          <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        </span>
      </span>
      <span class="ag-name">OpenSkydive</span>
      <span class="ag-sep">·</span>
      <span class="ag-status" id="agStatus"></span>
    </div>
  </div>
  <script>
    const stage = document.getElementById('stage');
    const targetBox = document.getElementById('targetBox');
    const dcCursor = document.getElementById('dcCursor');
    const dcSvg = document.getElementById('dcSvg');
    const dcSpin = document.getElementById('dcSpin');
    const dcHeading = document.getElementById('dcHeading');
    const dcUnheading = document.getElementById('dcUnheading');
    const dcSmearFe = document.getElementById('dcSmearFe');
    const agTag = document.getElementById('agTag');
    const agStatus = document.getElementById('agStatus');

    const NOSE_DEG = -106;
    const BASE_SCALE = 0.52; // ~55px crisp bold Hyperframes Dart at standard display scale
    const DIVE_KEYS = [[0, 1.35], [0.38, 1.78], [0.78, 1.05], [1, 1]];

    const clamp01 = (u) => (u < 0 ? 0 : u > 1 ? 1 : u);
    const smooth = (u) => { u = clamp01(u); return u * u * (3 - 2 * u); };
    const easeOut3 = (u) => { u = clamp01(u); return 1 - Math.pow(1 - u, 3); };
    const easeInOut2 = (u) => { u = clamp01(u); return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2; };
    const wrap = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
    const arc = (p0, p1, bend, u) => {
      const cx = (p0.x + p1.x) / 2 - (p1.y - p0.y) * bend;
      const cy = (p0.y + p1.y) / 2 + (p1.x - p0.x) * bend;
      const v = 1 - u;
      return { x: v * v * p0.x + 2 * v * u * cx + u * u * p1.x, y: v * v * p0.y + 2 * v * u * cy + u * u * p1.y };
    };
    const keyed = (keys, u) => {
      if (u <= keys[0][0]) return keys[0][1];
      for (let i = 1; i < keys.length; i++) {
        if (u <= keys[i][0]) {
          const a = keys[i - 1], b = keys[i];
          return a[1] + (b[1] - a[1]) * smooth((u - a[0]) / (b[0] - a[0]));
        }
      }
      return keys[keys.length - 1][1];
    };

    let visible = false;
    let curPt = { x: window.innerWidth * 0.5, y: window.innerHeight * 0.5 };
    let flight = null;
    let rafId = null;
    let typeTimer = null;
    let lastLabel = '';

    const typeText = (str) => {
      if (typeTimer) { clearInterval(typeTimer); typeTimer = null; }
      agTag.classList.remove('is-done');
      if (!str) { agStatus.textContent = ''; return; }
      if (str === lastLabel) { agStatus.textContent = str; return; }
      lastLabel = str;
      let i = 0;
      agStatus.textContent = '';
      typeTimer = setInterval(() => {
        i += 1;
        agStatus.textContent = str.slice(0, i);
        if (i >= str.length) { clearInterval(typeTimer); typeTimer = null; }
      }, 24);
    };

    const spawnRing = (x, y, isGuide) => {
      const el = document.createElement('div');
      el.className = 'hf-ring';
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      if (isGuide) el.style.borderColor = '#0ea5e9';
      stage.appendChild(el);
      setTimeout(() => el.remove(), 500);
    };

    const positionAgentTag = (px, py) => {
      const sw = window.innerWidth || 1440;
      const sh = window.innerHeight || 900;
      const tw = agTag.offsetWidth || 168;
      // Hyperframes edge-flip law: flip tag to left of tip near right edge so it never clips
      const flipLeft = px + 26 + tw > sw - 12;
      const tx = flipLeft ? Math.max(10, px - tw - 14) : Math.min(sw - tw - 10, px + 24);
      const ty = Math.min(sh - 38, Math.max(10, py + 24));
      agTag.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0)';
    };

    const renderDart = (p, vx, vy, depth) => {
      const speed = Math.hypot(vx, vy);
      const travelDeg = (Math.atan2(vy, vx) * 180) / Math.PI;
      const steer = smooth((speed - 140) / 880);
      const rotation = steer * wrap(travelDeg - NOSE_DEG);
      const smearUnits = Math.min(18, 0.015 * speed);
      const lift = Math.max(0, depth - 0.9);

      dcCursor.style.transform = 'translate3d(' + p.x.toFixed(2) + 'px,' + p.y.toFixed(2) + 'px,0)';
      dcSvg.style.filter =
        'drop-shadow(0 ' + (3 + 20 * lift).toFixed(1) + 'px ' + (4 + 24 * lift).toFixed(1) +
        'px rgba(0,0,0,' + (0.36 - 0.12 * Math.min(1, lift)).toFixed(3) + '))';
      dcSpin.setAttribute('transform', 'rotate(' + rotation.toFixed(2) + ') scale(' + (depth * BASE_SCALE).toFixed(4) + ')');
      const local = wrap(travelDeg - rotation);
      dcHeading.setAttribute('transform', 'rotate(' + local.toFixed(2) + ')');
      dcUnheading.setAttribute('transform', 'rotate(' + (-local).toFixed(2) + ')');
      dcSmearFe.setAttribute('stdDeviation', smearUnits.toFixed(2) + ' 0');
      positionAgentTag(p.x, p.y);
    };

    const tick = (now) => {
      if (!flight) {
        rafId = null;
        return;
      }
      const dt = now - flight.start;
      const uRaw = clamp01(dt / flight.dur);
      const ease = flight.isDiveEntry ? easeOut3 : easeInOut2;
      const u = ease(uRaw);
      const p = arc(flight.from, flight.to, flight.bend, u);
      const eps = 0.012;
      const pPrev = arc(flight.from, flight.to, flight.bend, ease(clamp01(uRaw - eps)));
      const pNext = arc(flight.from, flight.to, flight.bend, ease(clamp01(uRaw + eps)));
      const dtSec = Math.max(0.001, (2 * eps * flight.dur) / 1000);
      const vx = uRaw >= 1 ? 0 : (pNext.x - pPrev.x) / dtSec;
      const vy = uRaw >= 1 ? 0 : (pNext.y - pPrev.y) / dtSec;

      let depth = flight.isDiveEntry
        ? keyed(DIVE_KEYS, uRaw)
        : 1 + 0.12 * Math.sin(Math.PI * uRaw);

      let keepRunning = true;
      if (uRaw >= 1) {
        if (flight.wantClick && !flight.clicked) {
          flight.clicked = true;
          flight.clickAt = now;
          spawnRing(flight.to.x, flight.to.y, flight.isGuide);
          agTag.classList.add('is-done');
        }
        if (flight.wantClick && flight.clickAt !== null) {
          const sc = now - flight.clickAt;
          if (sc < 90) {
            depth = 1 - 0.22 * (sc / 90);
          } else if (sc < 280) {
            depth = 0.78 + 0.22 * easeOut3((sc - 90) / 190);
          } else {
            depth = 1;
            keepRunning = false;
          }
        } else {
          depth = 1;
          keepRunning = false;
        }
      }

      curPt = p;
      renderDart(p, vx, vy, depth);
      if (keepRunning) {
        rafId = requestAnimationFrame(tick);
      } else {
        flight = null;
        rafId = null;
      }
    };

    const ensureLoop = () => {
      if (!rafId) rafId = requestAnimationFrame(tick);
    };

    window.__OPENTV_CURSOR_UPDATE__ = (cmd) => {
      if (!cmd || cmd.action === 'hide') {
        visible = false;
        flight = null;
        lastLabel = '';
        if (typeTimer) { clearInterval(typeTimer); typeTimer = null; }
        dcCursor.classList.remove('is-visible');
        agTag.classList.remove('is-visible', 'is-done');
        targetBox.classList.remove('is-visible', 'is-guide');
        return;
      }
      const nx = typeof cmd.x === 'number' ? cmd.x : curPt.x;
      const ny = typeof cmd.y === 'number' ? cmd.y : curPt.y;
      const isDiveEntry = !visible;
      const sw = window.innerWidth || 1440;
      const from = isDiveEntry
        ? { x: Math.min(sw + 48, nx + 240), y: Math.max(12, ny - 140) }
        : { x: curPt.x, y: curPt.y };

      visible = true;
      dcCursor.classList.add('is-visible');

      const isGuide = cmd.action === 'guide' || cmd.mode === 'guide';
      agTag.classList.toggle('is-guide', isGuide);
      const label = cmd.label ? String(cmd.label).trim() : '';
      if (label) {
        agTag.classList.add('is-visible');
        typeText(label);
      } else {
        agTag.classList.remove('is-visible');
      }

      if (isGuide && cmd.rect && cmd.rect.width > 0 && cmd.rect.height > 0) {
        targetBox.style.left = cmd.rect.x + 'px';
        targetBox.style.top = cmd.rect.y + 'px';
        targetBox.style.width = cmd.rect.width + 'px';
        targetBox.style.height = cmd.rect.height + 'px';
        targetBox.classList.add('is-visible', 'is-guide');
      } else {
        targetBox.classList.remove('is-visible', 'is-guide');
      }

      const dist = Math.hypot(nx - from.x, ny - from.y);
      const dur = isDiveEntry ? 560 : Math.max(220, Math.min(540, dist * 0.72));
      flight = {
        from,
        to: { x: nx, y: ny },
        bend: isDiveEntry ? 0.2 : (from.x < nx ? -0.18 : 0.18),
        isDiveEntry,
        isGuide,
        wantClick: cmd.action === 'click',
        clicked: false,
        clickAt: null,
        start: performance.now(),
        dur,
      };
      ensureLoop();
    };
  </script>
</body>
</html>`;
}

export function closeCursorOverlayWindow(): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.close();
  }
  overlayWin = null;
  overlayReady = null;
  overlayBounds = null;
}

async function ensureOverlayWindow(
  targetDisplayBounds: { x: number; y: number; width: number; height: number },
  electronApi: CursorOverlayElectronApi,
): Promise<ElectronBrowserWindow> {
  const { BrowserWindow: BW } = electronApi;
  if (overlayWin && !overlayWin.isDestroyed()) {
    if (
      !overlayBounds ||
      overlayBounds.x !== targetDisplayBounds.x ||
      overlayBounds.y !== targetDisplayBounds.y ||
      overlayBounds.width !== targetDisplayBounds.width ||
      overlayBounds.height !== targetDisplayBounds.height
    ) {
      overlayBounds = targetDisplayBounds;
      overlayWin.setBounds(targetDisplayBounds);
    }
    if (overlayReady) await overlayReady;
    return overlayWin;
  }

  overlayBounds = targetDisplayBounds;
  const win = new BW({
    x: targetDisplayBounds.x,
    y: targetDisplayBounds.y,
    width: targetDisplayBounds.width,
    height: targetDisplayBounds.height,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  try {
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    // CRITICAL on macOS: `skipTransformProcessType: true` prevents Electron from
    // flipping the app's ApplicationType from Foreground to UIElement, which would
    // remove the Dock icon and push the main window behind other apps.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  } catch {
    // fail-open: platform-specific workspace/always-on-top flags are best-effort.
  }

  overlayWin = win;
  if (!quitHookAttached) {
    quitHookAttached = true;
    app?.once?.('before-quit', closeCursorOverlayWindow);
  }
  win.on('closed', () => {
    if (overlayWin === win) {
      overlayWin = null;
      overlayReady = null;
      overlayBounds = null;
    }
  });

  const html = buildCursorOverlayHtml();
  overlayReady = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => undefined);
  await overlayReady;
  return win;
}

export async function updateSystemCursorOverlay(
  payload: CursorOverlayPayload,
  mainWindow: ElectronBrowserWindow | null,
  electronApi: CursorOverlayElectronApi = { BrowserWindow, screen },
): Promise<void> {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (payload.action === 'hide') {
    if (overlayWin && !overlayWin.isDestroyed()) {
      void overlayWin.webContents
        .executeJavaScript('window.__OPENTV_CURSOR_UPDATE__ && window.__OPENTV_CURSOR_UPDATE__({action:"hide"}); true;')
        .catch(() => { /* fail-open: overlay window may already be closing */ });
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (overlayWin && !overlayWin.isDestroyed()) overlayWin.hide();
      }, 220);
    }
    return;
  }

  const contentBounds =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow.getContentBounds() : null;
  const isViewport = payload.space !== 'screen' && Boolean(contentBounds);
  const screenX = isViewport && contentBounds ? contentBounds.x + (payload.x ?? 0) : (payload.x ?? 0);
  const screenY = isViewport && contentBounds ? contentBounds.y + (payload.y ?? 0) : (payload.y ?? 0);

  const display = electronApi.screen.getDisplayNearestPoint({
    x: Math.round(screenX),
    y: Math.round(screenY),
  }) ?? electronApi.screen.getPrimaryDisplay();
  const bounds = display.bounds;

  const win = await ensureOverlayWindow(bounds, electronApi);
  if (win.isDestroyed()) return;

  const localX = screenX - bounds.x;
  const localY = screenY - bounds.y;
  const localRect = payload.rect
    ? {
        x: (isViewport && contentBounds ? contentBounds.x + payload.rect.x : payload.rect.x) - bounds.x,
        y: (isViewport && contentBounds ? contentBounds.y + payload.rect.y : payload.rect.y) - bounds.y,
        width: payload.rect.width,
        height: payload.rect.height,
      }
    : undefined;

  if (!win.isVisible()) {
    win.showInactive();
  }
  win.moveTop?.();

  const wirePayload = {
    action: payload.action,
    x: localX,
    y: localY,
    label: payload.label,
    mode: payload.mode,
    rect: localRect,
  };
  await win.webContents
    .executeJavaScript(
      `window.__OPENTV_CURSOR_UPDATE__ && window.__OPENTV_CURSOR_UPDATE__(${JSON.stringify(wirePayload)}); true;`,
    )
    .catch(() => { /* fail-open: overlay renderer may reload or close mid-frame */ });

  const autoHideMs = typeof payload.autoHideMs === 'number' ? payload.autoHideMs : 3200;
  if (autoHideMs > 0) {
    hideTimer = setTimeout(() => {
      hideTimer = null;
      void updateSystemCursorOverlay({ action: 'hide' }, mainWindow, electronApi);
    }, autoHideMs);
  }
}
