import * as fs from 'fs';

let storedObject: Buffer | null = null;
const uploadToOracle = jest.fn(async (filePath: string, fileName: string) => {
    storedObject = await fs.promises.readFile(filePath);
    return fileName;
});
const downloadFromOracle = jest.fn(async (_key: string, localPath: string) => {
    if (!storedObject) return false;
    await fs.promises.mkdir(require('path').dirname(localPath), { recursive: true });
    await fs.promises.writeFile(localPath, storedObject);
    return true;
});
const deleteFromOracle = jest.fn().mockResolvedValue(true);

jest.mock('../../../src/services/backup', () => ({
    uploadToOracle: (...args: unknown[]) => uploadToOracle(...args as [string, string]),
    downloadFromOracle: (...args: unknown[]) => downloadFromOracle(...args as [string, string]),
    deleteFromOracle: (...args: unknown[]) => deleteFromOracle(...args),
}));

import {
    batchResultArchiveKey,
    deleteBatchResultArchive,
    loadBatchResultArchive,
    saveBatchResultArchive,
} from '../../../src/services/batchResultArchive';

beforeEach(() => {
    storedObject = null;
    jest.clearAllMocks();
});

it('uses a tenant/session-scoped deterministic key', () => {
    expect(batchResultArchiveKey('guild/one', 'session/one', 'batches/abc')).toBe(
        'batch-results/guild_one/session_one/batches_abc.json.gz',
    );
});

it('gzip-archives, reads back, and verifies the complete batch payload', async () => {
    const payload = {
        schemaVersion: 1 as const,
        batchJobName: 'batches/abc',
        capturedAt: 123,
        batchJob: {
            name: 'batches/abc',
            state: 'JOB_STATE_SUCCEEDED',
            dest: { inlinedResponses: [{ metadata: { key: 'a.flac' }, response: { candidates: [] } }] },
        } as any,
        retryResults: {},
    };

    const ref = await saveBatchResultArchive('guild-1', 'session-1', payload);
    expect(ref.key).toBe('batch-results/guild-1/session-1/batches_abc.json.gz');
    expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(uploadToOracle).toHaveBeenCalledTimes(1);
    // saveBatchResultArchive reads its own PUT back before returning.
    expect(downloadFromOracle).toHaveBeenCalledTimes(1);

    await expect(loadBatchResultArchive(ref, 'session-1', 'batches/abc'))
        .resolves.toEqual(payload);
});

it('rejects a modified object instead of parsing unverified output', async () => {
    const payload = {
        schemaVersion: 1 as const,
        batchJobName: 'batches/abc',
        capturedAt: 123,
        batchJob: { name: 'batches/abc', state: 'JOB_STATE_SUCCEEDED' } as any,
        retryResults: {},
    };
    const ref = await saveBatchResultArchive('guild-1', 'session-1', payload);
    storedObject = Buffer.from(storedObject!);
    storedObject[0] ^= 0xff;

    await expect(loadBatchResultArchive(ref, 'session-1', 'batches/abc'))
        .rejects.toThrow('CHECKSUM_MISMATCH');
});

it('deletes the exact archived object after durable transcript finalization', async () => {
    const ref = {
        key: 'batch-results/guild-1/session-1/batches_abc.json.gz',
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        savedAt: 1,
    };
    await deleteBatchResultArchive(ref, 'session-1');
    expect(deleteFromOracle).toHaveBeenCalledWith(ref.key, 'session-1');
});
