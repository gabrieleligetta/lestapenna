import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CampaignSettingsPage } from './CampaignSettingsPage';
import { CampaignsPage } from './CampaignsPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { campaignOverview, http, HttpResponse, jsonGet, server } from '../test/server';
import type { CampaignMember, CampaignSettings } from '../api/types';

const SETTINGS: CampaignSettings = {
    id: 1,
    name: 'Ashes of Vaelor',
    is_active: false,
    language: 'it',
    current_year: 1482,
    party_name: 'The Ashen Hand',
    current_macro_location: 'Pestum',
    current_micro_location: 'Nosocomio',
    allow_auto_character_update: false,
    art_direction: null,
    tarot_arcana: 'hermit',
    card_ground: null,
    origin_year: 0,
    expected_players: 4,
    origin_event: 'La Caduta della Dama Bianca',
    cover_url: null,
};

const DECK_CARD = {
    id: 1,
    name: 'Campaign',
    isActive: false,
    currentYear: null,
    currentLocation: null,
    language: 'it',
    tarotArcanum: 'hermit',
    cardGround: null,
    coverUrl: null,
    canWrite: true,
};

const MEMBERS: CampaignMember[] = [
    {
        user_id: 'u-master',
        role: 'MASTER',
        character_name: null,
        display_name: 'Vaelor',
        username: 'vaelor',
        enrolled: true,
        added_at: 1,
    },
    {
        user_id: 'u-player',
        role: 'PLAYER',
        character_name: 'Aria',
        display_name: 'Ariadne',
        username: 'ariadne',
        enrolled: true,
        added_at: 2,
    },
];

const ROUTE = '/guilds/g1/campaigns/1/settings';
/** The page is a row of tabs now, and the tab it opens on is in the URL. */
const tabRoute = (tab: string) => `${ROUTE}?tab=${tab}`;
const PATH = '/guilds/:guildId/campaigns/:campaignId/settings';

describe('CampaignSettingsPage', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    it('points at the campaign setup instead of holding a second copy of its form', async () => {
        // This page used to hold its own copy of that form, and the copy had
        // drifted: no founding event, no size of the table, and a «set year
        // zero» that restarts the count instead of showing the origin already
        // chosen. One form, on the page that also counts what is missing.
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByRole('link', { name: 'Open the campaign setup' }))
            .toHaveAttribute('href', '/guilds/g1/campaigns/1/setup');
        expect(screen.queryByLabelText(/^Founding event/)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/^People at the table/)).not.toBeInTheDocument();
    });

    it('saves what is left to this page on its own', async () => {
        // Two settings that belong to no other form: whether the AI may rewrite
        // the sheets, and how the pictures of this table should look.
        const user = userEvent.setup();
        let patched: Record<string, unknown> | null = null;
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            http.patch('/api/v1/campaigns/1/settings', async ({ request }) => {
                patched = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json(SETTINGS);
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        const checkbox = await screen.findByRole('checkbox');
        await user.click(checkbox);
        // Two forms on this page now, and both save: press the one this
        // checkbox belongs to.
        await user.click(within(checkbox.closest('form')!).getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(patched).toMatchObject({ allow_auto_character_update: true }));
        // The world is the other form's business, and this one no longer speaks
        // for it: a patch that carried the year would overwrite what that form
        // holds with what this page happens to remember.
        expect(patched).not.toHaveProperty('current_year');
        expect(patched).not.toHaveProperty('year_zero');
        expect(await screen.findByText('Saved.')).toBeInTheDocument();

        // A confirmation only describes the values that reached the server.
        // Editing again must retract it rather than certify a local draft.
        await user.type(screen.getByRole('textbox', { name: /art direction/i }), 'Charcoal');
        expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
        expect(within(checkbox.closest('form')!).getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('keeps DM nomination out of settings and confirms before removing a player', async () => {
        const user = userEvent.setup();
        let removed = false;
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            jsonGet('/guilds/g1/campaigns', [DECK_CARD]),
            jsonGet('/guilds/g1', { id: 'g1', name: 'Guild', canManage: true, deck: null }),
            http.delete('/api/v1/campaigns/1/members/u-player', () => {
                removed = true;
                return new HttpResponse(null, { status: 204 });
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: tabRoute('members'), path: PATH });

        expect(await screen.findByText('Ariadne')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Make master' })).not.toBeInTheDocument();

        const playerRow = screen.getByText('Ariadne').closest('li')!;
        await user.click(within(playerRow).getByRole('button', { name: 'Remove' }));
        // Removal goes through an explicit confirmation, which also says what is NOT
        // deleted.
        expect(await screen.findByText(/Their character is kept/)).toBeInTheDocument();
        expect(removed).toBe(false);

        const dialog = screen.getByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(removed).toBe(true));
    });

    it('keeps the removal confirmation open when the request fails', async () => {
        const user = userEvent.setup();
        let attempts = 0;
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            http.delete('/api/v1/campaigns/1/members/u-player', () => {
                attempts += 1;
                return HttpResponse.json({ message: 'Cannot remove this member' }, { status: 500 });
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: tabRoute('members'), path: PATH });

        const playerRow = (await screen.findByText('Ariadne')).closest('li')!;
        await user.click(within(playerRow).getByRole('button', { name: 'Remove' }));
        const dialog = screen.getByRole('dialog');
        await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

        await waitFor(() => expect(attempts).toBe(1));
        expect(dialog).toBeInTheDocument();
        expect(dialog).toHaveTextContent('Cannot remove this member');
    });

    it('lists a character owner with no seat and lets the master enrol them', async () => {
        const user = userEvent.setup();
        let enrolled: Record<string, unknown> | null = null;
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', [
                ...MEMBERS,
                {
                    user_id: 'u-guest',
                    role: 'PLAYER',
                    character_name: 'Tommy',
                    display_name: 'tommaso',
                    username: 'tommaso',
                    enrolled: false,
                    added_at: null,
                } satisfies CampaignMember,
            ]),
            http.patch('/api/v1/campaigns/1/members/u-guest', async ({ request }) => {
                enrolled = (await request.json()) as Record<string, unknown>;
                return new HttpResponse(null, { status: 204 });
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: tabRoute('members'), path: PATH });

        // The Discord name is the label; the character is the secondary line.
        const guestRow = (await screen.findByText('tommaso')).closest('li')!;
        expect(within(guestRow).getByText(/Tommy/)).toBeInTheDocument();
        expect(within(guestRow).getByText('Not enrolled')).toBeInTheDocument();

        await user.click(within(guestRow).getByRole('button', { name: 'Add to the table' }));
        await waitFor(() => expect(enrolled).toEqual({ role: 'PLAYER' }));
    });

    it('changes the campaign card from the settings, one click per arcanum', async () => {
        const user = userEvent.setup();
        let patched: Record<string, unknown> | null = null;
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            http.patch('/api/v1/campaigns/1/settings', async ({ request }) => {
                patched = (await request.json()) as Record<string, unknown>;
                return HttpResponse.json({ ...SETTINGS, tarot_arcana: 'tower' });
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: tabRoute('card'), path: PATH });

        // The card it was dealt is the one already chosen.
        const deck = await screen.findByRole('radiogroup', { name: 'Major arcanum' });
        expect(within(deck).getByRole('radio', { name: /The Hermit/ })).toBeChecked();

        await user.click(within(deck).getByRole('radio', { name: /The Tower/ }));
        await waitFor(() => expect(patched).toEqual({ tarot_arcana: 'tower' }));
    });

    it('shows one section at a time and keeps which one in the URL', async () => {
        const user = userEvent.setup();
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        // It opens on the table, and the roster is not merely hidden: it is not
        // rendered, so a tab nobody opens costs a reader nothing.
        expect(await screen.findByRole('tab', { name: 'The table', selected: true })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Members' })).not.toBeInTheDocument();

        await user.click(screen.getByRole('tab', { name: 'Members' }));
        expect(await screen.findByRole('heading', { name: 'Members' })).toBeInTheDocument();
    });

    it('nega la modifica a chi non è master', async () => {
        server.use(
            campaignOverview(1, { myRole: 'PLAYER', canWrite: true, canManageMembers: false }),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        expect(await screen.findByText('Only a master can change this.')).toBeInTheDocument();
        expect(screen.getByRole('checkbox')).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Make master' })).not.toBeInTheDocument();
    });
});

describe('CampaignsPage — creazione', () => {
    beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
    afterEach(() => server.resetHandlers());
    afterAll(() => server.close());

    it('sends «new campaign» to the setup instead of opening a dialog on the deck', async () => {
        // The configurator is where a campaign is configured: it holds the form
        // and the two steps after it. A dialog here could only create something
        // half-made and drop the table on its empty overview.
        server.use(
            jsonGet('/guilds/g1', { id: 'g1', name: 'Table', icon: null, canManage: true }),
            jsonGet('/guilds/g1/campaigns', []),
        );
        renderWithProviders(<CampaignsPage />, {
            route: '/guilds/g1/campaigns',
            path: '/guilds/:guildId/campaigns',
        });

        expect(await screen.findByRole('link', { name: 'Create the first campaign of this server.' }))
            .toHaveAttribute('href', '/guilds/g1/campaigns/new/setup');
    });

    it('lets any member say which campaign is being played', async () => {
        // The one thing the site could read and not write: `is_active` was
        // Discord-only, so a table that lived here went back to chat for it.
        let activated = false;
        const user = userEvent.setup();
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            http.post('/api/v1/campaigns/1/activate', () => {
                activated = true;
                return HttpResponse.json({ ...SETTINGS, is_active: true });
            }),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        await user.click(await screen.findByRole('button', { name: /play this campaign/i }));

        await waitFor(() => expect(activated).toBe(true));
    });

    it('names the campaign that is being recorded, and links to it', async () => {
        // «Another campaign» on its own is a dead end: the reader has to go and
        // find out which one. The deck already carries `isActive`, so the name
        // and the link cost no endpoint.
        server.use(
            campaignOverview(1),
            jsonGet('/campaigns/1/settings', SETTINGS),
            jsonGet('/campaigns/1/members', MEMBERS),
            jsonGet('/guilds/g1/campaigns', [
                { ...DECK_CARD, id: 1, name: 'Ashes of Vaelor', isActive: false },
                { ...DECK_CARD, id: 7, name: 'The Judgement of Caelum', isActive: true },
            ]),
        );
        renderWithProviders(<CampaignSettingsPage />, { route: ROUTE, path: PATH });

        const link = await screen.findByRole('link', { name: 'The Judgement of Caelum' });
        // No `/app` prefix here: the test router carries no basename, which
        // Vite's `base` supplies in the real build.
        expect(link).toHaveAttribute('href', '/guilds/g1/campaigns/7');
    });
});
