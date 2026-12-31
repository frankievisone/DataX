// Usage: start the mock app (cd app/ui && npx vite --port 1420 --strictPort), then
//   node app/ui/scripts/layout-sweep.cjs   (needs Playwright; SIZES=390x664 THEMES=dark OUT=dir to narrow)
// Screenshots of any screen with a problem go to OUT; the summary prints at the end.
// Known noise: the folded "Advanced options" in the export dialog, and the results table's
// deliberate sideways scroll (table-wrap).
// Walk every screen and dialog of the mock app at many sizes and themes; report
// overlapping text, text past the window edge, and text cut off by its box.
const { chromium } = require('playwright');
const DIR = (process.env.OUT || 'layout-sweep') + '/';
require('fs').mkdirSync(DIR, { recursive: true });
const SIZES = (process.env.SIZES || '320x568,360x640,390x664,414x736,844x390,768x1024,820x1180,1024x768,1180x820,1280x600,1366x768,1440x900,1920x1080')
  .split(',').map(s => s.split('x').map(Number));
const THEMES = (process.env.THEMES || 'light,dark').split(',');
const SHOTS = process.env.SHOTS === 'all';

const DETECT = () => {
  const problems = [];
  const vw = document.documentElement.clientWidth;
  const OVERLAY = '.menu, .modal, .scrim, [role=dialog], [role=alertdialog], .dropdown, .toast, .idle-warning, .topbar, aside, .picker, .col-picker, .cmp-bar';
  const shown = (el) => { for (let a = el; a; a = a.parentElement) { const s = getComputedStyle(a); if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05) return false; } return true; };
  const items = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    const t = n.textContent.trim(); if (!t) continue;
    const el = n.parentElement;
    if (!el || el.closest('.sr-only, script, style, [aria-hidden="true"] .sk, option, select')) continue;
    if (!shown(el) || (el.closest('details:not([open])') && !el.closest('summary'))) continue;
    const r = document.createRange(); r.selectNodeContents(n);
    for (const r0 of r.getClientRects()) {
      let L = r0.left, T = r0.top, R = r0.right, B = r0.bottom, cut = null, ell = false;
      for (let a = el; a && a !== document.body; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.textOverflow === 'ellipsis') ell = true;
        if (a === el) continue;
        if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
        const b = a.getBoundingClientRect();
        const before = [L, T, R, B].join();
        if (s.overflowX !== 'visible') { L = Math.max(L, b.left); R = Math.min(R, b.right); }
        if (s.overflowY !== 'visible') { T = Math.max(T, b.top); B = Math.min(B, b.bottom); }
        const hides = ['hidden', 'clip'].includes(s.overflowX) || ['hidden', 'clip'].includes(s.overflowY);
        if (hides && !ell && [L, T, R, B].join() !== before && !cut) cut = a;
      }
      if (R - L >= 2 && B - T >= 4) {
        const item = { el, rc: { left: L, top: T, right: R, bottom: B, width: R - L, height: B - T }, t: t.slice(0, 50) };
        // partly visible but cut by a box that hides overflow: a real problem (fully hidden, e.g. a folded section, is fine)
        if (cut) item.cut = cut;
        items.push(item);
      }
    }
  }
  const label = (i) => `"${i.t}" <${i.el.tagName.toLowerCase()}${i.el.className && typeof i.el.className === 'string' ? '.' + i.el.className.trim().split(/\s+/).join('.') : ''}>`;
  // covered: the topmost element at the text's centre is in an overlay that is not the text's own
  const covered = (i) => {
    const x = i.rc.left + i.rc.width / 2, y = i.rc.top + i.rc.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const hit = document.elementFromPoint(x, y); if (!hit) return false;
    if (hit === i.el || i.el.contains(hit) || hit.contains(i.el)) return false;
    const ov = hit.closest(OVERLAY);
    return !!ov && !ov.contains(i.el);
  };
  const live = items.filter((i) => !covered(i));
  // a pop-up layer (fixed or absolute box: dialog, toast, dropdown, drawer) is meant to sit over the page
  const layer = (el) => { for (let a = el; a && a !== document.body; a = a.parentElement) { const p = getComputedStyle(a).position; if (p === 'fixed' || p === 'absolute') return a; } return document.body; };
  for (const i of live) i.layer = layer(i.el);
  // 1. text over text
  for (let a = 0; a < live.length; a++) for (let b = a + 1; b < live.length; b++) {
    const A = live[a].rc, B = live[b].rc;
    const ix = Math.min(A.right, B.right) - Math.max(A.left, B.left), iy = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
    if (ix > 2 && iy > 3 && live[a].el !== live[b].el && live[a].layer === live[b].layer) {
      // the same element in a layered overlay vs the page is fine only if one is covered (handled); report the rest
      problems.push(`OVERLAP ${label(live[a])} x ${label(live[b])}`);
    }
  }
  // 2. past the window edge (not inside something that scrolls sideways)
  const scrollsX = (el) => { for (let a = el; a && a !== document.body; a = a.parentElement) { const s = getComputedStyle(a); if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && a.scrollWidth > a.clientWidth + 1) return a; } return null; };
  for (const i of live) if ((i.rc.right > vw + 1 || i.rc.left < -1) && !scrollsX(i.el)) problems.push(`OFFSCREEN ${label(i)} right=${Math.round(i.rc.right)} vw=${vw}`);
  // 3. cut off by a box that hides overflow
  for (const i of live) if (i.cut) problems.push(`CLIPPED ${label(i)} by <${i.cut.tagName.toLowerCase()}.${String(i.cut.className).trim().split(/\s+/).join('.')}>`);
  // 4. sideways scroll of the whole page
  if (document.documentElement.scrollWidth > vw + 1) problems.push(`PAGE-SCROLLS-X ${document.documentElement.scrollWidth} > ${vw}`);
  // 5. things that scroll sideways (reported for review)
  const sx = new Set();
  for (const el of document.querySelectorAll('body *')) { const s = getComputedStyle(el); if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1 && shown(el) && el.clientWidth > 0) sx.add(`<${el.tagName.toLowerCase()}.${String(el.className).trim().split(/\s+/).join('.')}> ${el.scrollWidth}/${el.clientWidth}`); }
  for (const s of sx) problems.push(`SCROLLS-X ${s}`);
  return [...new Set(problems)];
};

(async () => {
  const b = await chromium.launch();
  const report = {};
  for (const theme of THEMES) for (const [w, h] of SIZES) {
    const tag = `${theme}-${w}x${h}`;
    const p = await b.newPage({ viewport: { width: w, height: h }, colorScheme: theme });
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    const check = async (state) => {
      await p.waitForTimeout(350);
      const probs = await p.evaluate(DETECT);
      const key = `${tag} ${state}`;
      if (probs.length) report[key] = probs;
      if (probs.some((x) => !x.startsWith('SCROLLS-X')) || SHOTS) await p.screenshot({ path: `${DIR}${tag}-${state}.png` });
    };
    const step = async (state, fn) => { try { await fn(); await check(state); } catch (e) { report[`${tag} ${state}`] = [`STEP FAILED: ${e.message.split('\n')[0]}`]; } };
    const menu = async () => { const m = p.getByRole('button', { name: 'Menu' }); if (await m.isVisible()) { await m.click(); await p.waitForTimeout(300); } };
    const nav = async (name) => { await menu(); await p.locator('aside nav').getByRole('button', { name, exact: true }).click(); await p.waitForTimeout(300); };
    const esc = async () => { await p.keyboard.press('Escape'); await p.waitForTimeout(200); };
    await p.goto('http://localhost:1420');
    await step('01-unlock', async () => { await p.waitForSelector('input[type=password]'); });
    await step('02-unlock-error', async () => { await p.fill('input[type=password]', 'nope'); await p.click('button:has-text("Unlock")'); await p.waitForSelector('[role=alert]'); });
    await p.fill('input[type=password]', 'demo'); await p.click('button:has-text("Unlock")'); await p.waitForSelector('text=Build a view');
    const box = () => p.getByRole('combobox', { name: "Describe who you're looking for" });
    await step('03-builder-empty', async () => { await p.waitForTimeout(600); });
    await step('04-suggestions', async () => { await box().fill('county'); await p.locator('button.search-go').dispatchEvent('click'); await p.waitForSelector('li[role=option]'); });
    await step('05-builder-rules', async () => {
      await box().fill('homeowner'); await p.waitForSelector('li[role=option]:has-text("Homeowner")'); await p.click('li[role=option]:has-text("Homeowner")');
      await box().fill('dog'); await p.waitForSelector('li[role=option]:has-text("Dog")'); await p.click('li[role=option]:has-text("Dog")');
      await p.mouse.click(2, h - 2); await p.waitForTimeout(700);
    });
    // The longest sentence case: two places, a word nothing covers, an exclusion. Cancelled, so later steps start the same.
    await step('05s-sentence-offer', async () => { await box().fill('young homeowners in Ohio or Texas who like purple zebras but not dog owners'); await p.waitForSelector('.build-row'); });
    await step('05t-sentence-panel', async () => { await box().press('Enter'); await p.waitForSelector('.sentence li'); await p.waitForTimeout(500); });
    await step('05u-rule-effects', async () => { await p.locator('.sentence-foot').getByRole('button', { name: 'Cancel' }).click(); await p.getByRole('button', { name: 'Rule impact' }).click(); await p.waitForTimeout(900); });
    await step('05v-suggestion-effect', async () => { await box().fill('fishing'); await p.waitForSelector('.effect-foot'); });
    await step('05b-added-marks', async () => { await box().fill('homeowner fishing'); await p.locator('button.search-go').dispatchEvent('click'); await p.waitForSelector('li[role=option]'); });
    await step('05c-no-match', async () => { await box().fill('zzqqxx'); await p.locator('button.search-go').dispatchEvent('click'); await p.waitForSelector('.no-match'); });
    await step('06-location-picker', async () => { await box().fill(''); await box().press('Escape'); await p.getByRole('button', { name: '+ Add location' }).click(); await p.waitForSelector('.picker'); await p.click('button.place >> nth=0'); });
    await step('06b-range-filter', async () => { await p.getByRole('button', { name: /Close the location picker/ }).click({ timeout: 1500 }).catch(() => {}); await p.locator('.quick').getByRole('button', { name: 'Age' }).click(); await p.getByLabel('Age: from').selectOption({ label: '35' }); await p.getByLabel('Age: to').selectOption({ label: '54' }); await p.waitForTimeout(500); });
    await step('06c-range-chip-edit', async () => { await p.getByRole('button', { name: 'Add rule', exact: true }).click(); await p.getByRole('button', { name: 'Change Age: 35 to 54' }).click(); await p.waitForSelector('.filter-editor select'); });
    await step('06d-list-filter', async () => { await p.locator('.filter-editor').getByRole('button', { name: 'Remove' }).click(); await p.locator('.quick').getByRole('button', { name: 'Education' }).click(); await p.waitForSelector('.ticks'); });
    await step('06e-all-filters', async () => { await p.locator('.filter-editor').getByRole('button', { name: 'Cancel' }).click(); await p.getByRole('button', { name: 'All filters' }).click(); await p.locator('.every-names').getByRole('button', { name: /^Language/ }).click(); await p.waitForSelector('.every-list .ticks'); });
    await step('07-browse', async () => { await p.locator('.cats').getByRole('button', { name: /^Household/ }).click(); await p.waitForTimeout(600); });
    await step('07b-browse-ticks', async () => { const t = p.locator('.t-tick:not([disabled])'); await t.nth(0).check(); await t.nth(1).check(); await p.waitForSelector('.tick-bar'); });
    await step('08-results', async () => { await p.getByRole('button', { name: 'Close filters' }).click({ timeout: 2000 }).catch(() => {}); await p.locator('.results').scrollIntoViewIfNeeded(); await p.waitForTimeout(800); });
    await step('09-columns', async () => { await p.getByRole('button', { name: 'Columns', exact: true }).click(); });
    await step('10-insight', async () => { await p.getByRole('button', { name: 'Columns', exact: true }).click(); await p.getByRole('tab', { name: 'Insight' }).click(); await p.waitForTimeout(800); });
    await step('10b-insight-category', async () => { const l = p.locator('.by-category select'); await l.selectOption('demographic.language_spoken'); await p.waitForSelector('.by-category .bars'); await l.scrollIntoViewIfNeeded(); });
    await step('11-advanced', async () => { await p.evaluate(() => scrollTo(0, 0)); await p.getByText('Advanced expression').click(); });
    await step('12-export', async () => { await p.getByText('Advanced expression').click(); await p.evaluate(() => scrollTo(0, 0)); await p.getByRole('button', { name: 'Export', exact: true }).first().click(); await p.waitForSelector('.modal'); });
    await step('13-exported', async () => { await p.locator('.modal button.primary').last().click(); await p.waitForSelector('text=not encrypted', { timeout: 10000 }); });
    await step('14-save', async () => { await p.locator('.modal button.primary').last().click(); await p.getByRole('button', { name: 'Save', exact: true }).first().click(); await p.waitForSelector('.modal'); await p.fill('.modal input', 'Owners with a dog and a long name to test'); });
    await step('15-saved-sidebar', async () => { await p.keyboard.press('Enter'); await p.waitForTimeout(400); await menu(); });
    await step('16-businesses', async () => { await esc(); await p.evaluate(() => scrollTo(0, 0)); await p.getByRole('tab', { name: 'Businesses', exact: true }).first().click(); await p.waitForTimeout(600); });
    await step('17-people-at-businesses', async () => { await p.getByRole('tab', { name: 'People at businesses' }).click(); await p.waitForTimeout(700); });
    await step('18-compare', async () => { await p.getByRole('tab', { name: 'People', exact: true }).click(); await p.waitForTimeout(300); await nav('Compare views'); await p.selectOption('select[aria-label="View A"]', { index: 1 }); await p.selectOption('select[aria-label="View B"]', { index: 0 }); await p.waitForSelector('.cmp-table'); });
    await step('19-optouts', async () => { await nav('Opt-outs'); await p.fill('input[placeholder="name@example.com"]', 'mary.smith0@example.com'); await p.getByRole('button', { name: 'Opt out' }).click(); await p.waitForTimeout(400); });
    await step('20-optout-remove', async () => { await p.click('text=Remove…'); });
    await step('21-optout-name', async () => { await p.getByRole('button', { name: 'Cancel' }).click(); await p.selectOption('select[aria-label="Identify by"]', 'name').catch(async () => { await p.locator('select').nth(1).selectOption('name'); }); });
    await step('22-history', async () => { await nav('Export history'); await p.waitForSelector('table.log'); });
    await step('23-history-delete', async () => { await p.getByRole('button', { name: /^Delete the files of/ }).first().click(); });
    await step('24-data-info', async () => { await menu(); await p.locator('aside .dataset').click(); await p.waitForTimeout(300); });
    await step('25-settings', async () => { await nav('Settings'); });
    await step('26-shortcuts', async () => { await p.keyboard.press('?'); await p.waitForSelector('.shortcuts-sheet'); });
    await step('27-drawer', async () => { await esc(); await menu(); });
    await step('28-idle-warning', async () => { await esc(); await p.evaluate(async () => (await import('/src/api/mock.ts')).setMockIdleLimit(60)); await p.keyboard.press('Control+l'); await p.waitForSelector('input[type=password]'); await p.fill('input[type=password]', 'demo'); await p.click('button:has-text("Unlock")'); await p.waitForSelector('.idle-warning', { timeout: 8000 }); });
    if (errs.length) report[`${tag} page-errors`] = errs;
    await p.close();
  }
  await b.close();
  const fs = require('fs'); fs.writeFileSync(DIR + 'report.json', JSON.stringify(report, null, 1));
  // summary: problem lines (ignoring sizes) with where they happen
  const by = {};
  for (const [k, v] of Object.entries(report)) for (const x of v) (by[x] ||= []).push(k);
  for (const [x, ks] of Object.entries(by).sort((a, b) => b[1].length - a[1].length)) console.log(`${ks.length}x ${x}\n    e.g. ${ks.slice(0, 4).join(' | ')}`);
})();
