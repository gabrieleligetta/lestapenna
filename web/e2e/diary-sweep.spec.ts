import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedApi, paragraph, session } from './fixtures.js';

// Long enough to make several spreads, and an odd column count on desktop.
const prose = Array.from({ length: 16 }, () => paragraph.repeat(3)).join('\n\n');

type Report = { label: string; problems: string[]; state: Record<string, unknown> };

async function inspect(page: Page, label: string): Promise<Report> {
    const state = await page.evaluate(() => {
        const el = document.querySelector('.session-diary-pages .session-diary-columns') as HTMLElement | null;
        if (!el) return null;
        const style = getComputedStyle(el);
        const gap = Number.parseFloat(style.columnGap) || 0;
        const per = Number.parseInt(style.columnCount, 10) || 1;
        const step = el.clientWidth + gap;
        const leaf = document.querySelector('.session-diary-leaf');
        const held = document.querySelector('.session-diary-held');
        const arrows = Array.from(document.querySelectorAll('.session-diary-arrow')) as HTMLButtonElement[];
        const front = document.querySelector('.session-diary-leaf__front .session-diary-columns') as HTMLElement | null;
        return {
            step,
            per,
            columns: Math.round((el.scrollWidth + gap) / (step / per)),
            scrollLeft: el.scrollLeft,
            spread: el.scrollLeft / step,
            counter: document.querySelector('.session-diary-page-count')?.textContent ?? '',
            turning: !!leaf?.classList.contains('is-turning'),
            heldShown: !!held?.classList.contains('is-held'),
            previousDisabled: arrows[0]?.disabled ?? null,
            nextDisabled: arrows[1]?.disabled ?? null,
            frontScroll: front ? front.scrollLeft : null,
            sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
            selection: (window.getSelection()?.toString() ?? '').slice(0, 30),
        };
    });
    const problems: string[] = [];
    if (!state) return { label, problems: ['the book is not on the page'], state: {} };

    const spread = Math.round(state.spread);
    const spreads = Math.max(1, Math.ceil(state.columns / state.per));
    if (Math.abs(state.spread - spread) > 0.02) problems.push(`resting between spreads (${state.scrollLeft.toFixed(1)} of ${state.step.toFixed(1)})`);
    if (state.per === 2 && state.columns % 2 !== 0) problems.push(`odd column count (${state.columns}) — the last page has nothing facing it`);
    const shown = Number(state.counter.match(/(\d+)/)?.[1] ?? NaN);
    if (Number.isFinite(shown) && shown !== spread * state.per + 1) problems.push(`counter says ${JSON.stringify(state.counter)} at spread ${spread}`);
    if (!state.turning && state.heldShown) problems.push('a held page is still lying on the book with no sheet in the air');
    if (state.previousDisabled !== (spread === 0)) problems.push(`previous arrow disabled=${state.previousDisabled} at spread ${spread}`);
    if (state.nextDisabled !== (spread >= spreads - 1)) problems.push(`next arrow disabled=${state.nextDisabled} at spread ${spread} of ${spreads}`);
    if (state.sideways) problems.push('the document scrolls sideways');
    if (state.selection) problems.push(`text left selected: ${JSON.stringify(state.selection)}`);
    return { label, problems, state: { ...state, spread } };
}

async function settled(page: Page) {
    await expect(page.locator('.session-diary-leaf.is-turning')).toBeHidden();
    await page.waitForTimeout(60);
}

/**
 * Every way a reader can touch the book, with the same invariants checked after
 * each: the page shown matches the page named, no sheet or held page is left
 * lying about, the arrows say what is actually reachable, nothing is selected,
 * and the document never scrolls sideways. The focused tests above each guard
 * one behaviour; this guards the state they share, which is where this reader
 * has gone wrong every time.
 */
test('a sweep of everything the reader can do to the book', async ({ page }, info) => {
    test.setTimeout(240_000);
    const desktop = info.project.name === 'desktop-chromium';
    await mockAuthenticatedApi(page);
    await page.route('**/api/v1/campaigns/1/sessions/s*', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...session, session_id: new URL(route.request().url()).pathname.split('/').pop(), narrative: prose }),
    }));
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    await expect(page.locator('.session-diary-pages')).toBeVisible();
    await page.waitForTimeout(900);

    const reports: Report[] = [];
    const check = async (label: string) => { reports.push(await inspect(page, label)); };
    const pages = page.locator('.session-diary-pages');
    const nextArrow = page.locator('.session-diary-arrow').last();
    const prevArrow = page.locator('.session-diary-arrow').first();
    const box = (await pages.boundingBox())!;
    const y = box.y + box.height * 0.4;
    const onePage = box.width / (desktop ? 2 : 1);

    await check('on opening');

    // Forward to the end with the arrow, back to the start.
    for (let i = 0; i < 12 && !(await nextArrow.isDisabled()); i += 1) {
        await nextArrow.click();
        await settled(page);
        await check(`arrow forward ${i + 1}`);
    }
    for (let i = 0; i < 12 && !(await prevArrow.isDisabled()); i += 1) {
        await prevArrow.click();
        await settled(page);
        await check(`arrow back ${i + 1}`);
    }

    // The keyboard.
    await page.keyboard.press('ArrowRight');
    await settled(page);
    await check('after ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await settled(page);
    await check('after ArrowLeft');

    // A committed drag, and one given up on before the threshold.
    const drag = async (from: number, to: number, hold = 120) => {
        await page.mouse.move(from, y);
        await page.mouse.down();
        await page.mouse.move(from + Math.sign(to - from) * 8, y);
        await page.mouse.move(to, y);
        await page.waitForTimeout(hold);
    };
    const right = box.x + box.width * 0.92;
    await drag(right, right - onePage * 0.8);
    await check('mid drag forward');
    await page.mouse.up();
    await settled(page);
    await check('drag forward committed');

    await drag(right, right - onePage * 0.15);
    await page.mouse.up();
    await settled(page);
    await check('drag forward abandoned early');

    // Past the spine and back again before letting go.
    await drag(right, right - onePage * 0.7);
    await page.mouse.move(right - onePage * 0.05, y);
    await page.waitForTimeout(120);
    await page.mouse.up();
    await settled(page);
    await check('drag carried past the spine and brought back');

    // Backwards, off the left half.
    const left = box.x + box.width * 0.08;
    await drag(left, left + onePage * 0.8);
    await page.mouse.up();
    await settled(page);
    await check('drag backward committed');

    // A reader ahead of the paper: presses that land mid-turn.
    await page.mouse.click(right, y);
    await page.waitForTimeout(90);
    await page.mouse.click(right, y);
    await page.waitForTimeout(90);
    await page.mouse.click(right, y);
    await settled(page);
    await check('three presses inside one turn');

    // The contents, mid-turn and at rest.
    if (await page.locator('.session-diary-sections select').count()) {
        await page.mouse.click(right, y);
        await page.waitForTimeout(90);
        await page.locator('.session-diary-sections select').selectOption({ index: 1 });
        await settled(page);
        await check('jumped to a section mid-turn');
        await nextArrow.click();
        await settled(page);
        await check('turned after a jump');
    }

    // Resized mid-turn, and back.
    await page.mouse.click(right, y);
    await page.waitForTimeout(90);
    await page.setViewportSize({ width: desktop ? 1100 : 360, height: 780 });
    await page.waitForTimeout(500);
    await settled(page);
    await check('resized mid-turn');
    await page.setViewportSize(desktop ? { width: 1440, height: 900 } : { width: 412, height: 915 });
    await page.waitForTimeout(600);
    await check('resized back');
    await nextArrow.click();
    await settled(page);
    await check('turned after resizing');

    // On to the next chronicle, then turn.
    await page.locator('.session-shelf__step--next').click();
    await page.waitForTimeout(1400);
    await check('after moving to the next session');
    await nextArrow.click();
    await settled(page);
    await check('turned in the next session');

    // Tab through the page: focus can pull an unseen column into view.
    for (let i = 0; i < 12; i += 1) await page.keyboard.press('Tab');
    await page.waitForTimeout(300);
    await check('after tabbing through');

    const bad = reports.filter((r) => r.problems.length);
    for (const r of bad) console.log(`  ✗ ${r.label}: ${r.problems.join(' | ')} :: ${JSON.stringify(r.state)}`);
    expect(bad.map((r) => `${r.label}: ${r.problems.join(' | ')}`)).toEqual([]);
    expect(reports.length).toBeGreaterThan(20);
});
