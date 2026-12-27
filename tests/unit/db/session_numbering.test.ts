/**
 * A session's number is how the table refers to it out loud, and the manual
 * button on `$sessione` is a real feature — it is how a table that played 119
 * sessions before the bot continues from 120. It just never checked anything:
 * the same number could be given to two sessions of one campaign, and from then
 * on every reference to "session 12" was ambiguous, including the auto-assigner's
 * own MAX + 1.
 */

import { db, campaignRepository, sessionRepository } from '../../../src/db';
import { dedupeSessionNumbers } from '../../../src/db/maintenance/sessionNumbers';

const UNIQUE_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_campaign_number
    ON sessions (campaign_id, session_number) WHERE session_number IS NOT NULL`;

describe('session numbering', () => {
    const guildId = `numbering-guild-${process.pid}`;
    let campaignId: number;
    let counter = 0;

    const newSession = (): string => {
        const id = `numbering-${process.pid}-${counter++}`;
        sessionRepository.createSession(id, guildId, campaignId);
        return id;
    };

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Numbering');
    });

    afterAll(() => {
        // Recordings first: a session that still has audio is never deleted under it.
        db.prepare('DELETE FROM recordings WHERE session_id IN (SELECT session_id FROM sessions WHERE guild_id = ?)').run(guildId);
        db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('accepts a free number and carries the campaign counter forward', () => {
        const session = newSession();

        expect(sessionRepository.setSessionNumber(session, 120)).toEqual({ ok: true });
        expect(db.prepare('SELECT last_session_number AS n FROM campaigns WHERE id = ?').get(campaignId))
            .toEqual({ n: 120 });
    });

    it('refuses a number another session of the campaign already answers to', () => {
        const other = newSession();

        expect(sessionRepository.setSessionNumber(other, 120)).toMatchObject({ ok: false, reason: 'taken' });
        expect(db.prepare('SELECT session_number AS n FROM sessions WHERE session_id = ?').get(other))
            .toEqual({ n: null });
    });

    it('refuses what is not a positive whole number, and an unknown session', () => {
        const session = newSession();

        expect(sessionRepository.setSessionNumber(session, Number.NaN)).toEqual({ ok: false, reason: 'invalid' });
        expect(sessionRepository.setSessionNumber(session, 0)).toEqual({ ok: false, reason: 'invalid' });
        expect(sessionRepository.setSessionNumber(session, 1.5)).toEqual({ ok: false, reason: 'invalid' });
        expect(sessionRepository.setSessionNumber('no-such-session', 3)).toEqual({ ok: false, reason: 'not_found' });
    });

    it('lets the database refuse a duplicate written around the repository', () => {
        const session = newSession();

        expect(() => db.prepare('UPDATE sessions SET session_number = 120 WHERE session_id = ?').run(session))
            .toThrow(/UNIQUE/);
    });

    it('repairs a database that already carried duplicates, keeping the older session', () => {
        // The shape an existing installation can be in: the index cannot be
        // created until this pass has run, so simulate that database.
        db.exec('DROP INDEX IF EXISTS idx_sessions_campaign_number');
        const older = newSession();
        const newer = newSession();
        db.prepare('UPDATE sessions SET session_number = 200 WHERE session_id IN (?, ?)').run(older, newer);
        db.prepare(`INSERT INTO recordings (session_id, user_id, filename, filepath, timestamp, status)
            VALUES (?, 'u1', 'a.flac', '/tmp/a.flac', 1000, 'PROCESSED'), (?, 'u1', 'b.flac', '/tmp/b.flac', 2000, 'PROCESSED')`)
            .run(older, newer);

        dedupeSessionNumbers();
        db.exec(UNIQUE_INDEX);

        expect(db.prepare('SELECT session_number AS n FROM sessions WHERE session_id = ?').get(older))
            .toEqual({ n: 200 });
        expect(db.prepare('SELECT session_number AS n FROM sessions WHERE session_id = ?').get(newer))
            .toEqual({ n: 201 });
        expect(db.prepare('SELECT last_session_number AS n FROM campaigns WHERE id = ?').get(campaignId))
            .toEqual({ n: 201 });
    });
});
