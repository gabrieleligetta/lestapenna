import { expect, test, type Page } from '@playwright/test';
import { mockAuthenticatedApi, transcript } from './fixtures.js';

/**
 * The review controls that feed the hallucination dataset (17-10-2026): lines to
 * listen to, lines a rule discarded, the verdict that can be withdrawn, and a
 * now-playing status that must not move the page under the reader's finger.
 */

/** Two seconds of silent 16 kHz mono PCM: enough for the element to play. */
function silentWav(seconds = 2): Buffer {
    const samples = 16_000 * seconds;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0); header.writeUInt32LE(36 + samples * 2, 4); header.write('WAVE', 8);
    header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
    header.write('data', 36); header.writeUInt32LE(samples * 2, 40);
    return Buffer.concat([header, Buffer.alloc(samples * 2)]);
}

const review = {
    ...transcript,
    items: transcript.items.map((item, index) => ({
        ...item,
        hallucinationReason: index === 2 ? 'uncertain_density' : index === 4 ? 'random_sample' : null,
        verified: index === 1,
    })),
    lostFragments: [
        {
            filename: 'gone-1.ogg', userId: 'u0', characterName: null, timestamp: 1_700_000_000_000 + 95_000,
            macroLocation: 'Neverwinter', microLocation: 'The Docks', reason: 'Tutte allucinazioni',
            skipped: true, engineText: 'Thanks for watching.', hallucinationReason: 'skipped_sample',
        },
        {
            filename: 'gone-2.ogg', userId: 'u1', characterName: null, timestamp: 1_700_000_000_000 + 125_000,
            macroLocation: 'Neverwinter', microLocation: 'The Docks', reason: "Trascrizione impossibile per la durata dell'audio",
            skipped: true, engineText: 'Subscribe and leave five stars on the podcast.', hallucinationReason: null,
        },
    ],
};

async function openReview(page: Page) {
    const withdrawn: string[] = [];
    await page.route('**/api/v1/campaigns/1/sessions/s1/transcript', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(review),
    }));
    await page.route('**/api/v1/campaigns/1/sessions/s1/recordings/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/audio')) {
            return route.fulfill({ status: 200, contentType: 'audio/wav', body: silentWav() });
        }
        if (route.request().method() === 'DELETE' && url.pathname.endsWith('/verdict')) {
            withdrawn.push(decodeURIComponent(url.pathname.split('/').at(-2)!));
            return route.fulfill({ status: 204 });
        }
        return route.fulfill({ status: 404, body: '{}' });
    });
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1/transcript');
    await expect(page.locator('.tx-line').first()).toBeVisible();
    return withdrawn;
}

test.beforeEach(async ({ page }) => {
    await mockAuthenticatedApi(page);
});

test('discarded lines stay out of the evening, and each filter shows its own', async ({ page }) => {
    await openReview(page);

    // The evening: the twelve lines, none of the discarded ones.
    await expect(page.locator('.tx-line')).toHaveCount(review.items.length);
    await expect(page.getByText('Thanks for watching.')).toHaveCount(0);

    // «To listen to»: the grey zone, the random sample and the sampled discarded one.
    await page.getByRole('button', { name: 'To listen to', exact: true }).first().click();
    await expect(page.locator('.tx-line')).toHaveCount(3);
    await expect(page.getByText('Thanks for watching.')).toBeVisible();

    // «Discarded»: both, with the engine's words and why they were thrown away.
    await page.getByRole('button', { name: 'Discarded', exact: true }).click();
    await expect(page.locator('.tx-line')).toHaveCount(2);
    await expect(page.getByText('Discarded: too much text for the seconds of voice.')).toBeVisible();
    await expect(page.locator('.tx-line--skipped')).toHaveCount(2);
});

test('playing a line moves nothing on the page, and its status covers no scene heading', async ({ page }, testInfo) => {
    await openReview(page);
    const line = page.locator('.tx-line').nth(3);
    if (testInfo.project.name === 'mobile-chromium') await line.click();
    else await line.hover();

    // Where the next line sits in the document, not in the window: a tap may scroll the
    // page, and only a change of layout is the jump the reader complained about.
    const nextLineTop = () => page.locator('.tx-line').nth(4)
        .evaluate(el => Math.round(el.getBoundingClientRect().top + window.scrollY));
    const before = await nextLineTop();
    await line.getByRole('button', { name: /hear this line alone/i }).click();

    const status = page.locator('.tx-playing');
    await expect(status).toBeVisible();
    expect(Math.abs((await nextLineTop()) - before)).toBeLessThan(1);

    // Floating at the bottom right of the window, over no scene heading's clock.
    const overlaps = await page.evaluate(() => {
        const chip = document.querySelector('.tx-playing')!.getBoundingClientRect();
        return [...document.querySelectorAll('.tx-scene__meta, .tx-scene h2')].some(node => {
            const box = node.getBoundingClientRect();
            return box.bottom > chip.top && box.top < chip.bottom && box.right > chip.left && box.left < chip.right;
        });
    });
    expect(overlaps).toBe(false);
});

test('the seal of a settled line withdraws the verdict', async ({ page }) => {
    const withdrawn = await openReview(page);
    const seal = page.getByRole('button', { name: 'Fragment listened to: real · click to undo' });
    // Below the sticky tools (on a phone they cover the top 40% of the screen) and above
    // the footer: where the reader's own thumb would bring the line before tapping.
    await seal.evaluate(el => { el.scrollIntoView({ block: 'end' }); window.scrollBy(0, 160); });
    await seal.click();
    await expect.poll(() => withdrawn).toEqual(['frag-1.ogg']);
});
