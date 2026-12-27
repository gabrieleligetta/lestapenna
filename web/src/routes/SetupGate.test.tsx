/**
 * The gate that keeps a server shut until it is set up.
 *
 * Two things have to be true before this software does anything for a table,
 * and neither runs on our account: an AI provider key, and storage of its own.
 * What is checked here is that the gate closes for the right reasons and — more
 * importantly — that it opens for the two things it must never block.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { Route } from 'react-router-dom';
import { SetupGate } from './SetupGate';
import { renderRoutes } from '../test/renderWithProviders';
import { jsonGet, server } from '../test/server';
import type { GuildSummary } from '../api/types';

function guild(overrides: Partial<GuildSummary> = {}): GuildSummary {
    return {
        id: 'g1',
        name: 'Il Tavolo',
        icon: null,
        canManage: true,
        campaignCount: 1,
        needsKeys: true,
        needsStorage: true,
        needsSetup: true,
        deck: null,
        ...overrides,
    } as GuildSummary;
}

/** The gate wrapping a page, and the setup it sends people to. */
const routes = (
    <>
        <Route element={<SetupGate />}>
            <Route path="/guilds/:guildId/campaigns" element={<p>le campagne</p>} />
        </Route>
        <Route path="/guilds/:guildId/setup" element={<p>la configurazione</p>} />
    </>
);

const ROUTE = '/guilds/g1/campaigns';

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('SetupGate', () => {
    it.each(['degraded', 'maintenance', 'recovering'] as const)(
        'keeps existing campaigns readable while the server is %s', async (resourceState) => {
            server.use(jsonGet('/me/guilds', [guild({ resourceState })]));
            const { queryClient } = renderRoutes(routes, { route: ROUTE });
            await queryClient.ensureQueryData({ queryKey: ['me', 'guilds'] });
            expect(screen.getByText('le campagne')).toBeInTheDocument();
            expect(screen.queryByText('la configurazione')).not.toBeInTheDocument();
        },
    );
    it('sends an unconfigured server to its setup', async () => {
        server.use(jsonGet('/me/guilds', [guild()]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('la configurazione')).toBeInTheDocument();
    });

    it('lets a configured server through', async () => {
        server.use(jsonGet('/me/guilds', [
            guild({ needsKeys: false, needsStorage: false, needsSetup: false }),
        ]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('le campagne')).toBeInTheDocument();
    });

    it('closes when only the storage is missing', async () => {
        // Half configured is not configured: a key with nowhere to put the
        // result records audio that has nowhere to go.
        server.use(jsonGet('/me/guilds', [guild({ needsKeys: false, needsStorage: true })]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('la configurazione')).toBeInTheDocument();
    });

    it('closes when only the keys are missing', async () => {
        server.use(jsonGet('/me/guilds', [guild({ needsKeys: true, needsStorage: false })]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('la configurazione')).toBeInTheDocument();
    });

    it('lets a server through while the answer has not arrived', async () => {
        // A network error, or a slow list, must not lock somebody out of a table
        // that is perfectly well configured.
        server.use(jsonGet('/me/guilds', [], 500));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('le campagne')).toBeInTheDocument();
    });

    it('lets a server it does not know through', async () => {
        server.use(jsonGet('/me/guilds', [guild({ id: 'un-altra-gilda' })]));
        renderRoutes(routes, { route: ROUTE });

        expect(await screen.findByText('le campagne')).toBeInTheDocument();
    });
});
