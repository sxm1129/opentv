import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AIAPBOT_BASE_URL, AIAPBOT_PORTAL_URL } from '../shared/aiapbot-models.ts';
import { browserTestConfig, launchBrowser } from './helpers/browser.ts';
import { createServer } from './fixtures/server.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromePath(): string | null {
  const candidates = [
    browserTestConfig.executablePath,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

test('Aiapbot settings expose the official MaaS portal link', async (t) => {
  const chromePath = resolveChromePath();
  if (!existsSync(path.join(WEB_DIST_DIR, 'index.html')) || !chromePath) {
    t.skip('Requires built web/dist and local Chrome binary');
    return;
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-aiapbot-portal-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const configPath = path.join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    providers: [{
      id: 'aiapbot',
      kind: 'aiapbot',
      name: 'Aiapbot',
      enabled: true,
      baseUrl: AIAPBOT_BASE_URL,
    }],
  }), 'utf8');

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
  t.after(async () => {
    await handle.close();
  });
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, {
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(`${url}/settings/providers`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="settings-providers-panel"] .otv-sc-list-item', { timeout: 15_000 });
  await page.evaluate(() => {
    const item = [...document.querySelectorAll<HTMLButtonElement>('.otv-sc-list-item')].find((el) =>
      (el.textContent || '').includes('Aiapbot'),
    );
    item?.click();
  });
  await page.waitForSelector('[data-testid="aiapbot-portal-link"]', { visible: true, timeout: 10_000 });
  const href = await page.$eval('[data-testid="aiapbot-portal-link"]', (el) => (el as HTMLAnchorElement).href);
  const label = await page.$eval('[data-testid="aiapbot-portal-link"]', (el) => el.textContent ?? '');
  assert.equal(href, `${AIAPBOT_PORTAL_URL}/`);
  assert.match(label, /Open MaaS Portal|打开 MaaS 控制台/);
});
