import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GuildSettingsPage } from './GuildSettingsPage';
import { renderWithProviders } from '../test/renderWithProviders';
import { server, jsonGet, http, HttpResponse } from '../test/server';
import type { DeckChoice, GuildSummary } from '../api/types';

const NOTHING_CHOSEN: DeckChoice = { motif: null, ground: null, metal: null };

function guild(overrides: Partial<GuildSummary> = {}): GuildSummary {
    return {
        id: 'g1',
        name: 'The Throne of Desertolly',
        icon: null,
        canManage: true,
        campaignCount: 2,
        needsKeys: false,
        needsStorage: false,
        needsSetup: false,
        deck: NOTHING_CHOSEN,
        ...overrides,
    };
}

function render() {
    return renderWithProviders(<GuildSettingsPage />, {
        route: '/guilds/g1/settings',
        path: '/guilds/:guildId/settings',
    });
}

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());
beforeEach(() => server.use(jsonGet('/guilds/g1', guild())));

describe('GuildSettingsPage', () => {
    it('offers the three things a deck is printed with, each with «automatic»', async () => {
        render();

        expect(await screen.findByRole('heading', { level: 2, name: 'The server’s deck' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Sun' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Moon' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Star' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Gold' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Silver' })).toBeInTheDocument();
        expect(screen.getAllByRole('radio', { name: /^Automatic/ })).toHaveLength(3);

        // Nothing chosen: every group sits on «automatic», which is a real
        // option and not an empty one — and the two that can say so name the
        // deck the server's id would draw.
        for (const automatic of screen.getAllByRole('radio', { name: /^Automatic/ })) {
            expect(automatic).toBeChecked();
        }
        expect(screen.getByRole('radio', { name: 'Automatic (Sun)' })).toBeInTheDocument();
    });

    it('saves one control at a time, and can hand a choice back', async () => {
        const patches: unknown[] = [];
        server.use(
            // A server that has already chosen: «automatic» is only clickable
            // from somewhere else, which is the whole point of testing it.
            jsonGet('/guilds/g1', guild({ deck: { motif: 'star', ground: null, metal: null } })),
            http.patch('/api/v1/guilds/g1/deck', async ({ request }) => {
                const body = await request.json();
                patches.push(body);
                return HttpResponse.json({ ...NOTHING_CHOSEN, ...(body as object) });
            }),
        );
        const user = userEvent.setup();
        render();

        await user.click(await screen.findByRole('radio', { name: 'Silver' }));
        await waitFor(() => expect(patches).toEqual([{ metal: 'silver' }]));

        await user.click(screen.getByRole('radio', { name: 'Automatic (Sun)' }));
        // Null, not a value: «automatic» is how a decision is undone, and the
        // only way back to a deck drawn from the server's id.
        await waitFor(() => expect(patches).toHaveLength(2));
        expect(patches[1]).toEqual({ motif: null });
    });

    it('shows what the server chose, not what its id would draw', async () => {
        server.use(jsonGet('/guilds/g1', guild({ deck: { motif: 'star', ground: 3, metal: 'silver' } })));
        render();

        expect(await screen.findByRole('radio', { name: 'Star' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Silver' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Gold' })).not.toBeChecked();
    });

    it('lets someone who only sits at the table look, and nothing more', async () => {
        server.use(jsonGet('/guilds/g1', guild({ canManage: false })));
        render();

        expect(await screen.findByText(/Manage Server/)).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Silver' })).toBeDisabled();
    });
});
