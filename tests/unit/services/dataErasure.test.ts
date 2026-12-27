/**
 * Erasing data, and the one case where erasing would be a catastrophe.
 *
 * Discord's Developer Terms §5(b) require API Data to be deleted when it is no
 * longer needed, when the application stops operating and when the user asks.
 * These tests pin the three scopes, and — above all — the guard that stops a
 * Discord outage from being mistaken for a removal.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { db } from '../../../src/db';

// Object storage is mocked: these tests are about which rows and which keys are
// chosen, not about whether the S3 client works.
//
// **Two mocks, one per bucket, and that is the point.** Audio lives in
// `OCI_BUCKET_NAME` and pictures in `OCI_MEDIA_BUCKET_NAME`; a single mock would
// pass whichever bucket the code addressed, which is how the erasure paths came
// to sweep every `media/` prefix against the recordings bucket and delete
// nothing at all. Asserting that a key reached *this* mock and not *that* one is
// the only assertion that can tell the two apart.
// The guild leads the arguments now: it is what picks the bucket, and a sweep
// that does not carry it cannot reach the table's own storage at all.
const deleteByPrefixMock = jest.fn(async (_guildId: string | undefined, _prefix: string, _keep?: unknown) => 1);
jest.mock('../../../src/services/backup', () => ({
    deleteByPrefix: (guildId: string | undefined, prefix: string, keep?: unknown) =>
        deleteByPrefixMock(guildId, prefix, keep),
    rewriteTranscripts: async (_guildId: string, _prefix: string, edit: (text: string) => string) => {
        mockTranscript.text = edit(mockTranscript.text);
    },
    sessionMasterNames: (sessionId: string) => [`session_${sessionId}_master.ogg`],
}));
const mockTranscript = { text: '' };

const mockMediaSweep = jest.fn(async (_prefix: string) => 1);
const mockMediaDelete = jest.fn(async (_key: string) => undefined);
jest.mock('../../../src/services/entityMediaStorage', () => ({
    EntityMediaStorage: jest.fn().mockImplementation(() => ({
        isEnabled: () => true,
        deleteByPrefix: (prefix: string) => mockMediaSweep(prefix),
        delete: (key: string) => mockMediaDelete(key),
    })),
}));

import * as path from 'path';
import { eraseCampaignData, eraseGuildData, eraseUserData, retryPendingErasures } from '../../../src/services/dataErasure';
import { exportUserData } from '../../../src/services/dataExport';
import { config } from '../../../src/config';

const GUILD = 'guild-erasure';
const OTHER_GUILD = 'guild-untouched';
const USER = 'user-asking';
const OTHER_USER = 'user-staying';

/**
 * A guild with a campaign, a session and one recording per user.
 * Returns the campaign id, which most assertions need.
 */
function seedGuild(guildId: string, sessionId: string): number {
    db.prepare('INSERT INTO campaigns (guild_id, name, is_active, created_at) VALUES (?, ?, 1, ?)')
        .run(guildId, `Campaign ${guildId}`, Date.now());
    const campaignId = db.prepare('SELECT id FROM campaigns WHERE guild_id = ?').get(guildId) as { id: number };

    db.prepare('INSERT INTO sessions (session_id, session_number, guild_id, campaign_id) VALUES (?, 1, ?, ?)')
        .run(sessionId, guildId, campaignId.id);

    for (const userId of [USER, OTHER_USER]) {
        // `filename` is unique across the table, so it has to carry the session.
        // The path sits inside recordingsDir on purpose: outside it the erasure
        // refuses to follow the path, and the test would exercise the guard
        // instead of the deletion.
        const filename = `${sessionId}-${userId}.flac`;
        db.prepare(
            `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text)
             VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
        ).run(
            sessionId, filename, path.join(config.paths.recordingsDir, filename),
            userId, Date.now(), `what ${userId} said`,
        );
        db.prepare('INSERT INTO characters (user_id, campaign_id, character_name) VALUES (?, ?, ?)')
            .run(userId, campaignId.id, `PC of ${userId}`);
        db.prepare('INSERT INTO session_notes (session_id, user_id, content, timestamp) VALUES (?, ?, ?, ?)')
            .run(sessionId, userId, `note by ${userId}`, Date.now());
    }

    db.prepare('INSERT INTO session_logs (session_id, content) VALUES (?, ?)').run(sessionId, 'the log');
    return campaignId.id;
}

/**
 * A gallery picture and a reference picture uploaded by `userId`.
 *
 * Two tables and not one: `entity_media` is the portrait on the sheet and
 * `reference_image` is the picture handed to the image model, they are erased
 * through different paths, and only the second is the kind most likely to be a
 * photograph of something that belongs to somebody else.
 */
function seedPictures(campaignId: number, guildId: string, userId: string): { media: string[]; reference: string } {
    const media = [
        `media/${guildId}/${campaignId}/npc/${userId}/display.webp`,
        `media/${guildId}/${campaignId}/npc/${userId}/thumbnail.webp`,
    ];
    db.prepare(
        `INSERT INTO entity_media (id, campaign_id, entity_type, entity_key, display_object_key,
             thumbnail_object_key, width, height, size_bytes, uploaded_by, created_at, updated_at)
         VALUES (?, ?, 'npc', ?, ?, ?, 800, 600, 1234, ?, ?, ?)`,
    ).run(`media-${guildId}-${userId}`, campaignId, `npc-${userId}`, media[0], media[1], userId, Date.now(), Date.now());

    const reference = `references/${campaignId}/campaign/${userId}.webp`;
    db.prepare(
        `INSERT INTO reference_image (id, campaign_id, scope, scope_key, object_key, mime_type,
             width, height, size_bytes, uploaded_by, created_at)
         VALUES (?, ?, 'campaign', '', ?, 'image/webp', 800, 600, 1234, ?, ?)`,
    ).run(`ref-${guildId}-${userId}`, campaignId, reference, userId, Date.now());

    return { media, reference };
}

beforeEach(() => {
    wipeDatabase();
    deleteByPrefixMock.mockClear();
    mockMediaSweep.mockClear();
    mockMediaDelete.mockClear();
});

describe('eraseGuildData', () => {
    it('leaves nothing of the guild behind', async () => {
        seedGuild(GUILD, 'session-a');

        await eraseGuildData(GUILD);

        expect(db.prepare('SELECT COUNT(*) c FROM recordings').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM sessions WHERE guild_id = ?').get(GUILD)).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM session_logs').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM session_notes').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM campaigns WHERE guild_id = ?').get(GUILD)).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM characters').get()).toEqual({ c: 0 });
    });

    it('sweeps the guild-scoped and the legacy session-scoped prefixes alike', async () => {
        seedGuild(GUILD, 'session-a');

        await eraseGuildData(GUILD);

        const swept = deleteByPrefixMock.mock.calls.map(call => call[1]);
        // Every sweep names the guild whose bucket it has to reach.
        expect(new Set(deleteByPrefixMock.mock.calls.map(call => call[0]))).toEqual(new Set([GUILD]));
        // Raw audio moved from a session-scoped path to a guild-scoped one, and
        // both layouts are in the bucket: sweeping only the current one would
        // leave the older uploads sitting there.
        expect(swept).toContain(`recordings/${GUILD}/session-a/`);
        expect(swept).toContain(`batch-results/${GUILD}/session-a/`);
        expect(swept).toContain('recordings/session-a/');
        expect(swept).toContain('transcripts/session-a/');
    });

    it('sweeps every prefix this software writes, not only the ones it used to', async () => {
        // S3 prefix matching is strict: `transcripts/{sessionId}/` does not
        // reach `transcripts/{guildId}/{sessionId}/`. When the transcripts and
        // the run metrics gained a guild segment, the erasure was not told —
        // so verbatim transcripts survived somebody erasing their server, and
        // the erasure reported success.
        seedGuild(GUILD, 'session-a');

        await eraseGuildData(GUILD);

        const swept = deleteByPrefixMock.mock.calls.map(call => call[1]);
        expect(swept).toContain(`transcripts/${GUILD}/session-a/`);
        expect(swept).toContain(`transcripts/${GUILD}/`);
        // The run metrics are filed by server, with no session segment at all.
        expect(swept).toContain(`logs/${GUILD}/`);
    });

    it('drops the aggregate batch archive when forgetting one speaker', async () => {
        seedGuild(GUILD, 'session-a');

        await eraseUserData(GUILD, USER);

        expect(deleteByPrefixMock).toHaveBeenCalledWith(
            GUILD, `batch-results/${GUILD}/session-a/`, undefined,
        );
    });

    it('sweeps the pictures on the media bucket, and never on the recordings one', async () => {
        const campaignId = seedGuild(GUILD, 'session-a');
        seedPictures(campaignId, GUILD, USER);

        await eraseGuildData(GUILD);

        const media = mockMediaSweep.mock.calls.map(call => call[0]);
        expect(media).toContain(`media/${GUILD}/`);
        expect(media).toContain(`ai-jobs/${GUILD}/`);
        // References carry the campaign in the key and no guild at all, so they
        // are reachable only through the campaign ids — read while the rows are
        // still there. Miss this and the pictures outlive the server that had them.
        expect(media).toContain(`references/${campaignId}/`);

        // The regression: every one of those used to go to the recordings
        // bucket, where no picture has ever been written.
        expect(deleteByPrefixMock.mock.calls.map(call => call[1])).not.toContain(`media/${GUILD}/`);
    });

    it('reports a media bucket it could not sweep', async () => {
        seedGuild(GUILD, 'session-a');
        mockMediaSweep.mockRejectedValueOnce(new Error('media storage unreachable'));

        const result = await eraseGuildData(GUILD);

        expect(result.failedPrefixes).toContain(`media/${GUILD}/`);
    });

    it('does not touch another guild', async () => {
        seedGuild(GUILD, 'session-a');
        seedGuild(OTHER_GUILD, 'session-b');

        await eraseGuildData(GUILD);

        expect(db.prepare('SELECT COUNT(*) c FROM campaigns WHERE guild_id = ?').get(OTHER_GUILD)).toEqual({ c: 1 });
        expect(db.prepare('SELECT COUNT(*) c FROM recordings WHERE session_id = ?').get('session-b')).toEqual({ c: 2 });
    });

    it('reports the prefixes it could not sweep instead of claiming success', async () => {
        seedGuild(GUILD, 'session-a');
        deleteByPrefixMock.mockRejectedValueOnce(new Error('storage unreachable'));

        const result = await eraseGuildData(GUILD);

        expect(result.failedPrefixes.length).toBeGreaterThan(0);
    });
});

describe('eraseUserData', () => {
    it('takes the asker’s voice and leaves everyone else’s', async () => {
        seedGuild(GUILD, 'session-a');

        await eraseUserData(GUILD, USER);

        const left = db.prepare('SELECT user_id FROM recordings').all() as { user_id: string }[];
        expect(left).toEqual([{ user_id: OTHER_USER }]);
        expect(db.prepare('SELECT COUNT(*) c FROM characters WHERE user_id = ?').get(USER)).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM characters WHERE user_id = ?').get(OTHER_USER)).toEqual({ c: 1 });
    });

    it('leaves the shared campaign standing', async () => {
        seedGuild(GUILD, 'session-a');

        await eraseUserData(GUILD, USER);

        // Erasing one person's data must not delete the table's collective work:
        // that would honour one request by destroying everyone else's.
        expect(db.prepare('SELECT COUNT(*) c FROM campaigns WHERE guild_id = ?').get(GUILD)).toEqual({ c: 1 });
        expect(db.prepare('SELECT COUNT(*) c FROM sessions WHERE guild_id = ?').get(GUILD)).toEqual({ c: 1 });
        expect(db.prepare('SELECT COUNT(*) c FROM session_logs').get()).toEqual({ c: 1 });
    });

    it('takes the pictures they uploaded, on the media bucket, and leaves the others', async () => {
        const campaignId = seedGuild(GUILD, 'session-a');
        const mine = seedPictures(campaignId, GUILD, USER);
        const theirs = seedPictures(campaignId, GUILD, OTHER_USER);

        await eraseUserData(GUILD, USER);

        const deleted = mockMediaDelete.mock.calls.map(call => call[0]);
        expect(deleted).toEqual(expect.arrayContaining([...mine.media, mine.reference]));
        expect(deleted).not.toContain(theirs.media[0]);
        expect(deleted).not.toContain(theirs.reference);

        expect(db.prepare('SELECT uploaded_by FROM entity_media').all()).toEqual([{ uploaded_by: OTHER_USER }]);
        // `reference_image` was not consulted by this path at all: someone who
        // asked to be forgotten kept every reference picture they had uploaded.
        expect(db.prepare('SELECT uploaded_by FROM reference_image').all()).toEqual([{ uploaded_by: OTHER_USER }]);
    });
});

describe('eraseCampaignData', () => {
    it('takes the recordings and the sessions with it', async () => {
        const campaignId = seedGuild(GUILD, 'session-a');

        await eraseCampaignData(campaignId);

        // The regression this exists for: `sessions.campaign_id` is
        // ON DELETE SET NULL and `recordings` has no foreign key at all, so a
        // plain DELETE FROM campaigns left both — with the transcripts inside.
        expect(db.prepare('SELECT COUNT(*) c FROM campaigns WHERE id = ?').get(campaignId)).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM sessions').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM recordings').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM session_logs').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM session_notes').get()).toEqual({ c: 0 });
    });

    it('takes the campaign’s pictures with it instead of orphaning them', async () => {
        const campaignId = seedGuild(GUILD, 'session-a');
        seedPictures(campaignId, GUILD, USER);

        await eraseCampaignData(campaignId);

        const media = mockMediaSweep.mock.calls.map(call => call[0]);
        // This path swept no picture prefix at all: the cascade took the rows
        // holding the object keys, leaving objects nothing could ever reach.
        expect(media).toContain(`references/${campaignId}/`);
        expect(media).toContain(`media/${GUILD}/${campaignId}/`);
        expect(media).toContain(`ai-jobs/${GUILD}/${campaignId}/`);

        expect(db.prepare('SELECT COUNT(*) c FROM entity_media').get()).toEqual({ c: 0 });
        expect(db.prepare('SELECT COUNT(*) c FROM reference_image').get()).toEqual({ c: 0 });
    });
});

describe('what storage refused', () => {
    const owed = () => (db.prepare('SELECT COUNT(*) c FROM pending_erasure').get() as { c: number }).c;
    const secrets = () => (db.prepare('SELECT COUNT(*) c FROM tenant_secrets').get() as { c: number }).c;
    const saveSecret = () => db.prepare(`INSERT INTO tenant_secrets
        (scope, scope_id, secret_key, ciphertext, iv, auth_tag, key_version, fingerprint, created_at, updated_at)
        VALUES ('guild', ?, 'storage.secretKey', 'x', 'x', 'x', 1, 'x', 0, ?)`).run(GUILD, Date.now() - 1000);

    it('stays owed until it is gone, and a second request does not round it up to done', async () => {
        seedGuild(GUILD, 'session-a');
        deleteByPrefixMock.mockRejectedValue(new Error('storage unreachable'));
        try {
            expect((await eraseUserData(GUILD, USER)).failedPrefixes.length).toBeGreaterThan(0);
            // The rows are gone by now: this is where it used to answer «done».
            expect((await eraseUserData(GUILD, USER)).failedPrefixes.length).toBeGreaterThan(0);
            expect((await retryPendingErasures()).failedPrefixes.length).toBeGreaterThan(0);
        } finally {
            deleteByPrefixMock.mockResolvedValue(1);
        }
        expect(owed()).toBeGreaterThan(0);
        expect((await retryPendingErasures()).failedPrefixes).toEqual([]);
        expect(owed()).toBe(0);
    });

    it('keeps the keys of a removed server until its files are gone, then drops them', async () => {
        seedGuild(GUILD, 'session-a');
        saveSecret();
        deleteByPrefixMock.mockRejectedValueOnce(new Error('storage unreachable'));

        await eraseGuildData(GUILD);
        expect(secrets()).toBe(1);

        await retryPendingErasures();
        expect(secrets()).toBe(0);
        expect(owed()).toBe(0);
    });

    it('a late retry spares what was written after the request', async () => {
        seedGuild(GUILD, 'session-a');
        deleteByPrefixMock.mockRejectedValueOnce(new Error('storage unreachable'));
        await eraseGuildData(GUILD);
        deleteByPrefixMock.mockClear();

        await retryPendingErasures();
        const keep = deleteByPrefixMock.mock.calls[0][2] as (key: string, at?: Date) => boolean;
        expect(keep('k', new Date(Date.now() + 60_000))).toBe(true);
        expect(keep('k', new Date(0))).toBe(false);
    });
});

describe('the copies of a voice outside the recordings', () => {
    it('takes the review copies, their labels, the mix and the spoken lines, and only theirs', async () => {
        seedGuild(GUILD, 'session-a');
        const label = db.prepare(`INSERT INTO hallucination_label (filename, session_id, flagged_reason, verdict, labelled_at)
            VALUES (?, 'session-a', 'test', 1, 0)`);
        label.run(`${USER}-1.flac`);
        label.run(`${OTHER_USER}-1.flac`);
        db.prepare('UPDATE recordings SET timestamp = ? WHERE user_id = ?').run(61_000, USER);
        db.prepare('UPDATE recordings SET timestamp = ? WHERE user_id = ?').run(125_000, OTHER_USER);
        mockTranscript.text = '--- Old name (File: 01:01:01) ---\n[00:01] mine\n\n--- Somebody (File: 01:02:05) ---\n[00:02] theirs';

        await eraseUserData(GUILD, USER);

        expect(db.prepare('SELECT filename FROM hallucination_label').all()).toEqual([{ filename: `${OTHER_USER}-1.flac` }]);
        expect(mockTranscript.text).not.toContain('mine');
        expect(mockTranscript.text).toContain('theirs');

        const keepIn = (prefix: string) => deleteByPrefixMock.mock.calls
            .find(call => call[1] === prefix)![2] as (key: string) => boolean;
        const copies = `datasets/${GUILD}/hallucination/`;
        expect(keepIn(copies)(`${copies}session-a/${USER}-1.flac`)).toBe(false);
        expect(keepIn(copies)(`${copies}session-a/${OTHER_USER}-1.flac`)).toBe(true);
        const audio = `recordings/${GUILD}/session-a/`;
        expect(keepIn(audio)(`${audio}session_session-a_master.ogg`)).toBe(false);
        expect(keepIn(audio)(`${audio}${OTHER_USER}-1.flac`)).toBe(true);
    });
});

describe('exportUserData', () => {
    it('says when the raw transcript has been archived, instead of leaving a blank', () => {
        // The column is empty because the pre-correction version was moved to
        // the table's own storage. An unexplained empty field in an export made
        // to answer «what do you have about me» reads as a gap in the archive.
        seedGuild(GUILD, 'session-archived');
        db.prepare('UPDATE recordings SET raw_transcription_text = NULL WHERE user_id = ?').run(USER);

        const exported = exportUserData(GUILD, USER);
        const notes = exported.notIncluded.join(' ');

        expect(notes).toContain('transcript_raw.txt');
        expect(notes).toMatch(/1 older session/);
        // What they actually said is still in the file, in full.
        expect((exported.recordings[0] as { transcription_text: string }).transcription_text)
            .toBe(`what ${USER} said`);
    });

    it('returns what erasure would delete, and only for the asker', () => {
        seedGuild(GUILD, 'session-a');

        const exported = exportUserData(GUILD, USER);

        expect(exported.recordings).toHaveLength(1);
        expect((exported.recordings[0] as { transcription_text: string }).transcription_text)
            .toBe(`what ${USER} said`);
        expect(exported.characters).toHaveLength(1);
        expect(exported.sessionNotes).toHaveLength(1);
        // Nothing belonging to the other player may appear in this file.
        expect(JSON.stringify(exported)).not.toContain(`what ${OTHER_USER} said`);
    });
});
