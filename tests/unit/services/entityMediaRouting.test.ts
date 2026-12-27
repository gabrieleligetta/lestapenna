/**
 * Which bucket a picture goes to.
 *
 * The media key has always been the tenant discriminator — the erasure paths
 * sweep `media/{guildId}/` because of it — and under BYOB it is also what picks
 * the store. This checks that the routing follows the key, that the one layout
 * which never carried a guild is handled as the exception it is rather than
 * silently written somewhere, and that no table's pictures reach another's
 * bucket.
 *
 * Mocks the **client**, not the storage class: the bucket is inside the methods
 * under test, which is exactly the mistake that let the two-bucket bug through
 * the first time (`OPEN-SOURCE-BYOK.md` §8e).
 */

const mockSend = jest.fn();
jest.mock('@aws-sdk/client-s3', () => {
    const actual = jest.requireActual('@aws-sdk/client-s3');
    return { ...actual, S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })) };
});
jest.mock('@aws-sdk/s3-request-presigner', () => ({
    getSignedUrl: jest.fn().mockResolvedValue('https://signed.test/picture'),
}));

import { config } from '../../../src/config';
import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { STORAGE_SECRET_KEY } from '../../../src/services/storageProviders';
import { forgetTenantStorage } from '../../../src/services/tenantStorage';
import { EntityMediaStorage, guildFromMediaKey } from '../../../src/services/entityMediaStorage';
import { recordStorageObject } from '../../../src/services/storageInventory';

const GUILD = 'gilda-immagini';
const OTHER_GUILD = 'altra-gilda-immagini';
const TENANT_BUCKET = 'bucket-immagini-del-tavolo';
const OTHER_BUCKET = 'bucket-immagini-altro-tavolo';
const OPERATOR_BUCKET = 'bucket-media-del-maintainer';
const MASTER_KEY = Buffer.alloc(32, 13).toString('base64');

const originalDriver = config.mediaStorage.driver;
const originalBucket = config.mediaStorage.bucketName;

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

function bucketsUsed(): string[] {
    return mockSend.mock.calls.map(([command]: any[]) => command.input?.Bucket).filter(Boolean);
}

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = MASTER_KEY;
    mockSend.mockReset();
    // `read` asks for the bytes now, so a store that says yes has to hand some over.
    mockSend.mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } });
    wipeDatabase();
    forgetTenantStorage(GUILD);
    forgetTenantStorage(OTHER_GUILD);
    config.mediaStorage.driver = 'oci';
    config.mediaStorage.bucketName = OPERATOR_BUCKET;
});

afterAll(() => {
    config.mediaStorage.driver = originalDriver;
    config.mediaStorage.bucketName = originalBucket;
    delete process.env.SECRETS_MASTER_KEY;
});

describe('guildFromMediaKey', () => {
    it('reads the guild out of every layout that carries one', () => {
        expect(guildFromMediaKey('media/123456789012345678/7/npc/42-display.webp'))
            .toBe('123456789012345678');
        expect(guildFromMediaKey('scenes/123456789012345678/7/abc-display.webp'))
            .toBe('123456789012345678');
        expect(guildFromMediaKey('ai-jobs/123456789012345678/7/91-original'))
            .toBe('123456789012345678');
        expect(guildFromMediaKey('references/123456789012345678/7/entity/abc.webp'))
            .toBe('123456789012345678');
    });

    it('says «none» for the legacy reference layout instead of guessing', () => {
        // `references/{campaignId}/…` is the one prefix that never carried a
        // guild, which is what made it the trap `dataErasure.ts` documents.
        // A campaign id is small and sequential; a guild id is a snowflake.
        expect(guildFromMediaKey('references/7/entity/abc.webp')).toBeUndefined();
        expect(guildFromMediaKey('references/128/campaign/abc.webp')).toBeUndefined();
    });

    it('reads the guild out of a prefix, which is how erasure asks', () => {
        // `deleteByPrefix` passes `media/{guildId}/`, trailing slash and all.
        // Answering «no guild» for those sent every erasure to the operator's
        // legacy bucket and reported it as done — objects surviving an erasure,
        // counted as success.
        expect(guildFromMediaKey('media/123456789012345678/')).toBe('123456789012345678');
        expect(guildFromMediaKey('ai-jobs/123456789012345678/')).toBe('123456789012345678');
        expect(guildFromMediaKey('references/123456789012345678/')).toBe('123456789012345678');
        expect(guildFromMediaKey('media/123456789012345678/7/')).toBe('123456789012345678');
    });

    it('routes a prefix sweep to the table\'s own bucket', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        mockSend.mockResolvedValue({ Contents: [] });
        const storage = new EntityMediaStorage();

        await storage.deleteByPrefix(`media/${GUILD}/`);

        expect(bucketsUsed()).toContain(TENANT_BUCKET);
    });

    it('says «none» for anything it does not recognise', () => {
        expect(guildFromMediaKey('qualcosaltro/1/2/x.webp')).toBeUndefined();
        expect(guildFromMediaKey('media')).toBeUndefined();
        expect(guildFromMediaKey('media/123456789012345678')).toBeUndefined();
    });
});

describe('a picture goes to the bucket its key names', () => {
    it('writes to the table that owns the key', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const storage = new EntityMediaStorage();

        await storage.put(`media/${GUILD}/7/npc/42-display.webp`, Buffer.from('x'));

        expect(bucketsUsed()).toEqual([TENANT_BUCKET]);
    });

    it('sends two tables to two buckets', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        giveStorage(OTHER_GUILD, OTHER_BUCKET);
        const storage = new EntityMediaStorage();

        await storage.put(`media/${GUILD}/7/npc/1-display.webp`, Buffer.from('x'));
        await storage.put(`media/${OTHER_GUILD}/9/npc/1-display.webp`, Buffer.from('x'));

        expect(bucketsUsed()).toEqual([TENANT_BUCKET, OTHER_BUCKET]);
    });

    it('refuses to write a key that names no guild', async () => {
        // The legacy reference layout. Landing it on the operator's bucket is
        // exactly the arrangement BYOB exists to end, so it is an error.
        const storage = new EntityMediaStorage();

        await expect(storage.put('references/7/entity/abc.webp', Buffer.from('x')))
            .rejects.toThrow(/without a guild/i);
        expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses to write for a table that brought no bucket', async () => {
        const storage = new EntityMediaStorage();

        await expect(storage.put(`media/${GUILD}/7/npc/1-display.webp`, Buffer.from('x')))
            .rejects.toThrow();
        expect(bucketsUsed()).not.toContain(OPERATOR_BUCKET);
    });
});

describe('pictures drawn before the table brought a bucket', () => {
    it('are still readable, from the operator bucket', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const storage = new EntityMediaStorage();

        const found = await storage.read('references/7/entity/vecchia.webp');

        expect(found).toEqual({ kind: 'buffer', body: Buffer.from([1, 2, 3]) });
        expect(bucketsUsed()).toEqual([OPERATOR_BUCKET]);
    });

    it('uses the indexed table bucket first without probing every configured bucket', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const storage = new EntityMediaStorage();
        const key = `media/${GUILD}/7/npc/1-display.webp`;
        recordStorageObject(GUILD, key, 3);

        await storage.read(key);

        expect(bucketsUsed()[0]).toBe(TENANT_BUCKET);
    });

    it('fall through to the operator bucket when the table\'s own says no', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        const key = `media/${GUILD}/7/npc/1-display.webp`;
        recordStorageObject(GUILD, key, 3);
        mockSend.mockImplementation((command: any) =>
            command.input?.Bucket === OPERATOR_BUCKET
                ? Promise.resolve({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } })
                : Promise.reject({ name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
        const storage = new EntityMediaStorage();

        const found = await storage.read(key);

        expect(found).not.toBeNull();
        expect(bucketsUsed()).toEqual([TENANT_BUCKET, OPERATOR_BUCKET]);
    });

    it('are deleted from wherever they actually are', async () => {
        // A picture that survives a deletion is the one outcome nobody may
        // round down to success, so both stores get the DELETE.
        giveStorage(GUILD, TENANT_BUCKET);
        const storage = new EntityMediaStorage();

        await storage.delete(`media/${GUILD}/7/npc/1-display.webp`);

        expect(bucketsUsed()).toEqual([TENANT_BUCKET, OPERATOR_BUCKET]);
    });
});

/**
 * Booting a fresh instance.
 *
 * Five `@Injectable()` services build an `EntityMediaStorage` in a field
 * initializer, so the constructor runs inside Nest's dependency injection and
 * anything it throws is a boot failure. After BYOB an instance that has never
 * had an operator media bucket is the normal case — new pictures go to the
 * table's own — and it has to start.
 */
describe('an instance with no media bucket of its own', () => {
    it('starts anyway, in production', () => {
        const previousEnv = process.env.NODE_ENV;
        config.mediaStorage.driver = 'oci';
        config.mediaStorage.bucketName = null;
        process.env.NODE_ENV = 'production';

        try {
            expect(() => new EntityMediaStorage()).not.toThrow();
        } finally {
            process.env.NODE_ENV = previousEnv;
        }
    });

    it('still refuses to put a shared instance\'s pictures on local disk', () => {
        // The rule that had a reason: whoever owns the bucket, the local disk
        // of a shared server is the wrong place for them.
        const previousEnv = process.env.NODE_ENV;
        config.mediaStorage.driver = 'local';
        process.env.NODE_ENV = 'production';

        try {
            expect(() => new EntityMediaStorage()).toThrow(/MEDIA_STORAGE_DRIVER=oci/);
        } finally {
            process.env.NODE_ENV = previousEnv;
        }
    });

    it('writes to the table\'s bucket with no operator bucket present at all', async () => {
        giveStorage(GUILD, TENANT_BUCKET);
        config.mediaStorage.bucketName = null;
        const storage = new EntityMediaStorage();

        await storage.put(`media/${GUILD}/7/npc/1-display.webp`, Buffer.from('x'));

        expect(bucketsUsed()).toEqual([TENANT_BUCKET]);
    });

    it('answers «not found» for a legacy key instead of crashing', async () => {
        // Nothing was ever written on an operator bucket that does not exist,
        // so nothing survives there to be read.
        config.mediaStorage.bucketName = null;
        const storage = new EntityMediaStorage();

        await expect(storage.read('references/7/entity/vecchia.webp')).resolves.toBeNull();
        expect(mockSend).not.toHaveBeenCalled();
    });
});
