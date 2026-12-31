import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as THREE from 'three';
import { createCanvasSaves } from '../web/src/store/canvasSaves.ts';
import { disposeObject3D, viewportFrames } from '../web/src/utils/viewport3d.ts';

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(import.meta.dirname, '..', relPath), 'utf8');
}

function createFakeDom() {
  const docTarget = new EventTarget();
  const canvasTarget = new EventTarget();
  const listenerCounts = {
    canvasAdded: new Map<string, number>(),
    canvasRemoved: new Map<string, number>(),
    docAdded: new Map<string, number>(),
    docRemoved: new Map<string, number>(),
  };

  const track = (map: Map<string, number>, type: string) => {
    map.set(type, (map.get(type) ?? 0) + 1);
  };

  const fakeDoc = {
    hidden: false,
    addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      track(listenerCounts.docAdded, type);
      docTarget.addEventListener(type, cb);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      track(listenerCounts.docRemoved, type);
      docTarget.removeEventListener(type, cb);
    },
  };

  const fakeCanvas = {
    addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      track(listenerCounts.canvasAdded, type);
      canvasTarget.addEventListener(type, cb);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      track(listenerCounts.canvasRemoved, type);
      canvasTarget.removeEventListener(type, cb);
    },
    dispatch(event: Event) {
      return canvasTarget.dispatchEvent(event);
    },
  };

  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  const raf = (cb: FrameRequestCallback) => {
    const id = nextId++;
    queued.set(id, cb);
    return id;
  };
  const caf = (id: number) => {
    queued.delete(id);
  };
  const flushFrames = () => {
    const batch = [...queued.entries()];
    queued.clear();
    for (const [, cb] of batch) cb(0);
  };

  return { fakeDoc, fakeCanvas, listenerCounts, queued, raf, caf, flushFrames };
}

test('viewportFrames handles webglcontextlost/restored and removes both listeners on dispose', () => {
  const dom = createFakeDom();
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  Object.defineProperty(globalThis, 'document', { value: dom.fakeDoc, configurable: true });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: dom.raf, configurable: true });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: dom.caf, configurable: true });

  try {
    let draws = 0;
    let lostCalls = 0;
    let restoredCalls = 0;
    let isLost = false;
    const frames = viewportFrames(
      dom.fakeCanvas as unknown as HTMLCanvasElement,
      () => {
        if (isLost) return;
        draws += 1;
      },
      {
        onContextLost: () => {
          isLost = true;
          lostCalls += 1;
        },
        onContextRestored: () => {
          isLost = false;
          restoredCalls += 1;
        },
      },
    );

    assert.equal(dom.listenerCounts.canvasAdded.get('webglcontextlost'), 1);
    assert.equal(dom.listenerCounts.canvasAdded.get('webglcontextrestored'), 1);
    assert.equal(dom.listenerCounts.docAdded.get('visibilitychange'), 1);
    assert.equal(dom.queued.size, 1);

    // Context loss must preventDefault, cancel queued frame, and invoke onContextLost.
    const lostEvent = new Event('webglcontextlost', { cancelable: true });
    dom.fakeCanvas.dispatch(lostEvent);
    assert.equal(lostEvent.defaultPrevented, true);
    assert.equal(lostCalls, 1);
    assert.equal(dom.queued.size, 0);

    // Invalidating while lost should not render.
    frames.invalidate();
    dom.flushFrames();
    assert.equal(draws, 0);

    // Context restore clears lost state and schedules a redraw.
    dom.fakeCanvas.dispatch(new Event('webglcontextrestored'));
    assert.equal(restoredCalls, 1);
    assert.equal(dom.queued.size, 1);
    dom.flushFrames();
    assert.equal(draws, 1);

    // Cleanup removes both WebGL listeners and visibilitychange.
    frames.dispose();
    assert.equal(dom.listenerCounts.canvasRemoved.get('webglcontextlost'), 1);
    assert.equal(dom.listenerCounts.canvasRemoved.get('webglcontextrestored'), 1);
    assert.equal(dom.listenerCounts.docRemoved.get('visibilitychange'), 1);

    const afterDisposeLost = new Event('webglcontextlost', { cancelable: true });
    dom.fakeCanvas.dispatch(afterDisposeLost);
    dom.fakeCanvas.dispatch(new Event('webglcontextrestored'));
    dom.flushFrames();
    assert.equal(afterDisposeLost.defaultPrevented, false);
    assert.equal(lostCalls, 1);
    assert.equal(restoredCalls, 1);
    assert.equal(draws, 1);
  } finally {
    Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRaf, configurable: true });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCaf, configurable: true });
  }
});

test('disposeObject3D disposes shadowFloor geometry and material cleanly', () => {
  const geometry = new THREE.PlaneGeometry(40, 40);
  const material = new THREE.ShadowMaterial({ opacity: 0.32 });
  const shadowFloor = new THREE.Mesh(geometry, material);

  let geomDisposed = 0;
  let matDisposed = 0;
  geometry.addEventListener('dispose', () => { geomDisposed += 1; });
  material.addEventListener('dispose', () => { matDisposed += 1; });

  disposeObject3D(shadowFloor);
  assert.equal(geomDisposed, 1);
  assert.equal(matDisposed, 1);
});

test('Director3DViewport wires context-loss guards, shadow refresh, listener cleanup, and shadowFloor disposal', () => {
  const src = readRepoFile('web/src/components/workbenches/director3d/Director3DViewport.tsx');

  assert.match(src, /const \[contextLost, setContextLost\] = useState\(false\);/);
  assert.match(src, /onContextLost:\s*\(\)\s*=>\s*\{\s*isContextLost = true;\s*engineRef\.current\?\.cancelAnim\(\);\s*setContextLost\(true\);/);
  assert.match(src, /onContextRestored:\s*\(\)\s*=>\s*\{\s*isContextLost = false;\s*renderer\.shadowMap\.needsUpdate = true;\s*setContextLost\(false\);/);
  assert.match(src, /const renderViewport = \(\) => \{\s*if \(isContextLost\) return;/);
  assert.match(src, /function animate\(\) \{\s*if \(isContextLost\) return;/);
  assert.match(src, /if \(!engine \|\| engine\.isContextLost\(\)\) return null;/);
  assert.equal(src.match(/if \(!engine \|\| engine\.isContextLost\(\)\) return null;/g)?.length, 2);
  assert.match(src, /disposeObject3D\(shadowFloor\);/);
  assert.ok(
    src.indexOf('frames.dispose();') < src.indexOf('renderer.forceContextLoss();'),
    'frames.dispose() must run before renderer.forceContextLoss() on unmount',
  );
  assert.match(src, /\{\(webglError \|\| contextLost\) && \(/);
});

test('Director3DWorkbench flushes unsaved changes on Esc/close and surfaces preset load errors', async () => {
  const src = readRepoFile('web/src/components/workbenches/director3d/Director3DWorkbench.tsx');

  // Esc and X close button both route through handleClose (no raw closeModal bypass).
  assert.match(src, /if \(e\.key === 'Escape'\) \{[\s\S]*?void handleClose\(\); return;/);
  assert.match(src, /onClick=\{\(\) => void handleClose\(\)\}/);
  assert.doesNotMatch(src, /if \(e\.key === 'Escape'\) \{[\s\S]*?closeModal\(\)/);
  assert.doesNotMatch(src, /onClick=\{closeModal\}/);
  assert.match(src, /await st\.canvasSaves\.flush\(key, \{ resetFailures: true \}\);/);
  assert.match(src, /if \(st\.canvasSaves\.hasUnsavedChanges\(key\)\) \{ pushToast\(saveFailedText, 'error'\); return; \}/);

  // Preset fetch error must not be silently swallowed and must set alert state + toast.
  assert.doesNotMatch(src, /listScultaPresets\(\)[\s\S]*?\.catch\(\(\) => \{\s*\}\)/);
  assert.match(src, /setPresetLoadError\(msg\);\s*pushToast\(msg, 'error'\);/);
  assert.match(src, /role="alert" data-testid="d3d-preset-load-error"/);
  assert.match(src, /i18n\.agentFeedback\.modelsFailed/);
  assert.match(src, /i18n\.editorSave\.failed/);

  // Exercise the real canvasSaves flush contract used by handleClose.
  const saves = createCanvasSaves();
  try {
    let savedCount = 0;
    let shouldFail = false;
    const key = 'proj-1::canvas-1';

    saves.enqueue(key, async () => {
      await Promise.resolve();
      if (shouldFail) throw new Error('disk full');
      savedCount += 1;
    });
    assert.equal(saves.hasUnsavedChanges(key), true);
    await saves.flush(key, { resetFailures: true });
    assert.equal(savedCount, 1);
    assert.equal(saves.hasUnsavedChanges(key), false);

    shouldFail = true;
    saves.enqueue(key, async () => {
      await Promise.resolve();
      if (shouldFail) throw new Error('disk full');
      savedCount += 1;
    });
    await saves.flush(key, { resetFailures: true });
    assert.equal(saves.hasUnsavedChanges(key), true);
    assert.equal(saves.statusFor(key), 'error');
  } finally {
    saves.cancelAll?.();
  }
});
