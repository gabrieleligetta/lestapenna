import { expect, test } from '@playwright/test';

test('browser CRUD keeps the API entity and RAG card together through success and failure', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('lp_locale', 'en'));
    await page.context().addCookies([{
        name: 'lp_session', value: 'playwright-crud-session', domain: '127.0.0.1', path: '/', httpOnly: true,
    }]);
    // Guild onboarding needs a paid AI key and object storage; neither belongs to CRUD.
    // Keep the real backend response, changing only this independent navigation gate.
    await page.route('**/api/v1/me/guilds', async (route) => {
        const response = await route.fetch();
        const guilds = await response.json() as Array<Record<string, unknown>>;
        await route.fulfill({ response, json: guilds.map((guild) => ({ ...guild, needsSetup: false })) });
    });

    const campaigns = await page.request.get('/api/v1/guilds/playwright-crud-guild/campaigns');
    expect(campaigns.ok()).toBe(true);
    const [campaign] = await campaigns.json() as Array<{ id: number }>;
    const base = `/api/v1/campaigns/${campaign.id}/npcs`;
    const name = 'Playwright bridge keeper';

    await page.goto(`/app/guilds/playwright-crud-guild/campaigns/${campaign.id}/npcs`);
    await expect(page.getByRole('heading', { level: 1, name: 'NPCs' })).toBeVisible();

    await page.getByRole('button', { name: 'New: NPCs' }).click();
    const create = page.getByRole('dialog', { name: 'New: NPCs' });
    await create.getByLabel(/^Name/).fill(name);
    await create.getByLabel(/^Description/).fill('Guards the old bridge.');
    await create.getByRole('button', { name: 'Save' }).click();
    await expect(create).toBeHidden();
    await expect(page.getByText(name).first()).toBeVisible();

    const list = await page.request.get(base);
    const row = ((await list.json()) as { items: Array<{ name: string; short_id: string }> }).items
        .find((item) => item.name === name);
    expect(row?.short_id).toBeTruthy();
    const detail = `${base}/${row!.short_id}`;
    const card = await page.request.get(`${detail}/fragments`);
    const first = await card.json() as { items: Array<{ content: string; is_entity_snapshot: boolean }> };
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ is_entity_snapshot: true });
    expect(first.items[0].content).toContain('Guards the old bridge.');

    await page.getByRole('button', { name: `Edit: ${name}` }).click();
    const edit = page.getByRole('dialog', { name: 'Edit: NPCs' });
    await edit.getByLabel(/^Description/).fill('Guards the new bridge.');
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(edit).toBeHidden();
    const revised = await (await page.request.get(`${detail}/fragments`)).json() as { items: Array<{ content: string }> };
    expect(revised.items).toHaveLength(1);
    expect(revised.items[0].content).toContain('Guards the new bridge.');
    expect(revised.items[0].content.split('SNAPSHOT TIMELINE')[0]).not.toContain('Guards the old bridge.');

    await page.getByRole('button', { name: 'New: NPCs' }).click();
    const duplicate = page.getByRole('dialog', { name: 'New: NPCs' });
    await duplicate.getByLabel(/^Name/).fill(name);
    await duplicate.getByRole('button', { name: 'Save' }).click();
    await expect(duplicate.getByRole('alert')).toContainText('already exists');
    await duplicate.getByRole('button', { name: 'Cancel' }).click();
    expect((await (await page.request.get(base)).json() as { items: Array<{ name: string }> }).items
        .filter((item) => item.name === name)).toHaveLength(1);

    await page.getByRole('button', { name: `Delete “${name}”?` }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect((await page.request.get(detail)).status()).toBe(200);

    await page.getByRole('button', { name: `Delete “${name}”?` }).click();
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(confirm).toBeHidden();
    expect((await page.request.get(detail)).status()).toBe(404);
    expect((await page.request.get(`${detail}/fragments`)).status()).toBe(404);
});
