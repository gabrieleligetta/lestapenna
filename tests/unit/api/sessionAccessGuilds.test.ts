/**
 * One rate limit must not become an outage.
 *
 * Every guarded route refreshes the cached guild list, so when Discord answers
 * 429 the question is what the session does with a refresh it could not make.
 * Serving the list it already holds keeps the app up; throwing it away turned
 * a single 429 into a 500 on every request, each one retrying and earning the
 * next 429.
 */

const updateWebSession = jest.fn(async () => {});
jest.mock('../../../src/api/auth/webSession.store', () => ({
    updateWebSession,
    getWebSession: jest.fn(),
    destroyWebSession: jest.fn(),
}));

import { SessionAccessService } from '../../../src/api/auth/sessionAccess.service';
import type { WebSessionData } from '../../../src/api/auth/webSession.store';

const GUILD = { id: '1', name: 'Tavolo', icon: null } as WebSessionData['guilds'][number];

const staleSession = (guilds: WebSessionData['guilds']): WebSessionData => ({
    guilds,
    // Older than the five-minute TTL, so every case here actually refreshes.
    guildsFetchedAt: Date.now() - 10 * 60_000,
} as WebSessionData);

const serviceThatFails = (error: Error) =>
    new SessionAccessService({ fetchGuilds: jest.fn().mockRejectedValue(error) } as never);

describe('SessionAccessService.ensureGuilds', () => {
    beforeEach(() => updateWebSession.mockClear());

    it('keeps the cached list when Discord refuses the refresh', async () => {
        const result = await serviceThatFails(new Error('429')).ensureGuilds('sid', staleSession([GUILD]));

        expect(result.guilds).toEqual([GUILD]);
        // Stamped despite the failure: the next attempt is one TTL away, not
        // one request away. This is what stops the storm.
        expect(Date.now() - result.guildsFetchedAt).toBeLessThan(1_000);
        expect(updateWebSession).toHaveBeenCalledTimes(1);
    });

    it('fails when there is no cached list to fall back on', async () => {
        await expect(serviceThatFails(new Error('429')).ensureGuilds('sid', staleSession([])))
            .rejects.toThrow('429');
        expect(updateWebSession).not.toHaveBeenCalled();
    });

    it('stores the fresh list when Discord answers', async () => {
        const service = new SessionAccessService({
            fetchGuilds: jest.fn().mockResolvedValue([GUILD]),
        } as never);

        const result = await service.ensureGuilds('sid', staleSession([]));

        expect(result.guilds).toEqual([GUILD]);
        expect(updateWebSession).toHaveBeenCalledTimes(1);
    });
});
