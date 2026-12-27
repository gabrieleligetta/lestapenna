/**
 * The Redis boundary.
 *
 * `AsyncLocalStorage` does not cross a queue: a BullMQ job restarts in a fresh
 * async context, where the store of whoever enqueued it no longer exists.
 * If the processor does not re-enter the scope, one table's AI correction
 * ends up on another's keys — or on the operator's — with nothing
 * signalling the error. This test verifies the re-entry where it is easiest
 * to forget.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { db, updateRecordingStatus } from '../../../src/db';
import { currentAiScope } from '../../../src/bard/ai/ambientScope';
import { clearScopeCache } from '../../../src/bard/ai/scope';

const observedScopes: Array<string | undefined> = [];

jest.mock('../../../src/bard', () => ({
    correctTranscription: jest.fn(async (segments: any[]) => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { currentAiScope } = require('../../../src/bard/ai/ambientScope');
        observedScopes.push(currentAiScope()?.guildId);
        return { segments };
    }),
}));

jest.mock('../../../src/db', () => {
    const actual = jest.requireActual('../../../src/db');
    return { ...actual, updateRecordingStatus: jest.fn() };
});

import { correctionProcessor } from '../../../src/workers/correction';
import { correctTranscription } from '../../../src/bard';

const GUILD = 'guild-del-tavolo';
let campaignId: number;

beforeEach(() => {
    wipeDatabase();
    clearScopeCache();
    observedScopes.length = 0;
    (updateRecordingStatus as jest.Mock).mockClear();
    campaignId = campaignRepository.createCampaign(GUILD, 'Tavolo');
});

function seedRecording(sessionId: string, fileName = 'a.flac') {
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
        VALUES (?, ?, ?, 'u1', 1, 'TRANSCRIBED')`).run(sessionId, fileName, `/tmp/${fileName}`);
}

function fakeJob(sessionId: string, attemptsMade = 0, attempts = 3, fileName = 'a.flac') {
    return {
        data: { sessionId, fileName, segments: [{ start: 0, end: 1, text: 'ciao' }], campaignId, userId: 'u1' },
        timestamp: Date.now(),
        attemptsMade,
        opts: { attempts },
    } as any;
}

describe('correctionProcessor', () => {
    it('runs the correction in the scope of the session\'s table', async () => {
        db.prepare('INSERT INTO sessions (session_id, guild_id, campaign_id) VALUES (?, ?, ?)')
            .run('sess-1', GUILD, campaignId);
        seedRecording('sess-1');

        // Outside the scope, as really happens: the worker runs in a
        // process that has never seen the Discord command that triggered it.
        expect(currentAiScope()).toBeUndefined();
        await correctionProcessor(fakeJob('sess-1'));

        expect(observedScopes).toEqual([GUILD]);
    });

    it('does not bill one table for another\'s work', async () => {
        const otherCampaign = campaignRepository.createCampaign('altra-gilda', 'Altro tavolo');
        db.prepare('INSERT INTO sessions (session_id, guild_id, campaign_id) VALUES (?, ?, ?)')
            .run('sess-a', GUILD, campaignId);
        db.prepare('INSERT INTO sessions (session_id, guild_id, campaign_id) VALUES (?, ?, ?)')
            .run('sess-b', 'altra-gilda', otherCampaign);
        seedRecording('sess-a');
        seedRecording('sess-b', 'b.flac');

        await correctionProcessor(fakeJob('sess-a'));
        await correctionProcessor(fakeJob('sess-b', 0, 3, 'b.flac'));

        expect(observedScopes).toEqual([GUILD, 'altra-gilda']);
    });

    /**
     * ERROR is terminal to the orchestration worker, which fails the whole
     * session on it. Writing it on the first of three attempts meant a
     * correction that BullMQ was about to retry successfully could still kill
     * the session — the exact race `scriba.ts` keeps a recording in QUEUED to
     * avoid, inverted here.
     */
    describe('a correction that failed but will be retried', () => {
        beforeEach(() => {
            db.prepare('INSERT INTO sessions (session_id, guild_id, campaign_id) VALUES (?, ?, ?)')
                .run('sess-1', GUILD, campaignId);
            seedRecording('sess-1');
            (correctTranscription as jest.Mock).mockRejectedValueOnce(new Error('provider hiccup'));
        });

        it('keeps the paid transcript available while attempts remain', async () => {
            await expect(correctionProcessor(fakeJob('sess-1', 0, 3))).rejects.toThrow('provider hiccup');

            expect(updateRecordingStatus).toHaveBeenCalledWith(
                'a.flac', 'TRANSCRIBED', null, expect.stringContaining('1/3'),
            );
        });

        it('becomes ERROR only on the last attempt', async () => {
            await expect(correctionProcessor(fakeJob('sess-1', 2, 3))).rejects.toThrow('provider hiccup');

            expect(updateRecordingStatus).toHaveBeenCalledWith(
                'a.flac', 'ERROR', null, expect.stringContaining('provider hiccup'),
            );
        });
    });
});
