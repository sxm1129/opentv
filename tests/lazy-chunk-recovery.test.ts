import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { launchBrowser } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  installVitePreloadErrorHandler,
  isChunkLoadError,
  isCssPreloadError,
  isOptionalTrackingChunkError,
  lazyWithRetry,
  loadModuleWithRetry,
  resetChunkRecoveryRuntime,
  resetFailedLazyModuleForError,
  resetFailedLazyModules,
  runOptionalImport,
  tryRecoverFromChunkError,
  type EventTargetLike,
  type PreloadErrorEventLike,
  type StorageLike,
} from '../web/src/utils/lazyWithRetry.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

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

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function createMockEventTarget(): EventTargetLike & {
  dispatch: (type: string, event: PreloadErrorEventLike) => void;
} {
  const listeners = new Map<string, Set<(event: PreloadErrorEventLike) => void>>();
  return {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, event) {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
  };
}

function renderLazyComponent(
  Component: React.ComponentType<any>,
): Promise<{ errors: Error[]; html: string }> {
  return new Promise((resolve, reject) => {
    const errors: Error[] = [];
    let html = '';
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        html += String(chunk);
        callback();
      },
    });
    sink.on('error', reject);
    sink.on('finish', () => resolve({ errors, html }));
    const stream = renderToPipeableStream(
      React.createElement(
        React.Suspense,
        { fallback: React.createElement('div', null, 'loading') },
        React.createElement(Component),
      ),
      {
        onError(error) {
          errors.push(error instanceof Error ? error : new Error(String(error)));
        },
        onShellError(error) {
          reject(error);
        },
      },
    );
    stream.pipe(sink);
  });
}

describe('OPEND-7125: Lazy chunk retry & preload error recovery', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    resetChunkRecoveryRuntime();
  });

  after(async () => {
    resetChunkRecoveryRuntime();
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('classifies browser/Vite chunk, CSS preload, and optional tracking errors accurately', () => {
    assert.equal(isChunkLoadError(Object.assign(new Error('boom'), { name: 'ChunkLoadError' })), true);
    assert.equal(
      isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:41736/assets/CommunityPage-abc.js')),
      true,
    );
    assert.equal(isChunkLoadError(new Error('Importing a module script failed.')), true);
    assert.equal(isChunkLoadError(new Error('error loading dynamically imported module: /assets/x.js')), true);
    assert.equal(isChunkLoadError(new Error('Unable to preload CSS for /assets/CanvasPage-abc.css')), true);
    assert.equal(isChunkLoadError(new Error('Loading chunk 42 failed')), true);
    assert.equal(
      isChunkLoadError(new Error('Failed to load module script: Expected a JavaScript-or-Wasm module script')),
      true,
    );

    assert.equal(isCssPreloadError(new Error('Unable to preload CSS for /assets/SettingsCenter-abc.css')), true);
    assert.equal(isCssPreloadError(new Error('Loading CSS chunk 4 failed')), true);
    assert.equal(isCssPreloadError(new TypeError('Failed to fetch dynamically imported module: /assets/a.js')), false);

    assert.equal(
      isOptionalTrackingChunkError(new TypeError('Failed to fetch dynamically imported module: /assets/vendor-tracking-abc.js')),
      true,
    );
    assert.equal(
      isOptionalTrackingChunkError(new TypeError('Failed to fetch dynamically imported module: /assets/CommunityPage-abc.js')),
      false,
    );

    assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')")), false);
    assert.equal(isChunkLoadError(new ReferenceError('foo is not defined')), false);
    assert.equal(isChunkLoadError(new Error('Unexpected API validation error')), false);
    assert.equal(isChunkLoadError(null), false);
    assert.equal(isChunkLoadError(undefined), false);
  });

  it('retries transient dynamic import failure and recovers seamlessly without reloading', async () => {
    const storage = createMemoryStorage();
    const delays: number[] = [];
    let attempts = 0;
    let reloadCount = 0;

    const loaded = await loadModuleWithRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError(
            'Failed to fetch dynamically imported module: http://127.0.0.1:41736/assets/CommunityPage-abc.js',
          );
        }
        return { default: 'CommunityPageComponent' };
      },
      {
        storage,
        retryDelaysMs: [150, 350],
        delay: async (ms) => {
          delays.push(ms);
        },
        reload: () => {
          reloadCount += 1;
        },
      },
    );

    assert.deepEqual(loaded, { default: 'CommunityPageComponent' });
    assert.equal(attempts, 2);
    assert.deepEqual(delays, [150]);
    assert.equal(reloadCount, 0);
    assert.equal(storage.map.size, 0);
  });

  it('escalates CSS preload errors directly to guarded reload without in-place retries', async () => {
    const storage = createMemoryStorage();
    const delays: number[] = [];
    let attempts = 0;
    let reloadCount = 0;

    await assert.rejects(
      loadModuleWithRetry(
        async () => {
          attempts += 1;
          throw new Error('Unable to preload CSS for /assets/SettingsCenter-old.css');
        },
        {
          storage,
          retryDelaysMs: [200, 500],
          reloadFallbackMs: 0,
          delay: async (ms) => {
            delays.push(ms);
          },
          getPath: () => '/settings',
          reload: () => {
            reloadCount += 1;
          },
        },
      ),
      /Unable to preload CSS/,
    );

    // Must not re-invoke Vite's __vitePreload (which marks failed CSS deps in `seen[dep]` and skips them).
    assert.equal(attempts, 1);
    assert.equal(reloadCount, 1);
    assert.deepEqual(delays, [0]);
  });

  it('fails fast on non-chunk errors without retrying or reloading', async () => {
    const storage = createMemoryStorage();
    let attempts = 0;
    let reloadCount = 0;

    await assert.rejects(
      loadModuleWithRetry(
        async () => {
          attempts += 1;
          throw new ReferenceError('broken module evaluation');
        },
        {
          storage,
          retryDelaysMs: [100, 200],
          delay: async () => undefined,
          reload: () => {
            reloadCount += 1;
          },
        },
      ),
      /broken module evaluation/,
    );

    assert.equal(attempts, 1);
    assert.equal(reloadCount, 0);
    assert.equal(storage.map.size, 0);
  });

  it('guards stale chunk reload with sessionStorage TTL and prevents reload loops', async () => {
    const storage = createMemoryStorage();
    let currentTime = 1_000_000;
    let reloadCount = 0;
    let attempts = 0;

    const staleImport = async () => {
      attempts += 1;
      throw new TypeError(
        'Failed to fetch dynamically imported module: http://127.0.0.1:41736/assets/CommunityPage-old.js',
      );
    };

    // First stale-chunk failure exhausts retries and triggers ONE controlled reload.
    await assert.rejects(
      loadModuleWithRetry(staleImport, {
        storage,
        cooldownMs: 30_000,
        retryDelaysMs: [10, 20],
        reloadFallbackMs: 0,
        delay: async () => undefined,
        now: () => currentTime,
        getPath: () => '/featured',
        reload: () => {
          reloadCount += 1;
        },
      }),
      /Failed to fetch dynamically imported module/,
    );

    assert.equal(attempts, 3);
    assert.equal(reloadCount, 1);
    const guardRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    assert.ok(guardRaw);
    assert.equal(JSON.parse(guardRaw).path, '/featured');

    // Simulate a fresh page runtime right after that reload (sessionStorage persists).
    resetChunkRecoveryRuntime();
    currentTime += 5_000;
    attempts = 0;

    await assert.rejects(
      loadModuleWithRetry(staleImport, {
        storage,
        cooldownMs: 30_000,
        retryDelaysMs: [10, 20],
        reloadFallbackMs: 0,
        delay: async () => undefined,
        now: () => currentTime,
        getPath: () => '/featured',
        reload: () => {
          reloadCount += 1;
        },
      }),
      /Failed to fetch dynamically imported module/,
    );

    // Still failed after reload within TTL -> MUST NOT reload again.
    assert.equal(attempts, 3);
    assert.equal(reloadCount, 1);

    // Once TTL expires (new deployment later), a fresh controlled reload is allowed again.
    resetChunkRecoveryRuntime();
    currentTime += 31_000;

    assert.equal(
      tryRecoverFromChunkError(new Error('Loading chunk 9 failed'), {
        storage,
        cooldownMs: 30_000,
        now: () => currentTime,
        getPath: () => '/featured',
        reload: () => {
          reloadCount += 1;
        },
      }),
      true,
    );
    assert.equal(reloadCount, 2);
  });

  it('fails safe without reloading when sessionStorage or location.reload is unavailable', () => {
    let reloadCount = 0;
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('SecurityError');
      },
    };

    assert.equal(
      tryRecoverFromChunkError(new Error('Failed to fetch dynamically imported module: /x.js'), {
        storage: throwingStorage,
        reload: () => {
          reloadCount += 1;
        },
      }),
      false,
    );
    assert.equal(
      tryRecoverFromChunkError(new Error('Failed to fetch dynamically imported module: /x.js'), {
        storage: null,
        reload: () => {
          reloadCount += 1;
        },
      }),
      false,
    );
    // In Node (no window.location.reload) without custom reload override -> returns false without writing guard.
    const memoryStorage = createMemoryStorage();
    assert.equal(
      tryRecoverFromChunkError(new Error('Failed to fetch dynamically imported module: /x.js'), {
        storage: memoryStorage,
      }),
      false,
    );
    assert.equal(memoryStorage.map.size, 0);
    assert.equal(reloadCount, 0);
  });

  it('coordinates vite:preloadError for managed retries, optional tracking imports, and unmanaged preload errors', async () => {
    const target = createMockEventTarget();
    const storage = createMemoryStorage();
    let currentTime = 2_000_000;
    let reloadCount = 0;

    const cleanup = installVitePreloadErrorHandler({
      target,
      storage,
      cooldownMs: 30_000,
      now: () => currentTime,
      getPath: () => '/featured',
      reload: () => {
        reloadCount += 1;
      },
    });

    try {
      // 1. Managed transient failure dispatches vite:preloadError during attempt 1,
      //    must NOT trigger reload and must NOT preventDefault so retry catches it.
      let attempts = 0;
      let preventedOnManaged = false;
      const mod = await loadModuleWithRetry(
        async () => {
          attempts += 1;
          if (attempts === 1) {
            const err = new TypeError('Failed to fetch dynamically imported module: /assets/CommunityPage-1.js');
            target.dispatch('vite:preloadError', {
              payload: err,
              preventDefault: () => {
                preventedOnManaged = true;
              },
            });
            throw err;
          }
          return { default: 'Recovered' };
        },
        {
          storage,
          retryDelaysMs: [0],
          delay: async () => undefined,
          now: () => currentTime,
          reload: () => {
            reloadCount += 1;
          },
        },
      );
      assert.deepEqual(mod, { default: 'Recovered' });
      assert.equal(attempts, 2);
      assert.equal(preventedOnManaged, false);
      assert.equal(reloadCount, 0);

      // 2. Optional tracking imports (runOptionalImport or vendor-tracking payload) NEVER trigger reload.
      let preventedOptional = false;
      await assert.rejects(
        runOptionalImport(async () => {
          const err = new TypeError('Failed to fetch dynamically imported module: /assets/vendor-tracking-abc.js');
          target.dispatch('vite:preloadError', {
            payload: err,
            preventDefault: () => {
              preventedOptional = true;
            },
          });
          throw err;
        }),
        /vendor-tracking/,
      );
      assert.equal(preventedOptional, false);
      assert.equal(reloadCount, 0);
      assert.equal(storage.map.size, 0);

      let preventedTrackingUnmanaged = false;
      target.dispatch('vite:preloadError', {
        payload: new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1/assets/vendor-tracking-xyz.js'),
        preventDefault: () => {
          preventedTrackingUnmanaged = true;
        },
      });
      assert.equal(preventedTrackingUnmanaged, false);
      assert.equal(reloadCount, 0);
      assert.equal(storage.map.size, 0);

      // 3. Unmanaged vite:preloadError triggers ONE reload and calls preventDefault.
      let prevented1 = false;
      target.dispatch('vite:preloadError', {
        payload: new Error('Unable to preload CSS for /assets/CanvasPage-old.css'),
        preventDefault: () => {
          prevented1 = true;
        },
      });
      assert.equal(prevented1, true);
      assert.equal(reloadCount, 1);

      // 4. Second unmanaged vite:preloadError within TTL does NOT reload and does NOT swallow error.
      resetChunkRecoveryRuntime();
      currentTime += 3_000;
      let prevented2 = false;
      target.dispatch('vite:preloadError', {
        payload: new Error('Unable to preload CSS for /assets/CanvasPage-old.css'),
        preventDefault: () => {
          prevented2 = true;
        },
      });
      assert.equal(prevented2, false);
      assert.equal(reloadCount, 1);

      // 5. Non-chunk payload never reloads or calls preventDefault even after TTL expires.
      resetChunkRecoveryRuntime();
      currentTime += 40_000;
      let preventedNonChunk = false;
      target.dispatch('vite:preloadError', {
        payload: new TypeError('ordinary module bug'),
        preventDefault: () => {
          preventedNonChunk = true;
        },
      });
      assert.equal(preventedNonChunk, false);
      assert.equal(reloadCount, 1);
    } finally {
      cleanup();
    }
  });

  it('keeps silent preload failures from poisoning lazyWithRetry', async () => {
    const storage = createMemoryStorage();
    let calls = 0;
    let shouldFail = true;
    const Dummy = () => null;

    const LazyDummy = lazyWithRetry(
      async () => {
        calls += 1;
        if (shouldFail) {
          throw new TypeError('Failed to fetch dynamically imported module: /assets/Dummy.js');
        }
        return { default: Dummy };
      },
      {
        name: 'Dummy',
        storage,
        allowReload: false,
        retryDelaysMs: [0],
        delay: async () => undefined,
      },
    );

    // Silent preload failure must not throw or poison cache.
    await LazyDummy.preload();
    assert.equal(calls, 1);

    // Subsequent preload after recovery resolves cleanly.
    shouldFail = false;
    await LazyDummy.preload();
    assert.equal(calls, 2);

    // Once resolved, preload is a no-op and does not re-import.
    await LazyDummy.preload();
    assert.equal(calls, 2);
  });

  it('poisons CSS preload failures from silent preload and escalates later interactive render to guarded reload', async () => {
    const storage = createMemoryStorage();
    let currentPath = '/';
    let currentTime = 5_000_000;
    let calls = 0;
    let reloadCount = 0;
    const Dummy = () => null;

    const LazyDummy = lazyWithRetry(
      async () => {
        calls += 1;
        throw new Error('Unable to preload CSS for /assets/SettingsCenter-old.css');
      },
      {
        name: 'CssPoisonDummy',
        storage,
        cooldownMs: 30_000,
        retryDelaysMs: [100, 200],
        reloadFallbackMs: 0,
        delay: async () => undefined,
        getPath: () => currentPath,
        now: () => currentTime,
        reload: () => {
          reloadCount += 1;
        },
      },
    );

    // Silent preload records the CSS poison without reloading or throwing.
    await LazyDummy.preload();
    assert.equal(calls, 1);
    assert.equal(reloadCount, 0);
    assert.equal(storage.map.size, 0);

    // Later interactive render must NOT call importer() again (Vite's `seen[dep]` would skip the
    // CSS fetch and resolve JS unstyled); it must escalate poisonedCssError to one guarded reload.
    currentPath = '/settings';
    const firstRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 1, 'Interactive render must not re-invoke importer after silent CSS preload failure');
    assert.equal(reloadCount, 1, 'Expected one guarded reload for poisoned CSS preload error');
    assert.ok(firstRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));
    const guardRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    assert.ok(guardRaw);
    assert.equal(JSON.parse(guardRaw).path, '/settings');

    // Automatic failed-loader reset (Retry flow) within cooldown must keep the CSS poison sticky,
    // avoid re-calling importer(), and throw to the boundary without a second reload.
    currentTime += 5_000;
    resetFailedLazyModules();
    const secondRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 1, 'Retry after automatic reset must not re-invoke importer while CSS is poisoned');
    assert.equal(reloadCount, 1, 'Cooldown must prevent a second guarded reload');
    assert.ok(secondRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));

    // Manual explicit reset can clear the poison for tests/recovery paths.
    LazyDummy.reset();
    currentTime += 31_000;
    const thirdRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 2, 'Manual reset should allow importer to run again');
    assert.equal(reloadCount, 2, 'After cooldown a fresh guarded reload is allowed');
    assert.ok(thirdRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));
  });

  it('poisons interactive CSS preload failures while reload cooldown is active', async () => {
    const storage = createMemoryStorage();
    const currentPath = '/settings';
    let currentTime = 9_000_000;
    let calls = 0;
    let reloadCount = 0;
    const Dummy = () => null;
    storage.setItem(
      CHUNK_RELOAD_STORAGE_KEY,
      JSON.stringify({ path: '/settings', timestamp: currentTime }),
    );

    const LazyDummy = lazyWithRetry(
      async () => {
        calls += 1;
        throw new Error('Unable to preload CSS for /assets/SettingsCenter-old.css');
      },
      {
        name: 'InteractiveCssPoisonDummy',
        storage,
        cooldownMs: 30_000,
        retryDelaysMs: [100, 200],
        reloadFallbackMs: 0,
        delay: async () => undefined,
        getPath: () => currentPath,
        now: () => currentTime,
        reload: () => {
          reloadCount += 1;
        },
      },
    );

    // Interactive CSS failure during an active reload cooldown must poison the CSS state even
    // though the guarded reload is suppressed.
    const firstRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 1);
    assert.equal(reloadCount, 0, 'Active cooldown must suppress the guarded reload');
    assert.ok(firstRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));

    // Retry / automatic failed-loader reset within cooldown must keep CSS poison sticky and
    // must NOT re-invoke importer() (Vite's `seen[dep]` would skip CSS and render unstyled).
    currentTime += 5_000;
    resetFailedLazyModuleForError(firstRender.errors[0]);
    const secondRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 1, 'Retry after cooldown-blocked CSS failure must not re-invoke importer');
    assert.equal(reloadCount, 0, 'Cooldown must continue suppressing reload on Retry');
    assert.ok(secondRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));

    // Once the cooldown expires, Retry escalates to a single guarded reload without calling importer().
    currentTime += 31_000;
    resetFailedLazyModules();
    const thirdRender = await renderLazyComponent(LazyDummy);
    assert.equal(calls, 1, 'Poisoned CSS failure must still not re-invoke importer after cooldown');
    assert.equal(reloadCount, 1, 'Expected exactly one guarded reload after cooldown expiry');
    assert.ok(thirdRender.errors.some((error) => /Unable to preload CSS/.test(error.message)));
  });

  it('refreshes the active start path when a silent preload is promoted to interactive on another route', async () => {
    const storage = createMemoryStorage();
    let currentPath = '/featured';
    let calls = 0;
    let reloadCount = 0;
    const Dummy = () => null;
    let rejectImport: (error: Error) => void = () => undefined;
    const importPromise = new Promise<{ default: typeof Dummy }>((_resolve, reject) => {
      rejectImport = reject;
    });

    const LazyDummy = lazyWithRetry(
      () => {
        calls += 1;
        return importPromise;
      },
      {
        name: 'SharedRouteDummy',
        storage,
        cooldownMs: 30_000,
        retryDelaysMs: [],
        reloadFallbackMs: 0,
        delay: async () => undefined,
        getPath: () => currentPath,
        now: () => 7_000_000,
        reload: () => {
          reloadCount += 1;
        },
      },
    );

    // Hover preload starts while the user is still on /featured.
    const preloadPromise = LazyDummy.preload();
    assert.equal(calls, 1);

    // User navigates to /challenge before the chunk resolves; the interactive render promotes
    // the pending silent preload and must refresh the active start path to /challenge.
    currentPath = '/challenge';
    const renderPromise = renderLazyComponent(LazyDummy);
    await new Promise((resolve) => setImmediate(resolve));
    rejectImport(new TypeError('Failed to fetch dynamically imported module: /assets/CommunityPage-old.js'));

    const rendered = await renderPromise;
    await preloadPromise;

    assert.equal(calls, 1);
    assert.equal(reloadCount, 1, 'Promoted preload failure must trigger a guarded reload on the new route');
    assert.ok(rendered.errors.some((error) => /Failed to fetch dynamically imported module/.test(error.message)));
    const guardRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    assert.ok(guardRaw);
    assert.equal(JSON.parse(guardRaw).path, '/challenge');
  });

  it('verifies transient retry, fiber preservation, CSS preload reload, stale chunk Retry, unmounted recovery, and vendor-tracking isolation in headless Chrome', async (t) => {
    const indexPath = path.join(WEB_DIST_DIR, 'index.html');
    const chromeBinary = resolveChromeBinary();
    if (!existsSync(indexPath) || !chromeBinary) {
      t.skip('Requires built web/dist and local Chrome/Chromium binary');
      return;
    }

    const projectsRoot = await makeTempDir('opentv-lazy-e2e-proj-');
    const cfgDir = await makeTempDir('opentv-lazy-e2e-cfg-');

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      projectsDir: projectsRoot,
      configPath: path.join(cfgDir, 'config.json'),
      templatesPath: path.join(cfgDir, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
    });

    const { url } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, {
      executablePath: chromeBinary,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    });

    t.after(() => handle.close());
    {
      // A direct settings visit must not load the home sidebar and its popover dependencies.
      {
        const page = await browser.newPage();
        let shellRequests = 0;
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const { pathname } = new URL(req.url());
          if (pathname.startsWith('/assets/HomeShell-') && pathname.endsWith('.js')) {
            shellRequests += 1;
            if (shellRequests === 1) {
              void req.respond({ status: 503, headers: { 'Cache-Control': 'no-store' } });
              return;
            }
          }
          void req.continue();
        });

        await page.goto(new URL('/settings', url).href);
        await page.waitForSelector('[data-testid="settings-modal"]');
        assert.equal(shellRequests, 0, 'HomeShell must stay out of the eager entry graph');
        await page.click('[data-testid="tab-home-btn"]');
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        assert.equal(shellRequests, 2, 'HomeShell must load separately and retry a transient failure');
        await page.close();
      }

      // Scenario 1: Transient failure (1st request to CommunityPage fails, 2nd succeeds)
      // + P0-1 regression: cold-loaded page preserves DOM fiber & local React state across parent re-renders.
      {
        const page = await browser.newPage();
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => {
          pageErrors.push(err instanceof Error ? err.message : String(err));
        });

        let communityRequests = 0;
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (reqUrl.pathname.startsWith('/assets/CommunityPage-') && reqUrl.pathname.endsWith('.js')) {
            communityRequests += 1;
            if (communityRequests === 1) {
              void req
                .respond({
                  status: 503,
                  contentType: 'text/plain',
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'Transient chunk failure',
                })
                .catch(() => undefined); // fail-open: simulated chunk error response may settle after navigation or close
              return;
            }
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        await page.evaluate(() => {
          (window as unknown as { __otvTransientMarker?: string }).__otvTransientMarker = 'intact';
        });

        // Programmatic click bypasses hover preload so lazyWithRetry's own retry loop handles attempt 1 -> 2.
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-featured"]') as HTMLElement | null)?.click();
        });
        await page.waitForSelector('[data-testid="featured-view"]', { timeout: 10_000 });

        assert.equal(communityRequests, 2, 'Expected 1 failed attempt followed by 1 successful retry');
        assert.equal(
          await page.$('[data-testid="route-error-boundary"]'),
          null,
          'Transient failure must not show error boundary card',
        );
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvTransientMarker?: string }).__otvTransientMarker,
          ),
          'intact',
          'Transient retry must recover without reloading the page',
        );

        // P0-1 check: mutate component-local state (category tab) and tag the DOM element,
        // then trigger parent HomeShell re-renders (open & close user menu). Subtree must NOT remount.
        await page.evaluate(() => {
          const view = document.querySelector('[data-testid="featured-view"]') as
            | (HTMLElement & { __otvFiberCheck?: string })
            | null;
          if (view) view.__otvFiberCheck = 'preserved';
          const tabs = [...document.querySelectorAll('.otv-featured-tab')];
          (tabs[1] as HTMLButtonElement | undefined)?.click();
        });
        await page.waitForSelector('[data-category="short-drama"]', { timeout: 5_000 });

        await page.click('[data-testid="sidebar-user-btn"]');
        await page.click('[data-testid="sidebar-user-btn"]');

        const fiberState = await page.evaluate(() => {
          const view = document.querySelector('[data-testid="featured-view"]') as
            | (HTMLElement & { __otvFiberCheck?: string })
            | null;
          const grid = document.querySelector('.otv-featured-grid');
          return {
            tag: view?.__otvFiberCheck ?? null,
            category: grid?.getAttribute('data-category') ?? null,
          };
        });
        assert.equal(fiberState.tag, 'preserved', 'Cold-loaded lazy view must not unmount/remount on parent re-render');
        assert.equal(fiberState.category, 'short-drama', 'Local React state inside lazy view must survive parent re-renders');
        assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('\n')}`);
        await page.close();
      }

      // Scenario 2: Stale chunk 404 -> controlled single reload -> if still 404 after reload,
      // does NOT infinite-loop, displays fallback card, hover preload + Retry recovers cleanly.
      {
        const page = await browser.newPage();
        let blockCommunityChunk = true;
        let communityRequests = 0;
        let featuredDocLoads = 0;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname === '/featured') {
            featuredDocLoads += 1;
          }
          if (reqUrl.pathname.startsWith('/assets/CommunityPage-') && reqUrl.pathname.endsWith('.js')) {
            communityRequests += 1;
            if (blockCommunityChunk) {
              void req
                .respond({
                  status: 404,
                  contentType: 'text/plain',
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'Asset not found',
                })
                .catch(() => undefined); // fail-open: simulated 404 response may settle after navigation or close
              return;
            }
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        await page.evaluate(() => {
          (window as unknown as { __otvBeforeReload?: boolean }).__otvBeforeReload = true;
        });

        // Navigate to /featured while CommunityPage chunk returns 404; expect exactly one real document reload.
        const reloadDone = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for stale chunk reload')), 15_000);
          page.once('load', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-featured"]') as HTMLElement | null)?.click();
        });
        await reloadDone;

        // After the single reload, CommunityPage still returns 404 -> must render fallback card, NOT reload again.
        await page.waitForSelector('[data-testid="route-error-boundary"]', { timeout: 10_000 });
        assert.equal(await page.evaluate(() => window.location.pathname), '/featured');
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvBeforeReload?: boolean }).__otvBeforeReload,
          ),
          undefined,
          'Expected a real page reload to have occurred once',
        );
        const guardRaw = await page.evaluate(
          (key) => sessionStorage.getItem(key),
          CHUNK_RELOAD_STORAGE_KEY,
        );
        assert.ok(guardRaw, 'Expected sessionStorage reload guard record to be present after reload');

        // Confirm no second reload occurs while sitting on the error card.
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(
          featuredDocLoads,
          1,
          `Expected exactly 1 reload navigation to /featured, saw ${featuredDocLoads}`,
        );
        assert.ok(
          await page.$('[data-testid="route-error-retry"]'),
          'Expected Retry button on chunk error fallback card',
        );
        assert.ok(
          await page.$('[data-testid="route-error-reload"]'),
          'Expected Reload Page button on chunk error fallback card',
        );

        // Hover nav-featured while still failing (exercises P1-1 preload interaction), then restore chunk and click Retry.
        await page.hover('[data-testid="nav-featured"]');
        await new Promise((resolve) => setTimeout(resolve, 100));

        await page.evaluate(() => {
          (window as unknown as { __otvPostReloadMarker?: string }).__otvPostReloadMarker = 'same-doc';
        });
        const requestsBeforeRetry = communityRequests;
        blockCommunityChunk = false;
        await page.click('[data-testid="route-error-retry"]');
        await page.waitForSelector('[data-testid="featured-view"]', { timeout: 10_000 });

        assert.ok(
          communityRequests > requestsBeforeRetry,
          'Expected Retry click to initiate a fresh dynamic import request',
        );
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvPostReloadMarker?: string }).__otvPostReloadMarker,
          ),
          'same-doc',
          'Expected Retry click to recover in-place without reloading the page',
        );
        assert.equal(featuredDocLoads, 1, 'Retry recovery must not trigger an extra reload');
        await page.close();
      }

      // Scenario 3 (P0-2): Lazy CSS chunk 404 skips Vite's `seen[dep]` retry trap and triggers guarded reload.
      {
        const page = await browser.newPage();
        let cssRequests = 0;
        let settingsDocLoads = 0;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname.startsWith('/settings')) {
            settingsDocLoads += 1;
          }
          if (reqUrl.pathname.startsWith('/assets/SettingsCenter-') && reqUrl.pathname.endsWith('.css')) {
            cssRequests += 1;
            if (cssRequests === 1) {
              void req
                .respond({
                  status: 404,
                  contentType: 'text/plain',
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'CSS asset not found',
                })
                .catch(() => undefined); // fail-open: simulated CSS 404 response may settle after navigation or close
              return;
            }
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });

        // Open Settings from sidebar menu while first SettingsCenter-*.css request returns 404.
        // Expect immediate guarded real document reload (NOT silent unstyled render via Vite's seen[dep] bypass).
        const reloadDone = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for CSS preload reload')), 15_000);
          page.once('load', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        await page.click('[data-testid="sidebar-user-btn"]');
        await page.click('[data-testid="sidebar-settings-btn"]');
        await reloadDone;

        assert.equal(settingsDocLoads, 1, 'Expected exactly one real document reload on Settings CSS 404');
        await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
        assert.equal(cssRequests, 2, 'Expected 1 failed CSS request before reload and 1 successful CSS request after reload');
        await page.close();
      }

      // Scenario 3b: Interactive CSS 404 while the reload cooldown is active must poison the lazy
      // cache so Retry keeps the error card and never silently renders an unstyled Settings view
      // via Vite's `seen[dep]`.
      {
        const page = await browser.newPage();
        let cssRequests = 0;
        let settingsJsRequests = 0;
        let settingsDocLoads = 0;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname.startsWith('/settings')) {
            settingsDocLoads += 1;
          }
          if (reqUrl.pathname.startsWith('/assets/SettingsCenter-') && reqUrl.pathname.endsWith('.css')) {
            cssRequests += 1;
            void req
              .respond({
                status: 404,
                contentType: 'text/plain',
                headers: { 'Cache-Control': 'no-store' },
                body: 'CSS asset not found',
              })
              .catch(() => undefined); // fail-open: simulated CSS 404 response may settle after navigation or close
            return;
          }
          if (
            (reqUrl.pathname.startsWith('/assets/SettingsModal-') ||
              reqUrl.pathname.startsWith('/assets/SettingsCenter-')) &&
            reqUrl.pathname.endsWith('.js')
          ) {
            settingsJsRequests += 1;
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        // Pre-seed reload guard within the 30s cooldown so the interactive CSS failure cannot reload.
        await page.evaluate(
          (key) => {
            sessionStorage.setItem(key, JSON.stringify({ path: '/settings', timestamp: Date.now() }));
            (window as unknown as { __otvCssCooldownMarker?: string }).__otvCssCooldownMarker =
              'same-doc';
          },
          CHUNK_RELOAD_STORAGE_KEY,
        );

        await page.click('[data-testid="sidebar-user-btn"]');
        await page.click('[data-testid="sidebar-settings-btn"]');
        await page.waitForSelector('[data-testid="route-error-boundary"]', { timeout: 10_000 });

        assert.equal(settingsDocLoads, 0, 'Cooldown must suppress guarded reload for interactive CSS 404');
        assert.equal(cssRequests, 1, 'Expected one failed CSS preload request before Retry');
        assert.ok(
          settingsJsRequests >= 1,
          'Expected the initial interactive import to request the settings chunk',
        );
        assert.equal(await page.$('[data-testid="settings-modal"]'), null);

        const cssRequestsBeforeRetry = cssRequests;
        const jsRequestsBeforeRetry = settingsJsRequests;
        await page.click('[data-testid="route-error-retry"]');
        await new Promise((resolve) => setTimeout(resolve, 400));

        assert.ok(
          await page.$('[data-testid="route-error-boundary"]'),
          'Retry must keep the error card instead of silently rendering an unstyled view',
        );
        assert.equal(await page.$('[data-testid="settings-modal"]'), null);
        assert.equal(
          cssRequests,
          cssRequestsBeforeRetry,
          'Retry must not re-request the broken CSS into Vite seen[dep]',
        );
        assert.equal(
          settingsJsRequests,
          jsRequestsBeforeRetry,
          'Retry must not re-invoke the poisoned importer',
        );
        assert.equal(settingsDocLoads, 0, 'Retry within cooldown must not reload the document');
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvCssCooldownMarker?: string }).__otvCssCooldownMarker,
          ),
          'same-doc',
          'Retry must not reload the document while cooldown is active',
        );
        await page.close();
      }

      // Scenario 4 (P1-1): Navigating away while a lazy chunk load is still pending and later fails
      // must NOT leave a poisoned lazyComponent when revisiting that route after recovery.
      {
        const page = await browser.newPage();
        let failProjects = true;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (reqUrl.pathname.startsWith('/assets/ProjectsPage-') && reqUrl.pathname.endsWith('.js')) {
            if (failProjects) {
              setTimeout(() => {
                void req
                  .respond({
                    status: 503,
                    contentType: 'text/plain',
                    headers: { 'Cache-Control': 'no-store' },
                    body: 'Delayed transient error',
                  })
                  .catch(() => undefined); // fail-open: delayed simulated error may fire after navigation or close
              }, 120);
              return;
            }
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        // Pre-seed cooldown so abandoned background failure cannot reload and instead settles as rejected.
        await page.evaluate((key) => {
          sessionStorage.setItem(key, JSON.stringify({ path: '/projects', timestamp: Date.now() }));
        }, CHUNK_RELOAD_STORAGE_KEY);

        // Visit /projects, immediately switch to /assets before ProjectsPage finishes rejecting.
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-projects"]') as HTMLElement | null)?.click();
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-assets"]') as HTMLElement | null)?.click();
        });
        await page.waitForSelector('[data-testid="assets-view"]', { timeout: 10_000 });

        // Wait for the abandoned ProjectsPage retries (120ms + 200ms + 120ms + 500ms + 120ms) to reject while unmounted.
        await new Promise((resolve) => setTimeout(resolve, 1_300));
        assert.equal(await page.$('[data-testid="route-error-boundary"]'), null);

        // Restore ProjectsPage and navigate back -> epoch change must reset the stale rejected wrapper.
        failProjects = false;
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-projects"]') as HTMLElement | null)?.click();
        });
        await page.waitForSelector('[data-testid="projects-view"]', { timeout: 10_000 });
        assert.equal(await page.$('[data-testid="route-error-boundary"]'), null);
        await page.close();
      }

      // Scenario 5 (P0-3 + direct vite:preloadError): vendor-tracking preload error never reloads,
      // while genuine CSS/chunk vite:preloadError reloads once and stops within TTL.
      {
        const page = await browser.newPage();
        let homeDocLoads = 0;
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname === '/') {
            homeDocLoads += 1;
          }
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        assert.equal(homeDocLoads, 1);

        // Blocked vendor-tracking chunk must NEVER trigger reload or write sessionStorage guard.
        const trackingPrevented = await page.evaluate(() => {
          const evt = new Event('vite:preloadError', { cancelable: true }) as Event & {
            payload?: unknown;
          };
          evt.payload = new TypeError(
            'Failed to fetch dynamically imported module: http://127.0.0.1/assets/vendor-tracking-abc.js',
          );
          window.dispatchEvent(evt);
          return evt.defaultPrevented;
        });
        assert.equal(trackingPrevented, false);
        assert.equal(
          await page.evaluate((key) => sessionStorage.getItem(key), CHUNK_RELOAD_STORAGE_KEY),
          null,
          'Optional vendor-tracking failure must not write sessionStorage guard',
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(homeDocLoads, 1);

        // Genuine CSS preload error triggers ONE reload.
        const reloadDone = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for vite:preloadError reload')), 15_000);
          page.once('load', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        await page.evaluate(() => {
          const evt = new Event('vite:preloadError', { cancelable: true }) as Event & {
            payload?: unknown;
          };
          evt.payload = new Error('Unable to preload CSS for /assets/CanvasPage-stale.css');
          window.dispatchEvent(evt);
        });
        await reloadDone;
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        assert.equal(homeDocLoads, 2);

        // Second dispatch within TTL must NOT preventDefault or reload.
        const secondPrevented = await page.evaluate(() => {
          const evt = new Event('vite:preloadError', { cancelable: true }) as Event & {
            payload?: unknown;
          };
          evt.payload = new Error('Unable to preload CSS for /assets/CanvasPage-stale.css');
          window.dispatchEvent(evt);
          return evt.defaultPrevented;
        });
        assert.equal(secondPrevented, false);
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(homeDocLoads, 2);
        await page.close();
      }

      // Scenario 7: CSS preload rejection during silent hover preload poisons CSS state without
      // reloading on hover; later interactive navigation escalates to one guarded reload and
      // does NOT re-invoke importer() in the poisoned document.
      {
        const page = await browser.newPage();
        let communityRequests = 0;
        let challengeDocLoads = 0;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname === '/featured') {
            challengeDocLoads += 1;
          }
          if (reqUrl.pathname.startsWith('/assets/CommunityPage-') && reqUrl.pathname.endsWith('.js')) {
            communityRequests += 1;
            if (communityRequests === 1) {
              void req
                .respond({
                  status: 200,
                  contentType: 'application/javascript',
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'throw new Error("Unable to preload CSS for /assets/CommunityPage-test.css");',
                })
                .catch(() => undefined); // fail-open: simulated preload failure response may settle after navigation or close
              return;
            }
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        await page.evaluate(() => {
          (window as unknown as { __otvCssPreloadMarker?: string }).__otvCssPreloadMarker = 'before-reload';
        });

        // Silent hover preload fails with Vite's CSS preload error -> must not reload on hover.
        await page.hover('[data-testid="nav-featured"]');
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(communityRequests, 1);
        assert.equal(challengeDocLoads, 0);
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvCssPreloadMarker?: string }).__otvCssPreloadMarker,
          ),
          'before-reload',
          'Silent preload CSS failure must not reload the page on hover',
        );

        const reloadDone = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Timed out waiting for poisoned CSS preload reload')),
            15_000,
          );
          page.once('load', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-featured"]') as HTMLElement | null)?.click();
        });
        await reloadDone;
        await page.waitForSelector('[data-testid="featured-view"]', { timeout: 10_000 });

        assert.equal(
          challengeDocLoads,
          1,
          'Expected exactly one guarded reload to /challenge for poisoned CSS preload',
        );
        assert.equal(
          communityRequests,
          2,
          'Expected no importer retry in the poisoned document, then one real import after reload',
        );
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvCssPreloadMarker?: string }).__otvCssPreloadMarker,
          ),
          undefined,
          'Expected a real page reload so Vite CSS seen[dep] is cleared',
        );
        assert.equal(await page.$('[data-testid="route-error-boundary"]'), null);
        await page.close();
      }

      // Scenario 8: A shared lazy page preloaded from / and promoted to interactive on /challenge
      // while its chunk is still in flight must refresh the active start path and reload on /challenge.
      {
        const page = await browser.newPage();
        let communityRequests = 0;
        let challengeDocLoads = 0;

        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const reqUrl = new URL(req.url());
          if (req.isNavigationRequest() && reqUrl.pathname === '/featured') {
            challengeDocLoads += 1;
          }
          if (reqUrl.pathname.startsWith('/assets/CommunityPage-') && reqUrl.pathname.endsWith('.js')) {
            communityRequests += 1;
            setTimeout(() => {
              void req
                .respond({
                  status: 404,
                  contentType: 'text/plain',
                  headers: { 'Cache-Control': 'no-store' },
                  body: 'Asset not found',
                })
                .catch(() => undefined); // fail-open: delayed simulated 404 may fire after navigation or close
            }, 150);
            return;
          }
          void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on reload or close
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
        await page.evaluate(() => {
          (window as unknown as { __otvChallengeMarker?: string }).__otvChallengeMarker = 'pre-reload';
        });

        // Hover preload CommunityPage from / so the silent load captures startPath = '/'.
        // Synchronize with the actual request. A busy browser may not dispatch
        // mouseenter within a single frame while the entry chunks initialize.
        const preload = page.waitForRequest(req => {
          const path = new URL(req.url()).pathname;
          return path.startsWith('/assets/CommunityPage-') && path.endsWith('.js');
        }, { timeout: 5_000 });
        await page.hover('[data-testid="nav-featured"]');
        await preload;
        assert.equal(communityRequests, 1, 'Expected hover preload to start a CommunityPage import from /');

        const reloadDone = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Timed out waiting for promoted preload reload on /featured')),
            15_000,
          );
          page.once('load', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        // Navigate to /featured while the preloaded import is still in flight; failure lands after promotion.
        await page.evaluate(() => {
          (document.querySelector('[data-testid="nav-featured"]') as HTMLElement | null)?.click();
        });
        await reloadDone;

        // After the single reload the chunk still 404s -> fallback card, no second reload.
        await page.waitForSelector('[data-testid="route-error-boundary"]', { timeout: 10_000 });
        assert.equal(await page.evaluate(() => window.location.pathname), '/featured');
        assert.equal(
          challengeDocLoads,
          1,
          'Expected exactly one guarded reload on /featured after silent->interactive promotion',
        );
        assert.equal(
          await page.evaluate(
            () => (window as unknown as { __otvChallengeMarker?: string }).__otvChallengeMarker,
          ),
          undefined,
          'Expected the promoted preload failure to trigger a real page reload',
        );
        const guardRaw = await page.evaluate(
          (key) => sessionStorage.getItem(key),
          CHUNK_RELOAD_STORAGE_KEY,
        );
        assert.ok(guardRaw, 'Expected sessionStorage reload guard record after promoted preload reload');
        assert.equal(JSON.parse(guardRaw).path, '/featured');

        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(challengeDocLoads, 1, 'Cooldown must prevent a second reload on /challenge');
        await page.close();
      }

      // Scenario 6: Rapid sidebar tab switching across all HomeShell sections renders unique views cleanly.
      {
        const page = await browser.newPage();
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => {
          pageErrors.push(err instanceof Error ? err.message : String(err));
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });

        const navSequence: Array<{ testId: string; expectedPath: string; readySelector: string }> = [
          { testId: 'nav-projects', expectedPath: '/projects', readySelector: '[data-testid="projects-view"]' },
          { testId: 'nav-assets', expectedPath: '/assets', readySelector: '[data-testid="assets-view"]' },
          { testId: 'nav-mcp', expectedPath: '/mcp-hub', readySelector: '[data-testid="mcp-hub-view"]' },
          { testId: 'nav-plugins', expectedPath: '/plugins', readySelector: '[data-testid="plugins-view"]' },
          { testId: 'nav-featured', expectedPath: '/featured', readySelector: '[data-testid="featured-view"]' },
          { testId: 'nav-home', expectedPath: '/', readySelector: '[data-testid="home-view"]' },
        ];

        for (const step of navSequence) {
          await page.click(`[data-testid="${step.testId}"]`);
          await page.waitForSelector(step.readySelector, { timeout: 10_000 });
          assert.equal(await page.evaluate(() => window.location.pathname), step.expectedPath);
          assert.equal(
            await page.$('[data-testid="route-error-boundary"]'),
            null,
            `Unexpected error card while visiting ${step.expectedPath}`,
          );
        }

        assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('\n')}`);
        await page.close();
      }
    }
  });
});
