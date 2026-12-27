import * as net from 'net';
import { isBlockedAddress } from '../utils/safeFetch';

/**
 * The object stores a table can bring, described as data.
 *
 * Under BYOB every table keeps its own recordings and its own generated images
 * on storage it owns. That turns an endpoint into something a stranger types,
 * and an endpoint a stranger types is a request **our** server then signs and
 * sends — the same hazard `validateRemoteUrl` already deals with for the
 * table's PC.
 *
 * The answer here is that, for every provider worth naming, nobody types an
 * endpoint at all: the provider declares the shape and the server builds the
 * URL from one or two values that are checked to stay inside the host they are
 * supposed to. Only `other` accepts a free address, and it pays for that with
 * the public-address check.
 *
 * The second reason this is a list and not a chain of `if`s is the same one
 * written above the wake methods: a contributor adds a provider by adding an
 * entry, and the settings page draws the form from it — no UI to touch and no
 * six translations to update.
 */

export type StorageFieldKind = 'text' | 'select';
export type StorageErrorPolicyId = 'backblaze' | 'r2' | 'scaleway' | 'oracle' | 'aws' | 'generic-s3';

export interface StorageProviderField {
    /** Key the value is stored under in the table's settings. */
    name: string;
    kind: StorageFieldKind;
    /** Label in English: the UI shows it as it is. */
    label: string;
    /** Where the table finds this value, in one line. */
    hint?: string;
    placeholder?: string;
    /** Present when `kind` is `select`; the only accepted values. */
    options?: { value: string; label: string }[];
    /** A field the form may leave empty falls back to `defaultValue`. */
    optional?: boolean;
    defaultValue?: string;
}

export interface StorageProvider {
    /** Stored in the settings. Do not change it after release. */
    id: string;
    label: string;
    /** When it is worth choosing, in one line. */
    description: string;
    /**
     * GB included in the provider's free plan, used to prefill the janitor's
     * quota. `null` when there is no free plan to speak of: the table types
     * its own number, and a wrong guess from us would be worse than none.
     */
    freeTierGb: number | null;
    /**
     * Whether a payment method is asked at signup.
     *
     * It is not a detail: it is what decides for most tables. Cloudflare R2 is
     * the better product on paper and still loses to Backblaze here, because a
     * dungeon master who wanted to try Lestapenna on a Sunday evening will not
     * go and find their card.
     */
    cardAtSignup: boolean;
    /** Where the table creates the bucket and the keys. */
    consoleUrl: string;
    /**
     * What this provider calls the key pair, and where it hides it.
     *
     * The form asks for an «Access key ID» and a «Secret access key» because
     * that is what S3 calls them, and no provider does. Backblaze says keyID
     * and applicationKey, on a page that is not the bucket's; Cloudflare buries
     * them behind «Manage API tokens». Somebody who has never rented storage
     * reads the S3 names, looks at the bucket page, finds neither, and stops —
     * which is exactly what happened to the first person to use this.
     */
    credentialHint: { accessKeyId: string; secret: string };
    /** The non-secret values needed to build the endpoint. */
    fields: StorageProviderField[];
    /** Builds the endpoint. Never call it directly: `storageEndpoint` checks it. */
    buildEndpoint(values: Record<string, string>): string;
    /** What the S3 SDK is told the region is, which is not always a place. */
    resolveRegion(values: Record<string, string>): string;
    /**
     * The host the built endpoint has to end with.
     *
     * `null` means the address is the table's own to choose (`other`), and the
     * public-address check applies instead.
     */
    hostSuffix: string | null;
    forcePathStyle: boolean;
    /** Provider semantics layered over the common S3 wire protocol. */
    errorPolicy: StorageErrorPolicyId;
}

/** The single secret a table's storage needs. Everything else is an identifier. */
export const STORAGE_SECRET_KEY = 'storage.secretAccessKey';

const BACKBLAZE: StorageProvider = {
    id: 'backblaze',
    label: 'Backblaze B2',
    description:
        '10 GB free with no expiry and no card asked at signup. The shortest path for a table '
        + 'that has never rented storage before.',
    freeTierGb: 10,
    cardAtSignup: false,
    consoleUrl: 'https://secure.backblaze.com/b2_buckets.htm',
    credentialHint: {
        accessKeyId: 'Backblaze calls it keyID. It is not on the bucket page: '
            + 'go to «Application Keys» → «Add a New Application Key», scope it to this bucket '
            + 'and give it Read and Write.',
        secret: 'Backblaze calls it applicationKey, and shows it once, when the key is created. '
            + 'If you have closed that page, make another key.',
    },
    fields: [{
        name: 'region',
        kind: 'select',
        label: 'Region',
        hint: 'Your bucket page shows it inside the endpoint, written as s3.<region>.backblazeb2.com.',
        options: [
            { value: 'eu-central-003', label: 'eu-central-003 (Amsterdam)' },
            { value: 'us-west-000', label: 'us-west-000' },
            { value: 'us-west-001', label: 'us-west-001' },
            { value: 'us-west-002', label: 'us-west-002' },
            { value: 'us-west-004', label: 'us-west-004' },
        ],
    }],
    buildEndpoint: values => `https://s3.${values.region}.backblazeb2.com`,
    resolveRegion: values => values.region,
    hostSuffix: '.backblazeb2.com',
    forcePathStyle: true,
    errorPolicy: 'backblaze',
};

const CLOUDFLARE_R2: StorageProvider = {
    id: 'r2',
    label: 'Cloudflare R2',
    description:
        '10 GB free and no egress charge at all, which matters to a table that replays its '
        + 'sessions. A payment method has to be on file even for the free tier.',
    freeTierGb: 10,
    cardAtSignup: true,
    consoleUrl: 'https://dash.cloudflare.com/?to=/:account/r2',
    credentialHint: {
        accessKeyId: 'From R2 → «Manage API tokens» → «Create API token». Cloudflare gives you '
            + 'an Access Key ID and a Secret Access Key with the same names S3 uses.',
        secret: 'Shown once, when the token is created.',
    },
    fields: [{
        name: 'accountId',
        kind: 'text',
        label: 'Account ID',
        hint: 'The 32 characters in the S3 endpoint R2 shows you: <accountId>.r2.cloudflarestorage.com.',
        placeholder: '0123456789abcdef0123456789abcdef',
    }],
    // R2 has no regions to choose: `auto` is what its own documentation signs with.
    buildEndpoint: values => `https://${values.accountId}.r2.cloudflarestorage.com`,
    resolveRegion: () => 'auto',
    hostSuffix: '.r2.cloudflarestorage.com',
    forcePathStyle: true,
    errorPolicy: 'r2',
};

const SCALEWAY: StorageProvider = {
    id: 'scaleway',
    label: 'Scaleway',
    description:
        '75 GB free, in European datacenters only. The choice for a table that wants its '
        + 'players’ voices to stay under EU jurisdiction.',
    freeTierGb: 75,
    cardAtSignup: true,
    consoleUrl: 'https://console.scaleway.com/object-storage/buckets',
    credentialHint: {
        accessKeyId: 'From your Scaleway profile → «API keys». Scaleway calls the pair '
            + 'Access key and Secret key.',
        secret: 'Scaleway calls it the Secret key, and shows it once.',
    },
    fields: [{
        name: 'region',
        kind: 'select',
        label: 'Region',
        options: [
            { value: 'fr-par', label: 'fr-par (Paris)' },
            { value: 'nl-ams', label: 'nl-ams (Amsterdam)' },
            { value: 'pl-waw', label: 'pl-waw (Warsaw)' },
            { value: 'it-mil', label: 'it-mil (Milan)' },
        ],
    }],
    buildEndpoint: values => `https://s3.${values.region}.scw.cloud`,
    resolveRegion: values => values.region,
    hostSuffix: '.scw.cloud',
    forcePathStyle: true,
    errorPolicy: 'scaleway',
};

const ORACLE: StorageProvider = {
    id: 'oracle',
    label: 'Oracle Cloud',
    description:
        '10 GB on the Always Free plan. Generous once you are in; the signup is the part that '
        + 'defeats people.',
    freeTierGb: 10,
    cardAtSignup: true,
    consoleUrl: 'https://cloud.oracle.com/object-storage/buckets',
    credentialHint: {
        accessKeyId: 'Oracle calls it the Access Key, created under your user profile → '
            + '«Customer Secret Keys». Not the API key, which is a different thing entirely.',
        secret: 'Oracle calls it the Secret Key, and shows it once.',
    },
    fields: [
        {
            name: 'namespace',
            kind: 'text',
            label: 'Object storage namespace',
            hint: 'Shown on the bucket page as «Namespace». It is not your tenancy name.',
            placeholder: 'axaxaxaxaxax',
        },
        {
            name: 'region',
            kind: 'text',
            label: 'Region',
            placeholder: 'eu-milan-1',
        },
    ],
    buildEndpoint: values =>
        `https://${values.namespace}.compat.objectstorage.${values.region}.oraclecloud.com`,
    resolveRegion: values => values.region,
    hostSuffix: '.oraclecloud.com',
    forcePathStyle: true,
    errorPolicy: 'oracle',
};

const AWS: StorageProvider = {
    id: 'aws',
    label: 'Amazon S3',
    description:
        'The original. Its free tier lasts twelve months and then bills, so it is here for a '
        + 'table that already has an AWS account rather than as a starting point.',
    freeTierGb: null,
    cardAtSignup: true,
    consoleUrl: 'https://s3.console.aws.amazon.com/s3/buckets',
    credentialHint: {
        accessKeyId: 'From IAM → your user → «Security credentials» → «Create access key».',
        secret: 'Shown once, when the access key is created.',
    },
    fields: [{
        name: 'region',
        kind: 'text',
        label: 'Region',
        placeholder: 'eu-south-1',
    }],
    buildEndpoint: values => `https://s3.${values.region}.amazonaws.com`,
    resolveRegion: values => values.region,
    hostSuffix: '.amazonaws.com',
    forcePathStyle: false,
    errorPolicy: 'aws',
};

const OTHER: StorageProvider = {
    id: 'other',
    label: 'Another S3-compatible store',
    description:
        'Anything else that speaks S3, including MinIO on the same computer that already runs '
        + 'the transcription. The address is yours to give, so it is checked instead of built.',
    freeTierGb: null,
    cardAtSignup: false,
    consoleUrl: 'https://min.io/docs/minio/linux/index.html',
    credentialHint: {
        accessKeyId: 'Whatever your store calls the public half of the pair — access key, '
            + 'user, key id.',
        secret: 'The half that is only shown once. On MinIO it is the secret key.',
    },
    fields: [
        {
            name: 'endpoint',
            kind: 'text',
            label: 'Endpoint',
            hint: 'The full address of the S3 API, https:// included.',
            placeholder: 'https://s3.example.com',
        },
        {
            name: 'region',
            kind: 'text',
            label: 'Region',
            hint: 'Most self-hosted stores ignore it. Leave it empty and us-east-1 is used.',
            placeholder: 'us-east-1',
            optional: true,
            defaultValue: 'us-east-1',
        },
    ],
    buildEndpoint: values => values.endpoint,
    resolveRegion: values => values.region || 'us-east-1',
    hostSuffix: null,
    forcePathStyle: true,
    errorPolicy: 'generic-s3',
};

const PROVIDERS: StorageProvider[] = [BACKBLAZE, CLOUDFLARE_R2, SCALEWAY, ORACLE, AWS, OTHER];

export const STORAGE_PROVIDERS: Record<string, StorageProvider> = Object.fromEntries(
    PROVIDERS.map(provider => [provider.id, provider]),
);

/** The list for the UI: what each one costs, and the fields it asks for. */
export function listStorageProviders(): StorageProvider[] {
    return PROVIDERS;
}

export function storageProvider(id: string | null | undefined): StorageProvider | null {
    return id ? STORAGE_PROVIDERS[id] ?? null : null;
}

/**
 * A refusal, in English and in a form the site can say in its own language.
 *
 * The message stays because it is what a script, a log line and any caller
 * without translations get. `code` and `params` are what the settings page
 * renders instead: it already knows this provider's fields under their
 * translated names, so it can say which one is missing in the reader's
 * language rather than repeating ours.
 */
export class StorageEndpointError extends Error {
    constructor(
        message: string,
        readonly code: string,
        readonly params: Record<string, string> = {},
    ) {
        super(message);
        this.name = 'StorageEndpointError';
    }
}

/**
 * The values a provider's fields need, taken from what the form sent.
 *
 * Missing required fields are an error rather than an empty string, because an
 * empty string in a template silently produces a real hostname that belongs to
 * somebody else.
 */
export function storageFieldValues(
    provider: StorageProvider,
    raw: Record<string, unknown> | null | undefined,
): Record<string, string> {
    const values: Record<string, string> = {};

    for (const field of provider.fields) {
        const given = typeof raw?.[field.name] === 'string' ? String(raw[field.name]).trim() : '';
        if (!given) {
            if (field.optional) {
                values[field.name] = field.defaultValue ?? '';
                continue;
            }
            throw new StorageEndpointError(
                `${provider.label} needs «${field.label}»`,
                'FIELD_REQUIRED',
                { provider: provider.label, field: field.name, fieldLabel: field.label },
            );
        }
        if (field.kind === 'select' && !field.options?.some(option => option.value === given)) {
            throw new StorageEndpointError(
                `«${given}» is not one of the values ${provider.label} accepts for «${field.label}»`,
                'FIELD_NOT_ALLOWED',
                { provider: provider.label, field: field.name, fieldLabel: field.label, value: given },
            );
        }
        values[field.name] = given;
    }

    return values;
}

/**
 * The endpoint for these values, checked before anybody signs a request with it.
 *
 * A field lands inside a hostname, so a value carrying a slash or a dot too many
 * would move the request to a host of the sender's choosing. Every templated
 * provider therefore says what its endpoint must end with, and a built URL that
 * does not match is refused — one check that covers the providers here and the
 * ones somebody adds later.
 *
 * `other` has no such suffix to check, and gets the destination check instead:
 * `requiresPublicRemoteMachine` decides whether a private address is allowed,
 * exactly as it does for the table's PC — a self-hoster pointing at MinIO on
 * their LAN is right, and a stranger on a shared instance is not.
 *
 * ponytail: literal-address check only, like `validateRemoteUrl`. A hostname
 * that resolves to a private address passes here and is caught by `safeFetch`
 * on the paths that use it; full DNS-rebinding defence belongs in one place for
 * the whole app, not in this function.
 */
export function storageEndpoint(
    provider: StorageProvider,
    values: Record<string, string>,
    options: { allowPrivateAddress: boolean },
): string {
    const built = provider.buildEndpoint(values);

    let parsed: URL;
    try {
        parsed = new URL(built);
    } catch {
        throw new StorageEndpointError(
            `That does not make a valid address: ${built}`,
            'ENDPOINT_INVALID',
            { address: built },
        );
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new StorageEndpointError(
            `Scheme not allowed: ${parsed.protocol} (http/https only)`,
            'ENDPOINT_SCHEME',
            { scheme: parsed.protocol },
        );
    }
    if (parsed.protocol !== 'https:' && !options.allowPrivateAddress) {
        throw new StorageEndpointError(
            'The endpoint has to be https://: the credentials and the recordings would otherwise '
            + 'cross the internet in the clear',
            'ENDPOINT_NOT_HTTPS',
        );
    }

    if (provider.hostSuffix) {
        if (!parsed.hostname.endsWith(provider.hostSuffix)) {
            throw new StorageEndpointError(
                `Those values do not produce a ${provider.label} address. Check them and try again`,
                'ENDPOINT_WRONG_HOST',
                { provider: provider.label },
            );
        }
        // A template only ever builds a bare origin. Anything else means a value
        // carried a path, a query or credentials into it.
        if (parsed.pathname !== '/' || parsed.search || parsed.username || parsed.password) {
            throw new StorageEndpointError(
                `Those values do not produce a ${provider.label} address. Check them and try again`,
                'ENDPOINT_WRONG_HOST',
                { provider: provider.label },
            );
        }
        return parsed.origin;
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, ''); // a literal IPv6 arrives in brackets
    // Only when the host **is** an address. `isBlockedAddress` answers «not
    // public» for anything `net.isIP` scores 0, which is every domain name
    // there is — so without this gate a public instance refused Wasabi, Spaces,
    // Storj and any self-hosted store reached by name. `assertPublicUrl` gates
    // the same call the same way; this one had the comment and not the guard.
    if (!options.allowPrivateAddress && net.isIP(hostname) && isBlockedAddress(hostname)) {
        throw new StorageEndpointError(
            'That address is on a private or reserved range, which this server cannot reach and must '
            + 'not try to. Give an address your storage answers on from the internet',
            'ENDPOINT_PRIVATE',
        );
    }

    return built.replace(/\/+$/, '');
}
