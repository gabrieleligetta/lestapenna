/**
 * The one guarantee retention must never break: a session still mid-pipeline
 * keeps its raw stems regardless of how old the recording itself is. Age is
 * about the bucket; "still needs transcribing" is about the DB, and the two
 * can disagree for as long as a stuck provider keeps a session retrying.
 */

const hasNonTerminalRecordings = jest.fn().mockReturnValue(false);
const getSessionGuildId = jest.fn().mockReturnValue(undefined);
/** Rows the fake database answers with, and the writes it received. */
const dbRows: unknown[] = [];
const dbWrites: Array<{ sql: string; args: unknown[] }> = [];
const fakeDb = {
    prepare: (sql: string) => ({
        all: (...args: unknown[]) => { dbWrites.push({ sql, args }); return dbRows; },
        get: (...args: unknown[]) => { dbWrites.push({ sql, args }); return dbRows[0]; },
        run: (...args: unknown[]) => { dbWrites.push({ sql, args }); return { changes: 1 }; },
    }),
};
jest.mock('../../../src/db', () => ({
    db: fakeDb,
    hasNonTerminalRecordings: (...args: unknown[]) => hasNonTerminalRecordings(...args),
    getSessionGuildId: (...args: unknown[]) => getSessionGuildId(...args),
}));
const getSessionRecordings = jest.fn().mockReturnValue([]);
jest.mock('../../../src/db/repositories/RecordingRepository', () => ({
    recordingRepository: { getSessionRecordings: (...args: unknown[]) => getSessionRecordings(...args) },
}));

const mixSessionAudio = jest.fn().mockResolvedValue('/tmp/session_session-old_master.ogg');
jest.mock('../../../src/services/sessionMixer', () => ({
    mixSessionAudio: (...args: unknown[]) => mixSessionAudio(...args),
}));

const deleteRawSessionFiles = jest.fn().mockResolvedValue(0);
const copyToHallucinationDataset = jest.fn().mockResolvedValue(true);
const cloudObjectExists = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/services/backup', () => ({
    cloudObjectExists: (...args: unknown[]) => cloudObjectExists(...args),
    deleteRawSessionFiles: (...args: unknown[]) => deleteRawSessionFiles(...args),
    copyToHallucinationDataset: (...args: unknown[]) => copyToHallucinationDataset(...args),
    deleteStaleTranscriptionTempFiles: jest.fn(),
    getS3Client: jest.fn(),
    getBucketName: jest.fn(),
    transcriptKey: (sessionId: string, file: string) => `transcripts/g/${sessionId}/${file}`,
    archiveRecordingKey: (file: string, sessionId: string, guildId?: string) =>
        `recordings/${guildId ?? 'legacy'}/${sessionId}/${file}`,
}));
const enqueueArchiveUpload = jest.fn().mockResolvedValue(undefined);
const sessionArchiveUploadsComplete = jest.fn().mockReturnValue(true);
jest.mock('../../../src/services/archiveUploadOutbox', () => ({
    enqueueArchiveUpload: (...args: unknown[]) => enqueueArchiveUpload(...args),
    sessionArchiveUploadsComplete: (...args: unknown[]) => sessionArchiveUploadsComplete(...args),
}));

const archiveSessionTranscripts = jest.fn().mockResolvedValue({ cleaned: '/tmp/c.txt' });
jest.mock('../../../src/reporter/archives', () => ({
    archiveSessionTranscripts: (...args: unknown[]) => archiveSessionTranscripts(...args),
}));

/** The operator's legacy bucket, as an ObjectStore: no SDK client is built. */
const operatorObjectStore = jest.fn();
jest.mock('../../../src/services/storageAdapters/s3', () => ({
    operatorObjectStore: (...args: unknown[]) => operatorObjectStore(...args),
    configuredS3ObjectStore: jest.fn(),
    getS3Client: jest.fn(),
}));

jest.mock('../../../src/services/tenantStorage', () => ({
    guildsWithStorage: jest.fn().mockReturnValue([]),
    resolveTenantStorage: jest.fn(),
    storageSettingsFor: jest.fn(),
    tenantStorageUsage: jest.fn(),
}));

import {
    archiveRawTranscripts,
    pruneExpiredRawAudio,
    pruneOldBackups,
    runGuildJanitorCycle,
    runJanitorCycle,
    type IndexedSession,
} from '../../../src/services/janitor';

function session(overrides: Partial<IndexedSession> = {}): IndexedSession {
    return {
        id: 'session-old',
        date: new Date(Date.now() - 40 * 24 * 3600_000), // 40 days old, past the 30-day default
        hasMaster: true,
        hasFlac: true,
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    hasNonTerminalRecordings.mockReturnValue(false);
    getSessionRecordings.mockReturnValue([]);
    sessionArchiveUploadsComplete.mockReturnValue(true);
    mixSessionAudio.mockResolvedValue('/tmp/session_session-old_master.ogg');
    deleteRawSessionFiles.mockResolvedValue(0);
});

describe('pruneExpiredRawAudio', () => {
    it('deletes stems for an expired session with nothing left to transcribe', async () => {
        await pruneExpiredRawAudio([session()], 30, 'gilda-1');

        expect(hasNonTerminalRecordings).toHaveBeenCalledWith('session-old');
        // The guild travels with it: after BYOB the deletion has to reach that
        // table's bucket, and a call without it cannot say which one that is.
        expect(deleteRawSessionFiles).toHaveBeenCalledWith('session-old', 'gilda-1');
    });

    it('copies the fragments the hallucination dataset still needs before deleting, and keeps everything if a copy fails', async () => {
        dbRows.splice(0, dbRows.length, { filename: 'grey.ogg' });
        try {
            await pruneExpiredRawAudio([session()], 30, 'gilda-1');
            expect(copyToHallucinationDataset).toHaveBeenCalledWith('grey.ogg', 'session-old');
            expect(deleteRawSessionFiles).toHaveBeenCalled();

            jest.clearAllMocks();
            copyToHallucinationDataset.mockResolvedValueOnce(false);
            await pruneExpiredRawAudio([session()], 30, 'gilda-1');
            expect(deleteRawSessionFiles).not.toHaveBeenCalled();
        } finally {
            dbRows.splice(0, dbRows.length);
        }
    });

    it('never deletes stems for a session still mid-pipeline, no matter how old', async () => {
        hasNonTerminalRecordings.mockReturnValue(true);

        await pruneExpiredRawAudio([session({ id: 'session-stuck' })]);

        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
        expect(mixSessionAudio).not.toHaveBeenCalled();
    });

    it('leaves a recent session untouched regardless of its DB state', async () => {
        await pruneExpiredRawAudio([session({ id: 'session-recent', date: new Date() })]);

        expect(hasNonTerminalRecordings).not.toHaveBeenCalled();
        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });

    it('mixes a missing master and waits a cycle instead of deleting behind it', async () => {
        await pruneExpiredRawAudio([session({ hasMaster: false })], 30, 'gilda-1');

        expect(mixSessionAudio).toHaveBeenCalledWith('session-old', true, { deferArchive: true });
        expect(enqueueArchiveUpload).toHaveBeenCalledWith(expect.objectContaining({
            guildId: 'gilda-1',
            sessionId: 'session-old',
            objectKey: 'recordings/gilda-1/session-old/session_session-old_master.ogg',
        }));
        // The master exists only on this disk and in a queue. Deleting the raw
        // audio now would bet the session on an upload that has not happened.
        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });

    it('does not pay for a mix it has nowhere to put', async () => {
        // A session whose guild is gone has no bucket, so mixing it every night
        // would burn FFmpeg on a master that can never be stored.
        await pruneExpiredRawAudio([session({ hasMaster: false })]);

        expect(mixSessionAudio).not.toHaveBeenCalled();
        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });

    it('keeps every copy while a local fragment is still owed to the archive', async () => {
        getSessionRecordings.mockReturnValue([{ filepath: __filename }]);
        sessionArchiveUploadsComplete.mockReturnValue(false);

        await pruneExpiredRawAudio([session()], 30, 'gilda-1');

        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });
});

/**
 * The switch, from the janitor's side.
 *
 * A table that turned automatic cleanup off has taken on the retention of its
 * own players' voices, and the one thing that must then be true is that nothing
 * is removed. Asserted on the calls, not on a return value: a cycle that
 * deleted and then reported nothing would pass a weaker test.
 */
describe('a table that switched the cleanup off', () => {
    const {
        guildsWithStorage, resolveTenantStorage, storageSettingsFor, tenantStorageUsage,
    } = jest.requireMock('../../../src/services/tenantStorage') as Record<string, jest.Mock>;
    const { deleteStaleTranscriptionTempFiles } =
        jest.requireMock('../../../src/services/backup') as Record<string, jest.Mock>;

    beforeEach(() => {
        guildsWithStorage.mockReturnValue(['gilda-1']);
        resolveTenantStorage.mockReturnValue({ client: { send: jest.fn() }, bucket: 'bucket-del-tavolo' });
        tenantStorageUsage.mockResolvedValue({ bytes: 0, objects: 0, percentUsed: 0, error: null });
        deleteStaleTranscriptionTempFiles.mockResolvedValue(0);
    });

    it('has nothing of its own removed, however old and however full', async () => {
        storageSettingsFor.mockReturnValue({
            janitor: { enabled: false, quotaGb: 1, rawAudioRetentionDays: 1, decidedBy: 'dm', decidedAt: 1 },
        });
        // Well past any retention, and a bucket over any threshold.
        tenantStorageUsage.mockResolvedValue({
            bytes: 900 * 1024 ** 3, objects: 9_000, percentUsed: 900, error: null,
        });

        await runGuildJanitorCycle('gilda-1');

        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
        expect(mixSessionAudio).not.toHaveBeenCalled();
    });

    it('still has its orphaned temporary uploads swept', async () => {
        // Not retention: those are uploads *we* left behind when a job died, and
        // leaving raw voice audio lying about because somebody turned off a
        // preference would be worse for them, not better.
        storageSettingsFor.mockReturnValue({
            janitor: { enabled: false, decidedBy: 'dm', decidedAt: 1 },
        });

        await runGuildJanitorCycle('gilda-1');

        expect(deleteStaleTranscriptionTempFiles).toHaveBeenCalledWith(expect.any(Number), 'gilda-1');
    });

    it('is not confused with a table that never chose', async () => {
        // No settings at all is the same answer as «off» — never «on by
        // default» — because deleting from somebody's account has to be asked
        // for, not assumed.
        storageSettingsFor.mockReturnValue(undefined);

        await runGuildJanitorCycle('gilda-1');

        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });
});

/**
 * The bucket the operator still has.
 *
 * Moving the recordings onto each table's own storage left every session
 * recorded before that on the operator's bucket — and the cycle, now a loop
 * over the tables that brought one, stopped visiting it. That is the defect
 * described at the top of `janitor.ts` reappearing through the back door: raw
 * voice sitting on one account forever. It is also what the privacy notice
 * promises does *not* happen.
 */
describe('the legacy bucket is still swept', () => {
    const { getBucketName } =
        jest.requireMock('../../../src/services/backup') as Record<string, jest.Mock>;
    const { guildsWithStorage, storageSettingsFor } =
        jest.requireMock('../../../src/services/tenantStorage') as Record<string, jest.Mock>;

    const legacyList = jest.fn();

    beforeEach(() => {
        guildsWithStorage.mockReturnValue([]);
        getBucketName.mockReturnValue('bucket-del-maintainer');
        operatorObjectStore.mockReturnValue({ list: legacyList });
        legacyList.mockReset();
        getSessionGuildId.mockReturnValue('gilda-1');
        storageSettingsFor.mockReturnValue(undefined);
    });

    /** One old session, well past any retention, with its master already made. */
    function legacyListing() {
        legacyList.mockResolvedValue({
            objects: [
                { key: 'recordings/vecchia/1.flac', size: 1, lastModified: new Date(0) },
                { key: 'recordings/vecchia/session_vecchia_master.mp3', size: 1, lastModified: new Date(0) },
            ],
            continuationToken: undefined,
        });
    }

    it('prunes what nobody else is looking at any more', async () => {
        legacyListing();

        await runJanitorCycle();

        expect(deleteRawSessionFiles).toHaveBeenCalledWith('vecchia', 'gilda-1');
    });

    it('applies the table\'s own choice to its own old sessions', async () => {
        // The bucket is the operator's; the audio is not. A table that switched
        // deletion off did so about its recordings, wherever they happen to sit.
        legacyListing();
        storageSettingsFor.mockReturnValue({
            janitor: { enabled: false, decidedBy: 'dm', decidedAt: 1 },
        });

        await runJanitorCycle();

        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });

    it('does nothing when the instance has no bucket of its own', async () => {
        getBucketName.mockReturnValue('');

        await runJanitorCycle();

        expect(operatorObjectStore).not.toHaveBeenCalled();
        expect(deleteRawSessionFiles).not.toHaveBeenCalled();
    });
});


/**
 * The raw text is the same artifact as the raw audio, stored twice: once per
 * row in the database and once as `transcript_raw.txt` on the table's bucket.
 * Clearing the column is only ever allowed to happen *after* the copy on the
 * bucket has been seen — an unreachable storage must cost nothing.
 */
describe('archiveRawTranscripts', () => {
    beforeEach(() => {
        dbRows.length = 0;
        dbWrites.length = 0;
        cloudObjectExists.mockReset().mockResolvedValue(true);
        archiveSessionTranscripts.mockReset().mockResolvedValue({ cleaned: '/tmp/c.txt' });
        hasNonTerminalRecordings.mockReset().mockReturnValue(false);
    });

    const expiredSession = () => dbRows.push({
        sessionId: 'sess-1', campaignId: 7, lastSpokenAt: 1_000, bytes: 4096,
    });
    const clearedColumn = () => dbWrites.filter(w => w.sql.includes('SET raw_transcription_text = NULL'));

    it('clears the column once the copy on the bucket is confirmed', async () => {
        expiredSession();
        const cleared = await archiveRawTranscripts('guild-1', 30);

        expect(cleared).toBe(1);
        expect(cloudObjectExists).toHaveBeenCalledWith(
            'transcripts/g/sess-1/transcript_raw.txt', 'sess-1', 'guild-1',
        );
        expect(clearedColumn()).toHaveLength(1);
    });

    it('uploads the archive first when it is missing, then clears', async () => {
        expiredSession();
        cloudObjectExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

        await archiveRawTranscripts('guild-1', 30);

        expect(archiveSessionTranscripts).toHaveBeenCalledWith('sess-1', 7);
        expect(clearedColumn()).toHaveLength(1);
    });

    it('keeps everything when the archive still is not there after the upload', async () => {
        expiredSession();
        cloudObjectExists.mockResolvedValue(false);

        expect(await archiveRawTranscripts('guild-1', 30)).toBe(0);
        expect(clearedColumn()).toHaveLength(0);
    });

    it('keeps everything when the storage cannot be asked at all', async () => {
        expiredSession();
        cloudObjectExists.mockRejectedValue(new Error('bucket unreachable'));

        expect(await archiveRawTranscripts('guild-1', 30)).toBe(0);
        expect(clearedColumn()).toHaveLength(0);
    });

    it('keeps everything for a session whose files are still in flight', async () => {
        expiredSession();
        hasNonTerminalRecordings.mockReturnValue(true);

        expect(await archiveRawTranscripts('guild-1', 30)).toBe(0);
        expect(clearedColumn()).toHaveLength(0);
        expect(cloudObjectExists).not.toHaveBeenCalled();
    });
});

/**
 * The database snapshots are the recovery path, and the one cleanup where
 * deleting too much cannot be undone. A snapshot is written at
 * every process start as well as daily: an afternoon of deploys leaves ten.
 */
describe('pruning old database snapshots', () => {
    const DAY = 24 * 3600_000;

    /** Only what `pruneOldBackups` touches: a listing with dates, and a delete. */
    function backupStore(ages: number[]) {
        const objects = ages.map((days, i) => ({
            key: `snapshots/backup-${i}-${days}d.db`,
            size: 100,
            lastModified: new Date(Date.now() - days * DAY),
        }));
        const removed: string[] = [];
        return {
            removed,
            keys: () => objects.map(o => o.key),
            store: {
                list: async () => ({ objects, continuationToken: undefined }),
                remove: async (key: string) => { removed.push(key); },
            } as never,
        };
    }

    it('removes what is past the retention and leaves the rest', async () => {
        const { store, removed } = backupStore([30, 20, 10, 6, 3, 2, 1, 0]);

        expect(await pruneOldBackups(store)).toBe(3);
        expect(removed).toEqual([
            'snapshots/backup-2-10d.db', 'snapshots/backup-1-20d.db', 'snapshots/backup-0-30d.db',
        ]);
    });

    it('keeps the newest few whatever their age says', async () => {
        // A wrong clock, or a machine down for a month, must never be able to
        // leave zero snapshots: they are what a lost transcript is rebuilt from.
        const { store, removed } = backupStore([40, 39, 38, 37, 36]);

        expect(await pruneOldBackups(store)).toBe(0);
        expect(removed).toEqual([]);
    });

    it('never deletes an object whose age it cannot establish', async () => {
        const { store, removed } = backupStore([30, 29, 28, 27, 26, 25]);
        // A listing without a timestamp is not evidence of being old.
        (await (store as unknown as { list: () => Promise<{ objects: { lastModified?: Date }[] }> }).list())
            .objects.forEach(o => { delete o.lastModified; });

        expect(await pruneOldBackups(store)).toBe(0);
        expect(removed).toEqual([]);
    });
});
