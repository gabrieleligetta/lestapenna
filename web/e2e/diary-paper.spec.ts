import { expect, test } from '@playwright/test';
import { mockAuthenticatedApi } from './fixtures.js';

test('the light travels with the paper on a turn nobody dragged', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium', 'One reading of the same stylesheet is enough.');
    await mockAuthenticatedApi(page);
    await page.goto('/app/guilds/g1/campaigns/1/sessions/s1');
    await expect(page.locator('.session-diary-pages')).toBeVisible();

    // A dragged sheet is handed a new angle every frame; a clicked one is handed
    // the far end of the journey once. `--turn` has to interpolate for the fold
    // and the shadow to exist at all on the second kind — and at the far end the
    // bend is nought, so without that they are not merely wrong but absent.
    await page.locator('.session-diary-arrow').last().click();
    const sampled: { turn: number; shading: number; sine: number }[] = [];
    for (let i = 0; i < 4; i += 1) {
        await page.waitForTimeout(70);
        sampled.push(await page.evaluate(() => {
            const leaf = document.querySelector('.session-diary-leaf') as HTMLElement;
            const front = document.querySelector('.session-diary-leaf__front') as HTMLElement;
            const matrix = new DOMMatrix(getComputedStyle(leaf).transform);
            return {
                turn: Number(getComputedStyle(leaf).getPropertyValue('--turn')),
                shading: Number(getComputedStyle(front, '::before').opacity),
                sine: Math.abs(matrix.m13),
            };
        }));
    }
    const moving = sampled.filter((s) => s.turn > 0.02 && s.turn < 0.98);
    expect(moving.length).toBeGreaterThan(0);
    for (const s of moving) {
        expect(s.shading).toBeGreaterThan(0.05);
        // The light is the sheet's own angle, not a curve that merely resembles it.
        expect(Math.abs(s.shading - s.sine)).toBeLessThan(0.02);
    }
});
