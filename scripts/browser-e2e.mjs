import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { createServer } from '../server/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR =
  process.env.OPENTV_BRAIN_DIR || path.join(REPO_ROOT, '.e2e-artifacts');
const DOCS_ASSETS_DIR = path.join(REPO_ROOT, 'docs', 'assets');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickByText(page, selector, textMatch) {
  return page.evaluate(
    (sel, match) => {
      const els = [...document.querySelectorAll(sel)];
      const found = els.find((el) => (el.textContent || '').trim().includes(match));
      if (!found) return false;
      found.click();
      return true;
    },
    selector,
    textMatch,
  );
}

async function waitForSelectorText(page, selector, textMatch, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await page.evaluate(
      (sel, match) => {
        const els = [...document.querySelectorAll(sel)];
        return els.some((el) => (el.textContent || '').includes(match));
      },
      selector,
      textMatch,
    );
    if (ok) return true;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${selector} containing "${textMatch}"`);
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 2,
    `${label}: horizontal overflow detected (scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth})`,
  );
}

async function capture(page, artifactFilename, docsFilename, description) {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await mkdir(DOCS_ASSETS_DIR, { recursive: true });
  const outPath = path.join(SCREENSHOT_DIR, artifactFilename);
  // These screenshots are also published in the README, even on signed-in machines.
  const mask = await page.addStyleTag({
    content: `
      .otv-sidebar-account,
      [data-testid="settings-providers-panel"] .otv-sc-detail-sub { visibility: hidden !important; }
    `,
  });
  try {
    await page.screenshot({ path: outPath, fullPage: false });
  } finally {
    await mask.evaluate((style) => style.remove());
  }
  if (docsFilename) {
    const docsPath = path.join(DOCS_ASSETS_DIR, docsFilename);
    await cp(outPath, docsPath);
  }
  console.log(`Screenshot: ${outPath} | ${description}`);
}

async function main() {
  const tempProjectsRoot = await mkdtemp(path.join(os.tmpdir(), 'opentv-browser-e2e-'));
  const tempCfgDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-browser-cfg-'));

  // Seed generated example projects so screenshots showcase both real completed dramas
  for (const exampleName of ['short-drama-neon-rain', 'comic-drama-cyber-changan']) {
    const src = path.join(REPO_ROOT, 'examples', exampleName);
    if (existsSync(path.join(src, 'project.json'))) {
      await cp(src, path.join(tempProjectsRoot, exampleName), { recursive: true });
    }
  }

  const handle = await createServer({
    port: 0,
    host: '127.0.0.1',
    projectsDir: tempProjectsRoot,
    configPath: path.join(tempCfgDir, 'config.json'),
    templatesPath: path.join(tempCfgDir, 'templates.json'),
    prismCatalog: process.env.OPENTV_PRISM_ENV ? undefined : { env: 'off' },
    enableWatcher: false,
    tracking: { spmA: null },
  });
  const info = await handle.listen(0, '127.0.0.1');
  const baseUrl = info.url;
  console.log(`OpenTV Browser E2E server listening at ${baseUrl}`);

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const http500s = [];
  let page;

  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on('response', (res) => {
      if (res.status() >= 500) {
        http500s.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. Load Home Dashboard (1440x900, Dark Theme)
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('[data-testid="home-view"]', { timeout: 15_000 });
    const expectedEmail = process.env.OPENTV_LIVE_TEST_EMAIL?.trim();
    if (!expectedEmail) {
      console.log('Skipping OpenDesign account checks: OPENTV_LIVE_TEST_EMAIL is not set');
    }
    await sleep(500);
    await assertNoHorizontalOverflow(page, 'Home 1440px');
    await capture(
      page,
      'e2e-01-home-dark.png',
      'home-dashboard.png',
      `${BRAND.displayName} Home Dashboard (1440x900 dark theme) with a composer, playable samples and editable templates`,
    );

    // Check the whole grid, including the two playable samples and the partial last row.
    for (const [width, columns] of [[760, 1], [1024, 2], [1440, 3]]) {
      await page.setViewport({ width, height: 900, deviceScaleFactor: 2 });
      await assertNoHorizontalOverflow(page, 'Templates ' + width + 'px');
      const covers = await page.$$eval('.otv-featured-cover', elements =>
        elements.map(el => el.getBoundingClientRect().toJSON()),
      );
      assert.ok(covers.length >= 8);
      for (const [index, rect] of covers.entries()) {
        assert.ok(Math.abs(rect.width * 9 / 16 - rect.height) < 1);
        assert.equal(rect.left, covers[index % columns].left);
        assert.equal(rect.top, covers[index - index % columns].top);
      }
    }
    const checkCampaignPosition = async () => {
      const position = await page.$eval('.otv-announcement', el => [
        el.getBoundingClientRect().top, el.offsetHeight, el.nextElementSibling.getBoundingClientRect().top,
      ]);
      assert.deepEqual(position, [0, 40, 40]);
    };
    await checkCampaignPosition();

    // Looking at a sample must not create a project or launch a run.
    assert.equal(await page.$('[data-testid="tab-home-btn"]'), null);
    assert.equal(await page.$('[data-testid="home-recent"]'), null);
    assert.ok(await page.$('[data-testid="featured-case-case-xianxia-sword"]'));
    const cover = '[data-testid="home-poster-case-cyber-changan"]';
    const useTemplate = '[data-testid="featured-case-case-cyber-changan"]';
    await page.mouse.move(1, 1);
    assert.equal(await page.$eval(useTemplate, el => getComputedStyle(el).opacity), '0');
    await page.hover(cover);
    assert.equal(await page.$eval(useTemplate, el => getComputedStyle(el).opacity), '1');
    const countProjects = async () => {
      const response = await fetch(new URL('/api/projects', baseUrl));
      assert.ok(response.ok);
      return (await response.json()).projects.length;
    };
    const projectCount = await countProjects();
    await page.click(cover);
    await page.waitForSelector('dialog[open] video', { visible: true });
    const preview = await page.$eval('dialog[open] video', video => ({
      src: new URL(video.src).pathname, poster: new URL(video.poster).pathname,
    }));
    assert.equal(preview.src, '/api/remake/sample-media/sample-cyber-changan/video');
    assert.match(preview.poster, /\.webp$/);
    await page.waitForFunction(() => document.querySelector('dialog[open] video')?.readyState >= 1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[open] video', { hidden: true });
    assert.equal(await countProjects(), projectCount);
    assert.equal(await page.$('[data-testid="tab-add-project-btn"]'), null);
    assert.equal(await page.$eval('.otv-wordmark', el => el.textContent), BRAND.displayName);
    assert.ok(await page.$('.otv-announcement + [data-testid="project-tab-bar"]'));
    assert.equal(await page.$('.otv-row1-start button'), null);
    await page.click('[data-testid="home-import-menu"]');
    await page.waitForSelector('[data-testid="link-folder-btn"]', { visible: true });
    assert.ok(await page.$('[data-testid="home-import-zip"]'));
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="link-folder-btn"]', { hidden: true });

    // 1b. Light Theme Home Dashboard Screenshot (via bottom-left user popover)
    await page.click('[data-testid="sidebar-user-btn"]');
    await page.waitForSelector('[data-slot="dark-mode-option"][data-mode="light"]', { timeout: 5_000 });
    if (expectedEmail) {
      await waitForSelectorText(page, '.otv-user-popover', 'OpenDesign Cloud', 10_000);
    }
    await page.click('[data-slot="dark-mode-option"][data-mode="light"]');
    await page.keyboard.press('Escape');
    await sleep(350);
    await assertNoHorizontalOverflow(page, 'Home Light 1440px');
    await capture(
      page,
      'e2e-01b-home-light.png',
      null,
      `${BRAND.displayName} Home Dashboard (1440x900 light theme) matching LibTV light layout`,
    );
    await page.click('[data-testid="sidebar-user-btn"]');
    await page.waitForSelector('[data-slot="dark-mode-option"][data-mode="dark"]', { timeout: 5_000 });
    await page.click('[data-slot="dark-mode-option"][data-mode="dark"]');
    await page.keyboard.press('Escape');
    await sleep(250);

    // 2. Verify Home subviews: Projects, Assets, Plugins, Usage Analytics, Featured Templates Remix
    const sidebarHeader = () => page.$$eval('.otv-row1-start > *', elements =>
      elements.map(el => [el.textContent, el.getAttribute('aria-label'), el.getBoundingClientRect().toJSON()]),
    );
    const homeHeader = await sidebarHeader();
    assert.match(await page.$eval('[data-testid="nav-home"]', el => el.innerText.trim()), /^(创作|Create)$/);
    assert.equal(await page.$('[data-testid="tab-switcher-btn"]'), null);
    const accountUsage = '.otv-sidebar-account [data-testid="account-usage"]';
    assert.equal(await page.$('[data-testid="nav-usage"]'), null);
    assert.equal(await page.$('.otv-sidebar-usage-summary'), null);
    await page.hover(accountUsage);
    assert.equal(await page.$eval(accountUsage, el => getComputedStyle(el).textDecorationLine), 'none');
    assert.match(await page.$eval(accountUsage, el => el.innerText), /^(用量明细|Usage details|(余额|余量|Balance) \$[\d,.]+)$/);
    assert.doesNotMatch(await page.$eval('[data-testid="sidebar-user-btn"]', el => el.innerText), /OpenDesign Cloud|AtlasCloud \/ Local/);
    await page.click(accountUsage);
    await page.waitForSelector('.otv-user-popover', { visible: true, timeout: 5_000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.otv-user-popover', { hidden: true, timeout: 5_000 });
    const checkPageTitle = async () => {
      await page.waitForSelector('main h1.otv-page-title', { visible: true });
      const title = await page.$eval('main h1', el => [
        getComputedStyle(el).fontSize, getComputedStyle(el).fontWeight, el.closest('div').querySelectorAll(':scope > svg, h1 svg').length,
      ]);
      assert.deepEqual(title, ['20px', '700', 0]);
    };
    for (const [navId, expectedTestId] of [
      ['nav-projects', '[data-testid="projects-view"]'],
      ['nav-assets', '[data-testid="assets-view"]'],
      ['nav-mcp', '[data-testid="mcp-hub-view"]'],
      ['nav-plugins', '[data-testid="plugins-view"]'],
      ['nav-academy', 'main h1.otv-page-title'],
      ['nav-challenge', 'main h1.otv-page-title'],
    ]) {
      await page.click(`[data-testid="${navId}"]`);
      await page.waitForSelector(expectedTestId, { timeout: 10_000 });
      await checkCampaignPosition();
      await checkPageTitle();
      assert.deepEqual(await sidebarHeader(), homeHeader, navId);
      const gap = await page.evaluate(() => {
        const banner = document.querySelector('.otv-announcement');
        const content = document.querySelector('.otv-home-container');
        return content.getBoundingClientRect().top - banner.getBoundingClientRect().bottom;
      });
      assert.equal(gap, 16, navId);
      assert.equal(await page.$('[data-testid="tab-add-project-btn"]'), null);
      await sleep(200);
    }

    // Usage & Cost Analytics view
    await page.goto(new URL('/usage', baseUrl).href, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="usage-view"]', { timeout: 10_000 });
    assert.equal(new URL(page.url()).pathname, '/usage');
    assert.equal(await page.$eval(accountUsage, el => getComputedStyle(el).textDecorationLine), 'none');
    assert.equal(await page.$('.otv-user-popover'), null);
    await checkPageTitle();
    await sleep(450);
    await assertNoHorizontalOverflow(page, 'Usage Analytics 1440px');
    await capture(
      page,
      'e2e-11-usage-analytics.png',
      'usage-analytics.png',
      `Usage & Cost Analytics Dashboard comparing ${BRAND.displayName} spend vs Seedance 2.5 benchmark`,
    );

    // Featured Templates Remix -> opens real multi-node template project
    await page.click('[data-testid="nav-featured"]');
    await page.waitForSelector('[data-testid="featured-view"]', { timeout: 10_000 });
    await checkPageTitle();
    const remixBtn = await page.waitForSelector('[data-testid="remix-template-tpl-comic-changan-16x9"]:enabled', {
      timeout: 10_000,
    });
    await checkCampaignPosition();
    await remixBtn.click();
    await page.waitForSelector('.react-flow__node', { timeout: 15_000 });
    await checkCampaignPosition();
    const tplNodesCount = await page.evaluate(
      () => document.querySelectorAll('.react-flow__node').length,
    );
    assert.ok(tplNodesCount >= 4, `Expected >=4 template nodes on canvas, got ${tplNodesCount}`);

    // Pick a specific remapped shot without starting a generation job.
    await page.click('[data-testid="quick-edit-video"]');
    await page.waitForSelector('[data-testid^="quick-target-"]');
    const shotOptions = await page.$$('[data-testid^="quick-target-"]');
    assert.equal(shotOptions.length, 2);
    const shotId = await shotOptions[1].evaluate(el => el.dataset.testid.slice('quick-target-'.length));
    await shotOptions[1].click();
    await page.waitForSelector(`.react-flow__node.selected[data-id="${shotId}"]`);
    await page.waitForSelector('.otv-param-dock-wrap textarea');
    await page.click('[data-testid="dismiss-quick-edit"]');
    await page.waitForSelector('[data-testid="template-quick-edit"]', { hidden: true });
    assert.ok(await page.$('.otv-param-dock-wrap textarea'), 'Dismissal keeps the current editor open');

    // The selected shot has a single floating toolbar outside the artwork and title.
    const toolbar = await page.waitForSelector('.otv-node-actions', { visible: true });
    assert.equal(await toolbar.evaluate(el => el.closest('.otv-node-eyebrow, .otv-node-surface')), null);
    assert.equal(await page.$('.react-flow__node.selected .otv-node-eyebrow-meta'), null);
    await page.click('[data-testid="dock-params-btn"]');
    await page.waitForSelector('.otv-dock-popover');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.otv-dock-popover', { hidden: true });

    // A fresh remix has prompts but no generated footage.
    await page.click('[data-testid="export-settings-btn"]');
    const exportButton = await page.waitForSelector('[data-testid="export-confirm"]');
    assert.equal(await exportButton.evaluate(el => el.disabled), true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="export-modal"]', { hidden: true });

    // 3. Verify Multi-Project Tabs + Canvas Switcher + Left Drawers + Undo/Redo + Save Template + Interactive Agent Turn
    assert.equal(await page.$('[data-testid="tab-add-project-btn"]'), null);
    await page.locator('[data-testid="add-canvas-btn"]').click();
    await page.waitForFunction(() => Number(document.querySelector('[data-testid="canvas-switcher-btn"]')?.dataset.canvasCount) >= 2);
    await page.locator('[data-testid="canvas-switcher-btn"]').click();
    await page.waitForSelector('.otv-canvas-switcher-item[aria-current="page"]');
    const canvasCount = await page.$$eval('.otv-canvas-switcher-item', items => items.length);
    assert.ok(canvasCount >= 2, `Expected >=2 canvases, got ${canvasCount}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="canvas-switcher-popover"]', { hidden: true });

    const switcherMeta = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="tab-switcher-btn"]');
      const tabs = Array.from(document.querySelectorAll('.otv-row1-tabs [role="tab"]'));
      const lastTab = tabs[tabs.length - 1];
      const btnRect = btn?.getBoundingClientRect();
      const tabRect = lastTab?.getBoundingClientRect();
      return {
        title: btn?.getAttribute('title'),
        gapFromLastTab: btnRect && tabRect ? Math.round(btnRect.left - tabRect.right) : 0,
      };
    });
    assert.equal(switcherMeta.title, '切换或打开项目');
    assert.ok(switcherMeta.gapFromLastTab <= 24, 'Project switcher should follow the last tab');

    await page.click('[data-testid="tab-switcher-btn"]');
    await page.locator('[data-testid="tab-add-project-btn"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('.otv-row1-tabs [role="tab"]').length >= 2,
      { timeout: 10_000 },
    );

    for (const drawerLabel of ['节点列表', '素材广场', '资产库', '添加节点', '全部功能']) {
      const clicked = await clickByText(page, '.otv-rail-btn', drawerLabel);
      assert.ok(clicked, `Failed to click left rail tab "${drawerLabel}"`);
      await sleep(200);
    }
    const addDrawerOpen = await page.$('.otv-drawer[aria-label="添加节点"]');
    if (!addDrawerOpen) {
      await clickByText(page, '.otv-rail-btn', '添加节点');
      await page.waitForSelector('.otv-drawer[aria-label="添加节点"]', { timeout: 5_000 });
    }
    await sleep(200);
    await clickByText(page, '.otv-menu-node-item', '文本');
    await sleep(350);
    await clickByText(page, '.otv-menu-node-item', '图片');
    await page.waitForFunction(
      () => document.querySelectorAll('.react-flow__node').length >= 2,
      { timeout: 10_000 },
    );
    await clickByText(page, '.otv-rail-btn', '添加节点');
    await sleep(200);

    // Undo / Redo test (toolbar buttons + state check)
    const beforeUndo = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length);
    await page.click('[data-testid="undo-btn"]');
    await sleep(250);
    const afterUndo = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length);
    assert.equal(afterUndo, beforeUndo - 1, `Expected Undo to reduce node count from ${beforeUndo} to ${beforeUndo - 1}`);
    await page.click('[data-testid="redo-btn"]');
    await sleep(250);
    const afterRedo = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length);
    assert.equal(afterRedo, beforeUndo, 'Expected Redo to restore node count');

    // Save Custom Template popover
    await page.click('[data-testid="save-template-btn"]');
    await sleep(200);
    const savedTplConfirm = await clickByText(page, '.otv-row2 .otv-popover button.otv-btn-primary', '保存');
    if (savedTplConfirm) {
      await sleep(300);
    }

    // Interactive Agent Turn on sandbox project
    const sandboxComposer = await page.waitForSelector('.otv-agent-composer textarea', {
      timeout: 10_000,
    });
    await sandboxComposer.click();
    await page.keyboard.type('Add one video node labeled 测试视频 using minimax/h3-developer/image-to-video and confirm.');
    await clickByText(page, '.otv-agent-composer button.otv-btn-primary', '发送');
    await waitForSelectorText(page, '.otv-msg-assistant', '测试视频', 45_000);
    await sleep(600);

    // 4. Open populated Neon Rain Short Drama project via Row 1 Home button (verifies goHome resets homeTab to 'home')
    await page.click('[data-testid="tab-home-btn"]');
    await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
    await page.click('[data-testid="nav-projects"]');
    await page.waitForSelector('[data-testid="project-card-short-drama-neon-rain"]');
    await page.click('[data-testid="project-card-short-drama-neon-rain"]');
    await page.waitForSelector('.react-flow__node', { timeout: 15_000 });
    await sleep(600);

    // Verify .opentv.zip HTTP export endpoint returns valid zip
    const exportCheck = await page.evaluate(async () => {
      const res = await fetch('/api/projects/short-drama-neon-rain/export?wait=1');
      const buf = await res.arrayBuffer();
      return { status: res.status, ct: res.headers.get('content-type'), bytes: buf.byteLength };
    });
    assert.equal(exportCheck.status, 200);
    assert.ok(exportCheck.bytes > 1000, 'Expected non-empty .opentv.zip export');

    // Fit View so full Neon Rain DAG is centered cleanly
    const fitBtn = await page.$('button[aria-label="适应画布视图"], button[aria-label="Fit View"]');
    if (fitBtn) {
      await fitBtn.click();
      await sleep(500);
    }
    await assertNoHorizontalOverflow(page, 'Canvas Fit-View 1440px');
    await capture(
      page,
      'e2e-02-canvas-dark.png',
      'canvas-workspace.png',
      `${BRAND.displayName} Infinite Canvas (Fit-View) showing full Neon Rain 9:16 Short Drama DAG + Docked Agent Panel`,
    );

    // Test Branch A/B Compare button on Shot 1 Video node, then Undo it back so DAG stays clean
    const countBeforeBranch = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length);
    const branched = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.react-flow__node')];
      const target = nodes.find((n) => (n.textContent || '').includes('Shot 1 视频')) || nodes[0];
      const btn = target?.querySelector('button[aria-label="A/B 分支对比"], button[aria-label="Branch A/B Compare"]');
      if (!btn) return false;
      btn.click();
      return true;
    });
    assert.ok(branched, 'Expected Branch A/B Compare button on node');
    await sleep(300);
    const countAfterBranch = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length);
    assert.equal(countAfterBranch, countBeforeBranch + 1, 'Expected A/B branch to create 1 comparison node');
    await page.click('[data-testid="undo-btn"]');
    await sleep(250);

    // 5. Select Shot 1 Video node -> show Floating Param Dock + Model Picker
    const clickedVideo = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.react-flow__node')];
      const target =
        nodes.find((n) => (n.textContent || '').includes('Shot 1 视频')) ||
        nodes.find((n) => (n.textContent || '').includes('视频')) ||
        nodes[0];
      if (!target) return false;
      target.click();
      return true;
    });
    assert.ok(clickedVideo, 'Expected to select a video node');
    await page.waitForSelector('.otv-param-dock', { timeout: 10_000 });
    await sleep(350);

    const modelBtnClicked = await page.evaluate(() => {
      const dock = document.querySelector('.otv-param-dock');
      if (!dock) return false;
      const btns = [...dock.querySelectorAll('button')];
      const modelBtn = btns.find((b) =>
        /H3|HappyWan|Nano|GPT|DeepSeek|MAGI|模型/i.test(b.textContent || ''),
      );
      if (!modelBtn) return false;
      modelBtn.click();
      return true;
    });
    if (modelBtnClicked) {
      await sleep(300);
      await capture(
        page,
        'e2e-03-param-dock-models.png',
        'node-param-dock.png',
        'Floating Node Parameter Dock with 1/10-price Model Picker open',
      );
      await page.keyboard.press('Escape');
      await sleep(200);
      const dockPopClosed = await page.$('.otv-param-dock .otv-dock-popover');
      assert.equal(dockPopClosed, null, 'Expected Escape to dismiss NodeParamDock popover');
      await page.mouse.click(220, 180);
      await sleep(250);
    }

    // 6. Test Agent Panel `@` Mentions + Escape dismissal + Floating Window Mode
    const agentComposer = await page.waitForSelector('.otv-agent-composer textarea', {
      timeout: 10_000,
    });
    await agentComposer.click();
    await page.keyboard.type('@');
    await page.waitForSelector('.otv-agent-composer .otv-mention-popover', {
      timeout: 8_000,
    });
    await sleep(300);
    await capture(
      page,
      'e2e-04-agent-mentions.png',
      'agent-mentions.png',
      'Creation Agent Panel with live @ mention autocomplete popover (models, nodes, assets)',
    );
    await page.keyboard.press('Escape');
    await sleep(200);
    const popoverStillOpen = await page.$('.otv-agent-composer .otv-mention-popover');
    assert.equal(popoverStillOpen, null, 'Expected Escape to dismiss @ mention popover');
    await page.keyboard.press('Backspace');

    const floatBtn = await page.$('button[title="浮动窗口"], button[title="Float Window"]');
    if (floatBtn) {
      await floatBtn.click();
      await page.waitForSelector('.otv-agent-floating', { timeout: 8_000 });
      await sleep(300);
      await capture(
        page,
        'e2e-05-agent-floating.png',
        'agent-floating.png',
        'Draggable Floating Creation Agent Window over the infinite canvas',
      );
      const dockBtn = await page.$('button[title="停靠右侧栏"], button[title="Dock Sidebar"]');
      if (dockBtn) {
        await dockBtn.click();
        await sleep(300);
      }
    }

    // 7. Test v2 Storyboard Mode (Consistency Lock Strip + Multi-Track Timeline + SRT Toggle + Video readyState)
    const viewSwitcherClicked = await clickByText(
      page,
      '.otv-canvas-bottom-bar button',
      '节点画布',
    );
    assert.ok(viewSwitcherClicked, 'Expected view switcher button in CanvasBottomBar');
    await sleep(200);
    const switchedToStoryboard = await clickByText(
      page,
      '.otv-canvas-bottom-bar .otv-popover button',
      '故事板',
    );
    assert.ok(switchedToStoryboard, 'Expected Storyboard option in view switcher popover');
    await page.waitForSelector('.otv-storyboard', { timeout: 10_000 });

    // Verify v2 Storyboard elements
    const sbCheck = await page.evaluate(() => {
      const text = document.querySelector('.otv-storyboard')?.textContent || '';
      return {
        hasLock: text.includes('锁定一致性') || text.includes('一致性已锁定'),
        hasTimeline: text.includes('视频片段') && text.includes('对白 TTS'),
        hasSrt: text.includes('SRT'),
      };
    });
    assert.ok(sbCheck.hasLock, 'Storyboard should display Consistency Lock strip');
    assert.ok(sbCheck.hasTimeline, 'Storyboard should display Multi-Track Timeline Bar');
    assert.ok(sbCheck.hasSrt, 'Storyboard should display SRT subtitle toggle');

    assert.equal(await page.$('.otv-sb-video-thumb-box video'), null);
    await page.click('.otv-sb-video-card:has(img) .otv-sb-tile-hit');
    await page.click('.otv-sb-visual-stage img.otv-sb-visual-video');
    const videoStates = await page.evaluate(async () => {
      const vids = [...document.querySelectorAll('.otv-storyboard video')];
      await Promise.all(
        vids.map(
          (v) =>
            new Promise((resolve) => {
              if (v.readyState >= 2) return resolve();
              const timer = setTimeout(resolve, 4000);
              v.addEventListener(
                'loadeddata',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            }),
        ),
      );
      return vids.map((v) => v.readyState);
    });
    assert.ok(videoStates.some((s) => s >= 2), `Expected playable <video> in Storyboard, got readyStates=${JSON.stringify(videoStates)}`);

    await sleep(300);
    await assertNoHorizontalOverflow(page, 'Storyboard 1440px');
    await capture(
      page,
      'e2e-06-storyboard-dark.png',
      'storyboard-mode.png',
      `${BRAND.displayName} v2 Storyboard Mode with Consistency Lock, Multi-Track Timeline, Shot Controls & FFmpeg Player`,
    );

    await clickByText(page, '.otv-storyboard button', '返回节点画布');
    await page.waitForSelector('.react-flow', { timeout: 10_000 });
    await sleep(300);

    // 8. Test Settings Center (OpenDesign Login + AtlasCloud + Local Agents)
    await page.click('[data-testid="rail-settings-btn"]');
    await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
    await page.click('[data-testid="settings-nav-models"]');
    await page.waitForSelector('[data-testid="settings-providers-panel"]', { timeout: 10_000 });
    if (expectedEmail) {
      await page.waitForFunction(
        (email) => document.querySelector('[data-testid="settings-providers-panel"]')?.textContent.includes(email),
        { timeout: 10_000 },
        expectedEmail,
      );
    }
    await sleep(300);
    await capture(
      page,
      'e2e-07-settings-models.png',
      'settings-models.png',
      'Settings Model Providers showing OpenDesign and AtlasCloud BYOK providers',
    );

    await page.click('[data-testid="settings-nav-agents"]');
    await page.waitForSelector('[data-testid="settings-agents-panel"]', { timeout: 10_000 });
    await waitForSelectorText(page, '[data-testid="settings-agents-panel"]', 'Codex', 10_000);
    await sleep(300);
    await capture(
      page,
      'e2e-08-settings-agents.png',
      'settings-agents.png',
      'Settings Local Agent Discovery showing Codex, Antigravity (agy), and Claude Code',
    );

    await page.click('[data-testid="settings-go-back"]');
    await page.waitForSelector('.react-flow', { timeout: 10_000 });
    await sleep(250);

    // 9. Test Light Theme on Fit-View Canvas
    const fitLightBtn = await page.$('button[aria-label="适应画布视图"], button[aria-label="Fit View"]');
    if (fitLightBtn) {
      await fitLightBtn.click();
      await sleep(300);
    }
    await page.click('[data-testid="rail-settings-btn"]');
    await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
    await page.click('[data-testid="settings-nav-appearance"]');
    await page.click('[data-testid="settings-theme-light"]');
    await page.click('[data-testid="settings-go-back"]');
    await page.waitForSelector('.react-flow', { timeout: 10_000 });
    await sleep(350);
    const themeAttr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    assert.equal(themeAttr, 'light', 'Expected data-theme="light" after toggle');
    await assertNoHorizontalOverflow(page, 'Canvas Light 1440px');
    await capture(
      page,
      'e2e-09-canvas-light.png',
      'canvas-light.png',
      `${BRAND.displayName} Infinite Canvas in Light Theme (Fit-View)`,
    );

    await page.click('[data-testid="rail-settings-btn"]');
    await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
    await page.click('[data-testid="settings-nav-appearance"]');
    await page.click('[data-testid="settings-theme-dark"]');
    await page.click('[data-testid="settings-go-back"]');
    await page.waitForSelector('.react-flow', { timeout: 10_000 });
    await sleep(250);

    // 9b. Mac & Windows Canvas Gesture + Overlay Scrollbar E2E Verification
    const readViewportTransform = async () =>
      page.evaluate(() => {
        const vp = document.querySelector('.react-flow__viewport');
        if (!vp) return null;
        const m = new DOMMatrixReadOnly(getComputedStyle(vp).transform);
        return { x: m.e, y: m.f, zoom: m.a };
      });

    const paneBox = await page.evaluate(() => {
      const pane = document.querySelector('.react-flow__pane');
      if (!pane) return null;
      const r = pane.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    });
    assert.ok(paneBox, 'Expected .react-flow__pane bounding box');

    // Trackpad 2-finger pan (fractional/XY deltas in auto mode)
    const vpBeforePan = await readViewportTransform();
    assert.ok(vpBeforePan, 'Expected .react-flow__viewport transform before trackpad pan');
    await page.evaluate(
      ({ cx, cy }) => {
        const pane = document.querySelector('.react-flow__pane');
        pane?.dispatchEvent(
          new WheelEvent('wheel', {
            deltaMode: 0,
            deltaX: 22,
            deltaY: 28,
            clientX: cx,
            clientY: cy,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      paneBox,
    );
    await sleep(120);
    const vpAfterPan = await readViewportTransform();
    assert.ok(vpAfterPan && vpAfterPan.x < vpBeforePan.x - 10, `Expected trackpad scroll to pan X left (before=${vpBeforePan.x}, after=${vpAfterPan?.x})`);
    assert.ok(vpAfterPan && vpAfterPan.y < vpBeforePan.y - 10, `Expected trackpad scroll to pan Y up (before=${vpBeforePan.y}, after=${vpAfterPan?.y})`);
    assert.ok(vpAfterPan && Math.abs(vpAfterPan.zoom - vpBeforePan.zoom) < 0.002, 'Expected trackpad pan to preserve zoom level');

    // Trackpad pinch / Ctrl+Wheel zoom
    await page.evaluate(
      ({ cx, cy }) => {
        const pane = document.querySelector('.react-flow__pane');
        pane?.dispatchEvent(
          new WheelEvent('wheel', {
            deltaMode: 0,
            deltaY: -35,
            ctrlKey: true,
            clientX: cx,
            clientY: cy,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      paneBox,
    );
    await sleep(120);
    const vpAfterPinch = await readViewportTransform();
    assert.ok(vpAfterPinch && vpAfterPinch.zoom > vpAfterPan.zoom + 0.02, `Expected pinch/Ctrl+wheel to zoom in (before=${vpAfterPan.zoom}, after=${vpAfterPinch?.zoom})`);

    // Configure Windows Mouse mode + Always-visible Overlay Scrollbars in Settings
    await page.click('[data-testid="rail-settings-btn"]');
    await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
    await page.click('[data-testid="settings-nav-general"]');
    await page.waitForSelector('[data-testid="canvas-input-mode-select"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-input-mode-select"]');
    await page.waitForSelector('[data-testid="canvas-input-mode-select-option-mouse"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-input-mode-select-option-mouse"]');
    await page.click('[data-testid="canvas-scrollbar-mode-select"]');
    await page.waitForSelector('[data-testid="canvas-scrollbar-mode-select-option-always"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-scrollbar-mode-select-option-always"]');
    await page.click('[data-testid="settings-go-back"]');
    await page.waitForSelector('.react-flow__pane', { timeout: 10_000 });
    await sleep(250);

    // Mouse wheel zoom in explicit Mouse mode
    const vpBeforeMouseZoom = await readViewportTransform();
    await page.evaluate(
      ({ cx, cy }) => {
        const pane = document.querySelector('.react-flow__pane');
        pane?.dispatchEvent(
          new WheelEvent('wheel', {
            deltaMode: 0,
            deltaX: 0,
            deltaY: -120,
            clientX: cx,
            clientY: cy,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      paneBox,
    );
    await sleep(120);
    const vpAfterMouseZoom = await readViewportTransform();
    assert.ok(vpBeforeMouseZoom && vpAfterMouseZoom && vpAfterMouseZoom.zoom > vpBeforeMouseZoom.zoom + 0.02, 'Expected mouse wheel to zoom in Mouse mode');

    // Verify Overlay Scrollbars visible and drag horizontal thumb
    await page.waitForSelector('[data-testid="canvas-scrollbar-x"].visible', { timeout: 5_000 });
    await page.waitForSelector('[data-testid="canvas-scrollbar-y"].visible', { timeout: 5_000 });
    const thumbBox = await page.evaluate(() => {
      const thumb = document.querySelector('[data-testid="canvas-scrollbar-thumb-x"]');
      if (!thumb) return null;
      const r = thumb.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    });
    assert.ok(thumbBox, 'Expected horizontal canvas scrollbar thumb');
    const vpBeforeThumbDrag = await readViewportTransform();
    await page.mouse.move(thumbBox.cx, thumbBox.cy);
    await page.mouse.down();
    await page.mouse.move(thumbBox.cx + 40, thumbBox.cy, { steps: 4 });
    await page.mouse.up();
    await sleep(150);
    const vpAfterThumbDrag = await readViewportTransform();
    assert.ok(vpBeforeThumbDrag && vpAfterThumbDrag && vpAfterThumbDrag.x !== vpBeforeThumbDrag.x, 'Expected dragging horizontal canvas scrollbar thumb to pan viewport');

    // Reset input mode + scrollbar mode to Auto defaults
    await page.click('[data-testid="canvas-input-mode-btn"]');
    await page.waitForSelector('[data-testid="canvas-input-mode-option-auto"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-input-mode-option-auto"]');
    await page.click('[data-testid="rail-settings-btn"]');
    await page.waitForSelector('[data-testid="settings-modal"]', { timeout: 10_000 });
    await page.click('[data-testid="settings-nav-general"]');
    await page.waitForSelector('[data-testid="canvas-scrollbar-mode-select"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-scrollbar-mode-select"]');
    await page.waitForSelector('[data-testid="canvas-scrollbar-mode-select-option-auto"]', { timeout: 5_000 });
    await page.click('[data-testid="canvas-scrollbar-mode-select-option-auto"]');
    await page.click('[data-testid="settings-go-back"]');
    await page.waitForSelector('.react-flow__pane', { timeout: 10_000 });
    await sleep(200);

    // 10. Test Narrow Viewport (900x720)
    await page.setViewport({ width: 900, height: 720, deviceScaleFactor: 2 });
    await sleep(400);
    await assertNoHorizontalOverflow(page, 'Canvas Narrow 900px');
    await capture(
      page,
      'e2e-10-narrow-900px.png',
      null,
      `${BRAND.displayName} Canvas Workspace at narrow 900x720 viewport with zero horizontal overflow`,
    );

    await page.click('[data-testid="tab-home-btn"]');
    await page.waitForSelector('[data-testid="home-view"]', { timeout: 10_000 });
    await sleep(300);
    await assertNoHorizontalOverflow(page, 'Home Narrow 900px');

    // 11. Test Mobile/Narrow 540px Viewport on Home + Usage Analytics
    await page.setViewport({ width: 540, height: 780, deviceScaleFactor: 2 });
    await sleep(350);
    await assertNoHorizontalOverflow(page, 'Home Narrow 540px');
    await page.goto(new URL('/usage', baseUrl).href, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="usage-view"]', { timeout: 10_000 });
    await sleep(300);
    await assertNoHorizontalOverflow(page, 'Usage Narrow 540px');

    assert.equal(consoleErrors.length, 0, `Browser console errors:\n${consoleErrors.join('\n')}`);
    assert.equal(pageErrors.length, 0, `Uncaught page errors:\n${pageErrors.join('\n')}`);
    assert.equal(http500s.length, 0, `HTTP >= 500 errors:\n${http500s.join('\n')}`);

    console.log('\nBROWSER E2E VERIFICATION PASSED WITH 0 ERRORS.');
  } catch (err) {
    try {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'e2e-debug-fail.png') });
      const infoDump = await page.evaluate(() => ({
        url: location.href,
        nodes: document.querySelectorAll('.react-flow__node').length,
        drawers: [...document.querySelectorAll('.otv-drawer')].map((d) => d.getAttribute('aria-label')),
      }));
      console.error('DEBUG FAIL INFO:', JSON.stringify({ infoDump, consoleErrors, pageErrors, http500s }, null, 2));
    } catch { /* fail-open: best-effort debug dump before rethrowing original error */ }
    throw err;
  } finally {
    await browser.close();
    await handle.close();
    await rm(tempProjectsRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(tempCfgDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('Browser E2E failed:', err);
  process.exit(1);
});
