import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route } from 'react-router-dom';
import { AppShell } from './AppShell';
import { renderRoutes } from '../test/renderWithProviders';
import { server, jsonGet } from '../test/server';

const OVERVIEW = {
    id: 1,
    name: 'Ashes of Vaelor',
    currentYear: 1492,
    currentLocation: { macro: 'Neverwinter', micro: 'The Docks' },
    partyAlignment: { moral: null, ethical: null },
    party: [{ userId: 'u1', name: 'Helena', race: 'Human', class: 'Bard' }],
    lastSession: null,
    counts: {
        sessions: 12,
        openQuests: 3,
        npcs: 47,
        locations: 21,
        factions: 5,
        inventory: 9,
        artifacts: 2,
        bestiary: 31,
    },
};

const ROUTE = '/guilds/g1/campaigns/1';

function renderShell(route = ROUTE) {
    return renderRoutes(
        <Route element={<AppShell />}>
            <Route path="/guilds/:guildId/campaigns/:campaignId" element={<p>campaign page</p>} />
            <Route path="/guilds/:guildId/campaigns/:campaignId/:entityType" element={<p>list page</p>} />
            <Route path="/guilds/:guildId/campaigns/:campaignId/:entityType/:entityId" element={<p>detail page</p>} />
            <Route
                path="/guilds/:guildId/campaigns/:campaignId/sessions/:sessionId/transcript"
                element={<p>transcript page</p>}
            />
            <Route path="/guilds/:guildId/campaigns/:campaignId/setup" element={<p>server page</p>} />
            {/* Any server-level page (ai/settings/privacy/…): no :campaignId in
                the match, which is exactly the condition the sidebar keys off. */}
            <Route path="/guilds/:guildId/*" element={<p>server page</p>} />
        </Route>,
        { route },
    );
}

/** The breadcrumb list, apart from the parent link that replaces it on a phone. */
async function trail() {
    const nav = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    return within(nav).getByRole('list');
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));

beforeAll(() => {
    server.use(
        jsonGet('/campaigns/1', OVERVIEW),
        jsonGet('/guilds/g1', { id: 'g1', name: 'The Long Rest', icon: null, canManage: false }),
        jsonGet('/me/guilds', [{ id: 'g1', name: 'The Long Rest', icon: null, canManage: false }]),
        jsonGet('/guilds/g1/campaigns', [
            { id: 1, name: 'Ashes of Vaelor', isActive: true, currentYear: 1492, currentLocation: null, language: 'en' },
        ]),
        jsonGet('/campaigns/1/sessions/s2', {
            session_id: 's2',
            title: 'The glass tower',
        }),
        jsonGet('/campaigns/1/npcs/npc1', {
            short_id: 'npc1',
            name: 'Ilyra',
        }),
    );
});

afterEach(() => localStorage.clear());
afterAll(() => server.close());

it('frames a campaign that does not exist yet as the server, instead of going blank', async () => {
    renderShell('/guilds/g1/campaigns/new/setup');

    expect(await screen.findByText('server page')).toBeInTheDocument();
    expect(within(await trail()).getByText('The Long Rest')).toBeInTheDocument();
    expect(within(await trail()).queryByText('…')).not.toBeInTheDocument();
});

describe('AppShell', () => {
    it('uses the Lestapenna mark in the application header', () => {
        const { container } = renderShell();
        expect(container.querySelector('.brand-mark')).toHaveAttribute(
            'src',
            `${import.meta.env.BASE_URL}assets/mark.svg`,
        );
    });

    it('marks only the page itself as current, not the server and campaigns above it', async () => {
        const { container } = renderShell(`${ROUTE}/npcs`);

        await screen.findByText('47');
        const current = container.querySelectorAll('#app-sidebar [aria-current="page"]');
        expect([...current].map((link) => link.textContent)).toEqual(['NPCs47']);
    });

    it('keeps the party entry current on the characters list it stands for', async () => {
        const { container } = renderShell(`${ROUTE}/characters/pc1`);

        await screen.findByText('47');
        const current = container.querySelectorAll('#app-sidebar [aria-current="page"]');
        expect([...current].map((link) => link.getAttribute('href'))).toEqual([`${ROUTE}/party`]);
    });

    it('switches campaign without leaving the section you were reading', async () => {
        server.use(jsonGet('/guilds/g1/campaigns', [
            { id: 1, name: 'Ashes of Vaelor', isActive: true, currentYear: 1492, currentLocation: null, language: 'en' },
            { id: 2, name: 'The Salt Road', isActive: false, currentYear: 1490, currentLocation: null, language: 'en' },
        ]));
        renderShell(`${ROUTE}/npcs`);

        await userEvent.click(await screen.findByRole('button', { name: /Switch server or campaign/ }));
        // The NPCs of the other campaign, not its overview.
        expect(await screen.findByRole('link', { name: 'The Salt Road' })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns/2/npcs',
        );

        // This file registers its handlers once, so an override left standing
        // would be inherited by every test after this one.
        server.use(jsonGet('/guilds/g1/campaigns', [
            { id: 1, name: 'Ashes of Vaelor', isActive: true, currentYear: 1492, currentLocation: null, language: 'en' },
        ]));
    });

    it('carries the support bar inside the shell, so a dialog takes it away too', async () => {
        const { container } = renderShell();

        const bar = await screen.findByRole('contentinfo');
        // Inside `.app-shell` and not beside it: the shell is what gets `inert`
        // when a modal opens, and a footer left outside would stay tabbable
        // underneath it.
        expect(container.querySelector('.app-shell')).toContainElement(bar);
    });

    it('keeps the closed drawer out of the tab order', async () => {
        renderShell();

        // Not merely translated off-screen: without `inert` the links stay
        // focusable and a keyboard user tabs into an invisible menu.
        const sidebar = document.getElementById('app-sidebar');
        expect(sidebar).toHaveAttribute('inert');

        await userEvent.click(screen.getByRole('button', { name: 'Open menu' }));
        expect(sidebar).not.toHaveAttribute('inert');
        // `inert` is inherited. Putting it on the shell made the visually open
        // drawer entirely untappable in browsers even though the aside itself
        // did not carry the attribute.
        expect(sidebar?.closest('.app-shell')).not.toHaveAttribute('inert');
        expect(screen.getByRole('dialog', { name: 'Campaign' })).toHaveAttribute('aria-modal', 'true');
    });

    it('closes the drawer on Escape and gives focus back to the toggle', async () => {
        renderShell();
        const toggle = screen.getByRole('button', { name: 'Open menu' });

        await userEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(
            screen.getByRole('dialog', { name: 'Campaign' }).querySelector('[data-drawer-close]'),
        ).toHaveFocus();

        await userEvent.keyboard('{Escape}');
        expect(screen.getByRole('button', { name: 'Open menu' })).toHaveAttribute('aria-expanded', 'false');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Open menu' })).toHaveFocus());
    });

    it('names the whole trail, not just the parent', async () => {
        renderShell(`${ROUTE}/npcs`);

        // The trail itself, not the one-step-up link beside it that replaces it
        // below 640px: both are in the DOM, and only CSS says which is shown.
        const crumbs = await trail();
        expect(await within(crumbs).findByText('The Long Rest')).toBeInTheDocument();
        expect(await within(crumbs).findByText('Ashes of Vaelor')).toBeInTheDocument();
        expect(crumbs).toHaveTextContent('NPCs');
    });

    it('uses an entity name instead of its opaque id in a detail breadcrumb', async () => {
        renderShell(`${ROUTE}/npcs/npc1`);

        const crumbs = await trail();
        expect(await within(crumbs).findByText('Ilyra')).toBeInTheDocument();
        expect(within(crumbs).queryByText('npc1')).not.toBeInTheDocument();
    });

    it('keeps the session as a link when the transcript is the current page', async () => {
        renderShell(`${ROUTE}/sessions/s2/transcript`);

        const crumbs = await trail();
        expect(await within(crumbs).findByRole('link', { name: 'The glass tower' })).toHaveAttribute(
            'href',
            `${ROUTE}/sessions/s2`,
        );
        expect(within(crumbs).getByText('Transcript').closest('li')).toHaveAttribute(
            'aria-current',
            'page',
        );
    });

    it('shows the counts the overview already carries', async () => {
        renderShell();
        // Read from the same query key CampaignLayout uses, so this costs no extra request.
        expect(await screen.findByText('47')).toBeInTheDocument();
    });

    /**
     * The server's own pages, in the sidebar under the server.
     *
     * They used to be two links piled under the title of the campaigns page —
     * a page about campaigns — where nobody looking for the keys would think to
     * look. The deck settings only appear to whoever may actually change them.
     */
    it('puts the server’s own pages in the sidebar, and hides the ones it may not open', async () => {
        renderShell('/guilds/g1/ai');

        expect(await screen.findByRole('link', { name: 'Keys and storage' })).toHaveAttribute(
            'href',
            '/guilds/g1/ai',
        );
        expect(screen.getByRole('link', { name: 'My data' })).toHaveAttribute('href', '/guilds/g1/privacy');
        // This session does not administer the server: no settings, and no
        // setup either, whose wizard it could only read.
        expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Set up this server' })).not.toBeInTheDocument();
    });

    it('offers one way in while the server is still shut', async () => {
        // Reported from a real table (#000064): `SetupGate` routes every page of
        // an unconfigured server back to the setup, so a menu of five entries was
        // five ways of arriving at the same page.
        server.use(jsonGet('/me/guilds', [{
            id: 'g1', name: 'The Long Rest', icon: null, canManage: true,
            campaignCount: 0, needsKeys: true, needsStorage: true, needsSetup: true,
            deck: { motif: null, ground: null, metal: null },
        }]));
        renderShell('/guilds/g1/ai');

        // Waiting on the setup link would prove nothing: it is in both branches,
        // so it is there while the server list is still in flight. The others
        // disappearing is what says the answer arrived.
        await waitFor(() => expect(screen.queryByRole('link', { name: 'Keys and storage' })).not.toBeInTheDocument());
        expect(screen.getByRole('link', { name: 'Set up this server' })).toHaveAttribute(
            'href',
            '/guilds/g1/setup',
        );
        expect(screen.queryByRole('link', { name: 'My data' })).not.toBeInTheDocument();

        // This file registers its handlers once and never resets them, so an
        // override left standing is inherited by every test after this one.
        server.use(jsonGet('/me/guilds', [{ id: 'g1', name: 'The Long Rest', icon: null, canManage: false }]));
    });

    it('marks the menu entry an open incident is repaired on', async () => {
        // The banner says what is broken; the menu says where, because a banner
        // scrolls away and this does not.
        server.use(jsonGet('/guilds/g1/resource-status', {
            state: 'degraded',
            incidents: [{
                id: 'i1',
                resource: 'object-storage',
                reason: 'missing',
                detail: null,
                opened_at: 0,
                acknowledged: true,
                repair_url: '/guilds/g1/ai?tab=storage',
            }],
            changes: [],
        }));
        renderShell('/guilds/g1/ai');

        const keys = await screen.findByRole('link', { name: /Keys and storage/ });
        await waitFor(() => expect(keys).toHaveTextContent('System degraded'));
        expect(screen.getByRole('link', { name: /My data/ })).not.toHaveTextContent('System degraded');

        server.use(jsonGet('/guilds/g1/resource-status', { state: 'healthy', incidents: [], changes: [] }));
    });

    it('shows the server settings to whoever administers the server', async () => {
        server.use(jsonGet('/guilds/g1', { id: 'g1', name: 'The Long Rest', icon: null, canManage: true }));
        renderShell('/guilds/g1/ai');

        expect(await screen.findByRole('link', { name: 'Settings' })).toHaveAttribute(
            'href',
            '/guilds/g1/settings',
        );
    });

    it('keeps one explicit route to server scope without mixing in all its settings', async () => {
        renderShell(); // default ROUTE is inside a campaign

        await screen.findByText('47'); // wait for the shell's campaign data to settle
        // Inside the scope seal, which is where a campaign now says which server
        // it belongs to: the server's name is the way back out to its own pages.
        await userEvent.click(screen.getByRole('button', { name: /Switch server or campaign/ }));
        // The breadcrumb names the server too; this is the one inside the seal.
        const seal = document.querySelector('.scope-seal')!;
        expect(within(seal as HTMLElement).getByRole('link', { name: 'The Long Rest' })).toHaveAttribute(
            'href',
            '/guilds/g1/campaigns',
        );
        expect(screen.queryByRole('link', { name: 'Keys and storage' })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'My data' })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument();
    });

    it('sets the theme from the account menu and remembers the choice', async () => {
        renderShell();
        // Theme, language and logging out live behind the one identity in the
        // header instead of sitting open beside the bell.
        await userEvent.click(screen.getByRole('button', { name: /Account/ }));

        await userEvent.click(screen.getByRole('button', { name: 'Light' }));
        await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'light'));
        expect(localStorage.getItem('lp_theme')).toBe('light');

        await userEvent.click(screen.getByRole('button', { name: 'Dark' }));
        await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'dark'));
        expect(localStorage.getItem('lp_theme')).toBe('dark');
        // The chosen one says so, and not only by colour.
        expect(screen.getByRole('button', { name: 'Dark' })).toHaveAttribute('aria-pressed', 'true');
    });
});
