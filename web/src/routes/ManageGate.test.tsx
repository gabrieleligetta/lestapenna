/**
 * The gate over the pages that belong to whoever administers the server.
 *
 * The menu has always hidden them from everybody else; what is checked here is
 * that the address does too — and that the pages deliberately left open to any
 * member stay open.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { Route } from 'react-router-dom';
import { ManageGate } from './ManageGate';
import { renderRoutes } from '../test/renderWithProviders';
import { jsonGet, server } from '../test/server';
import type { GuildSummary } from '../api/types';

function guild(canManage: boolean): GuildSummary {
    return {
        id: 'g1',
        name: 'Il Tavolo',
        icon: null,
        canManage,
        campaignCount: 1,
        needsKeys: false,
        needsStorage: false,
        needsSetup: false,
        deck: { motif: null, ground: null, metal: null },
    } as GuildSummary;
}

const routes = (
    <>
        <Route element={<ManageGate />}>
            <Route path="/guilds/:guildId/remote" element={<p>il computer del tavolo</p>} />
        </Route>
        <Route path="/guilds/:guildId/campaigns" element={<p>le campagne</p>} />
    </>
);

const ROUTE = '/guilds/g1/remote';

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('ManageGate', () => {
    it('sends a member who does not administer the server back to the table', async () => {
        server.use(jsonGet('/me/guilds', [guild(false)]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('le campagne')).toBeInTheDocument();
    });

    it('lets an administrator through', async () => {
        server.use(jsonGet('/me/guilds', [guild(true)]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('il computer del tavolo')).toBeInTheDocument();
    });

    it('does not lock anybody out while the answer is still in flight', async () => {
        // Or when it never comes: everything behind here refuses on the server
        // too, so a network error must not be the thing that decides.
        server.use(jsonGet('/me/guilds', []));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('il computer del tavolo')).toBeInTheDocument();
    });
});
