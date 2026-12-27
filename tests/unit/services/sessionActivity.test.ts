/**
 * Telling the table what went wrong, while it can still do something about it.
 *
 * Everything else this project measures about a recording is read afterwards,
 * when the audio that was lost is already lost. These are the failures where
 * that is the wrong moment: a bot Discord has deafened produces a perfectly
 * healthy file with nothing in it, and nobody in the channel can tell.
 */

const mockSend = jest.fn();
const mockFetch = jest.fn();
jest.mock('../../../src/discordClient', () => ({
    getDiscordClient: () => ({ channels: { fetch: mockFetch } }),
}));

const mockGuildConfig = jest.fn();
jest.mock('../../../src/db', () => ({
    getGuildConfig: (...args: unknown[]) => mockGuildConfig(...args),
}));

import * as fs from 'fs';
import * as path from 'path';
import { TextChannel } from 'discord.js';
import { reportActivity, readSessionActivity, endSessionActivity } from '../../../src/services/sessionActivity';
import { config } from '../../../src/config';

const sessionId = 'activity-test-session';
const guildId = '100000000000000001';
const traceFile = path.join(config.paths.audioDiagnosticsDir, `session_${sessionId}_activity.jsonl`);

/** A stand-in that passes the `instanceof TextChannel` check the sender makes. */
function fakeTextChannel(): TextChannel {
    return Object.assign(Object.create(TextChannel.prototype), { send: mockSend });
}

const flush = () => new Promise(setImmediate);

beforeEach(() => {
    mockSend.mockReset().mockResolvedValue(undefined);
    mockFetch.mockReset().mockResolvedValue(fakeTextChannel());
    mockGuildConfig.mockReset().mockReturnValue('123456789');
    endSessionActivity(sessionId);
    try { fs.unlinkSync(traceFile); } catch { /* not there yet */ }
});
afterAll(() => { try { fs.unlinkSync(traceFile); } catch { } });

describe('reportActivity', () => {
    it('writes the event down and tells the channel', async () => {
        reportActivity(guildId, sessionId, 'deafened');
        await flush();

        expect(readSessionActivity(sessionId)).toHaveLength(1);
        expect(readSessionActivity(sessionId)[0].kind).toBe('deafened');
        expect(mockSend).toHaveBeenCalledTimes(1);
        // The message has to say what to DO, not just what happened.
        expect(mockSend.mock.calls[0][0]).toMatch(/undeafen/i);
    });

    it('says a thing once, and keeps recording every time it happens', async () => {
        // A recording that keeps failing keeps failing for three hours. Saying so
        // once is information; saying so every twenty seconds is a reason to mute
        // the bot — and then the next warning is unread too.
        for (let i = 0; i < 5; i++) reportActivity(guildId, sessionId, 'deafened');
        await flush();

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(readSessionActivity(sessionId)).toHaveLength(5);
    });

    it('lets the next session speak about the same problem again', async () => {
        reportActivity(guildId, sessionId, 'deafened');
        await flush();
        endSessionActivity(sessionId);
        reportActivity(guildId, sessionId, 'deafened');
        await flush();

        expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('treats being deafened and hearing again as two different things to say', async () => {
        reportActivity(guildId, sessionId, 'deafened');
        reportActivity(guildId, sessionId, 'undeafened');
        await flush();

        expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('does not let an undeliverable notice reach the recording', async () => {
        // This runs on the capture path. A channel that was deleted, a permission
        // that was revoked, Discord being down — none of them may become an
        // exception in the code that is writing somebody's session.
        mockFetch.mockRejectedValue(new Error('Unknown Channel'));

        expect(() => reportActivity(guildId, sessionId, 'deafened')).not.toThrow();
        await flush();

        // And the event is still on disk, which is the half that always works.
        expect(readSessionActivity(sessionId)).toHaveLength(1);
    });

    it('counts the DAVE failure without saying anything, on purpose', async () => {
        // Discord's end-to-end voice encryption renegotiates a key whenever somebody
        // joins or leaves. When those transitions keep being invalidated the bot
        // receives packets it cannot decrypt and every speaker sounds silent —
        // invisible to every other check we have, because the connection is fine.
        //
        // Craig warns after five. Five is THEIR number, from THEIR traffic; we have
        // never seen this failure and do not know how often a transition is
        // invalidated on a healthy evening. Announcing on a borrowed threshold would
        // teach the table to ignore the warning, which is worse than no warning.
        for (let i = 1; i <= 8; i++) {
            reportActivity(guildId, sessionId, 'dave_transition_invalidated', i);
        }
        await flush();

        expect(mockSend).not.toHaveBeenCalled();

        // Silent, but not blind: the count is what the first real sessions turn into
        // a threshold.
        const trace = readSessionActivity(sessionId);
        expect(trace).toHaveLength(8);
        expect(trace[7].occurrence).toBe(8);
    });

    it('stays quiet when the table never configured a channel', async () => {
        mockGuildConfig.mockReturnValue(null);

        reportActivity(guildId, sessionId, 'deafened');
        await flush();

        expect(mockSend).not.toHaveBeenCalled();
        expect(readSessionActivity(sessionId)).toHaveLength(1);
    });
});
