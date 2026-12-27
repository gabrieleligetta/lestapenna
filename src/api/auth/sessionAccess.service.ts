/**
 * Keeps a loaded web session usable: refreshes the Discord access token
 * transparently when it's near expiry, and refreshes the cached guild list
 * on a short TTL. Shared by SessionGuard, GuildAccessGuard and MeController
 * so there's exactly one place that knows the refresh thresholds.
 */

import { Injectable } from '@nestjs/common';
import { DiscordOAuthService } from './discordOAuth.service';
import {
    WebSessionData,
    getWebSession,
    updateWebSession,
    destroyWebSession,
} from './webSession.store';
import { logger } from '../../utils/logger';

const log = logger('SessionAccess');

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const GUILDS_CACHE_MAX_AGE_MS = 5 * 60_000;

@Injectable()
export class SessionAccessService {
    constructor(private readonly discordOAuth: DiscordOAuthService) {}

    /** Returns null if there is no session, or if the refresh token turned out to be revoked/invalid. */
    async loadSession(sessionId: string): Promise<WebSessionData | null> {
        const session = await getWebSession(sessionId);
        if (!session) return null;

        if (Date.now() < session.tokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
            return session;
        }

        try {
            const tokens = await this.discordOAuth.refreshTokens(session.refreshToken);
            const updated: WebSessionData = {
                ...session,
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
                tokenExpiresAt: tokens.expiresAt,
            };
            await updateWebSession(sessionId, updated);
            return updated;
        } catch (error) {
            // This logs somebody out. A revoked authorisation should — but a
            // Discord that answers 429 or 503 lands here too, and that one signs
            // out every table at once with nothing anywhere to say why.
            log.warn(`SESSION_REFRESH_FAILED, signing this session out: ${(error as Error).message}`);
            await destroyWebSession(sessionId);
            return null;
        }
    }

    /**
     * A failed refresh must not cost more than the list it failed to refresh.
     *
     * The expiry is a cue to re-read, not a reason to throw away what we have:
     * every guarded route calls this, so a Discord that answers 429 used to
     * turn one rate limit into an outage — the timestamp only advanced on
     * success, so every subsequent request tried again, and every one of them
     * failed the same way. Discord rate-limits per token, which is exactly the
     * unit that retries here, so the storm kept itself alive.
     *
     * So on failure we keep the cached list and stamp the attempt anyway: the
     * session stays usable and the next try is one TTL away rather than one
     * request away. Only a session that never had a list has nothing to serve,
     * and that one has to fail — answering "no guilds" would read as an
     * authorisation answer rather than the outage it is.
     */
    async ensureGuilds(sessionId: string, session: WebSessionData): Promise<WebSessionData> {
        if (Date.now() - session.guildsFetchedAt < GUILDS_CACHE_MAX_AGE_MS) {
            return session;
        }

        let guilds: WebSessionData['guilds'];
        try {
            guilds = await this.discordOAuth.fetchGuilds(session.accessToken);
        } catch (error) {
            if (!session.guilds?.length) throw error;
            guilds = session.guilds;
        }

        const updated: WebSessionData = { ...session, guilds, guildsFetchedAt: Date.now() };
        await updateWebSession(sessionId, updated);
        return updated;
    }
}
