import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route } from 'react-router-dom';
import { GuildsPage } from './GuildsPage';
import { renderRoutes } from '../test/renderWithProviders';
import { server, jsonGet, http, HttpResponse } from '../test/server';
import type { GuildSummary } from '../api/types';

/**
 * Two servers, both already set up.
 *
 * It matters that they are: with a single unconfigured server the page has
 * nothing to choose between and one thing to do, so it redirects to the wizard
 * and none of the shelf assertions below would find anything.
 */
const GUILDS: GuildSummary[] = [
    {
        id: 'g1', name: 'The Throne of Desertolly', icon: null, canManage: true, campaignCount: 3,
        needsKeys: false, needsStorage: false, needsSetup: false,
        deck: { motif: null, ground: null, metal: null },
    },
    {
        id: 'g2', name: 'Aldric’s Test Server', icon: null, canManage: false, campaignCount: 0,
        needsKeys: false, needsStorage: false, needsSetup: false,
        deck: { motif: null, ground: null, metal: null },
    },
];

/** The list of decks, and the shelf of campaigns a chosen deck leads to. */
function renderGuilds() {
    return renderRoutes(
        <>
            <Route path="/" element={<GuildsPage />} />
            <Route
                path="/guilds/:guildId/campaigns"
                element={<h1>Campaigns of that server</h1>}
            />
        </>,
        { route: '/' },
    );
}

function setReducedMotion(reduced: boolean): void {
    window.matchMedia = (query: string) =>
        ({
            matches: reduced && query.includes('prefers-reduced-motion'),
            media: query,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
        }) as MediaQueryList;
}

/** Hands the shelf's ResizeObserver callback to the test, so a row can be made
 *  to overflow on demand — jsdom lays nothing out on its own. */
let resizeCallbacks: (() => void)[] = [];

function drawnCards(): NodeListOf<Element> {
    return document.querySelectorAll('.guild-deck-draw__card');
}

beforeAll(() => {
    server.listen({ onUnhandledRequest: 'error' });
    class FakeResizeObserver {
        constructor(callback: () => void) {
            resizeCallbacks.push(callback);
        }
        observe() {}
        disconnect() {}
    }
    window.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});
afterEach(() => {
    server.resetHandlers();
    resizeCallbacks = [];
    setReducedMotion(false);
});
afterAll(() => server.close());

beforeEach(() => {
    setReducedMotion(false);
    server.use(
        jsonGet('/me/guilds', GUILDS),
        // Warmed by the pointer resting on a deck, before any click.
        jsonGet('/guilds/g1/campaigns', []),
        jsonGet('/guilds/g2/campaigns', []),
    );
});

describe('GuildsPage', () => {
    it('draws every server as a deck: name, campaign count and a real link', async () => {
        renderGuilds();

        const deck = await screen.findByRole('link', { name: /The Throne of Desertolly/ });
        expect(deck).toHaveAttribute('href', '/guilds/g1/campaigns');
        expect(screen.getByText('3 campaigns')).toBeInTheDocument();
        // A server with nothing in it still has a deck, and says so.
        expect(screen.getByText('no campaign')).toBeInTheDocument();
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
        // Only the servers this account administers are marked as such.
        expect(screen.getAllByText('Admin')).toHaveLength(1);
    });

    it('marks the deck of a server that cannot record yet, and says why', async () => {
        // On the deck rather than in a line above the shelf: the shelf is where
        // somebody looks for a server, and a list of names has to be matched
        // back to the cards by eye.
        server.use(jsonGet('/me/guilds', [GUILDS[0], { ...GUILDS[1], needsSetup: true }]));
        renderGuilds();

        const deck = await screen.findByRole('link', { name: /Aldric’s Test Server/ });
        expect(deck).toHaveTextContent(/Still to set up/);
        expect(screen.getAllByTitle(/Still to set up/)).toHaveLength(1);
    });

    it('deals one card per campaign, then goes to the shelf that catches them', async () => {
        const user = userEvent.setup();
        renderGuilds();

        await user.click(await screen.findByRole('link', { name: /The Throne of Desertolly/ }));

        // The hand is in the air first, and only then does the page change:
        // the shelf on the other side completes this movement.
        expect(drawnCards()).toHaveLength(3);
        expect(await screen.findByRole('heading', { name: 'Campaigns of that server' })).toBeInTheDocument();
    });

    it('draws nothing for a server with no campaigns, and does not wait to navigate', async () => {
        const user = userEvent.setup();
        renderGuilds();

        await user.click(await screen.findByRole('link', { name: /Aldric’s Test Server/ }));

        expect(drawnCards()).toHaveLength(0);
        expect(screen.getByRole('heading', { name: 'Campaigns of that server' })).toBeInTheDocument();
    });

    it('asks for less motion: the deck is a plain link, and the page changes at once', async () => {
        setReducedMotion(true);
        const user = userEvent.setup();
        renderGuilds();

        await user.click(await screen.findByRole('link', { name: /The Throne of Desertolly/ }));

        expect(drawnCards()).toHaveLength(0);
        expect(screen.getByRole('heading', { name: 'Campaigns of that server' })).toBeInTheDocument();
    });

    it('leaves a modified click to the browser: no draw, no interception', async () => {
        const user = userEvent.setup();
        renderGuilds();
        const deck = await screen.findByRole('link', { name: /The Throne of Desertolly/ });

        await user.keyboard('{Meta>}');
        await user.click(deck);
        await user.keyboard('{/Meta}');

        expect(drawnCards()).toHaveLength(0);
    });

    it('warms the campaigns of the deck under the pointer, before any click', async () => {
        // Counted on the wire rather than read out of the cache: the test
        // harness collects unobserved queries the instant they land, so the
        // request is the only durable evidence that the prefetch happened.
        let asked = 0;
        server.use(
            http.get('/api/v1/guilds/g1/campaigns', () => {
                asked += 1;
                return HttpResponse.json([]);
            }),
        );
        const user = userEvent.setup();
        renderGuilds();

        await user.hover(await screen.findByRole('link', { name: /The Throne of Desertolly/ }));

        await waitFor(() => expect(asked).toBe(1));
    });

    it('shows the controls only when the decks outgrow the row', async () => {
        renderGuilds();
        await screen.findByRole('link', { name: /The Throne of Desertolly/ });

        // Nothing overflows: two arrows under two decks would be furniture.
        expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();

        const track = screen.getByRole('list', { name: 'Your servers' });
        const items = screen.getAllByRole('listitem');
        Object.defineProperty(track, 'clientWidth', { configurable: true, value: 400 });
        vi.spyOn(items[0], 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 300));
        vi.spyOn(items[1], 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 0, 200, 300));

        act(() => resizeCallbacks.forEach((callback) => callback()));

        expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
        expect(screen.getByText('1 / 2')).toBeInTheDocument();
    });
});
