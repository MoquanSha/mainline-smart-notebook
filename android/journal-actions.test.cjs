// Pass the unpacked APK assets directory. Only synthetic notes and intercepted URLs are used.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const assets = path.resolve(process.argv[2]);
const evidence = process.argv[3] && path.resolve(process.argv[3]);
const origin = 'https://journal-fixture.test';
const mime = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.wasm': 'application/wasm', '.png': 'image/png', '.woff2': 'font/woff2' };
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function check(browser, cloud) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const relative = decodeURIComponent(url.pathname).replace(/^\/android-notebook\//, '/cloud/');
      const file = path.resolve(assets, '.' + relative);
      assert.ok(file.startsWith(assets + path.sep));
      await route.fulfill({ body: await fs.readFile(file), contentType: mime[path.extname(file)] });
    });
    if (cloud) {
      const fixture = await fs.readFile(path.join(__dirname, 'preview-fixture.js'), 'utf8');
      await page.addInitScript({ content: fixture + `
        window.journalTestCalls = [];
        const fixtureFetch = window.fetch;
        window.fetch = async (input, options) => {
          const response = await fixtureFetch(input, options);
          const message = JSON.parse(options?.body || '{}');
          if (message.action) window.journalTestCalls.push({action:message.action, payload:message.payload, ok:response.ok});
          return response;
        };
      ` });
    }
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.journalTestClipboard = text; } } });
    });
    const entry = cloud ? '/android-notebook/index.html' : '/index.html';
    const mode = cloud ? 'cloud' : 'local';
    await page.goto(origin + entry);
    assert.equal(page.url(), origin + entry);
    assert.match(await page.title(), /主线笔记/);
    if (!cloud) {
      await page.waitForFunction(() => typeof window.mainlineNoteAction === 'function');
      await page.evaluate(() => {
        const engineAction = window.mainlineNoteAction;
        window.journalTestCalls = [];
        window.mainlineNoteAction = (...args) => {
          const result = engineAction(...args);
          const { action, ...payload } = JSON.parse(args[1]);
          window.journalTestCalls.push({ action, payload, ok: !JSON.parse(result).error });
          return result;
        };
      });
    }
    await button(page.getByRole('navigation'), '灵光一现').click();
    const text = cloud ? '今天读书时，想到可以把每一章的疑问先单独写下来，下次读的时候再回看。' : '测试笔记的原文，保留现场观察。';
    if (!cloud) {
      await page.getByRole('textbox', { name: '新增记录' }).fill(text);
      await button(page, '只记下来').click();
    }
    const card = page.locator(cloud ? 'article.journal-card:visible' : 'article.journal-entry-card:visible').first();
    const tools = card.getByRole('group', { name: '笔记操作' });
    const dialog = page.getByRole('dialog');
    const more = button(tools, '更多操作');
    await tools.waitFor();
    assert.deepEqual(await tools.getByRole('button').allTextContents(), ['原文', '补充', '收藏', '更多']);
    for (const width of [320, 360, 390, 425, 768]) {
      await page.setViewportSize({ width, height: 800 });
      const boxes = await tools.getByRole('button').evaluateAll(buttons => buttons.map(button => {
        const { left, right, top, width, height } = button.getBoundingClientRect();
        return { left, right, top, width, height };
      }));
      assert.equal(new Set(boxes.map(box => box.top)).size, 1, mode + ' wrapped at ' + width);
      assert.ok(boxes.every((box, i) => box.width >= 48 && box.height >= 48 && box.left >= 0 && box.right <= width && (!i || box.left >= boxes[i - 1].right)), mode + ' touch target at ' + width);
    }
    await page.setViewportSize({ width: 390, height: 800 });
    if (evidence) {
      await page.locator('.phone-save-notice:not(:empty)').waitFor({ state: 'hidden' });
      await card.screenshot({ path: path.join(evidence, mode + '-card.png') });
    }
    await button(tools, '查看原文').click();
    await dialog.getByRole('heading', { name: '原文记录' }).waitFor();
    assert.equal(await dialog.locator('pre').innerText(), text);
    await button(dialog, '复制原文').click();
    await dialog.getByText('已复制原文').waitFor();
    assert.equal(await page.evaluate(() => window.journalTestClipboard), text);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await button(tools, '查看原文').evaluate(el => el === el.ownerDocument.activeElement), true);
    await button(tools, '补充').click();
    const editor = card.getByRole('textbox', { name: '补充笔记' });
    assert.equal(await editor.evaluate(el => el === document.activeElement), true);
    await editor.fill('补充观察，稍后核对。');
    await button(tools, '补充').click();
    await editor.waitFor({ state: 'hidden' });
    await button(tools, '补充').click();
    assert.equal(await editor.inputValue(), '补充观察，稍后核对。');
    await button(card, '保存补充').click();
    await card.getByText('补充观察，稍后核对。', { exact: true }).first().waitFor();
    await button(tools, '补充').click();
    const favorite = button(tools, '收藏');
    await favorite.click();
    await tools.getByRole('button', { name: '收藏', exact: true, pressed: true }).getByText('已收藏').waitFor();
    await favorite.click();
    await tools.getByRole('button', { name: '收藏', exact: true, pressed: false }).waitFor();

    await more.focus();
    await page.keyboard.press('Enter');
    await dialog.getByRole('heading', { name: '笔记操作' }).waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true);
    if (evidence) await page.screenshot({ path: path.join(evidence, mode + '-more.png') });
    await button(dialog, 'Markdown 源码').press('Enter');
    await dialog.getByRole('heading', { name: 'Markdown 源码' }).waitFor();
    assert.ok((await dialog.locator('pre').innerText()).trim());
    assert.equal(await page.evaluate(() => window.backInNotebook()), true);
    await dialog.getByRole('heading', { name: '笔记操作' }).waitFor();
    await button(dialog, '移到回收站').click();
    await dialog.getByRole('heading', { name: '将笔记移到回收站？' }).waitFor();
    assert.equal(await button(dialog, '取消').evaluate(el => el === document.activeElement), true);
    await button(dialog, '取消').click();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await more.evaluate(el => el === document.activeElement), true);

    await more.click();
    await button(dialog, cloud ? '重新整理' : '更新标题').click();
    await dialog.waitFor({ state: 'hidden' });
    await more.click();
    await button(dialog, '隐藏').click();
    await tools.waitFor({ state: 'hidden' });
    const hiddenGroup = page.locator(cloud ? 'details.history>summary' : 'button.journal-hidden-toggle').filter({ hasText: '隐藏记录' });
    await hiddenGroup.click();
    await more.click();
    await button(dialog, '恢复显示').click();
    const restored = page.locator(cloud ? '.content-journal > .journal-card' : '.journal-today-section .journal-entry-card').first();
    await restored.waitFor();
    await button(restored, '更多操作').click();
    const box = await dialog.boundingBox();
    await page.mouse.click(5, Math.max(0, box.y - 5));
    await dialog.waitFor({ state: 'hidden' });
    await button(restored, '更多操作').click();
    await button(dialog, '移到回收站').click();
    await button(dialog, '移到回收站').click();
    await restored.waitFor({ state: 'hidden' });
    await button(page.getByRole('navigation'), '数据档案').click();
    if (cloud) await page.locator('summary').filter({ hasText: '回收站' }).click();
    else await page.getByRole('button', { name: /垃圾箱 · 1/ }).click();
    await button(page, '恢复').click();
    await button(page, '恢复').waitFor({ state: 'hidden' });
    await button(page.getByRole('navigation'), '灵光一现').click();
    await restored.waitFor();
    const calls = await page.evaluate(() => window.journalTestCalls);
    for (const [action, count] of [
      [cloud ? 'journal.append' : 'capture.annotationAdd', 1], ['capture.setFavorite', 2],
      [cloud ? 'journal.organizationStep' : 'capture.refreshTitle', 1], ['capture.hide', 1],
      ['capture.restoreHidden', 1], [cloud ? 'journal.delete' : 'capture.delete', 1], ['trash.restore', 1],
    ]) {
      const matching = calls.filter(row => row.action === action);
      assert.equal(matching.length, count, mode + ' ' + action);
      assert.ok(matching.every(row => row.ok), mode + ' failed ' + action);
    }
    if (cloud) assert.equal(calls.find(row => row.action === 'journal.organizationStep').payload.retry, true);
    assert.deepEqual(errors, []);
    console.log(mode + ' journal: 5 widths, 48px targets, original/copy, draft/save, favorite, keyboard/Back, source, organization, hide/restore, trash/cancel/recovery passed');
  } finally { await context.close(); }
}

(async () => {
  if (evidence) await fs.mkdir(evidence, { recursive: true });
  const browser = await chromium.launch();
  try { await check(browser, false); await check(browser, true); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
