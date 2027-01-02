import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './helpers/browser.ts';
import { createServer } from './fixtures/server.ts';
import type { ProviderTestResult } from '../shared/types.ts';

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

function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

function rectsOverlap(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

describe('OPEND-7355 & OPEND-7357: provider save responsiveness and friendly connection errors', () => {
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

  async function createProviderFixture(t: TestContext, providers: unknown[]) {
    const root = await makeTempDir('opentv-provider-ux-');
    const configPath = path.join(root, 'config.json');
    await writeFile(configPath, JSON.stringify({ providers }), 'utf8');
    const server = await createServer({
      configPath,
      projectsDir: path.join(root, 'projects'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
      tracking: { spmA: null },
      prismCatalog: { env: 'off' },
    });
    t.after(async () => {
      await server.close();
    });
    const probe = async (id: string, body: Record<string, unknown> = {}): Promise<ProviderTestResult> => {
      const response = await server.app.request(`/api/providers/${encodeURIComponent(id)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.doesNotMatch(raw, /sk-secret|user:pass/i, 'testProvider response must not leak secrets');
      return JSON.parse(raw) as ProviderTestResult;
    };
    return { server, probe, configPath };
  }

  it('OPEND-7357 wraps unreachable local-video ECONNREFUSED instead of raw fetch failed', async (t) => {
    const deadPort = await getUnusedPort();
    const { probe } = await createProviderFixture(t, [
      {
        id: 'local-minimax-h3',
        kind: 'local-video',
        name: 'Minimax',
        enabled: true,
        baseUrl: `http://127.0.0.1:${deadPort}`,
        notes: 'engine=freevideo',
      },
    ]);

    const res = await probe('local-minimax-h3');
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'connection_refused');
    assert.equal(res.isLocalEndpoint, true);
    assert.equal(res.errorTarget, `127.0.0.1:${deadPort}`);
    assert.doesNotMatch(res.message, /\bfetch failed\b/i);
    assert.match(res.message, /无法连接到本地服务/);
    assert.ok(res.message.includes(`127.0.0.1:${deadPort}`));
  });

  it('OPEND-7357 classifies AggregateError, DNS, timeout, TLS, and remote fetch errors without leaking secrets', async (t) => {
    const { probe } = await createProviderFixture(t, [
      {
        id: 'local-sglang',
        kind: 'local-video',
        name: 'Local SGLang',
        enabled: true,
        baseUrl: 'http://localhost:30000',
        notes: 'engine=sglang',
      },
      {
        id: 'remote-relay',
        kind: 'openai-compatible',
        name: 'Remote Relay',
        enabled: true,
        baseUrl: 'https://user:pass@relay.example.invalid:8443/v1?token=sk-secret',
        apiKey: 'sk-secret-key-999',
      },
      {
        id: 'atlascloud',
        kind: 'atlascloud',
        name: 'AtlasCloud',
        enabled: true,
        baseUrl: 'https://api.atlascloud.invalid',
        apiKey: 'sk-secret-atlas',
      },
    ]);

    // 1. Dual-stack localhost AggregateError(ECONNREFUSED)
    {
      const err1 = Object.assign(new Error('connect ECONNREFUSED ::1:30000'), { code: 'ECONNREFUSED' });
      const err2 = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:30000'), { code: 'ECONNREFUSED' });
      const agg = new AggregateError([err1, err2], '');
      const fetchErr = new TypeError('fetch failed', { cause: agg });
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw fetchErr;
      });
      const res = await probe('local-sglang');
      mock.mock.restore();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'connection_refused');
      assert.equal(res.isLocalEndpoint, true);
      assert.equal(res.errorTarget, 'localhost:30000');
      assert.doesNotMatch(res.message, /\bfetch failed\b/i);
    }

    // 2. Remote DNS ENOTFOUND (must strip credentials/query from errorTarget)
    {
      const cause = Object.assign(new Error('getaddrinfo ENOTFOUND relay.example.invalid'), { code: 'ENOTFOUND' });
      const fetchErr = new TypeError('fetch failed', { cause });
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw fetchErr;
      });
      const res = await probe('remote-relay');
      mock.mock.restore();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'dns_not_found');
      assert.equal(res.isLocalEndpoint, false);
      assert.equal(res.errorTarget, 'relay.example.invalid:8443');
      assert.doesNotMatch(res.message, /\bfetch failed\b|user:pass|sk-secret/i);
      assert.match(res.message, /无法解析服务域名/);
    }

    // 3. TimeoutError / AbortError
    {
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw timeoutErr;
      });
      const res = await probe('remote-relay');
      mock.mock.restore();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'timeout');
      assert.equal(res.isLocalEndpoint, false);
      assert.match(res.message, /超时/);
    }

    // 4. TLS error
    {
      const cause = Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
      const fetchErr = new TypeError('fetch failed', { cause });
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw fetchErr;
      });
      const res = await probe('remote-relay');
      mock.mock.restore();
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, 'tls_error');
      assert.match(res.message, /TLS|证书/);
    }

    // 5. AtlasCloud bare fetch failed (both saved and draft preview paths)
    {
      const fetchErr = new TypeError('fetch failed');
      const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw fetchErr;
      });
      const res = await probe('atlascloud');
      const draftRes = await probe('atlascloud', { apiKey: 'sk-draft-test' });
      mock.mock.restore();
      for (const item of [res, draftRes]) {
        assert.equal(item.ok, false);
        assert.equal(item.errorCode, 'network_unreachable');
        assert.equal(item.isLocalEndpoint, false);
        assert.doesNotMatch(item.message, /\bfetch failed\b|sk-draft-test/i);
        assert.match(item.message, /无法连接到供应商服务/);
      }
    }

    // 6. Unmocked real Node fetch with embedded credentials, invalid header apiKey, and local-video h3c:// draft
    {
      const credRes = await probe('remote-relay');
      assert.equal(credRes.ok, false);
      assert.equal(credRes.errorCode, 'invalid_url');
      assert.doesNotMatch(credRes.message, /user:pass|sk-secret/i);

      const badKeyLocal = await probe('local-sglang', { apiKey: 'sk-secret-local\r\nX-Injected: 1' });
      assert.equal(badKeyLocal.ok, false);
      assert.equal(badKeyLocal.message, 'Invalid API key.');

      const nulKeyRemote = await probe('remote-relay', { apiKey: 'sk-secret\x00nul' });
      assert.equal(nulKeyRemote.ok, false);
      assert.equal(nulKeyRemote.message, 'Invalid API key.');

      const draftH3c = await probe('local-sglang', { baseUrl: 'h3c:///etc/passwd' });
      assert.equal(draftH3c.ok, false);
      assert.equal(draftH3c.errorCode, 'invalid_url');
      assert.doesNotMatch(draftH3c.message, /\/etc\/passwd/);
    }
  });

  it('OPEND-7355 & OPEND-7357 browser E2E: fast provider save with loading state, friendly test error, and non-overlapping settings toasts', async (t) => {
    const chromePath = resolveChromePath();
    if (!existsSync(path.join(WEB_DIST_DIR, 'index.html')) || !chromePath) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const slowServer = http.createServer((req, res) => {
      if (req.url?.endsWith('/models')) {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: Array.from({ length: 205 }, (_, i) => ({ id: `slow-model-${i + 1}` })) }));
        }, 3000);
        timer.unref();
        activeTimers.add(timer);
        req.on('close', () => {
          clearTimeout(timer);
          activeTimers.delete(timer);
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', () => resolve()));
    const slowPort = (slowServer.address() as net.AddressInfo).port;
    const deadPort = await getUnusedPort();

    const root = await makeTempDir('opentv-provider-e2e-');
    const configPath = path.join(root, 'config.json');
    const seedProviders = () =>
      writeFile(
        configPath,
        JSON.stringify({
          providers: [
            {
              id: 'local-minimax-h3',
              kind: 'local-video',
              name: 'Minimax',
              enabled: true,
              baseUrl: `http://127.0.0.1:${deadPort}`,
              notes: 'engine=freevideo',
            },
            {
              id: 'atlascloud',
              kind: 'atlascloud',
              name: 'AtlasCloud',
              enabled: false,
              baseUrl: 'https://api.atlascloud.ai',
            },
          ],
        }),
        'utf8',
      );
    await seedProviders();

    const handle = await createServer({
      port: 0,
      host: '127.0.0.1',
      configPath,
      projectsDir: path.join(root, 'projects'),
      templatesPath: path.join(root, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
      tracking: { spmA: null },
      prismCatalog: { env: 'off' },
    });
    const { url } = await handle.listen(0, '127.0.0.1');

    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    t.after(async () => {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      await handle.close();
      slowServer.closeAllConnections?.();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    });
    for (const theme of ['dark', 'light'] as const) {
      await seedProviders();
      handle.providers.clearModelCatalogCache();

      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });

      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.evaluateOnNewDocument((mode) => {
        localStorage.setItem('opentv:theme', mode);
        localStorage.setItem('opentv:locale', 'zh-CN');
      }, theme);

      await page.goto(`${url}/settings/providers?theme=${theme}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="settings-providers-panel"] .otv-sc-list-item', { timeout: 15_000 });

      // 1. OPEND-7357: Click "测试连接" on stopped local-video provider
      await page.evaluate(() => {
        const item = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item')].find((el) =>
          (el.textContent || '').includes('Minimax'),
        );
        item?.click();
      });
      await page.waitForFunction(
        () => document.querySelector('.otv-sc-detail-title')?.textContent?.includes('Minimax'),
        { timeout: 5_000 },
      );

      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-header button')].find((b) =>
          (b.textContent || '').includes('测试连接'),
        );
        btn?.click();
      });
      await page.waitForSelector('.otv-sc-provider-error', { timeout: 8_000 });

      const testFeedback = await page.evaluate(() => {
        const rect = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          text: document.querySelector('.otv-sc-provider-error')?.textContent?.trim() ?? '',
          alertRect: rect('.otv-sc-provider-error'),
          headerRect: rect('.otv-sc-detail-header'),
          titleRect: rect('.otv-sc-detail-title'),
        };
      });
      assert.doesNotMatch(testFeedback.text, /\bfetch failed\b/i, `${theme}: must not show raw fetch failed`);
      assert.match(testFeedback.text, /无法连接到本地服务/, `${theme}: must show localized Chinese guidance`);
      assert.ok(testFeedback.text.includes(`127.0.0.1:${deadPort}`), `${theme}: should include sanitized host:port`);
      assert.equal(rectsOverlap(testFeedback.alertRect, testFeedback.headerRect), false);
      assert.equal(rectsOverlap(testFeedback.alertRect, testFeedback.titleRect), false);

      // 2. OPEND-7355: Add custom provider with 3s slow remote /models -> fast close + loading/disabled + non-overlapping toast
      // Use a deterministic gate on POST /api/providers so mid-submit loading/disabled assertions are race-free on CI.
      let postProviderCount = 0;
      const postStarted = Promise.withResolvers<void>();
      const postGate = Promise.withResolvers<void>();
      const onRequest = (req: import('puppeteer-core').HTTPRequest) => {
        if (req.method() === 'POST' && req.url().endsWith('/api/providers')) {
          postProviderCount += 1;
          postStarted.resolve();
          void postGate.promise.then(() => req.continue().catch(() => undefined)); // fail-open: gated request may already be settled on teardown
          return;
        }
        void req.continue().catch(() => undefined); // fail-open: intercepted request may already be settled on navigation or close
      };
      await page.setRequestInterception(true);
      page.on('request', onRequest);

      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-footer button')].find((b) =>
          (b.textContent || '').includes('添加供应商'),
        );
        btn?.click();
      });
      await page.waitForFunction(
        () => document.querySelector('.otv-sc-page-title')?.textContent?.includes('添加模型供应商'),
        { timeout: 5_000 },
      );

      const inputs = await page.$$('.otv-sc-form-grid input');
      await inputs[0].type(`Slow Gateway ${theme}`);
      await inputs[1].type(`http://127.0.0.1:${slowPort}/v1`);
      await inputs[2].type('sk-demo-123456');

      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-inner button')].find((b) =>
          (b.textContent || '').includes('保存供应商'),
        );
        btn?.click();
        // Rapid second click must be ignored while saving
        btn?.click();
      });

      await postStarted.promise;
      await page.waitForFunction(
        () => {
          const buttons = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-inner .otv-sc-row-actions button')];
          return buttons.length === 2 && buttons[1].disabled && (buttons[1].textContent || '').includes('保存中');
        },
        { timeout: 5_000 },
      );
      const midSubmit = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-inner .otv-sc-row-actions button')];
        return buttons.map((b) => ({ text: b.textContent?.trim() ?? '', disabled: b.disabled }));
      });
      assert.equal(midSubmit.length, 2, `${theme}: expected Cancel and Save buttons`);
      assert.equal(midSubmit[0].disabled, true, `${theme}: Cancel button must be disabled while saving`);
      assert.equal(midSubmit[1].disabled, true, `${theme}: Save button must be disabled while saving`);
      assert.match(midSubmit[1].text, /保存中/, `${theme}: Save button must show saving label immediately`);

      const saveUnblockedAt = Date.now();
      postGate.resolve();

      await page.waitForFunction(
        () => !document.querySelector('.otv-sc-page-title')?.textContent?.includes('添加模型供应商'),
        { timeout: 5_000 },
      );
      const closeElapsedMs = Date.now() - saveUnblockedAt;
      assert.ok(
        closeElapsedMs < 1500,
        `${theme}: form closed in ${closeElapsedMs}ms, must NOT wait for 3000ms remote /models fetch`,
      );
      assert.equal(postProviderCount, 1, `${theme}: rapid double-click must only send 1 POST /api/providers`);

      // Verify success toast is visible and has ZERO overlap with provider title / header / top bar
      await page.waitForSelector('.otv-toast', { timeout: 3_000 });
      const toastBounds = await page.evaluate(() => {
        const rect = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          toastText: document.querySelector('.otv-toast')?.textContent?.trim() ?? '',
          toastRect: rect('.otv-toast'),
          titleRect: rect('.otv-sc-detail-title'),
          headerRect: rect('.otv-sc-detail-header'),
          topBarRect: rect('.otv-row1'),
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      });
      assert.match(toastBounds.toastText, /已添加供应商/);
      assert.ok(toastBounds.toastRect, `${theme}: toast must be rendered`);
      assert.equal(rectsOverlap(toastBounds.toastRect, toastBounds.titleRect), false, `${theme}: toast must not overlap provider title`);
      assert.equal(rectsOverlap(toastBounds.toastRect, toastBounds.headerRect), false, `${theme}: toast must not overlap detail header`);
      assert.equal(rectsOverlap(toastBounds.toastRect, toastBounds.topBarRect), false, `${theme}: toast must not overlap top bar`);
      assert.ok(
        toastBounds.toastRect.left >= 0 &&
          toastBounds.toastRect.top >= 0 &&
          toastBounds.toastRect.right <= toastBounds.viewport.width &&
          toastBounds.toastRect.bottom <= toastBounds.viewport.height,
        `${theme}: toast must not clip outside viewport`,
      );

      // Background refresh must still populate the remote models after ~3s with 0 page errors
      await page.waitForFunction(() => document.body.innerText.includes('slow-model-1'), { timeout: 8_000 });

      // Search must reach models outside the first batch, even without expanding it.
      const rows = '.otv-sc-model-row';
      const more = '.otv-sc-model-more button';
      const modelSearch = '[data-testid="settings-model-search-input"]';
      assert.equal((await page.$$(rows)).length, 100);
      await page.type(modelSearch, 'slow-model-205');
      await page.waitForSelector('[data-model-id="slow-model-205"]', { timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.click(more);
      await page.click(more);
      assert.equal((await page.$$(rows)).length, 205);
      assert.equal(await page.$(more), null);
      const providerSearch = '[data-testid="settings-provider-search-input"]';
      await page.type(providerSearch, 'AtlasCloud');
      assert.equal(await page.$eval('.otv-sc-detail-title', el => el.textContent), 'AtlasCloud');
      assert.equal(await page.$eval('.otv-sc-detail-col', el => el.scrollTop), 0);
      await page.type(providerSearch, '-unmatched');
      assert.equal(await page.$('.otv-sc-detail-header'), null);
      await page.click('[data-testid="settings-provider-search-clear"]');

      // 3. OPEND-7357: Also verify error Toast in Settings has ZERO overlap with header/topBar
      page.off('request', onRequest);
      await page.setRequestInterception(false);
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-footer button')].find((b) =>
          (b.textContent || '').includes('添加供应商'),
        );
        btn?.click();
      });
      await page.waitForFunction(
        () => document.querySelector('.otv-sc-page-title')?.textContent?.includes('添加模型供应商'),
        { timeout: 5_000 },
      );
      const dupInputs = await page.$$('.otv-sc-form-grid input');
      await dupInputs[0].type(`Slow Gateway ${theme}`);
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-inner button')].find((b) =>
          (b.textContent || '').includes('保存供应商'),
        );
        btn?.click();
      });
      await page.waitForSelector('.otv-toast[data-variant="error"]', { timeout: 5_000 });
      const errToastBounds = await page.evaluate(() => {
        const rect = (sel: string) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          toastRect: rect('.otv-toast[data-variant="error"]'),
          pageHeaderRect: rect('.otv-sc-page-header'),
          topBarRect: rect('.otv-row1'),
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      });
      assert.ok(errToastBounds.toastRect, `${theme}: error toast must be visible`);
      assert.equal(rectsOverlap(errToastBounds.toastRect, errToastBounds.pageHeaderRect), false, `${theme}: error toast must not overlap page header`);
      assert.equal(rectsOverlap(errToastBounds.toastRect, errToastBounds.topBarRect), false, `${theme}: error toast must not overlap top bar`);
      assert.ok(
        errToastBounds.toastRect.left >= 0 &&
          errToastBounds.toastRect.top >= 0 &&
          errToastBounds.toastRect.right <= errToastBounds.viewport.width &&
          errToastBounds.toastRect.bottom <= errToastBounds.viewport.height,
        `${theme}: error toast must not clip outside viewport`,
      );

      // Also verify saving an existing provider (handleSaveProvider) does not block on 3s remote /models
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item')].find((el) =>
          (el.textContent || '').includes('Slow Gateway'),
        );
        btn?.click();
      });
      await page.waitForFunction(
        () => document.querySelector('.otv-sc-detail-title')?.textContent?.includes('Slow Gateway'),
        { timeout: 5_000 },
      );
      const editSaveStart = Date.now();
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-detail-header button')].find((b) =>
          (b.textContent || '').includes('保存配置'),
        );
        btn?.click();
      });
      await page.waitForFunction(
        () => document.querySelector('.otv-go-success')?.textContent?.includes('已保存'),
        { timeout: 5_000 },
      );
      const editSaveElapsedMs = Date.now() - editSaveStart;
      assert.ok(
        editSaveElapsedMs < 1500,
        `${theme}: existing provider save took ${editSaveElapsedMs}ms, must NOT wait for 3000ms remote /models fetch`,
      );

      // Only change the temporary provider created by this test.
      const toggle = '.otv-sc-detail-col [role="switch"]';
      await page.click(toggle);
      await page.waitForSelector(`${toggle}[aria-checked="false"]:enabled`);
      await page.click('.otv-sc-detail-header button:last-child');
      await page.waitForSelector('.otv-sc-detail-inner .otv-go-success');
      const gateway = async () => (await handle.providers.listProviders()).find(p => p.name === `Slow Gateway ${theme}`);
      assert.equal((await gateway())?.enabled, false);
      const remove = '[data-testid="settings-provider-delete"]';
      await page.click(remove);
      await page.waitForSelector('[data-testid="delete-provider-dialog-cancel"]:focus', { timeout: 3000 });
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-testid="delete-provider-dialog"]', { hidden: true });
      assert.ok(await gateway());
      await page.click(remove);
      await page.click('[data-testid="delete-provider-dialog-confirm"]');
      await page.waitForSelector('[data-testid="delete-provider-dialog"]', { hidden: true });
      assert.equal(await gateway(), undefined);

      assert.deepEqual(pageErrors, [], `${theme}: expected zero page/unhandled errors`);
      await page.close();
    }
  });
});
