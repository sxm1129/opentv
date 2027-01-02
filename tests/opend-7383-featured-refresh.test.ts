import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import {
  DEFAULT_PRISM_OPENTV_RESOURCE_ID,
  OPENTV_PRISM_PAGE_ID,
} from '../shared/prism-templates.ts';
import { createServer } from './fixtures/server.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromePath(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

function rectsOverlap(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function insideViewport(rect: Rect | null, viewport: { width: number; height: number }): boolean {
  if (!rect) return false;
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left >= 0 &&
    rect.top >= 0 &&
    rect.right <= viewport.width &&
    rect.bottom <= viewport.height
  );
}

interface MockPrismTemplate {
  id: string;
  name: string;
  nameEn: string;
  summary: string;
}

async function startMockPrismServer(t: TestContext) {
  let publicationId = 'pub-refresh-v1';
  let failMode = false;
  let manifestHits = 0;
  let mainHits = 0;
  let manifestDelayGate: PromiseWithResolvers<void> | null = null;
  let manifestStartedGate: PromiseWithResolvers<void> | null = null;
  let templates: MockPrismTemplate[] = [
    {
      id: 'tpl-prism-v1',
      name: 'Prism 模板 V1',
      nameEn: 'Prism Template V1',
      summary: '用于验证刷新前初始列表',
    },
  ];

  const server = http.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      manifestHits += 1;
      const respondManifest = () => {
        if (res.destroyed || res.writableEnded) return;
        if (failMode) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Prism unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
            environment: 'prod',
            channel: 'default',
            publicationId,
            mainUrl: '/main.json',
          }),
        );
      };
      if (manifestDelayGate) {
        const waitGate = manifestDelayGate;
        manifestDelayGate = null;
        manifestStartedGate?.resolve();
        manifestStartedGate = null;
        void waitGate.promise.then(respondManifest);
        return;
      }
      respondManifest();
      return;
    }

    if (req.url === '/main.json') {
      mainHits += 1;
      if (failMode) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Prism unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          mainVersion: '2',
          resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
          environment: 'prod',
          channel: 'default',
          publicationId,
          version: '1.0.0',
          defaultLocale: 'zh-CN',
          content: {
            'zh-CN': {
              pageId: OPENTV_PRISM_PAGE_ID,
              templates: templates.map((tpl) => ({
                id: tpl.id,
                isVisible: true,
                name: tpl.name,
                summary: tpl.summary,
                category: 'short-drama',
                kind: 'short-drama',
                aspectRatio: '9:16',
                nodeCount: 4,
              })),
            },
            'en-US': {
              pageId: OPENTV_PRISM_PAGE_ID,
              templates: templates.map((tpl) => ({
                id: tpl.id,
                isVisible: true,
                name: tpl.nameEn,
                summary: tpl.summary,
                category: 'short-drama',
                kind: 'short-drama',
                aspectRatio: '9:16',
                nodeCount: 4,
              })),
            },
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getHits: () => ({ manifestHits, mainHits }),
    setFailMode: (next: boolean) => {
      failMode = next;
    },
    setCatalog: (nextPubId: string, nextTemplates: MockPrismTemplate[]) => {
      publicationId = nextPubId;
      templates = nextTemplates;
    },
    holdNextManifest: () => {
      const startedGate = Promise.withResolvers<void>();
      const delayGate = Promise.withResolvers<void>();
      manifestStartedGate = startedGate;
      manifestDelayGate = delayGate;
      return { started: startedGate.promise, release: () => delayGate.resolve() };
    },
  };
}

describe('OPEND-7383: Featured templates refresh feedback, cache bypass, and error handling', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('bypasses TTL cache with no-store on refresh=1 and surfaces upstream syncError without dropping cached templates', async (t) => {
    const prism = await startMockPrismServer(t);
    const root = await makeTempDir('opentv-featured-refresh-api-');
    const server = await createServer({
      configPath: path.join(root, 'config.json'),
      projectsDir: path.join(root, 'projects'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
      tracking: { spmA: null },
      prismCatalog: {
        env: 'prod',
        cacheDir: path.join(root, 'cache'),
        channelBaseUrlOverride: prism.baseUrl,
        extraAllowedOrigins: [prism.baseUrl],
      },
    });
    t.after(async () => {
      await server.close();
    });

    // Initial load fetches v1
    const res1 = await server.app.request('/api/templates?locale=zh-CN');
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { templates: Array<{ id: string }>; syncError?: string };
    assert.deepEqual(body1.templates.map((item) => item.id), ['tpl-prism-v1']);
    assert.equal(body1.syncError, undefined);
    const hitsAfterInit = prism.getHits().mainHits;

    // Publish v2 within TTL window
    prism.setCatalog('pub-refresh-v2', [
      { id: 'tpl-prism-v1', name: 'Prism 模板 V1', nameEn: 'Prism Template V1', summary: '初始模板' },
      { id: 'tpl-prism-v2', name: 'Prism 模板 V2', nameEn: 'Prism Template V2', summary: '刷新后新增模板' },
    ]);

    // Non-refresh read stays within TTL
    const cachedRes = await server.app.request('/api/templates?locale=zh-CN');
    const cachedBody = (await cachedRes.json()) as { templates: Array<{ id: string }> };
    assert.deepEqual(cachedBody.templates.map((item) => item.id), ['tpl-prism-v1']);
    assert.equal(prism.getHits().mainHits, hitsAfterInit);

    // Explicit refresh=1 bypasses TTL, sets Cache-Control: no-store, and returns v2
    const refreshRes = await server.app.request('/api/templates?locale=zh-CN&refresh=1');
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.headers.get('cache-control'), 'no-store');
    const refreshBody = (await refreshRes.json()) as { templates: Array<{ id: string }>; syncError?: string };
    assert.deepEqual(refreshBody.templates.map((item) => item.id), ['tpl-prism-v1', 'tpl-prism-v2']);
    assert.equal(refreshBody.syncError, undefined);
    assert.ok(prism.getHits().mainHits > hitsAfterInit);

    // Upstream failure during refresh=1 keeps snapshot templates and exposes syncError
    prism.setFailMode(true);
    const syncErrRes = await server.app.request('/api/templates?locale=zh-CN&refresh=1');
    assert.equal(syncErrRes.status, 200);
    assert.equal(syncErrRes.headers.get('cache-control'), 'no-store');
    const syncErrBody = (await syncErrRes.json()) as { templates: Array<{ id: string }>; syncError?: string };
    assert.deepEqual(syncErrBody.templates.map((item) => item.id), ['tpl-prism-v1', 'tpl-prism-v2']);
    assert.match(syncErrBody.syncError ?? '', /503/);

    // Recovery clears syncError
    prism.setFailMode(false);
    const recoveredRes = await server.app.request('/api/templates?locale=zh-CN&refresh=1');
    assert.equal(recoveredRes.status, 200);
    const recoveredBody = (await recoveredRes.json()) as { templates: Array<{ id: string }>; syncError?: string };
    assert.equal(recoveredBody.syncError, undefined);
    assert.deepEqual(recoveredBody.templates.map((item) => item.id), ['tpl-prism-v1', 'tpl-prism-v2']);

    // Concurrent non-forced sync + forced refresh=1 must not drop force=true main.json re-fetch
    // Reuse the saved pub-refresh-v2 snapshot so the non-forced sync short-circuits on matching manifestPubId.
    const root2 = await makeTempDir('opentv-featured-refresh-force-');
    const server2 = await createServer({
      configPath: path.join(root2, 'config.json'),
      projectsDir: path.join(root2, 'projects'),
      templatesPath: path.join(root2, 'templates.json'),
      enableWatcher: false,
      tracking: { spmA: null },
      prismCatalog: {
        env: 'prod',
        cacheDir: path.join(root, 'cache'),
        channelBaseUrlOverride: prism.baseUrl,
        extraAllowedOrigins: [prism.baseUrl],
      },
    });
    t.after(async () => {
      await server2.close();
    });
    const hitsBeforeConcurrent = prism.getHits().mainHits;
    const heldConcurrent = prism.holdNextManifest();
    const bgReq = server2.app.request('/api/templates?locale=zh-CN');
    await heldConcurrent.started;
    const forcedReq = server2.app.request('/api/templates?locale=zh-CN&refresh=1');
    heldConcurrent.release();
    const [bgRes, forcedRes] = await Promise.all([bgReq, forcedReq]);
    assert.equal(bgRes.status, 200);
    assert.equal(forcedRes.status, 200);
    assert.ok(
      prism.getHits().mainHits > hitsBeforeConcurrent,
      'forced refresh=1 arriving during non-forced inflight sync must still force-fetch main.json',
    );
  });

  it('browser E2E: /featured refresh shows spinner/disabled guard, success/error toasts, i18n, reduced motion, and zero overlap in light & dark themes', async (t) => {
    const chromePath = resolveChromePath();
    if (!existsSync(path.join(WEB_DIST_DIR, 'index.html')) || !chromePath) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    const prism = await startMockPrismServer(t);
    const root = await makeTempDir('opentv-featured-refresh-e2e-');
    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      configPath: path.join(root, 'config.json'),
      projectsDir: path.join(root, 'projects'),
      templatesPath: path.join(root, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      tracking: { spmA: null },
      prismCatalog: {
        env: 'prod',
        cacheDir: path.join(root, 'cache'),
        channelBaseUrlOverride: prism.baseUrl,
        extraAllowedOrigins: [prism.baseUrl],
      },
    });
    t.after(async () => {
      await handle.close();
    });
    const { url: baseUrl } = await handle.listen(0, '127.0.0.1');
    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    const screenshotDir = process.env.OPEND_7383_SCREENSHOT_DIR?.trim() || null;

    for (const theme of ['light', 'dark'] as const) {
      prism.setFailMode(false);
      prism.setCatalog(`pub-${theme}-v1`, [
        { id: `tpl-${theme}-v1`, name: `初始模板 ${theme}`, nameEn: `Initial Template ${theme}`, summary: '初始列表' },
      ]);

      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      const gateHolder: { current: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null } = { current: null };
      let onRequest: ((req: import('puppeteer-core').HTTPRequest) => void) | null = null;
      try {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
      await page.evaluateOnNewDocument((nextTheme: string) => {
        window.localStorage.setItem('od.opentv.v1.theme', nextTheme);
        if (!window.localStorage.getItem('od.opentv.v1.locale')) {
          window.localStorage.setItem('od.opentv.v1.locale', 'zh-CN');
        }
      }, theme);

      const mountRefreshDone = page.waitForResponse(
        (res) => res.url().includes('/api/templates') && res.url().includes('refresh=1'),
        { timeout: 15_000 },
      );
      await page.goto(`${baseUrl}/featured`, { waitUntil: 'domcontentloaded' });
      await mountRefreshDone;
      await page.waitForSelector('[data-testid="featured-refresh-btn"]', { visible: true, timeout: 8_000 });
      assert.equal(
        await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
        theme,
        `${theme}: page must actually render in ${theme} theme`,
      );
      await page.waitForFunction(
        (label: string) => document.body.innerText.includes(label),
        { timeout: 8_000 },
        `初始模板 ${theme}`,
      );

      // 1. Deterministic gate to inspect in-flight loading/disabled/spinner + double-click guard
      let refreshReqCount = 0;
      let failHttp500 = false;
      const armGate = () => {
        gateHolder.current = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
        return gateHolder.current;
      };

      onRequest = (req: import('puppeteer-core').HTTPRequest) => {
        const url = req.url();
        if (req.method() === 'GET' && url.includes('/api/templates') && url.includes('refresh=1')) {
          refreshReqCount += 1;
          if (failHttp500) {
            void req.respond({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Templates service unavailable' }),
            });
            return;
          }
          if (gateHolder.current) {
            const held = gateHolder.current;
            gateHolder.current = null;
            held.started.resolve();
            void held.release.promise.then(() => req.continue().catch(() => undefined)); // fail-open: gated request may already be settled on teardown
            return;
          }
        }
        void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on navigation or close
      };
      await page.setRequestInterception(true);
      page.on('request', onRequest);

      prism.setCatalog(`pub-${theme}-v2`, [
        { id: `tpl-${theme}-v1`, name: `初始模板 ${theme}`, nameEn: `Initial Template ${theme}`, summary: '初始列表' },
        { id: `tpl-${theme}-v2`, name: `刷新新增模板 ${theme}`, nameEn: `Refreshed Template ${theme}`, summary: '刷新后新数据' },
      ]);

      const firstGate = armGate();
      await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-testid="featured-refresh-btn"]');
        btn?.click();
        // Rapid second click must be ignored while in flight
        btn?.click();
      });

      await firstGate.started.promise;
      await page.waitForFunction(
        () => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="featured-refresh-btn"]');
          return Boolean(btn?.disabled && btn.getAttribute('aria-busy') === 'true' && btn.querySelector('[data-slot="button-spinner"]'));
        },
        { timeout: 5_000 },
      );

      const midLoading = await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-testid="featured-refresh-btn"]')!;
        const spinner = btn.querySelector<HTMLElement>('[data-slot="button-spinner"]');
        return {
          disabled: btn.disabled,
          ariaBusy: btn.getAttribute('aria-busy'),
          text: btn.textContent?.trim() ?? '',
          spinnerAnim: spinner ? getComputedStyle(spinner).animationName : null,
        };
      });
      assert.equal(midLoading.disabled, true, `${theme}: refresh button must be disabled while loading`);
      assert.equal(midLoading.ariaBusy, 'true', `${theme}: refresh button must set aria-busy=true`);
      assert.equal(midLoading.text, '刷新中...', `${theme}: refresh button must show loading text`);
      assert.equal(midLoading.spinnerAnim, 'spin', `${theme}: button spinner must animate under normal motion`);

      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, `featured-refresh-loading-${theme}.png`) });
      }

      const assertNoOverlap = async (toastSelector: string, label: string) => {
        const metrics = await page.evaluate((sel: string) => {
          const rect = (q: string) => {
            const el = document.querySelector(q);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          return {
            toastText: document.querySelector(sel)?.textContent?.trim() ?? '',
            toastRect: rect(sel),
            headerRect: rect('.otv-featured-page-header'),
            titleRect: rect('.otv-featured-page-header .otv-page-title'),
            subtitleRect: rect('.otv-featured-page-subtitle'),
            btnRect: rect('[data-testid="featured-refresh-btn"]'),
            topBarRect: rect('.otv-row1'),
            helpFabRect: rect('.otv-home-help-fab'),
            viewport: { width: window.innerWidth, height: window.innerHeight },
          };
        }, toastSelector);
        assert.ok(insideViewport(metrics.toastRect, metrics.viewport), `${label}: toast clipped outside viewport`);
        assert.ok(insideViewport(metrics.btnRect, metrics.viewport), `${label}: refresh button clipped outside viewport`);
        assert.equal(rectsOverlap(metrics.btnRect, metrics.titleRect), false, `${label}: button overlaps title`);
        assert.equal(rectsOverlap(metrics.btnRect, metrics.subtitleRect), false, `${label}: button overlaps subtitle`);
        assert.equal(rectsOverlap(metrics.toastRect, metrics.headerRect), false, `${label}: toast overlaps page header`);
        assert.equal(rectsOverlap(metrics.toastRect, metrics.btnRect), false, `${label}: toast overlaps refresh button`);
        assert.equal(rectsOverlap(metrics.toastRect, metrics.topBarRect), false, `${label}: toast overlaps top bar`);
        assert.equal(rectsOverlap(metrics.toastRect, metrics.helpFabRect), false, `${label}: toast overlaps help button`);
        return metrics.toastText;
      };

      firstGate.release.resolve();
      await page.waitForSelector('.otv-toast[data-variant="success"]', { visible: true, timeout: 8_000 });
      // Measure toast geometry immediately while the 2600ms success toast is visible
      const successText = await assertNoOverlap('.otv-toast[data-variant="success"]', `${theme} success`);
      assert.equal(successText, '模板列表已刷新');
      await page.waitForFunction(
        (label: string) => document.body.innerText.includes(label),
        { timeout: 8_000 },
        `刷新新增模板 ${theme}`,
      );
      assert.equal(refreshReqCount, 1, `${theme}: rapid double-click must send only 1 refresh request`);
      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, `featured-refresh-success-${theme}.png`) });
      }

      // 2. Upstream Prism sync failure (HTTP 200 with syncError) -> error toast, cached cards preserved
      prism.setFailMode(true);
      await page.click('[data-testid="featured-refresh-btn"]');
      await page.waitForSelector('.otv-toast[data-variant="error"]', { visible: true, timeout: 8_000 });
      const syncErrText = await assertNoOverlap('.otv-toast[data-variant="error"]', `${theme} syncError`);
      assert.equal(syncErrText, '云端模板同步失败，当前展示本地缓存模板，请稍后重试');
      assert.ok(
        await page.evaluate((name: string) => document.body.innerText.includes(name), `刷新新增模板 ${theme}`),
        `${theme}: cached templates must stay rendered on sync failure`,
      );

      // 3. Local API HTTP 500 -> error toast replaces prior toast, then recovery clears stale error toast
      prism.setFailMode(false);
      failHttp500 = true;
      await page.click('[data-testid="featured-refresh-btn"]');
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.otv-toast').length === 1 &&
          Boolean(document.querySelector('.otv-toast[data-variant="error"]')?.textContent?.includes('刷新模板失败')),
        { timeout: 8_000 },
      );
      const httpErrText = await assertNoOverlap('.otv-toast[data-variant="error"]', `${theme} http500`);
      assert.equal(httpErrText, '刷新模板失败，请检查网络连接后重试');
      if (screenshotDir) {
        await page.screenshot({ path: path.join(screenshotDir, `featured-refresh-error-${theme}.png`) });
      }

      // Recover -> stale error toast dismissed, fresh success toast shown
      failHttp500 = false;
      const recoverDone = page.waitForResponse(
        (res) => res.url().includes('/api/templates') && res.url().includes('refresh=1') && res.status() === 200,
        { timeout: 8_000 },
      );
      await page.click('[data-testid="featured-refresh-btn"]');
      await recoverDone;
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.otv-toast[data-variant="error"]').length === 0 &&
          document.querySelector('.otv-toast[data-variant="success"]')?.textContent?.trim() === '模板列表已刷新',
        { timeout: 8_000 },
      );

      // 4. English i18n + prefers-reduced-motion: reduce (verify once on dark theme)
      if (theme === 'dark') {
        await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
        await page.evaluate(() => {
          window.localStorage.setItem('od.opentv.v1.locale', 'en-US');
        });
        const enMountDone = page.waitForResponse(
          (res) => res.url().includes('/api/templates') && res.url().includes('locale=en-US') && res.url().includes('refresh=1'),
          { timeout: 15_000 },
        );
        await page.reload({ waitUntil: 'domcontentloaded' });
        await enMountDone;
        await page.waitForSelector('[data-testid="featured-refresh-btn"]', { visible: true, timeout: 8_000 });

        const reducedGate = armGate();
        await page.click('[data-testid="featured-refresh-btn"]');
        await reducedGate.started.promise;
        await page.waitForFunction(
          () => Boolean(document.querySelector('[data-testid="featured-refresh-btn"] [data-slot="button-spinner"]')),
          { timeout: 5_000 },
        );
        const reducedState = await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="featured-refresh-btn"]')!;
          const spinner = btn.querySelector<HTMLElement>('[data-slot="button-spinner"]');
          return {
            text: btn.textContent?.trim() ?? '',
            spinnerAnim: spinner ? getComputedStyle(spinner).animationName : null,
          };
        });
        assert.equal(reducedState.text, 'Refreshing...');
        assert.equal(reducedState.spinnerAnim, 'none', 'spinner must disable spin animation under prefers-reduced-motion');
        reducedGate.release.resolve();
        await page.waitForSelector('.otv-toast[data-variant="success"]', { visible: true, timeout: 8_000 });
        assert.equal(
          await page.evaluate(() => document.querySelector('.otv-toast[data-variant="success"]')?.textContent?.trim()),
          'Templates refreshed',
        );
      }

      assert.deepEqual(pageErrors, [], `${theme}: expected zero page errors`);
      } finally {
        gateHolder.current?.release.resolve();
        gateHolder.current = null;
        if (onRequest) {
          page.off('request', onRequest);
          await page.setRequestInterception(false).catch(() => undefined); // fail-open: page may already be closing during teardown
        }
        await page.close().catch(() => undefined);
        await context.close().catch(() => undefined);
      }
    }
  });
});
