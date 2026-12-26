import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pickAdaptVideoModel, sanitizeAdaptVideoModel } from '../server/remake/adapt-models.ts';
import { viewportFrames } from '../web/src/utils/viewport3d.ts';

test('D-6: viewportFrames handles webglcontextlost via preventDefault and restores via webglcontextrestored', () => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const docListeners = new Map<string, Set<EventListener>>();
  const canvasListeners = new Map<string, Set<EventListener>>();
  let draws = 0;
  let lostCount = 0;
  let restoredCount = 0;

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      hidden: false,
      addEventListener: (type: string, fn: EventListener) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => docListeners.get(type)?.delete(fn),
    },
  });
  let rafId = 0;
  const rafQueue = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof cancelAnimationFrame;

  const fakeCanvas = {
    addEventListener: (type: string, fn: EventListener) => {
      if (!canvasListeners.has(type)) canvasListeners.set(type, new Set());
      canvasListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => canvasListeners.get(type)?.delete(fn),
  } as unknown as HTMLCanvasElement;

  try {
    const handle = viewportFrames(fakeCanvas, () => { draws += 1; }, {
      onContextLost: () => { lostCount += 1; },
      onContextRestored: () => { restoredCount += 1; },
    });
    assert.equal(canvasListeners.get('webglcontextlost')?.size, 1);
    assert.equal(canvasListeners.get('webglcontextrestored')?.size, 1);

    let prevented = false;
    for (const fn of canvasListeners.get('webglcontextlost') ?? []) {
      fn({ preventDefault: () => { prevented = true; } } as unknown as Event);
    }
    assert.equal(prevented, true);
    assert.equal(lostCount, 1);
    assert.equal(rafQueue.size, 0);

    for (const fn of canvasListeners.get('webglcontextrestored') ?? []) {
      fn({} as Event);
    }
    assert.equal(restoredCount, 1);
    assert.equal(rafQueue.size, 1);
    for (const cb of rafQueue.values()) cb(0);
    assert.equal(draws, 1);

    handle.dispose();
    assert.equal(canvasListeners.get('webglcontextlost')?.size, 0);
    assert.equal(canvasListeners.get('webglcontextrestored')?.size, 0);
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test('C-P1-5 / D-5 / D-7 / D-10 / A-9 / A-2: Canvas shortcuts, Remake scope/prefs/fallback, Retake Aiapbot, and Director3D Escape guards', async () => {
  const [canvasSrc, lightboxSrc, rootSrc, stageSrc, studioSrc, adaptSrc, retakeSrc, d3dSrc] = await Promise.all([
    readFile('web/src/components/canvas/CanvasWorkspace.tsx', 'utf8'),
    readFile('web/src/components/canvas/MediaLightbox.tsx', 'utf8'),
    readFile('web/src/layouts/RootLayout.tsx', 'utf8'),
    readFile('web/src/components/remake/AdaptProductionStage.tsx', 'utf8'),
    readFile('web/src/components/remake/AdaptStudio.tsx', 'utf8'),
    readFile('server/remake/adapt.ts', 'utf8'),
    readFile('server/remake/retake.ts', 'utf8'),
    readFile('web/src/components/workbenches/director3d/Director3DWorkbench.tsx', 'utf8'),
  ]);
  assert.match(canvasSrc, /closest\('button, a\[href\], \[role="button"\]/);
  assert.match(lightboxSrc, /e\.key === 'Delete' \|\| e\.key === 'Backspace'/);
  assert.match(rootSrc, /route !== 'workspace' \|\| modal \|\| isEditable/);
  assert.match(stageSrc, /displayedAccount\?\.signedIn \? displayedAccount\.accountScope : 'local'/);
  assert.match(stageSrc, /catalog\.videoModel\.find\(/);
  assert.doesNotMatch(studioSrc, /\[analysis\?\.id, activeRunId, draft\?\.adaptedTitle, workflow\?\.projectId\]/);
  assert.match(studioSrc, /const reqToken = \+\+sessionRequestRef\.current;/);
  assert.match(adaptSrc, /maasOnly \? '' : 'opendesign:nano-banana-3'/);
  assert.match(retakeSrc, /productionSequence\(canvas, allowAiapbot\)/);
  assert.match(retakeSrc, /expectedProviderId = allowAiapbot && model\.startsWith\('lf\/'\) \? 'aiapbot' : 'opendesign-account'/);
  assert.match(d3dSrc, /if \(isTyping \|\| e\.defaultPrevented \|\| document\.querySelector\('\[role="menu"/);
  assert.match(rootSrc, /e\.key === 'Escape' && !isEditable && !e\.defaultPrevented && !document\.querySelector\('\[role="menu"/);

  // R2 P1: pickAdaptVideoModel & sanitizeAdaptVideoModel never leak opendesign:* in maasOnly even with empty catalog.
  assert.equal(pickAdaptVideoModel('short-drama', [], undefined, true), 'lf/minimax-h3');
  assert.equal(pickAdaptVideoModel('comic-drama', [], 'opendesign:happywan', true), 'lf/minimax-h3');
  assert.equal(sanitizeAdaptVideoModel('opendesign:happywan', true), undefined);
  assert.equal(sanitizeAdaptVideoModel('lf/minimax-h3', true), 'lf/minimax-h3');
  assert.equal(sanitizeAdaptVideoModel('opendesign:happywan', false), 'opendesign:happywan');
});
