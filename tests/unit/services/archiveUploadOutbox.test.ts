import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const queueAdd = jest.fn().mockResolvedValue({ id: 'upload' });
const queueGetJob = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../src/services/queue', () => ({
    archiveUploadQueue: {
        add: (...args: unknown[]) => queueAdd(...args),
        getJob: (...args: unknown[]) => queueGetJob(...args),
    },
}));

const putFile = jest.fn();
const head = jest.fn();
const list = jest.fn();
const provider = { errorPolicy: 'backblaze' as const };
jest.mock('../../../src/services/tenantStorage', () => ({
    StorageNotConfiguredError: class StorageNotConfiguredError extends Error {},
    resolveTenantStorage: jest.fn(() => ({
        provider,
        objectStore: { putFile, head, list, id: 'b2:test', container: 'bucket' },
    })),
}));

const openIncident = jest.fn();
const resolveIncident = jest.fn();
jest.mock('../../../src/services/resourceProtection', () => ({
    OBJECT_STORAGE_RESOURCE: 'storage',
    resourceProtection: { openIncident, resolveIncident, activeChanges: jest.fn().mockReturnValue([]) },
}));
jest.mock('../../../src/services/storageProfiles', () => ({ fallbackObjectStores: jest.fn().mockReturnValue([]) }));
const archivedRecordingSizes = jest.fn();
jest.mock('../../../src/services/backup', () => ({
    archivedRecordingSizes: (...args: unknown[]) => archivedRecordingSizes(...args),
    archiveRecordingKey: (fileName: string, sessionId: string, guildId: string) =>
        `recordings/${guildId}/${sessionId}/${fileName}`,
}));
jest.mock('../../../src/services/storageAdapters/s3', () => ({ operatorObjectStore: jest.fn() }));
const recordStorageObject = jest.fn();
jest.mock('../../../src/services/storageInventory', () => ({
    recordStorageObject: (...args: unknown[]) => recordStorageObject(...args),
}));

import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import {
    dispatchDueArchiveUploads,
    enqueueArchiveUpload,
    getArchiveUpload,
    processArchiveUpload,
    reconcileLocalArchiveUploads,
    sessionArchiveRateLimitWait,
} from '../../../src/services/archiveUploadOutbox';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-outbox-'));
const source = path.join(directory, 'speaker.ogg');
const secondSource = path.join(directory, 'other.ogg');
const KEY = 'recordings/guild-1/session-1/speaker.ogg';
const INPUT = {
    guildId: 'guild-1', sessionId: 'session-1', recordingFilename: 'speaker.ogg',
    objectKey: KEY, localPath: source,
};

function seedRecording() {
    db.prepare("INSERT INTO campaigns (guild_id, name) VALUES ('guild-1', 'Table')").run();
    const campaign = db.prepare("SELECT id FROM campaigns WHERE guild_id = 'guild-1'").get() as { id: number };
    db.prepare('INSERT INTO sessions (session_id, guild_id, campaign_id) VALUES (?, ?, ?)')
        .run('session-1', 'guild-1', campaign.id);
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
        VALUES (?, ?, ?, ?, ?, 'PENDING')`).run('session-1', 'speaker.ogg', source, 'speaker', 1);
}

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

describe('SQLite archive upload outbox', () => {
    beforeEach(() => {
        initDatabase();
        wipeDatabase();
        jest.clearAllMocks();
        fs.writeFileSync(source, Buffer.alloc(4096, 1));
        fs.writeFileSync(secondSource, Buffer.alloc(2048, 2));
        seedRecording();
    });

    it('marks a recording SECURED only after PUT and size verification', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: 'key', size: 4096 });
        const row = await enqueueArchiveUpload({
            guildId: 'guild-1', sessionId: 'session-1', recordingFilename: 'speaker.ogg',
            objectKey: 'recordings/guild-1/session-1/speaker.ogg', localPath: source,
        });

        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'completed' });
        expect(putFile).toHaveBeenCalledTimes(1);
        expect(head).toHaveBeenCalledTimes(1);
        expect(getArchiveUpload(row.id)?.status).toBe('completed');
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('SECURED');
    });

    it('recognizes a verified upload even when its local source disappeared before recovery', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: KEY, size: 4096 });
        const row = await enqueueArchiveUpload(INPUT);
        await processArchiveUpload({ data: { uploadId: row.id } } as any);
        db.prepare("UPDATE recordings SET status = 'PENDING' WHERE filename = 'speaker.ogg'").run();
        fs.unlinkSync(source);

        const recovered = await enqueueArchiveUpload(INPUT);

        expect(recovered.status).toBe('completed');
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('SECURED');
        expect(openIncident).not.toHaveBeenCalled();
        expect(putFile).toHaveBeenCalledTimes(1);
    });

    it('indexes the object on completion, so a reader finds it without waiting for a scan', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: KEY, size: 4096 });
        const row = await enqueueArchiveUpload(INPUT);

        await processArchiveUpload({ data: { uploadId: row.id } } as any);

        expect(recordStorageObject).toHaveBeenCalledWith('guild-1', KEY, 4096);
    });

    it('keeps a verified upload completed when indexing it throws', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: KEY, size: 4096 });
        recordStorageObject.mockImplementation(() => { throw new Error('inventory unavailable'); });
        const row = await enqueueArchiveUpload(INPUT);

        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'completed' });
        expect(getArchiveUpload(row.id)?.status).toBe('completed');
    });

    /**
     * The shape a restart leaves behind: boot recovery puts a QUEUED fragment
     * back to PENDING, the session gate asks for it to be secured, and the bytes
     * have been in the archive since the night before. Nothing re-uploads, so
     * without this the session polls for an upload that can never happen again.
     */
    it('says an already archived fragment is secured, so the session stops waiting', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: KEY, size: 4096 });
        const first = await enqueueArchiveUpload(INPUT);
        await processArchiveUpload({ data: { uploadId: first.id } } as any);
        db.prepare("UPDATE recordings SET status = 'PENDING' WHERE filename = 'speaker.ogg'").run();
        putFile.mockClear();

        const again = await enqueueArchiveUpload(INPUT);

        expect(again.status).toBe('completed');
        expect(putFile).not.toHaveBeenCalled();
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('SECURED');
    });

    it('persists a Backblaze cap retry and does not let polling erase its backoff', async () => {
        putFile.mockRejectedValue(Object.assign(new Error('cap_exceeded'), {
            code: 'cap_exceeded', statusCode: 403,
        }));
        const input = {
            guildId: 'guild-1', sessionId: 'session-1', recordingFilename: 'speaker.ogg',
            objectKey: 'recordings/guild-1/session-1/speaker.ogg', localPath: source,
        };
        const row = await enqueueArchiveUpload(input);
        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'retry_wait' });
        const waiting = getArchiveUpload(row.id)!;
        expect(waiting).toMatchObject({ status: 'retry_wait', failureKind: 'daily_cap', attempts: 1 });
        expect(waiting.nextAttemptAt).toBeGreaterThan(Date.now());
        expect(openIncident).not.toHaveBeenCalled();
        expect(sessionArchiveRateLimitWait('session-1')).toEqual({
            reason: 'daily_cap', resumesAt: waiting.nextAttemptAt,
        });

        queueAdd.mockClear();
        const same = await enqueueArchiveUpload(input);
        expect(same.status).toBe('retry_wait');
        expect(same.nextAttemptAt).toBe(waiting.nextAttemptAt);
        expect(queueAdd).not.toHaveBeenCalled();
        await expect(dispatchDueArchiveUploads()).resolves.toBe(0);
        expect(queueAdd).not.toHaveBeenCalled();
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('PENDING');

        putFile.mockClear();
        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'retry_wait' });
        expect(putFile).not.toHaveBeenCalled();
    });

    it('uses Retry-After for a Backblaze 429 without blocking the guild', async () => {
        putFile.mockRejectedValue(Object.assign(new Error('Too Many Requests'), {
            statusCode: 429, $response: { headers: { 'Retry-After': '120' } },
        }));
        const row = await enqueueArchiveUpload(INPUT);
        const before = Date.now();

        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'retry_wait' });
        const waiting = getArchiveUpload(row.id)!;
        expect(waiting.failureKind).toBe('throttled');
        expect(waiting.nextAttemptAt).toBeGreaterThanOrEqual(before + 120_000);
        expect(openIncident).not.toHaveBeenCalled();
        expect(sessionArchiveRateLimitWait('session-1')).toEqual({
            reason: 'throttled', resumesAt: waiting.nextAttemptAt,
        });
        expect(sessionArchiveRateLimitWait('session-1', waiting.nextAttemptAt!)).toBeNull();
    });

    it('adopts a PUT whose confirmation was lost instead of writing the object twice', async () => {
        // First attempt: the object lands, the answer does not.
        putFile.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
        const row = await enqueueArchiveUpload(INPUT);
        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'retry_wait' });

        // Second attempt: the archive already holds exactly these bytes.
        db.prepare('UPDATE archive_upload SET next_attempt_at = ? WHERE id = ?').run(Date.now() - 1, row.id);
        head.mockResolvedValue({ key: KEY, size: 4096 });
        putFile.mockResolvedValue(undefined);
        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'reconciled' });

        expect(putFile).toHaveBeenCalledTimes(1);
        expect(getArchiveUpload(row.id)?.status).toBe('completed');
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('SECURED');
    });

    it('never calls an upload done on a PUT the archive cannot confirm', async () => {
        putFile.mockResolvedValue(undefined);
        head.mockResolvedValue({ key: KEY, size: 11 });
        const row = await enqueueArchiveUpload(INPUT);

        await expect(processArchiveUpload({ data: { uploadId: row.id } } as any))
            .resolves.toEqual({ status: 'retry_wait' });
        expect(getArchiveUpload(row.id)?.status).toBe('retry_wait');
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('PENDING');
    });

    it('keeps the work owed when Redis is unreachable, and dispatches it later', async () => {
        queueAdd.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:6379'));
        const row = await enqueueArchiveUpload(INPUT);

        // The queue refused it, so nothing is going to run it — but SQLite was
        // committed first, which is the whole point of an outbox.
        expect(getArchiveUpload(row.id)?.status).toBe('queued');
        queueAdd.mockResolvedValue({ id: 'upload' });
        await expect(dispatchDueArchiveUploads()).resolves.toBe(1);
        expect(queueAdd).toHaveBeenLastCalledWith(
            'archive-object', { uploadId: row.id, sessionId: 'session-1' }, expect.objectContaining({ jobId: row.id }),
        );
    });

    it('re-dispatches an upload the process died in the middle of', async () => {
        const row = await enqueueArchiveUpload(INPUT);
        // What a SIGKILL during `putFile` leaves behind: claimed, and nobody
        // holding it. The row's own age is the only thing that says so.
        db.prepare("UPDATE archive_upload SET status = 'uploading', updated_at = ? WHERE id = ?")
            .run(Date.now() - 30 * 60_000, row.id);
        queueAdd.mockClear();

        await expect(dispatchDueArchiveUploads()).resolves.toBe(1);
        expect(getArchiveUpload(row.id)?.status).toBe('queued');
        expect(queueAdd).toHaveBeenCalledTimes(1);
    });

    it('leaves a fresh upload alone: a slow PUT is not a dead one', async () => {
        const row = await enqueueArchiveUpload(INPUT);
        db.prepare("UPDATE archive_upload SET status = 'uploading', updated_at = ? WHERE id = ?")
            .run(Date.now(), row.id);
        queueAdd.mockClear();

        await expect(dispatchDueArchiveUploads()).resolves.toBe(0);
        expect(getArchiveUpload(row.id)?.status).toBe('uploading');
        expect(queueAdd).not.toHaveBeenCalled();
    });
});

describe('adopting the fragments that predate the outbox', () => {
    beforeEach(() => {
        initDatabase();
        wipeDatabase();
        jest.clearAllMocks();
        fs.writeFileSync(source, Buffer.alloc(4096, 1));
        fs.writeFileSync(secondSource, Buffer.alloc(2048, 2));
        seedRecording();
        db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
            VALUES (?, ?, ?, ?, ?, 'PENDING')`).run('session-1', 'other.ogg', secondSource, 'other', 2);
    });

    it('asks the archive once per session and only uploads what is really absent', async () => {
        archivedRecordingSizes.mockResolvedValue(new Map([['speaker.ogg', new Set([4096])]]));

        await expect(reconcileLocalArchiveUploads()).resolves.toEqual({ present: 1, queued: 1 });

        // One LIST for the session, not one HEAD per fragment: on the 554-file
        // backlog this is the difference between a pass and a rate limit.
        expect(archivedRecordingSizes).toHaveBeenCalledTimes(1);
        expect(putFile).not.toHaveBeenCalled();
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('SECURED');
        const rows = db.prepare('SELECT object_key, status FROM archive_upload ORDER BY object_key')
            .all() as Array<{ object_key: string; status: string }>;
        expect(rows).toEqual([
            { object_key: 'recordings/guild-1/session-1/other.ogg', status: 'queued' },
            { object_key: KEY, status: 'completed' },
        ]);
    });

    it('re-uploads a fragment the archive holds at a different size', async () => {
        archivedRecordingSizes.mockResolvedValue(new Map([['speaker.ogg', new Set([12])]]));

        await expect(reconcileLocalArchiveUploads()).resolves.toEqual({ present: 0, queued: 2 });
        expect((db.prepare("SELECT status FROM recordings WHERE filename = 'speaker.ogg'").get() as any).status)
            .toBe('PENDING');
    });

    it('defers a whole session rather than guess when the archive cannot be asked', async () => {
        archivedRecordingSizes.mockRejectedValue(new Error('storage not configured'));

        await expect(reconcileLocalArchiveUploads()).resolves.toEqual({ present: 0, queued: 0 });
        expect(db.prepare('SELECT COUNT(*) AS n FROM archive_upload').get()).toEqual({ n: 0 });
    });
});
