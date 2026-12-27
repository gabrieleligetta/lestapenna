import { expect, test } from '@playwright/test';
import { campaign, mockAuthenticatedApi, paragraph, session, transcript } from './fixtures.js';

test.beforeEach(async ({ page }) => {
    await mockAuthenticatedApi(page);
});

test('the authenticated campaign shell renders without horizontal overflow', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1');

    await expect(page.getByRole('heading', { level: 1, name: campaign.name })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        .toBe(true);
});

test('the mobile drawer receives taps and navigates', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile-chromium', 'Mobile navigation contract.');
    await page.goto('/app/guilds/g1/campaigns/1');

    const toggle = page.getByRole('button', { name: 'Open menu' });
    await toggle.click();

    const drawer = page.getByRole('dialog', { name: 'Campaign' });
    await expect(drawer).toBeVisible();
    await expect(drawer).not.toHaveAttribute('inert', '');
    await expect(page.locator('.app-shell')).not.toHaveAttribute('inert', '');

    await drawer.getByRole('link', { name: /NPCs/ }).click();
    await expect(page).toHaveURL('/app/guilds/g1/campaigns/1/npcs');
    await expect(page.getByRole('heading', { level: 1, name: 'NPCs' })).toBeVisible();
    await expect(drawer).toHaveAttribute('inert', '');
});

test('closing a confirmation returns keyboard focus to its trigger', async ({ page }) => {
    await page.goto('/app/guilds/g1/privacy');
    const trigger = page.getByRole('button', { name: 'Erase my data', exact: true });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Erase my data' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close Erase my data' })).toBeFocused();
    await expect(page.locator('.app-shell')).toHaveAttribute('inert', '');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.locator('.app-shell')).not.toHaveAttribute('inert', '');
    await expect(trigger).toBeFocused();
});

test('the diary cover does not claim that a section has already begun', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    const sections = page.getByRole('combobox', { name: 'Jump to a part of the evening' });
    await expect(sections).toHaveValue('-1');
    await sections.selectOption({ label: 'In brief' });
    await expect(sections).not.toHaveValue('-1');
});

test('dragging a diary page turns it without selecting the text underneath', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Mouse-drag page turn.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const pages = page.locator('.session-diary-pages');
    await expect(pages).toBeVisible();

    // The book itself, not the copies of it the turning sheet carries.
    const columns = page.locator('.session-diary-pages .session-diary-columns');
    const scrollLeft = () => columns.evaluate((el) => el.scrollLeft);
    const before = await scrollLeft();

    const box = (await pages.boundingBox())!;
    const y = box.y + box.height / 2;
    // Grab the right half — the half that turns forward — and drag it left,
    // exactly the gesture a reader makes to move on.
    await page.mouse.move(box.x + box.width * 0.75, y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step += 1) {
        await page.mouse.move(box.x + box.width * (0.75 - 0.05 * step), y);
    }
    await page.mouse.up();

    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
    // And the gesture still did its job — otherwise "nothing is selected" would
    // also pass on a page that stopped turning.
    await expect.poll(scrollLeft).toBeGreaterThan(before);

    // The two or three pixels a hand moves while clicking stay below the drag
    // threshold, so they turn the page as a click — and used to leave a stray
    // highlighted letter behind on every single one.
    await page.waitForTimeout(600);
    const settled = await scrollLeft();
    await page.mouse.move(box.x + box.width * 0.7, y);
    await page.mouse.down();
    for (const dx of [1, 2, 3, 4]) await page.mouse.move(box.x + box.width * 0.7 + dx, y);
    await page.mouse.up();
    await expect.poll(scrollLeft).toBeGreaterThan(settled);
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
});

test('the turning sheet carries the page it is turning, and uncovers the next one', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Mouse-drag page turn.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const pages = page.locator('.session-diary-pages');
    await expect(pages).toBeVisible();
    const book = page.locator('.session-diary-pages .session-diary-columns');
    const opened = await book.evaluate((el) => el.scrollLeft);

    // Hold a turn a third of the way over, where a page used to go blank: the
    // leaf was two empty sheets of paper laid over the words.
    const box = (await pages.boundingBox())!;
    const y = box.y + box.height / 2;
    const from = box.x + box.width * 0.92;
    await page.mouse.move(from, y);
    await page.mouse.down();
    await page.mouse.move(from - 8, y);
    await page.mouse.move(from - box.width * 0.15, y);

    const carried = page.locator('.session-diary-leaf__front .session-diary-columns');
    await expect(carried).toHaveCount(1);
    expect(await carried.evaluate((el) => el.scrollLeft)).toBe(opened);
    expect((await carried.innerText()).length).toBeGreaterThan(200);
    // And the book underneath has already moved on, so what the raised sheet
    // uncovers is the next page and not a second copy of itself.
    expect(await book.evaluate((el) => el.scrollLeft)).toBeGreaterThan(opened);
    // The page it is coming down on is held at what the reader last saw there.
    await expect(page.locator('.session-diary-held.is-held')).toBeVisible();

    // Carried past the spine, it is still held: the sheet only covers part of
    // the page it is coming down on until it is flat, and the strip beside it
    // must keep showing the page the reader left, not the one arriving.
    await page.mouse.move(from - box.width * 0.45, y);
    await expect(page.locator('.session-diary-held.is-held')).toBeVisible();
    await page.mouse.up();
    await expect.poll(() => book.evaluate((el) => el.scrollLeft)).toBeGreaterThan(opened);
    // And let go of once the sheet is down.
    await expect(page.locator('.session-diary-held.is-held')).toBeHidden();
});

test('a reader ahead of the paper still turns a page a click', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Mouse page turn.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const pages = page.locator('.session-diary-pages');
    await expect(pages).toBeVisible();
    const book = page.locator('.session-diary-pages .session-diary-columns');
    const box = (await pages.boundingBox())!;
    const x = box.x + box.width * 0.7;
    const y = box.y + box.height * 0.35;
    const at = () => book.evaluate((el) => el.scrollLeft);
    const step = await book.evaluate((el) => el.clientWidth + (Number.parseFloat(getComputedStyle(el).columnGap) || 0));

    await page.mouse.click(x, y);
    await page.waitForTimeout(120);
    expect(Math.abs(await at() - step)).toBeLessThan(2);

    // A press that lands while the sheet is still in the air is the reader
    // asking for the page after this one, not a press to drop on the floor.
    await page.mouse.click(x, y);
    await page.waitForTimeout(700);
    expect(Math.abs(await at() - 2 * step)).toBeLessThan(2);

    // And the browser's own double click turns twice and highlights nothing —
    // on paper where every press turns, a selected word is a leftover.
    await page.mouse.dblclick(x, y);
    await page.waitForTimeout(800);
    expect(Math.abs(await at() - 4 * step)).toBeLessThan(2);
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
});

test('turning a page never asks for the recording again', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'One reading of the same DOM is enough.');
    // The sheets carry a copy of the chronicle, and a copy of a <audio src> is a
    // second download: cloneNode starts the media load as the copy is made, so
    // removing the player afterwards is too late. Three sheets, three fetches of
    // the recording — on the table's own bucket — at the first turn of every
    // session. The copies are taken through a document with no browsing context
    // instead, where nothing loads.
    const asked: string[] = [];
    page.on('request', (request) => {
        if (request.url().includes('/sessions/s1/audio')) asked.push(request.url());
    });
    await page.route('**/sessions/s1/audio', (route) => route.fulfill({ status: 200, contentType: 'audio/mpeg', body: '' }));
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    await expect(page.locator('.session-diary-pages')).toBeVisible();
    await page.waitForTimeout(500);
    const onLoad = asked.length;

    const next = page.locator('.session-diary-arrow').last();
    for (let i = 0; i < 3; i += 1) {
        await next.click();
        await expect(page.locator('.session-diary-leaf.is-turning')).toBeHidden();
    }
    // Three sheets now hold a copy of the chronicle, and not one of them is a player.
    expect(await page.locator('.session-diary-leaf .session-diary-columns, .session-diary-held .session-diary-columns').count()).toBe(3);
    expect(await page.locator('audio').count()).toBe(1);
    expect(asked.length).toBe(onLoad);
});

test('the chronicle ends on a spread of its own', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Two pages open at once.');
    // Sixteen paragraphs fragment into an odd number of pages, which used to be
    // half of all chronicles and all of the ones that ended twice: a book cannot
    // scroll to a spread half past its own content, so it stopped short and the
    // second-to-last page came back as the last page's left leaf.
    await page.route('**/api/v1/campaigns/1/sessions/s1', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...session, narrative: Array.from({ length: 16 }, () => paragraph.repeat(3)).join('\n\n') }),
    }));
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const book = page.locator('.session-diary-pages .session-diary-columns');
    await expect(page.locator('.session-diary-pages')).toBeVisible();
    const step = await book.evaluate((el) => el.clientWidth + (Number.parseFloat(getComputedStyle(el).columnGap) || 0));
    // A whole number of spreads, always: a blank leaf closes a chronicle whose
    // last page would have had nothing facing it, exactly as a printed one does.
    const columns = await book.evaluate((el, pitch: number) => Math.round(
        (el.scrollWidth + (Number.parseFloat(getComputedStyle(el).columnGap) || 0)) / pitch,
    ), step / 2);
    expect(columns % 2).toBe(0);

    const next = page.locator('.session-diary-arrow').last();
    let previous = 0;
    let last = 0;
    let spreads = 0;
    for (let i = 0; i < 30; i += 1) {
        previous = last;
        last = await book.evaluate((el) => el.scrollLeft);
        spreads += 1;
        if (await next.isDisabled()) break;
        await next.click();
        // The sheet takes itself off the book when it lands; waiting for that
        // beats guessing at a duration on a loaded machine.
        await expect(page.locator('.session-diary-leaf.is-turning')).toBeHidden();
    }
    expect(spreads).toBeGreaterThan(1);
    // The last spread is where the arithmetic says it is, and a whole spread
    // past the one before it — no page is shown on both.
    expect(Math.abs(last - (spreads - 1) * step)).toBeLessThan(1.5);
    expect(Math.abs(last - previous - step)).toBeLessThan(1.5);
});

test('the diary reader keeps its controls reachable and its text copyable', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Keyboard and pointer contract.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const count = page.locator('.session-diary-page-count');
    await expect(count).toBeVisible();

    // The page controls read before the book, so they are not the last stop of
    // a tab order that runs through every link in the chronicle first.
    await expect.poll(() => page.evaluate(() => {
        const controls = document.querySelector('.session-diary-controls')!;
        const book = document.querySelector('.session-book')!;
        return Boolean(controls.compareDocumentPosition(book) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);

    // The gesture has a keyboard equivalent.
    const before = await count.textContent();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => count.textContent()).not.toBe(before);

    // And a reader who is not dragging can still take a paragraph with them:
    // pasting last week's recap into Discord is what a recap is for.
    expect(await page.evaluate(() => {
        const paragraph = document.querySelector('.session-diary-columns p');
        if (!paragraph) return '';
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
    })).not.toBe('');
});

test('the diary paper keeps every daylight ink in the dark theme', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Theme contract.');

    const palette = async (theme: 'light' | 'dark', selector: string) => {
        await page.addInitScript((value) => localStorage.setItem('lp_theme', value), theme);
        await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
        await expect(page.locator('.session-diary-pages')).toBeVisible();
        return page.evaluate((sel) => {
            const style = getComputedStyle(document.querySelector(sel)!);
            const out: Record<string, string> = {};
            for (const name of Array.from(style)) {
                if (name.startsWith('--')) out[name] = style.getPropertyValue(name).trim();
            }
            return out;
        }, selector);
    };

    const daylight = await palette('light', ':root');
    // Every surface made of paper, not only the one the reader is resting on:
    // the sheet in the air and the page it is falling onto carry copies of the
    // same chronicle, and they are siblings of the text layer, not children.
    const papers = ['.session-diary-pages', '.session-diary-leaf', '.session-diary-held'];
    const inks: Record<string, string>[] = [];
    // One at a time: they share a page, and three navigations at once abort
    // each other.
    for (const selector of papers) inks.push(await palette('dark', selector));

    // The sheet stays light at night, so every token the dark theme flips has
    // to be held at its daylight value inside it — not a subset chosen by hand,
    // which is how `--surface-raised` once painted the audio player's button as
    // a dark disc on cream, and how two tokens that merely reference another
    // kept their dark value because a var() is substituted where it is
    // declared. No exceptions: the page's own inks are separate --page-* tokens.
    expect(Object.keys(daylight).length).toBeGreaterThan(20);
    const drifted = papers.flatMap((selector, index) => Object.keys(daylight)
        .filter((name) => inks[index][name] !== undefined && inks[index][name] !== daylight[name])
        .map((name) => `${selector} ${name}`));
    expect(drifted).toEqual([]);
    // And the controls the browser draws for us follow the paper as well.
    for (const selector of papers) {
        expect(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)!).colorScheme, selector)).toBe('light');
    }
});

test('the page controls finish before the footer on a phone', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile-chromium', 'Phone layout contract.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    await expect(page.locator('.session-diary-controls')).toBeVisible();

    await expect.poll(() => page.evaluate(() => {
        const controls = document.querySelector('.session-diary-controls')!.getBoundingClientRect();
        const footer = document.querySelector('footer')!.getBoundingClientRect();
        return controls.bottom <= footer.top;
    })).toBe(true);

    // The step names the chronicle it opens; three columns in a phone's width
    // left it with two characters, then none at all.
    const title = page.locator('.session-shelf__title').first();
    expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('the contents jump to a part of the evening and name where the reader is', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'Contents contract.');
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    const sections = page.locator('.session-diary-sections select');
    const count = page.locator('.session-diary-page-count');
    await expect(sections).toBeVisible();

    const opening = await count.textContent();
    await sections.selectOption({ label: 'Notes' });
    await expect.poll(() => count.textContent()).not.toBe(opening);

    // The control doubles as the running head: turning by hand moves it back.
    const landed = await sections.inputValue();
    await page.locator('.session-diary-arrow').first().click();
    await expect.poll(() => sections.inputValue()).not.toBe(landed);
});

test('a chronicle that has not been written says so where the story would be', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'One rendering is enough.');
    // Ahead of the shared mock, which owns every /api/v1/ route.
    await page.route('**/api/v1/campaigns/1/sessions/s1', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...session, narrative: null }),
    }));
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');

    await expect(page.locator('.session-diary-pages .session-chronicle--awaited')).toContainText('has not been written yet');
});


/*
 * The transcript is set as a critical edition: the speech holds the measure and
 * everything about the speech lives in the margins, printed once, at the moment
 * it changes. These guard the three claims that make that true at 1067 lines —
 * the marks are not repeated, the apparatus is not always on, and the evening is
 * indexed rather than scrolled blind.
 */
test('the transcript prints each mark once, not under every line', async ({ page }, testInfo) => {
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1/transcript');

    const lines = page.locator('.tx-line');
    await expect(lines).toHaveCount(transcript.items.length);

    // Two places, named on their own rules and nowhere else. The incumbent
    // printed the place under all twelve, identical every time.
    const sheet = page.locator('.session-transcript-page__sheet');
    await expect(sheet.getByRole('heading', { level: 2 })).toHaveCount(2);
    await expect(sheet.getByText('The Docks', { exact: true })).toHaveCount(1);

    // One audio element for the page, and it has asked for nothing: the
    // incumbent mounted a player per line and downloaded the mix three times.
    await expect(page.locator('audio')).toHaveCount(1);
    expect(await page.locator('audio').getAttribute('src')).toBeNull();

    // The margin is empty until a line is touched, and then only that one.
    // There is no hover on a phone, so there the touch is the tap that opens it.
    const margins = page.locator('.tx-line__margin');
    const shown = (index: number) => margins.nth(index).evaluate(el => getComputedStyle(el).opacity);
    expect(await shown(0)).toBe('0');
    if (testInfo.project.name === 'mobile-chromium') await lines.nth(3).click();
    else await lines.nth(3).hover();
    await expect.poll(() => shown(3)).toBe('1');
    expect(await shown(0)).toBe('0');
});

test('the session bar indexes the evening and is a way into it', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1/transcript');

    const bar = page.getByRole('navigation', { name: /scene by scene|scena per scena/i });
    await expect(bar.getByRole('button')).toHaveCount(2);

    // Nothing on this bar may lie about where it points: the segments carry a
    // floor width so their names stay names, which means a pixel on the bar is
    // not a minute — so the reading marker lives inside its own scene.
    await expect.poll(() => bar.locator('.tx-bar__scene.is-here .tx-bar__here').count()).toBe(1);

    await bar.getByRole('button').nth(1).click();
    await expect.poll(() => page.evaluate(() => {
        const rule = document.getElementById('tx-scene-1')!.getBoundingClientRect();
        return rule.top < window.innerHeight && rule.bottom > 0;
    })).toBe(true);

    // The gold ticks are the map of the doubt, one per flagged line.
    await expect(bar.locator('.tx-bar__mark')).toHaveCount(
        transcript.items.filter(item => item.hallucinationReason).length,
    );
});

test('the transcript tools stay inside their own panel at every width', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1/transcript');
    await expect(page.locator('.tx-line').first()).toBeVisible();

    // A grid track is max-content by default, so one row that refuses to wrap
    // used to drag the search field and the bar past the panel's own edge —
    // invisibly, because the shell clips the document rather than scrolling it.
    const spill = await page.evaluate(() => {
        const tools = document.querySelector('.tx-tools')!.getBoundingClientRect();
        return ['.tx-find', '.tx-bar', '.tx-voices'].map(selector => {
            const box = document.querySelector(selector)!.getBoundingClientRect();
            return Math.round(box.right - tools.right);
        });
    });
    expect(spill.every(edge => edge <= 0)).toBe(true);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        .toBe(true);
});

test('the wheel turns one page per gesture, once the page has nowhere left to scroll', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'A wheel is a desktop thing.');
    await page.setViewportSize({ width: 1440, height: 1400 });
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    const count = page.locator('.session-diary-page-count');
    await expect(count).toBeVisible();
    const opening = await count.textContent();

    await page.locator('.session-diary-pages').hover();
    await page.mouse.wheel(0, 100);
    await expect.poll(() => count.textContent()).not.toBe(opening);
    await page.waitForTimeout(300);
    await page.mouse.wheel(0, -100);
    await expect.poll(() => count.textContent()).toBe(opening);

    // Too short to hold the book: the wheel scrolls, and the page stays.
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.waitForTimeout(300);
    const settled = await count.textContent();
    await page.locator('.session-diary-pages').hover({ position: { x: 300, y: 40 } });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.mouse.wheel(0, 100);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(await count.textContent()).toBe(settled);
});

test('a chronicle and a sheet both carry the way back, under the trail', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    const back = page.locator('.breadcrumbs__up');
    await expect(back).toBeVisible();
    await back.click();
    await expect(page).toHaveURL(/\/campaigns\/1\/sessions$/);
});

test('a row, or its card on a phone, opens the sheet from anywhere but its controls', async ({ page }) => {
    await page.goto('/app/guilds/g1/campaigns/1/npcs');
    await page.getByRole('checkbox', { name: /Ilyra/ }).click();
    await expect(page).toHaveURL(/\/npcs$/);
    // By position, because on a phone it is the title's link that covers the card.
    const role = (await page.getByText('Keeper of the Glass Tower').boundingBox())!;
    await page.mouse.click(role.x + role.width / 2, role.y + role.height / 2);
    await expect(page).toHaveURL(/\/npcs\/ilyra$/);
});
