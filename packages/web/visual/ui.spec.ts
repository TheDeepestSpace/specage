import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { useBackend, THREADS } from './mocks.js';
import { flatten, parse } from '@specage/core';

async function openEditor(
  page: Page,
  spec?: string,
  text = 'Shooting',
  threads?: unknown[],
  evidence?: unknown[],
) {
  await useBackend(page, { spec, threads, evidence });
  await page.goto('/r/acme/tbgwaf');
  await expect(page.locator('.cm-content')).toContainText(text);
  await expect(page.locator('.cm-gutters')).toBeVisible();
  if (!spec) await expect(page.locator('.dot[data-status="verified"]')).toBeVisible();
}

test('repos list', async ({ page }) => {
  await useBackend(page);
  await page.goto('/');
  await expect(page.locator('#repos a')).toHaveCount(2);
  await expect(page).toHaveScreenshot('repos.png', { fullPage: true });
});

test('repos list: empty state', async ({ page }) => {
  await useBackend(page, { repos: [], initRepos: [] });
  await page.goto('/');
  await expect(page.locator('#repos')).toContainText('No specage-enabled repos found.');
  await expect(page).toHaveScreenshot('repos-empty.png', { fullPage: true });
});

test('editor: layout is not clipped', async ({ page }) => {
  await openEditor(page);
  const vp = page.viewportSize()!;
  const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  const gutters = await box('.cm-gutters');
  const lineNo = await box('.cm-lineNumbers .cm-gutterElement:nth-child(2)');
  const host = await box('#editor');
  const content = await box('.cm-content');
  expect(gutters.x).toBeGreaterThanOrEqual(0);
  expect(lineNo.x).toBeGreaterThanOrEqual(host.x);
  expect(lineNo.width).toBeGreaterThan(8);
  expect(content.x).toBeGreaterThanOrEqual(gutters.x + gutters.width - 1);
  // text is inset from the gutter, not flush against it
  const pad = await page
    .locator('.cm-line')
    .first()
    .evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(pad).toBeGreaterThanOrEqual(8);
  expect(host.width).toBeGreaterThan(Math.min(vp.width, 800) * 0.5);
  expect(host.height).toBeGreaterThan(250);
  // nothing overflows the viewport horizontally
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw).toBeLessThanOrEqual(vp.width);
  // no overlap between editor and pane on desktop
  const pane = await box('#pane');
  if (vp.width > 800) expect(host.x + host.width).toBeLessThanOrEqual(pane.x + 1);
});

test('editor: sample spec', async ({ page }) => {
  await openEditor(page);
  await expect(page).toHaveScreenshot('editor.png');
});

test('editor: sidebar with pinned node', async ({ page }) => {
  await openEditor(page);
  await page.locator('.cm-line', { hasText: 'never exceeds the magazine' }).click();
  await expect(page.locator('#crumbs strong')).toHaveText('shoot.burst.cap');
  await page.locator('#pin').check();
  await expect(page.locator('#pin')).toBeChecked();
  await expect(page.locator('#pane')).toContainText('verified');
  const work = page.locator('#pane li', { hasText: 'w-burst-cap' });
  await expect(work).toContainText('PR #34 · in_review');
  await expect(work).not.toContainText('pending');
  await expect(page).toHaveScreenshot('editor-pinned.png');
});

test('status pane: statement font-family matches the code panel', async ({ page }) => {
  await openEditor(page);
  await page.locator('.cm-line', { hasText: 'never exceeds the magazine' }).click();
  await expect(page.locator('#crumbs strong')).toHaveText('shoot.burst.cap');
  const statement = page.locator('#pane .ptext-code').first();
  await expect(statement).toBeVisible();
  const family = (loc: ReturnType<Page['locator']>) =>
    loc.evaluate((el) => getComputedStyle(el).fontFamily);
  expect(await family(statement)).toBe(await family(page.locator('.cm-scroller').first()));
});

test('editor: empty pane state', async ({ page }) => {
  await openEditor(page, '# empty\n', 'empty');
  await expect(page.locator('#pane')).toContainText('Place the cursor in a node.');
  await expect(page).toHaveScreenshot('editor-empty.png');
});

test('editor: vim toggle (persisted, mode indicator, :w saves)', async ({ page }) => {
  await openEditor(page);
  const vim = page.locator('#vim');
  const mode = page.locator('#vim-mode');
  await expect(vim).not.toBeChecked();
  await expect(mode).toBeHidden();
  await expect(page.locator('.cm-fat-cursor')).toHaveCount(0);

  await vim.check();
  await page.locator('.cm-line', { hasText: 'never exceeds the magazine' }).click();
  await expect(mode).toHaveText('NORMAL');
  await expect(page.locator('.cm-fat-cursor').first()).toBeVisible();
  await page.keyboard.press('i');
  await expect(mode).toHaveText('INSERT');
  // insert mode: block cursor too (one character wide, no thin line)
  const insertBlock = await page
    .locator('.cm-cursor.cm-cursor-primary')
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return { w: parseFloat(cs.width), border: cs.borderLeftStyle, bg: cs.backgroundColor };
    });
  expect(insertBlock.w).toBeGreaterThan(4);
  expect(insertBlock.border).toBe('none');
  expect(insertBlock.bg).not.toBe('rgba(0, 0, 0, 0)');
  await page.keyboard.type('x');
  await page.keyboard.type('qx');
  await expect(page.locator('.cm-content')).toContainText('qx');
  const noBlink = () =>
    page.evaluate(
      () =>
        getComputedStyle(document.querySelector('.cm-cursorLayer')!).animationName === 'none' &&
        [...document.querySelectorAll('.cm-cursor')].every(
          (c) => getComputedStyle(c).animationName === 'none',
        ),
    );
  expect(await noBlink()).toBe(true);
  await page.keyboard.type('qq');
  await expect(mode).toHaveText('NORMAL');
  expect(await noBlink()).toBe(true);
  await page.keyboard.press('i');
  await expect(mode).toHaveText('INSERT');
  await page.keyboard.press('Escape');
  await expect(mode).toHaveText('NORMAL');
  await page.keyboard.press('V');
  await expect(mode).toHaveText('VISUAL LINE');
  await page.keyboard.press('Escape');
  await expect(mode).toHaveText('NORMAL');
  // :w goes through the normal save path (mocked PUT)
  await expect(page.locator('#save')).toBeEnabled();
  await page.keyboard.type(':w');
  await page.keyboard.press('Enter');
  await expect(page.locator('#status')).toHaveText('Saved bbbbbbb');
  await expect(page.locator('#save')).toBeDisabled();

  // Mod-s still saves in vim mode
  await page.keyboard.press('i');
  await page.keyboard.type('y');
  await page.keyboard.press('Escape');
  await expect(page.locator('#save')).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('#save')).toBeDisabled();

  // the choice survives a reload, and switching it off removes the block cursor
  await page.reload();
  await expect(page.locator('.cm-content')).toContainText('Shooting');
  await expect(vim).toBeChecked();
  await expect(mode).toHaveText('NORMAL');
  await vim.uncheck();
  await expect(mode).toBeHidden();
  await expect(page.locator('.cm-fat-cursor')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('editor-vim'))).toBe('0');
});

test.describe('dark scheme', () => {
  test.use({ colorScheme: 'dark' });

  test('editor: caret follows the text colour', async ({ page }) => {
    await openEditor(page);
    await page.locator('.cm-line', { hasText: 'never exceeds the magazine' }).click();
    const c = await page.locator('.cm-content').evaluate((el) => {
      const cs = getComputedStyle(el);
      const rgb = (s: string) => s.match(/\d+/g)!.slice(0, 3).map(Number);
      return {
        caret: cs.caretColor,
        text: cs.color,
        caretLum: rgb(cs.caretColor).reduce((a, b) => a + b, 0) / 3,
        bgLum: rgb(getComputedStyle(document.body).backgroundColor).reduce((a, b) => a + b, 0) / 3,
      };
    });
    expect(c.caret).toBe(c.text);
    expect(c.caret).not.toBe('rgb(0, 0, 0)');
    expect(c.caretLum).toBeGreaterThan(c.bgLum + 100); // light caret on a dark background
    // vim's insert-mode cursor is drawSelection's .cm-cursor: same colour rule
    await page.locator('#vim').check();
    await page.locator('.cm-content').click();
    await page.keyboard.press('i');
    const cur = await page
      .locator('.cm-cursor.cm-cursor-primary')
      .first()
      .evaluate((el) => getComputedStyle(el).borderLeftColor);
    expect(cur).toBe(c.text);
    await page.keyboard.press('Escape');
    await page.locator('#vim').uncheck();
    await page.locator('h1').first().click(); // blur the editor so no cursor is in the shot
    // status decorations re-render async after the clicks; settle before the shot
    await expect(page.locator('.dot[data-status="verified"]')).toBeVisible();
    await expect(page.locator('.cm-line.st-line-verified')).toHaveCount(1);
    await expect(page).toHaveScreenshot('editor-dark.png');
  });
});

test('editor: Tab stays in the editor; completion popup is visible and themed', async ({
  page,
}) => {
  await openEditor(page);
  const content = page.locator('.cm-content');
  await content.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  // Tab indents instead of moving focus
  await page.keyboard.press('Tab');
  await expect(content).toBeFocused();
  // typing "@" opens the completion popup
  await page.keyboard.type('Hello @');
  const tip = page.locator('.cm-tooltip-autocomplete');
  await expect(tip).toBeVisible();
  await expect(tip.locator('li[aria-selected]')).toBeVisible();
  const bg = await tip.evaluate((el) => getComputedStyle(el).backgroundColor);
  const card = await page.evaluate(() => {
    const d = document.createElement('div');
    d.style.background = 'var(--card)';
    document.body.append(d);
    const c = getComputedStyle(d).backgroundColor;
    d.remove();
    return c;
  });
  expect(bg).toBe(card);
  // Tab accepts the completion and focus remains
  await page.keyboard.press('Tab');
  await expect(tip).toBeHidden();
  await expect(content).toBeFocused();
  // Esc closes the popup; Esc then Tab leaves the editor
  await page.keyboard.type(' @');
  await expect(tip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tip).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(content).not.toBeFocused();
});

test('comments: marker, thread popover, resolve/reopen filter, new thread', async ({ page }) => {
  await openEditor(page, undefined, 'Shooting', THREADS);
  await expect(page.locator('.cmt-marker[data-count="1"]')).toBeVisible();
  // put the cursor on the commented node
  await page.locator('.cm-line', { hasText: '@shoot.burst.cap' }).first().click();
  const panel = page.locator('#threads');
  await expect(panel.locator('.thread')).toHaveCount(1); // default filter: open
  await expect(panel).toContainText('Is 3 the right cap?');
  await expect(panel).toContainText('Matches GameLogic.h.');
  await expect(panel).not.toContainText('Typo in text.');
  await panel.locator('.th-filter').selectOption('resolved');
  await expect(panel).toContainText('Typo in text.');
  await panel.getByRole('button', { name: 'Reopen' }).click();
  await panel.locator('.th-filter').selectOption('open');
  await expect(panel.locator('.thread')).toHaveCount(2);
  await panel.getByRole('button', { name: 'Resolve' }).first().click();
  await expect(panel.locator('.thread')).toHaveCount(1);
  await panel.locator('textarea').last().fill('Another thought');
  await panel.locator('#new-thread').click();
  await expect(panel).toContainText('Another thought');
});

test('editor: no setup badge once auto-merge is configured', async ({ page }) => {
  await openEditor(page);
  await expect(page.locator('.setup-badge')).toHaveCount(0);
});

test('editor: setup warning (missing)', async ({ page }) => {
  await useBackend(page, {
    setup: { auto_merge: 'missing', gate: 'missing' },
  });
  await page.goto('/r/acme/tbgwaf');
  await page.locator('.setup-badge').click();
  await expect(page.locator('.setup-pop')).toContainText('Allow auto-merge: missing');
  await expect(page).toHaveScreenshot('setup-missing.png');
});

test('editor: setup warning (unverified)', async ({ page }) => {
  await useBackend(page, {
    setup: { auto_merge: 'unverified', gate: 'unverified' },
  });
  await page.goto('/r/acme/tbgwaf');
  await page.locator('.setup-badge').click();
  await expect(page.locator('.setup-pop')).toContainText('unverified');
  await expect(page).toHaveScreenshot('setup-unverified.png');
});

test('comments: composer shows a pasted image thumbnail', async ({ page }) => {
  await openEditor(page, undefined, 'Shooting', THREADS);
  await page.locator('.cm-line', { hasText: '@shoot.burst.cap' }).first().click();
  const box = page.locator('#threads textarea').last();
  await box.fill('See this');
  await box.evaluate((el) => {
    // 1x1 red PNG, pasted as an image file
    const b64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'x.png', { type: 'image/png' }));
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    );
  });
  await expect(page.locator('#threads .thumbs .thumb')).toHaveCount(1);
  // the real server's CSP must allow the data: thumbnail to render
  await expect
    .poll(() => page.locator('#threads .thumb').evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBe(1);
  await expect(page.locator('#threads')).toHaveScreenshot('composer-thumbnail.png');
});

const C = 'c'.repeat(40);
const EVIDENCE = [
  { kind: 'code', ref: 'src/gun.ts#L3-L6', commit: C },
  { kind: 'code', ref: 'src/gun.ts#L20', commit: C },
  { kind: 'code', ref: 'src/missing.ts', commit: C },
  { kind: 'test', ref: 'test/gun.test.ts', commit: C },
  { kind: 'screenshot', ref: 'shots/burst.png', commit: C },
];

// 1x1 transparent PNG: proof thumbnails point at github.com, which CI can't (and shouldn't) reach
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

test('editor: imp/prf badges and modals', async ({ page }) => {
  await page.route('https://github.com/acme/tbgwaf/raw/**', (r) =>
    r.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
  await openEditor(page, undefined, 'Shooting', undefined, EVIDENCE);
  const line = page.locator('.cm-line', { hasText: 'never exceeds the magazine' });
  const imp = line.locator('.trace-badge.imp');
  const prf = line.locator('.trace-badge.prf');
  await expect(imp).toHaveText('imp');
  await expect(prf).toHaveText('prf');
  await expect(page.locator('.trace-badge')).toHaveCount(2); // only nodes with evidence

  // hidden until the pointer or cursor is on the statement
  await page.mouse.move(0, 0);
  await expect(imp).toBeHidden();
  await expect(prf).toBeHidden();
  await line.hover();
  await expect(imp).toBeVisible();
  await expect(prf).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(imp).toBeHidden();
  await line.click({ position: { x: 5, y: 5 } }); // cursor on the line
  await page.mouse.move(0, 0);
  await expect(imp).toBeVisible();
  await expect(prf).toBeVisible();
  await page.locator('.cm-line').first().click();
  await page.mouse.move(0, 0);
  await expect(imp).toBeHidden();

  await line.hover();
  await imp.click();
  const dlg = page.locator('dialog.trace-modal');
  await expect(dlg.locator('.trace-tab')).toHaveText(['src/gun.ts', 'src/missing.ts']);
  await expect(dlg.locator('.trace-file')).toContainText('src/gun.ts line 3');
  await expect(dlg.locator('.cm-trace-hl')).toHaveCount(5); // L3-L6 + L20
  await expect(page).toHaveScreenshot('trace-imp.png');
  await dlg.locator('.trace-tab', { hasText: 'missing' }).click();
  await expect(dlg.locator('.error')).toContainText('Cannot load src/missing.ts');
  await dlg.locator('.trace-close').click();
  await expect(dlg).toHaveCount(0);

  await line.hover();
  await prf.click();
  await expect(dlg.locator('.trace-proofs li')).toHaveCount(2);
  // proof images load asynchronously; wait for them to actually decode
  await expect
    .poll(() =>
      dlg
        .locator('img')
        .evaluateAll((els) => els.every((i) => (i as HTMLImageElement).naturalWidth > 0)),
    )
    .toBe(true);
  await expect(page).toHaveScreenshot('trace-prf.png');
});

test('trace pane: dispatch invocation cards show kind and status', async ({ page }) => {
  await openEditor(page);
  await page.locator('.cm-line', { hasText: 'never exceeds the magazine' }).click();
  await expect(page.locator('#crumbs strong')).toHaveText('shoot.burst.cap');
  const cards = page.locator('.inv-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText('worker');
  await expect(cards.first()).toContainText('in progress');
  await expect(cards.nth(1)).toContainText('success');
});

const LONG_SPEC = `  Shooting @shoot {
    A held trigger fires a burst of up to three shots and the HUD ammo bar drains one pip per shot until the magazine is empty @shoot.burst;
    The player dies mid-burst if hit @shoot.death;
  };
`;

// Also the source of the docs/examples/qqq-rewrap.gif frames: RECORD_QQQ_DIR=<dir> saves one PNG per step
// (see scripts/record-qqq-gif.mjs).
test('editor: qqq re-wraps a long statement (vim normal mode)', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'desktop only');
  const dir = process.env.RECORD_QQQ_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  const shot = async (n: string) => {
    if (dir)
      await page.screenshot({
        path: `${dir}/${n}.png`,
        clip: { x: 0, y: 0, width: 1280, height: 330 },
      });
  };
  await openEditor(page, LONG_SPEC, 'A held trigger');
  await page.locator('#vim').check();
  const mode = page.locator('#vim-mode');
  const line = page.locator('.cm-line', { hasText: 'A held trigger' });
  await line.click();
  await expect(mode).toHaveText('NORMAL');
  const text = () => page.locator('.cm-content').innerText();
  const before = await text();
  expect(before.split('\n').some((l) => l.length > 100)).toBe(true);
  const warn = page.locator('.cm-lint-marker-warning');
  await expect(warn).toHaveCount(1);
  await shot('1-before');
  await page.keyboard.type('qq');
  await shot('2-qq');
  await page.keyboard.type('q');
  await expect(page.locator('.cm-content')).toContainText('\\');
  const after = (await text()).split('\n');
  expect(after.every((l) => l.length <= 100)).toBe(true);
  expect(after.filter((l) => l.endsWith(' \\')).length).toBeGreaterThan(0);
  expect(after.join(' ').replace(/ \\\s+/g, ' ')).toContain(
    'until the magazine is empty @shoot.burst;',
  );
  await expect(warn).toHaveCount(0);
  await shot('3-after');
});

test('code panel: statements in each state (implemented, in progress, planned, untracked)', async ({
  page,
}, info) => {
  const spec = `
  States @st {
    Implemented statement @st.done;
    In progress statement (agent running) @st.wip;
    Planned statement @st.plan;
    Untracked statement @st.none;
  };
`;
  const h = (id: string) => flatten(parse(spec)).find((n) => n.id === id)!.hash;
  const node = (id: string, status: string) => ({ spec_hash: h(id), status, evidence: [] });
  await useBackend(page, {
    spec,
    activePrs: [7],
    trail: {
      'trace.yaml': {
        retired_ids: [],
        consumed_lineage: [],
        nodes: {
          'st.done': node('st.done', 'implemented'),
          'st.wip': node('st.wip', 'in_progress'),
          'st.plan': node('st.plan', 'planned'),
        },
      },
      'work.yaml': {
        items: [
          {
            id: 'w-wip',
            issue: 1,
            pr: 7,
            state: 'in_progress',
            relations: [],
            claims: { 'st.wip': { hash: h('st.wip'), status: 'pending' } },
          },
        ],
      },
      'invocations.yaml': { items: [] },
    },
  });
  // own repo: the server caches active PRs for 30s per repo
  await page.goto('/r/acme/other');
  await expect(page.locator('.cm-content')).toContainText('Untracked statement');
  for (const st of ['implemented', 'in_progress', 'planned', 'unknown'])
    await expect(page.locator(`.dot[data-status="${st}"]:visible`)).not.toHaveCount(0);
  // implemented: green dot, no line tint
  await expect(page.locator('.dot[data-status="implemented"]').first()).not.toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
  await expect(page.locator('.cm-line.st-line-implemented').first()).toHaveCSS(
    'background-color',
    /^(rgba\(0, 0, 0, 0\)|color\(srgb 0 0 0 \/ 0\))$/,
  );
  await expect(page.locator('.dot.pulse')).toHaveCount(2); // the leaf and its parent block
  const shot = page.locator('.cm-editor');
  await expect(shot).toHaveScreenshot('code-panel-states.png');
  if (info.project.name === 'desktop' && process.env.UPDATE_DOCS)
    await shot.screenshot({
      path: 'docs/screenshots/code-panel-states.png',
      animations: 'disabled',
    });
});

test('activity tab: graphs of dispatch runs, 10 by default', async ({ page }) => {
  const run = 'https://github.com/acme/tbgwaf/actions/runs/';
  const items: unknown[] = [];
  for (let n = 0; n < 12; n++) {
    const p = `p${n}`;
    const t = (m: number) => `2026-12-01T10:${String(n).padStart(2, '0')}:${m}0Z`;
    items.push({
      id: p,
      kind: 'planner',
      status: 'success',
      nodes: [`n${n}`],
      started: t(1),
      finished: t(2),
      run_url: run + n,
    });
    items.push({
      id: `w${n}a`,
      kind: 'worker',
      status: n === 11 ? 'in_progress' : 'success',
      nodes: [`n${n}`],
      parent: p,
      started: t(3),
      run_url: run + n + '1',
    });
    items.push({
      id: `w${n}b`,
      kind: 'worker',
      status: 'queued',
      nodes: [`n${n}`],
      parent: p,
      started: t(4),
    });
    items.push({
      id: `r${n}`,
      kind: 'reviewer',
      status: 'success',
      nodes: [`n${n}`],
      parent: `w${n}a`,
      started: t(5),
      finished: t(6),
    });
  }
  await useBackend(page, { trail: { 'invocations.yaml': { items } } });
  await page.goto('/r/acme/tbgwaf');
  await page.locator('#tab-activity').click();
  await expect(page.locator('.act-graph')).toHaveCount(10);
  // newest activity first; root on the left, siblings stacked in one column
  await expect(page.locator('.act-graph').first()).toHaveAttribute('data-root', 'p11');
  const g = page.locator('.act-graph').first();
  await expect(g.locator('.act-col')).toHaveCount(3);
  await expect(g.locator('.act-col').nth(1).locator('.act-card')).toHaveCount(2);
  // a visible connector from each invoking run to its child
  const edges = g.locator('path.act-edge');
  await expect(edges).toHaveCount((await g.locator('.act-card').count()) - 1);
  for (const e of await edges.all()) {
    const from = await g
      .locator(`[data-invocation="${await e.getAttribute('data-from')}"]`)
      .boundingBox();
    const to = await g
      .locator(`[data-invocation="${await e.getAttribute('data-to')}"]`)
      .boundingBox();
    const box = await e.boundingBox();
    expect(box!.width).toBeGreaterThan(5);
    expect(box!.x).toBeGreaterThanOrEqual(from!.x + from!.width - 6);
    expect(box!.x + box!.width).toBeLessThanOrEqual(to!.x + 6);
  }
  await expect(g.locator('.act-card a').first()).toHaveAttribute('href', run + '11');
  await expect(g.locator('[data-invocation="w11a"]')).toContainText('running');
  await page.locator('.act-more').click();
  await expect(page.locator('.act-graph')).toHaveCount(12);
});
