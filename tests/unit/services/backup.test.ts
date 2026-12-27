/**
 * Where a table's bytes actually go.
 *
 * The half of this file about retries is older than BYOB and still worth
 * having. The half about buckets is the lesson from the two-bucket bug written
 * up in `OPEN-SOURCE-BYOK.md` §8e: that one got through because the test mocked
 * `deleteByPrefix`, and **the bucket is inside the mocked function**. So
 * everything here mocks the *client* and asserts which bucket each command
 * carries — the only shape of test that could have caught it, and the only one
 * that can catch a table's recordings landing on somebody else's account.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-s3', () => {
    const actual = jest.requireActual('@aws-sdk/client-s3');
    return {
        ...actual,
        S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })),
    };
});

const mockSignedUrl = jest.fn().mockResolvedValue('https://signed.test/audio');
jest.mock('@aws-sdk/s3-request-presigner', () => ({
    getSignedUrl: (...args: unknown[]) => mockSignedUrl(...args),
}));

import { config } from '../../../src/config';
import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { STORAGE_SECRET_KEY } from '../../../src/services/storageProviders';
import { recordStorageObject } from '../../../src/services/storageInventory';
import { db } from '../../../src/db/client';
import { forgetTenantStorage, StorageNotConfiguredError } from '../../../src/services/tenantStorage';
import {
    archivedRecordingSizes,
    uploadToOracle,
    deleteFromOracle,
    cloudObjectExists,
    copyToHallucinationDataset,
    deleteRawSessionFiles,
    deleteStaleTranscriptionTempFiles,
    logsKey,
    objectBelongsToGuild,
    getSessionMasterRange,
    sessionMasterExists,
    transcriptKey,
    withTemporaryAudioLink,
} from '../../../src/services/backup';

const GUILD = 'gilda-con-bucket';
const OTHER_GUILD = 'altra-gilda';
const TENANT_BUCKET = 'bucket-del-tavolo';
const OTHER_BUCKET = 'bucket-dell-altro-tavolo';
const OPERATOR_BUCKET = 'bucket-del-maintainer';
const MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

function giveStorage(guildId: string, bucket: string) {
    tenantAiSettingsRepository.put('guild', guildId, {
        storage: {
            provider: 'backblaze',
            endpointFields: { region: 'eu-central-003' },
            bucket,
            accessKeyId: 'un-identificatore',
            janitor: { enabled: true, quotaGb: 10, decidedBy: 'dm', decidedAt: 0 },
        },
    } as never);
    tenantSecretsRepository.put(
        { scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY },
        'una-secret-access-key',
    );
    forgetTenantStorage(guildId);
}

/** A session that belongs to a guild, so `sessionId` alone resolves the bucket. */
function giveSession(sessionId: string, guildId: string) {
    const campaignId = campaignRepository.createCampaign(guildId, `Tavolo ${guildId}`);
    sessionRepository.createSession(sessionId, guildId, campaignId as never);
}

function tempFile(name: string, bytes = 8): string {
    const file = path.join(os.tmpdir(), name);
    fs.writeFileSync(file, Buffer.alloc(bytes));
    return file;
}

/** The buckets every command sent so far was addressed to. */
function bucketsUsed(): string[] {
    return mockSend.mock.calls.map(([command]: any[]) => command.input?.Bucket).filter(Boolean);
}

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = MASTER_KEY;
    mockSend.mockReset();
    wipeDatabase();
    forgetTenantStorage(GUILD);
    forgetTenantStorage(OTHER_GUILD);
    // No operator bucket by default: after BYOB it is only a read-through for
    // objects older than the cutover, and most tests are about a table that
    // never had one.
    config.oci.bucketName = '';
});

afterAll(() => { delete process.env.SECRETS_MASTER_KEY; });

describe('retries on transient failures', () => {
    it('uploadToOracle retries after a transient failure and then succeeds', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        mockSend
            .mockRejectedValueOnce(new Error('network blip'))
            .mockResolvedValueOnce({});

        const file = tempFile('retry-upload-test.flac');
        try {
            // customKey skips the existence probes: it isolates the test on the
            // single PutObjectCommand wrapped by withRetry.
            const result = await uploadToOracle(
                file, 'retry-upload-test.flac', undefined, 'custom/retry-upload-test.flac', GUILD,
            );
            expect(result).toBe('retry-upload-test.flac');
            expect(mockSend).toHaveBeenCalledTimes(2);
            for (const [command] of mockSend.mock.calls) {
                expect(command).toBeInstanceOf(PutObjectCommand);
                expect(command.input.ContentLength).toBe(8);
            }
            // A fresh stream per attempt: a consumed one retries into an empty file.
            expect(mockSend.mock.calls[0][0].input.Body)
                .not.toBe(mockSend.mock.calls[1][0].input.Body);
            expect(S3Client).toHaveBeenCalledWith(expect.objectContaining({
                requestChecksumCalculation: 'WHEN_REQUIRED',
            }));
        } finally {
            fs.unlinkSync(file);
        }
    }, 10000);

    it('deleteFromOracle keeps the existing behaviour when every attempt fails', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-x', GUILD);
        mockSend.mockRejectedValue(new Error('persistent failure'));

        await expect(deleteFromOracle('does-not-matter.flac', 'session-x')).resolves.toBe(false);
    }, 15000);
});

describe('one table never writes into another table\'s bucket', () => {
    it('uploads to the bucket of the guild that owns the session', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-a', GUILD);
        mockSend.mockResolvedValue({});

        const file = tempFile('own-bucket.flac');
        try {
            await uploadToOracle(file, 'own-bucket.flac', 'session-a', 'recordings/own-bucket.flac');
        } finally {
            fs.unlinkSync(file);
        }

        expect(bucketsUsed()).toEqual([TENANT_BUCKET]);
    });

    it('sends two guilds to two different buckets', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveStorage(OTHER_GUILD, OTHER_BUCKET);
        mockSend.mockResolvedValue({});

        const file = tempFile('shared-name.flac');
        try {
            await uploadToOracle(file, 'shared-name.flac', undefined, 'recordings/x.flac', GUILD);
            await uploadToOracle(file, 'shared-name.flac', undefined, 'recordings/x.flac', OTHER_GUILD);
        } finally {
            fs.unlinkSync(file);
        }

        expect(bucketsUsed()).toEqual([TENANT_BUCKET, OTHER_BUCKET]);
    });

    it('refuses to write anything for a table that brought no bucket', async () => {
        // The rule from `bard/ai/credentials.ts`, applied to bytes: no fallback,
        // because a fallback is how one table's recordings end up on somebody
        // else's account without anything flagging it.
        config.oci.bucketName = OPERATOR_BUCKET;
        giveSession('session-orphan', GUILD);
        mockSend.mockResolvedValue({});

        const file = tempFile('nowhere.flac');
        try {
            await uploadToOracle(file, 'nowhere.flac', 'session-orphan', 'recordings/nowhere.flac');
        } finally {
            fs.unlinkSync(file);
        }

        expect(bucketsUsed()).not.toContain(OPERATOR_BUCKET);
        expect(mockSend).not.toHaveBeenCalled();
    });

    it('names the missing configuration rather than guessing a bucket', async () => {
        await expect(deleteRawSessionFiles('session-unknown')).resolves.toBe(0);
        const file = tempFile('unresolvable.flac');
        try {
            await expect(
                uploadToOracle(file, 'unresolvable.flac', undefined, 'recordings/u.flac'),
            ).resolves.toBeNull();
        } finally {
            fs.unlinkSync(file);
        }
    });
});

describe('objects written before the table brought its own bucket', () => {
    it('is read from the operator bucket when the table\'s own does not have it', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-old', GUILD);
        config.oci.bucketName = OPERATOR_BUCKET;

        // The table's own store says no to every candidate key; the operator's
        // answers on the first.
        mockSend.mockImplementation((command: any) => {
            if (command.input?.Bucket === OPERATOR_BUCKET) return Promise.resolve({});
            return Promise.reject({ name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        });

        await expect(cloudObjectExists('vecchia.flac', 'session-old')).resolves.toBe(true);
        // An unindexed tenant bucket is not probed. The pre-BYOB operator
        // bucket is the sole compatibility lookup left.
        expect(bucketsUsed()).toEqual([OPERATOR_BUCKET]);
    });

    it('looks in the table\'s own bucket first', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-new', GUILD);
        config.oci.bucketName = OPERATOR_BUCKET;
        mockSend.mockResolvedValue({});
        recordStorageObject(GUILD, `recordings/${GUILD}/session-new/nuova.flac`, 1);

        await expect(cloudObjectExists('nuova.flac', 'session-new')).resolves.toBe(true);
        // The location comes from SQLite: neither bucket needs a discovery HEAD.
        expect(bucketsUsed()).toEqual([]);
    });

    it('is not consulted at all when the instance has no bucket of its own', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-solo', GUILD);
        mockSend.mockRejectedValue({ name: 'NotFound', $metadata: { httpStatusCode: 404 } });

        await expect(cloudObjectExists('assente.flac', 'session-solo')).resolves.toBe(false);
        expect(bucketsUsed()).toEqual([]);
    });
});

describe('session master format compatibility', () => {
    it('prefers a new Opus master when both formats could exist', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-opus', GUILD);
        mockSend.mockImplementation((command: any) => {
            if (command.constructor.name === 'HeadObjectCommand') return Promise.resolve({ ContentLength: 20 });
            if (command.constructor.name === 'GetObjectCommand') {
                return Promise.resolve({ Body: require('stream').Readable.from(['opus']), ContentLength: 4 });
            }
            return Promise.resolve({});
        });
        recordStorageObject(
            GUILD, `recordings/${GUILD}/session-opus/session_session-opus_master.ogg`, 20,
        );

        await expect(sessionMasterExists('session-opus', GUILD)).resolves.toBe(true);
        const headKeys = mockSend.mock.calls
            .filter(([command]: any[]) => command.constructor.name === 'HeadObjectCommand')
            .map(([command]: any[]) => command.input.Key);
        expect(headKeys).toEqual([]);
    });

    it('falls back to the immutable MP3 name for historical sessions', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-mp3', GUILD);
        mockSend.mockImplementation((command: any) => {
            if (command.constructor.name === 'HeadObjectCommand') {
                return command.input.Key.endsWith('.mp3')
                    ? Promise.resolve({ ContentLength: 3, ContentType: 'audio/mpeg' })
                    : Promise.reject({ name: 'NotFound', $metadata: { httpStatusCode: 404 } });
            }
            if (command.constructor.name === 'GetObjectCommand') {
                return Promise.resolve({
                    Body: require('stream').Readable.from(['mp3']), ContentLength: 3, ContentType: 'audio/mpeg',
                });
            }
            return Promise.resolve({});
        });
        recordStorageObject(GUILD, 'recordings/session-mp3/session_session-mp3_master.mp3', 3);

        const result = await getSessionMasterRange('session-mp3', undefined, GUILD);
        expect(result).toMatchObject({
            fileName: 'session_session-mp3_master.mp3', contentType: 'audio/mpeg', contentLength: 3,
        });
    });
});

describe('what the archive already holds for a session', () => {
    it('follows every page and both key layouts before calling a fragment missing', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const sessionId = 'session-554';
        giveSession(sessionId, GUILD);

        // 554 fragments is the real backlog this was written for, and S3 answers
        // a list in pages of 1000 at most — but a truncated page is the case a
        // single unpaged call gets wrong, so the pages here are small on purpose.
        const guildPrefix = `recordings/${GUILD}/${sessionId}/`;
        const legacyPrefix = `recordings/${sessionId}/`;
        const guildNames = Array.from({ length: 554 }, (_, i) => `speaker-${i}.ogg`);
        const pages = new Map<string, Array<{ Contents: Array<{ Key: string; Size: number }>; NextContinuationToken?: string; IsTruncated?: boolean }>>([
            [guildPrefix, [
                { Contents: guildNames.slice(0, 300).map(name => ({ Key: guildPrefix + name, Size: 4096 })), NextContinuationToken: 'page-2', IsTruncated: true },
                { Contents: guildNames.slice(300).map(name => ({ Key: guildPrefix + name, Size: 4096 })) },
            ]],
            [legacyPrefix, [
                { Contents: [{ Key: `${legacyPrefix}before-the-guild-was-in-the-key.flac`, Size: 2048 }] },
            ]],
        ]);
        const tokensSeen: Array<string | undefined> = [];

        mockSend.mockImplementation((command: any) => {
            if (command.constructor.name !== 'ListObjectsV2Command') return Promise.resolve({});
            const queue = pages.get(command.input.Prefix);
            if (!queue) return Promise.resolve({ Contents: [] });
            tokensSeen.push(command.input.ContinuationToken);
            return Promise.resolve(queue.shift() ?? { Contents: [] });
        });
        const sizes = await archivedRecordingSizes(sessionId, GUILD);

        expect(sizes.size).toBe(555);
        expect(sizes.get('speaker-553.ogg')).toEqual(new Set([4096]));
        expect(sizes.get('before-the-guild-was-in-the-key.flac')).toEqual(new Set([2048]));
        // The second page was asked for with the token the first one handed back:
        // without that, 254 archived fragments would look lost.
        expect(tokensSeen).toContain('page-2');
    });

    it('refuses to answer «nothing archived» for a table with no storage at all', async () => {
        const sessionId = 'session-no-bucket';
        giveSession(sessionId, OTHER_GUILD);

        await expect(archivedRecordingSizes(sessionId, OTHER_GUILD)).rejects.toThrow(StorageNotConfiguredError);
    });
});

describe('deleteRawSessionFiles', () => {
    it('deletes .flac and legacy .mp3 stems, but never the master or full mix', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const sessionId = 'session-x';
        giveSession(sessionId, GUILD);

        const keys = [
            `recordings/${sessionId}/111-1.flac`,
            `recordings/${sessionId}/222-2.mp3`, // legacy per-speaker stem, pre-FLAC sessions
            `recordings/${sessionId}/session_${sessionId}_master.mp3`,
            `recordings/${sessionId}/session_${sessionId}_full.mp3`,
            `recordings/${sessionId}/transcript.json`,
        ];
        const deleted: string[] = [];
        let listed = false;

        mockSend.mockImplementation((command: any) => {
            if (command.constructor.name === 'ListObjectsV2Command') {
                // Only the first prefix carries anything; the rest are empty.
                if (listed) return Promise.resolve({ Contents: [] });
                listed = true;
                return Promise.resolve({ Contents: keys.map(Key => ({ Key })) });
            }
            if (command.constructor.name === 'DeleteObjectCommand') {
                deleted.push(command.input.Key);
                return Promise.resolve({});
            }
            return Promise.resolve({});
        });

        const deletedCount = await deleteRawSessionFiles(sessionId);

        expect(deletedCount).toBe(2);
        expect(deleted.sort()).toEqual([
            `recordings/${sessionId}/111-1.flac`,
            `recordings/${sessionId}/222-2.mp3`,
        ]);
        expect(deleted).not.toContain(`recordings/${sessionId}/session_${sessionId}_master.mp3`);
        expect(deleted).not.toContain(`recordings/${sessionId}/session_${sessionId}_full.mp3`);
        expect(new Set(bucketsUsed())).toEqual(new Set([TENANT_BUCKET]));
    });
});

describe('the error type says what to do about it', () => {
    it('is StorageNotConfiguredError, not a provider failure', () => {
        const error = new StorageNotConfiguredError(GUILD, 'not_configured');
        expect(error.code).toBe('STORAGE_NOT_CONFIGURED');
        expect(error.message).toContain(GUILD);
    });
});

/**
 * The link handed to the table's PC.
 *
 * This flow used to exist twice, with a `finally` in each copy. It is one now,
 * so the guarantee it carries — the object goes away whatever happens next — is
 * asserted once, here, rather than in each caller's test.
 */
describe('withTemporaryAudioLink', () => {
    const file = () => tempFile('temporanea.flac');

    beforeEach(() => {
        mockSignedUrl.mockResolvedValue('https://signed.test/audio');
    });

    it('puts the object in the table\'s own bucket and hands back a signed link', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-1', GUILD);
        mockSend.mockResolvedValue({});
        const local = file();

        try {
            const seen = await withTemporaryAudioLink(local, 'session-1', 600, async (url) => url);
            expect(seen).toBe('https://signed.test/audio');
        } finally {
            fs.unlinkSync(local);
        }

        expect(bucketsUsed().every(bucket => bucket === TENANT_BUCKET)).toBe(true);
        const put = mockSend.mock.calls.find(([c]: any[]) => c instanceof PutObjectCommand);
        // Guild then session. The guild because a bucket may be shared between
        // two of the same person's tables and the janitor sweeps this prefix;
        // the session because inside one table two sessions can still record a
        // file with the same name.
        expect(put![0].input.Key).toBe(`transcription_temp/${GUILD}/session-1/temporanea.flac`);
    });

    it('removes the object even when the transcription throws', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-1', GUILD);
        mockSend.mockResolvedValue({});
        const local = file();

        try {
            await expect(withTemporaryAudioLink(local, 'session-1', 600, async () => {
                throw new Error('il PC del tavolo si è spento');
            })).rejects.toThrow('si è spento');
        } finally {
            fs.unlinkSync(local);
        }

        // Awaited on the next tick: the cleanup is deliberately fire-and-forget,
        // because failing a transcription that succeeded would be worse.
        await new Promise(resolve => setImmediate(resolve));
        const deletes = mockSend.mock.calls
            .filter(([c]: any[]) => c.constructor.name === 'DeleteObjectCommand')
            .map(([c]: any[]) => c.input.Key);
        expect(deletes).toContain(`transcription_temp/${GUILD}/session-1/temporanea.flac`);
    });
});

/**
 * Two tables, one bucket.
 *
 * A bucket per table is the expected shape, not an enforced one: one person
 * running three servers will point all three at the same storage account, and
 * nothing stops them. What must not be shared is a retention policy, a quota,
 * or a deletion — so every prefix this software writes names the guild in its
 * second segment, and everything that lists by prefix is scoped to it.
 */
describe('a bucket two tables share', () => {
    it('puts the guild in front of every key it writes', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-condivisa', GUILD);
        // The existence probe has to say no, or the upload is skipped as
        // «already there» and there is no PUT to inspect.
        mockSend.mockImplementation((command: any) =>
            command.constructor.name === 'HeadObjectCommand'
                ? Promise.reject({ name: 'NotFound', $metadata: { httpStatusCode: 404 } })
                : Promise.resolve({}));

        const file = tempFile('stem.flac');
        try {
            await uploadToOracle(file, 'stem.flac', 'session-condivisa');
        } finally {
            fs.unlinkSync(file);
        }

        const put = mockSend.mock.calls.find(([c]: any[]) => c instanceof PutObjectCommand);
        expect(put![0].input.Key).toBe(`recordings/${GUILD}/session-condivisa/stem.flac`);
        expect(objectBelongsToGuild(put![0].input.Key, GUILD)).toBe(true);
    });

    it('names the guild in the transcript and metrics keys too', () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-t', GUILD);

        // These two used to start at the session, which on a shared bucket is a
        // prefix belonging to nobody in particular.
        expect(transcriptKey('session-t', 'transcript_cleaned.txt'))
            .toBe(`transcripts/${GUILD}/session-t/transcript_cleaned.txt`);
        expect(logsKey('session-t', 'report-session-t.json'))
            .toBe(`logs/${GUILD}/report-session-t.json`);
    });

    it('tells one table\'s objects from another\'s', () => {
        expect(objectBelongsToGuild(`recordings/${GUILD}/s/x.flac`, GUILD)).toBe(true);
        expect(objectBelongsToGuild(`recordings/${OTHER_GUILD}/s/x.flac`, GUILD)).toBe(false);
        // The layouts from before the prefixes carried a guild belong to no
        // table, which is the honest answer rather than «mine».
        expect(objectBelongsToGuild('recordings/s/x.flac', GUILD)).toBe(false);
    });

    it('still finds a key written under the old flat layout', async () => {
        // Readers ask with the key they have always used. The lookup tries the
        // guild-scoped form first and the flat one after, so moving the writers
        // did not move the readers.
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-vecchia', GUILD);

        const probed: string[] = [];
        mockSend.mockImplementation((command: any) => {
            probed.push(command.input.Key);
            return command.input.Key.startsWith(`recordings/${GUILD}/`)
                ? Promise.reject({ name: 'NotFound', $metadata: { httpStatusCode: 404 } })
                : Promise.resolve({});
        });
        recordStorageObject(
            GUILD, 'recordings/session-vecchia/session_session-vecchia_master.mp3', 1,
        );

        await expect(cloudObjectExists(
            'recordings/session-vecchia/session_session-vecchia_master.mp3', 'session-vecchia',
        )).resolves.toBe(true);

        expect(probed).toEqual([]);
    });

    it('does not spend provider calls on an unindexed miss and queues a rebuild', async () => {
        // The refusal that costs the most to ignore. On Backblaze a HEAD is
        // itself a Class B transaction, so probing three key layouts against a
        // spent Class B cap spends three more of the quota that is already
        // gone — the lookups investigating the outage extend it.
        const guild = 'gilda-al-tetto';
        giveStorage(guild, 'bucket-al-tetto');
        giveSession('sessione-al-tetto', guild);
        mockSend.mockRejectedValue(Object.assign(new Error('Transaction cap exceeded'), {
            $metadata: { httpStatusCode: 403 },
        }));

        await expect(cloudObjectExists('frammento-uno.flac', 'sessione-al-tetto')).resolves.toBe(false);
        expect(mockSend).toHaveBeenCalledTimes(0);

        // A different object, so the answer cannot come from the location cache.
        await expect(cloudObjectExists('frammento-due.flac', 'sessione-al-tetto')).resolves.toBe(false);
        expect(mockSend).toHaveBeenCalledTimes(0);
        expect(db.prepare(`SELECT state, reason FROM storage_inventory_scan
            WHERE guild_id = ? ORDER BY created_at DESC LIMIT 1`).get(guild))
            .toEqual({ state: 'queued', reason: 'read_miss' });
    });

    it('remembers where an object was found instead of probing for it again', async () => {
        const guild = 'gilda-che-rilegge';
        giveStorage(guild, 'bucket-che-rilegge');
        giveSession('sessione-riletta', guild);
        mockSend.mockResolvedValue({ ContentLength: 20 });
        recordStorageObject(guild, `recordings/${guild}/sessione-riletta/riletto.flac`, 20);

        await expect(cloudObjectExists('riletto.flac', 'sessione-riletta')).resolves.toBe(true);
        expect(mockSend).toHaveBeenCalledTimes(0);

        // The player asks for one Range after another: an object that has not
        // moved must not be re-probed on every request.
        await expect(cloudObjectExists('riletto.flac', 'sessione-riletta')).resolves.toBe(true);
        expect(mockSend).toHaveBeenCalledTimes(0);
    });

    it('sweeps only its own temporary uploads', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        mockSend.mockResolvedValue({ Contents: [] });

        await deleteStaleTranscriptionTempFiles(48, GUILD);

        const listed = mockSend.mock.calls.map(([c]: any[]) => c.input.Prefix);
        expect(listed).toEqual([`transcription_temp/${GUILD}/`]);
    });
});

describe('a verdict keeps the fragment\'s audio for the hallucination dataset', () => {
    beforeEach(() => { config.discord.studyGuildIds = [GUILD]; });
    afterEach(() => { config.discord.studyGuildIds = []; });

    it('copies nothing from a server outside the study', async () => {
        giveStorage(OTHER_GUILD, OTHER_BUCKET);
        giveSession('session-o', OTHER_GUILD);
        await expect(copyToHallucinationDataset('frag.flac', 'session-o')).resolves.toBe(true);
        expect(mockSend).not.toHaveBeenCalled();
    });

    it('copies it outside recordings/, guild first, in the table\'s own bucket', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-h', GUILD);
        mockSend.mockImplementation((command: any) => {
            if (command.constructor.name === 'HeadObjectCommand') return Promise.resolve({ ContentLength: 5 });
            if (command.constructor.name === 'GetObjectCommand') {
                return Promise.resolve({ Body: { transformToByteArray: async () => new Uint8Array(Buffer.from('audio')) }, ContentLength: 5 });
            }
            return Promise.resolve({});
        });
        recordStorageObject(GUILD, `recordings/${GUILD}/session-h/frag.flac`, 5);

        await expect(copyToHallucinationDataset('frag.flac', 'session-h')).resolves.toBe(true);

        const put = mockSend.mock.calls.map(([c]: any[]) => c).find((c: any) => c instanceof PutObjectCommand) as any;
        expect(put.input).toMatchObject({ Bucket: TENANT_BUCKET, Key: `datasets/${GUILD}/hallucination/session-h/frag.flac` });
        expect(Buffer.from(put.input.Body).toString()).toBe('audio');
    });

    it('never throws: a failed copy must not block the reader\'s delete', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveSession('session-h', GUILD);
        mockSend.mockRejectedValue(new Error('bucket down'));

        await expect(copyToHallucinationDataset('frag.flac', 'session-h')).resolves.toBe(false);
    }, 15000);
});
