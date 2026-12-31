import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { communityChat } from '../web/src/i18n/community-chat.ts';

test('the community entry follows the UI language in the top bar, help and settings', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires local Chrome and npm run build');
  }

  const home = await mkdtemp(path.join(tmpdir(), 'opentv-community-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  const server = await createServer({
    webDistDir, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    prismCatalog: { env: 'off' }, tracking: { spmA: null },
  });
  fixture.trackStudio(server);
  const { url } = await server.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1280, height: 768 });

  async function switchLanguage(language: 'zh' | 'en') {
    await page.waitForSelector('[data-testid="sidebar-user-btn"]');
    await page.click('[data-testid="sidebar-user-btn"]');
    const option = '[data-testid="locale-' + language + '-btn"]';
    await page.waitForSelector(option, { visible: true });
    await page.click(option);
    await page.keyboard.press('Escape');
    await page.waitForSelector(option, { hidden: true });
  }

  async function checkChat(container: string, platform: 'feishu' | 'discord') {
    const trigger = container + ' [data-testid="community-chat"]';
    const popup = '.otv-community-chat';
    await page.waitForSelector(trigger, { visible: true });
    assert.equal(await page.$$eval(trigger, els => els.length), 1);
    const label = await page.$eval(trigger, el => el.textContent);
    assert.equal(label, platform === 'feishu' ? communityChat['zh-CN'].label : 'Discord');
    if (container === '.otv-row1-right') {
      assert.equal(await page.$('.otv-home-sidebar [data-testid="community-chat"]'), null);
      const aligned = await page.$eval(trigger, el => {
        const button = el.getBoundingClientRect();
        const stars = document.querySelector('[data-testid="github-stars-link"]')!.getBoundingClientRect();
        const brand = document.querySelector('.otv-brand-lockup')!.getBoundingClientRect();
        return brand.right <= button.left && button.right <= stars.left && stars.right <= innerWidth
          && button.top === stars.top && button.height === stars.height;
      });
      assert.ok(aligned, 'Community and GitHub must fit side by side in the top right');
    }
    const tooltip = '.otv-icon-tooltip:popover-open';
    await page.hover(trigger);
    if (platform === 'feishu') {
      await page.waitForSelector(popup + ' img', { visible: true });
      assert.ok(await page.$eval(trigger + ' img', el => (el as HTMLImageElement).naturalWidth > 0));
      await page.hover(popup + ' a');
    } else {
      await page.waitForSelector(tooltip);
      assert.match(await page.$eval(tooltip, el => el.textContent ?? ''), /#opentv/);
      if (container === '.otv-row1-right') {
        assert.ok(await page.$eval(tooltip, (tip, button) => {
          const rect = tip.getBoundingClientRect();
          return rect.top > document.querySelector(button)!.getBoundingClientRect().bottom && rect.right <= innerWidth;
        }, trigger));
      }
      await page.click(trigger);
    }
    await page.waitForSelector(popup + ' a', { visible: true });
    assert.equal(await page.$(tooltip), null);
    const links = await page.$$eval(popup + ' a', els => els.map(el => ({
      href: el.getAttribute('href'), target: el.getAttribute('target'),
    })));
    assert.ok(links.every(link => link.target === '_blank'));
    if (platform === 'feishu') {
      assert.equal(links.length, 1);
      assert.match(links[0].href!, /^https:\/\/applink\.feishu\.cn\/client\/chat\/chatter\/add_by_link\?link_token=.+/);
      await page.waitForFunction(selector => document.querySelector<HTMLImageElement>(selector)?.naturalWidth, {}, popup + ' img');
    } else {
      assert.deepEqual(links.map(link => link.href), [
        'https://discord.gg/mHAjSMV6gz',
        'https://discord.com/channels/1479002485040480266/1583048898300215327',
      ]);
      assert.equal(await page.$(popup + ' img'), null);
    }
    if (platform === 'feishu') {
      await page.mouse.move(1, 1);
      await page.waitForSelector(popup, { hidden: true });
      await page.focus(trigger);
      await page.keyboard.press('Enter');
      await page.waitForSelector(popup, { visible: true });
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector(popup, { hidden: true });
  }

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await switchLanguage('zh');
  await checkChat('.otv-row1-right', 'feishu');
  for (const width of [390, 320]) {
    await page.setViewport({ width, height: 844 });
    await checkChat('.otv-row1-right', 'feishu');
  }
  await page.setViewport({ width: 1280, height: 768 });
  await switchLanguage('en');
  await checkChat('.otv-row1-right', 'discord');
  await page.click('.otv-home-help-fab');
  await checkChat('.otv-modal', 'discord');

  await page.goto(url + '/settings/general', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="settings-language-select"]');
  await page.click('[data-testid="settings-language-select"]');
  await page.waitForSelector('[data-testid="settings-language-select-option-en-US"]');
  assert.ok(await page.$('[data-testid="settings-language-select-option-zh-CN"]'));
  assert.equal(await page.$('[data-testid="settings-language-select-option-ja-JP"]'), null);
  assert.equal(await page.$('[data-testid="settings-language-select-option-ko-KR"]'), null);
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="settings-language-select-option-en-US"]', { hidden: true });

  for (const [locale, platform, hiddenPeer] of [
    ['ja-JP', 'discord', 'ko-KR'],
    ['ko-KR', 'discord', 'ja-JP'],
  ] as const) {
    await page.goto(url + '/settings/general?lang=' + locale, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="settings-language-select"]');
    await page.click('[data-testid="settings-language-select"]');
    await page.waitForSelector('[data-testid="settings-language-select-option-' + locale + '"]');
    assert.equal(await page.$('[data-testid="settings-language-select-option-' + hiddenPeer + '"]'), null);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="settings-language-select-option-' + locale + '"]', { hidden: true });
    await page.click('[data-testid="settings-nav-help"]');
    await checkChat('.otv-sc', platform);
    await page.click('[data-testid="settings-nav-general"]');
  }

  await page.waitForSelector('[data-testid="settings-language-select"]');
  await page.click('[data-testid="settings-language-select"]');
  const zhOption = '[data-testid="settings-language-select-option-zh-CN"]';
  await page.waitForSelector(zhOption);
  await page.click(zhOption);
  await page.click('[data-testid="settings-nav-help"]');
  await checkChat('.otv-sc', 'feishu');
  await page.click('[data-testid="settings-nav-general"]');
});
