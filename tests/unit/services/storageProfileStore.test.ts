/**
 * The store behind a storage profile is built once, not once per read.
 *
 * Every archive read resolves it, and each store is an S3 client with its own
 * keep-alive pool: one per read left an idle socket open per audio line played,
 * until Garage ran out of file descriptors (18-10-2026).
 */
import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { objectStoreForProfile, storageProfileSecretKey, storageProfiles } from '../../../src/services/storageProfiles';

const GUILD = 'gilda-archivio';

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
    wipeDatabase();
});

afterAll(() => { delete process.env.SECRETS_MASTER_KEY; });

function profileWithSecret(secret: string) {
    const profile = storageProfiles.create({
        guildId: GUILD,
        settings: { provider: 'other', endpointFields: { endpoint: 'http://100.64.0.72:3900', region: 'garage' }, bucket: 'lestapenna', accessKeyId: 'GKtest' },
        status: 'active',
    });
    tenantSecretsRepository.put({ scope: 'guild', scopeId: GUILD, secretKey: storageProfileSecretKey(profile.id) }, secret);
    return profile;
}

describe('the object store of a storage profile', () => {
    it('is the same client on every read', () => {
        const profile = profileWithSecret('segreto');
        const first = objectStoreForProfile(profile);
        expect(first).not.toBeNull();
        expect(objectStoreForProfile(profile)).toBe(first);
    });

    it('is rebuilt when the secret changes', async () => {
        const profile = profileWithSecret('segreto');
        const first = objectStoreForProfile(profile);
        await new Promise(resolve => setTimeout(resolve, 5));
        tenantSecretsRepository.put({ scope: 'guild', scopeId: GUILD, secretKey: storageProfileSecretKey(profile.id) }, 'nuovo');
        expect(objectStoreForProfile(profile)).not.toBe(first);
    });

    it('is null without a secret', () => {
        const profile = profileWithSecret('segreto');
        tenantSecretsRepository.remove({ scope: 'guild', scopeId: GUILD, secretKey: storageProfileSecretKey(profile.id) });
        expect(objectStoreForProfile(profile)).toBeNull();
    });
});
