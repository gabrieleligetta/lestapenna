import {
    listStorageProviders,
    storageProvider,
    storageFieldValues,
    storageEndpoint,
    StorageEndpointError,
    STORAGE_SECRET_KEY,
} from '../../../src/services/storageProviders';

const PUBLIC_ONLY = { allowPrivateAddress: false };
const ANYWHERE = { allowPrivateAddress: true };

/** Builds the endpoint the way the service will, from raw form input. */
function build(id: string, raw: Record<string, unknown>, options = PUBLIC_ONLY): string {
    const provider = storageProvider(id)!;
    return storageEndpoint(provider, storageFieldValues(provider, raw), options);
}

describe('storage provider registry', () => {
    it('gives every provider a unique id and at least one field', () => {
        const ids = listStorageProviders().map(p => p.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const provider of listStorageProviders()) {
            expect(provider.fields.length).toBeGreaterThan(0);
        }
    });

    it('offers at least one provider that asks for no card at signup', () => {
        // The whole point of the picker: a table with no card can still start.
        expect(listStorageProviders().some(p => !p.cardAtSignup && p.freeTierGb)).toBe(true);
    });

    it('builds the documented endpoint for each templated provider', () => {
        expect(build('backblaze', { region: 'eu-central-003' }))
            .toBe('https://s3.eu-central-003.backblazeb2.com');
        expect(build('r2', { accountId: '0123456789abcdef0123456789abcdef' }))
            .toBe('https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com');
        expect(build('scaleway', { region: 'fr-par' })).toBe('https://s3.fr-par.scw.cloud');
        expect(build('oracle', { namespace: 'axaxax', region: 'eu-milan-1' }))
            .toBe('https://axaxax.compat.objectstorage.eu-milan-1.oraclecloud.com');
        expect(build('aws', { region: 'eu-south-1' })).toBe('https://s3.eu-south-1.amazonaws.com');
    });

    it('reports the region the SDK has to be told, which is not always a place', () => {
        const r2 = storageProvider('r2')!;
        expect(r2.resolveRegion({ accountId: 'x' })).toBe('auto');
        const other = storageProvider('other')!;
        expect(other.resolveRegion({ endpoint: 'https://s3.example.com', region: '' })).toBe('us-east-1');
    });
});

describe('endpoint values that must not reach a signed request', () => {
    it('refuses a missing required field instead of templating an empty string', () => {
        // `https://s3..backblazeb2.com` is a real hostname belonging to nobody here.
        expect(() => build('backblaze', {})).toThrow(StorageEndpointError);
        expect(() => build('oracle', { namespace: 'axaxax' })).toThrow(StorageEndpointError);
    });

    it('refuses a select value outside the declared options', () => {
        expect(() => build('scaleway', { region: 'evil-region' })).toThrow(StorageEndpointError);
    });

    it('refuses a field that walks the endpoint onto another host', () => {
        // The attack the host suffix exists for: the value carries its own host.
        expect(() => build('r2', { accountId: 'x.evil.example.com/' })).toThrow(StorageEndpointError);
        expect(() => build('oracle', { namespace: 'a', region: 'x.evil.example.com/y' }))
            .toThrow(StorageEndpointError);
        expect(() => build('aws', { region: 'x@evil.example.com' })).toThrow(StorageEndpointError);
    });

    it('refuses a private or reserved address for a custom endpoint', () => {
        for (const endpoint of [
            'https://127.0.0.1:9000',
            'https://169.254.169.254',
            'https://10.0.0.5',
            'https://192.168.1.50:9000',
            'https://[::1]:9000',
        ]) {
            expect(() => build('other', { endpoint })).toThrow(StorageEndpointError);
        }
    });

    it('refuses a scheme that is not http or https', () => {
        expect(() => build('other', { endpoint: 'file:///etc/passwd' }, ANYWHERE))
            .toThrow(StorageEndpointError);
    });

    it('requires https for a custom endpoint on a shared instance', () => {
        expect(() => build('other', { endpoint: 'http://s3.example.com' })).toThrow(StorageEndpointError);
    });

    it('accepts a store reached by name on a public instance', () => {
        // `isBlockedAddress` answers «not public» for anything `net.isIP` scores
        // 0 — which is every domain name there is. Ungated, the check refused
        // Wasabi, Spaces, Storj and every self-hosted store reached by name,
        // and the IP-literal tests above all passed while it did.
        for (const endpoint of [
            'https://s3.wasabisys.com',
            'https://fra1.digitaloceanspaces.com',
            'https://gateway.storjshare.io',
            'https://s3.casa-mia.example',
        ]) {
            expect(build('other', { endpoint })).toBe(endpoint);
        }
    });

    it('lets a self-hoster point at their own machine when the instance allows it', () => {
        // A table running MinIO next to the transcription server is the case
        // `requiresPublicRemoteMachine` already exists to allow.
        expect(build('other', { endpoint: 'http://192.168.1.50:9000' }, ANYWHERE))
            .toBe('http://192.168.1.50:9000');
    });

    it('keeps one name for the stored secret', () => {
        // It is a database key: changing it orphans every table's credential.
        expect(STORAGE_SECRET_KEY).toBe('storage.secretAccessKey');
    });
});
