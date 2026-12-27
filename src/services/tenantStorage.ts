import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { tenantAiSettingsRepository } from '../db/repositories/TenantAiSettingsRepository';
import { tenantSecretsRepository } from '../db/repositories/TenantSecretsRepository';
import { requiresPublicRemoteMachine } from '../config';
import {
    STORAGE_SECRET_KEY,
    storageEndpoint,
    storageFieldValues,
    storageProvider,
    StorageEndpointError,
    type StorageProvider,
} from './storageProviders';
import type { TenantAiSettings, TenantStorageSettings } from '../bard/ai/resolver';
import type { SecretVerifyStatus } from '../db/repositories/TenantSecretsRepository';
import { classifyStorageFailure } from './storageFailure';
import { OBJECT_STORAGE_RESOURCE, resourceProtection } from './resourceProtection';
import type { ObjectStore } from './objectStore';
import { configuredS3ObjectStore } from './storageAdapters/s3';
import type { Secret } from './secretVault';
import { resourcePolicy } from './resourcePolicy';

/** Prefix of the throwaway object the connection test writes and removes. */
const CHECK_PREFIX = '_lestapenna_connection_check_';

/**
 * The bucket a table's own bytes go to.
 *
 * This is BYOK applied to storage, and the reasoning in `bard/ai/credentials.ts`
 * transfers word for word: **from the table's own settings, and from nowhere
 * else.** There is no fallback to the operator's bucket, because a fallback the
 * code knows how to take is a way for one table's recordings to end up on
 * somebody else's account without anything flagging it — and here that somebody
 * else answers for the personal data of players they have never met.
 *
 * A table with no storage therefore gets `STORAGE_NOT_CONFIGURED`, which
 * `checkAiReadiness` turns into a refusal to start recording at all. That is the
 * honest moment to say it: the alternative is discovering it after two hours,
 * when the audio has nowhere to go.
 */

export interface TenantStorage {
    bucket: string;
    provider: StorageProvider;
    /** Provider-neutral interface consumed by archive code. */
    objectStore: ObjectStore;
    /** The endpoint actually in use, for logs and for the settings page. */
    endpoint: string;
}

export type StorageMissingReason =
    | 'not_configured'
    | 'unknown_provider'
    | 'no_secret'
    | 'undecryptable'
    | 'invalid_endpoint'
    | 'degraded';

export class StorageNotConfiguredError extends Error {
    readonly code = 'STORAGE_NOT_CONFIGURED';

    constructor(readonly guildId: string, readonly reason: StorageMissingReason, detail?: string) {
        super(
            `Nessuno storage utilizzabile per la gilda ${guildId} (${reason})`
            + (detail ? `: ${detail}` : '.'),
        );
        this.name = 'StorageNotConfiguredError';
    }
}

/**
 * One client per guild, replaced when anything it was built from changes.
 *
 * Keyed by a fingerprint of the settings rather than invalidated by hand: a
 * rotated key or a new bucket produces a different fingerprint and therefore a
 * different entry, so there is no invalidation call anybody can forget. The map
 * holds at most one entry per guild, because a new fingerprint replaces the old
 * one instead of joining it.
 */
const clients = new Map<string, { fingerprint: string; storage: TenantStorage }>();
const transientFailures = new Map<string, number[]>();

export function storageSettingsFor(guildId: string): TenantStorageSettings | undefined {
    return tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings?.storage;
}

/**
 * Whether this table could store something right now.
 *
 * Deliberately does not decrypt: readiness is asked on every `$listen` and the
 * question is whether the pieces are there, not what they say.
 */
export function hasTenantStorage(guildId: string): boolean {
    if (resourceProtection.blocksNewWork(guildId, OBJECT_STORAGE_RESOURCE)) return false;
    const settings = storageSettingsFor(guildId);
    if (!settings?.bucket || !settings.accessKeyId || !storageProvider(settings.provider)) {
        return false;
    }
    const meta = tenantSecretsRepository.getMeta({
        scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
    });
    return meta !== undefined
        && meta.verifyStatus !== 'AUTH_FAILED'
        && meta.verifyStatus !== 'UNDECRYPTABLE'
        && meta.verifyStatus !== 'BUCKET_INVALID';
}

/**
 * The tables that brought a bucket, for a job that has to visit them all.
 *
 * The janitor's cycle is this list: after BYOB there is no single bucket to
 * sweep, and a guild that never configured storage has nothing on anyone's.
 */
export function guildsWithStorage(): string[] {
    return tenantAiSettingsRepository.listScopeIds('guild').filter(hasTenantStorage);
}

/**
 * Client and bucket for this table. Throws when it has none.
 *
 * Synchronous on purpose: `better-sqlite3` reads and the SDK's constructor both
 * are, and making this async would turn every call site in `backup.ts` into one
 * more await for no gain.
 */
export function resolveTenantStorage(
    guildId: string,
    options: { ignoreProtection?: boolean } = {},
): TenantStorage {
    if (!options.ignoreProtection && resourceProtection.blocks(guildId, OBJECT_STORAGE_RESOURCE)) {
        throw new StorageNotConfiguredError(guildId, 'degraded');
    }
    const settings = storageSettingsFor(guildId);
    if (!settings?.bucket || !settings.accessKeyId) {
        throw new StorageNotConfiguredError(guildId, 'not_configured');
    }

    const provider = storageProvider(settings.provider);
    if (!provider) {
        throw new StorageNotConfiguredError(guildId, 'unknown_provider', settings.provider);
    }

    const identity = { scope: 'guild' as const, scopeId: guildId, secretKey: STORAGE_SECRET_KEY };
    const meta = tenantSecretsRepository.getMeta(identity);
    if (!meta) throw new StorageNotConfiguredError(guildId, 'no_secret');

    // `updatedAt` moves on every write of the secret, which is what makes this a
    // fingerprint of the credential without reading the credential.
    const fingerprint = [
        settings.provider,
        settings.bucket,
        settings.accessKeyId,
        JSON.stringify(settings.endpointFields ?? {}),
        meta.updatedAt,
    ].join('|');

    const cached = clients.get(guildId);
    if (cached && cached.fingerprint === fingerprint) return cached.storage;

    const secret = tenantSecretsRepository.getDecrypted({
        scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
    });
    if (!secret) throw new StorageNotConfiguredError(guildId, 'undecryptable');
    const storage = createTenantStorageForProfile(guildId, settings, secret, 'active');
    clients.set(guildId, { fingerprint, storage });
    return storage;
}

/**
 * Throws when this table has a bucket that cannot be opened — a key that no longer decrypts.
 *
 * For the erasures. Their sweeps skip a store they cannot reach, which is right for a read and
 * wrong here: they would look only at the operator's bucket, find nothing, and call it done.
 */
export function assertTenantStorageReachable(guildId: string): void {
    const settings = storageSettingsFor(guildId);
    const hasSecret = tenantSecretsRepository.getMeta({
        scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
    });
    if (settings?.bucket && settings.accessKeyId && hasSecret) {
        resolveTenantStorage(guildId, { ignoreProtection: true });
    }
}

export function createTenantStorageForProfile(
    guildId: string,
    settings: Pick<TenantStorageSettings, 'provider' | 'endpointFields' | 'bucket' | 'accessKeyId'>,
    secret: Secret,
    profileId: string,
): TenantStorage {
    const provider = storageProvider(settings.provider);
    if (!provider) throw new StorageNotConfiguredError(guildId, 'unknown_provider', settings.provider);

    let values: Record<string, string>;
    let endpoint: string;
    try {
        values = storageFieldValues(provider, settings.endpointFields);
        // Rebuilt and re-checked here rather than stored: a row edited in the
        // database must not be able to point a signed request at another host.
        endpoint = storageEndpoint(provider, values, {
            allowPrivateAddress: !requiresPublicRemoteMachine(guildId),
        });
    } catch (error) {
        const detail = error instanceof StorageEndpointError ? error.message : undefined;
        throw new StorageNotConfiguredError(guildId, 'invalid_endpoint', detail);
    }

    const objectStore = configuredS3ObjectStore({
        id: `guild:${guildId}:${profileId}`, provider: provider.id, bucket: settings.bucket, endpoint,
        config: {
        region: provider.resolveRegion(values),
        endpoint,
        credentials: {
            accessKeyId: settings.accessKeyId,
            // The one place this table's storage secret becomes a string. Kept to
            // a single expression so the audit stays a grep, as `Secret` intends.
            secretAccessKey: secret.reveal(),
        },
        forcePathStyle: provider.forcePathStyle,
        // Oracle rejects the trailing checksums recent AWS SDKs send as
        // `Content-Encoding: aws-chunked`, and it has not been the only one: the
        // same default broke R2 and B2 when it landed. WHEN_REQUIRED is correct
        // everywhere and merely conservative on the providers that cope.
        },
    });

    return {
        bucket: settings.bucket,
        provider,
        endpoint,
        objectStore,
    };
}

/**
 * Forgets the cached client for a guild.
 *
 * The fingerprint already covers every settings change, so this is for the one
 * case it cannot see: the process being told to drop a client whose credentials
 * were revoked at the provider.
 */
export function forgetTenantStorage(guildId: string): void {
    clients.delete(guildId);
}

/**
 * Opens protection after a definitive refusal, or three network failures in five minutes.
 *
 * The classification is `storageFailure.ts`'s, not a second set of regexes here.
 * It used to be its own, and it read every 403 as a revoked key — which is what
 * a Backblaze daily cap arrives as. A quota that clears itself at midnight was
 * therefore recorded as `AUTH_FAILED`, the client thrown away and an incident
 * opened telling the table to re-enter a key that was never wrong. Anything the
 * store will retry on its own — a cap, a throttle, a single network blip — is
 * not the credential's fault and must leave the secret alone.
 */
export function flagTenantStorageFailure(guildId: string, error: unknown): boolean {
    const provider = clients.get(guildId)?.storage.provider ?? { errorPolicy: 'generic-s3' as const };
    const failure = classifyStorageFailure(provider, error);
    const message = failure.detail;
    const identity = { scope: 'guild' as const, scopeId: guildId, secretKey: STORAGE_SECRET_KEY };
    const meta = tenantSecretsRepository.getMeta(identity);
    let verifyStatus: SecretVerifyStatus | null = null;
    let reason = '';

    if (failure.kind === 'authentication' || failure.kind === 'permission') {
        verifyStatus = 'AUTH_FAILED';
        reason = 'AUTH_FAILED';
    } else if (failure.kind === 'bucket_missing') {
        verifyStatus = 'BUCKET_INVALID';
        reason = 'BUCKET_INVALID';
    } else if (failure.kind === 'temporary') {
        const now = Date.now();
        const recent = [...(transientFailures.get(guildId) ?? []), now]
            .filter(at => now - at <= resourcePolicy.transientFailureWindowMs);
        transientFailures.set(guildId, recent);
        if (recent.length < resourcePolicy.transientFailureThreshold) return false;
        verifyStatus = 'UNREACHABLE';
        reason = 'UNREACHABLE_REPEATED';
    } else {
        return false;
    }

    if (meta) tenantSecretsRepository.markVerification(identity, verifyStatus, message.slice(0, 500));
    forgetTenantStorage(guildId);
    resourceProtection.openIncident(guildId, OBJECT_STORAGE_RESOURCE, reason, message, meta?.updatedBy);
    return true;
}

/**
 * Proves the table's storage works, by using it.
 *
 * A round trip rather than a probe: `HeadBucket` answers for a key that can
 * list and not write, and the first thing this software does with a bucket is
 * write to it. Small enough to cost nothing, and removed straight away — a
 * check that leaves litter behind teaches people to distrust it.
 *
 * The probe runs **from the server**, like every other credential test here:
 * the secret must never reach the browser, and a self-hosted store often sits
 * on a network the browser cannot see.
 */
export async function testTenantStorage(guildId: string): Promise<{
    status: SecretVerifyStatus;
    detail: string | null;
}> {
    let storage: TenantStorage;
    try {
        storage = resolveTenantStorage(guildId, { ignoreProtection: true });
    } catch (error) {
        if (error instanceof StorageNotConfiguredError) {
            return {
                status: error.reason === 'undecryptable' ? 'UNDECRYPTABLE' : 'AUTH_FAILED',
                detail: error.message,
            };
        }
        throw error;
    }

    const key = `${CHECK_PREFIX}${guildId}_${randomUUID()}`;
    const expected = Buffer.from('lestapenna connection check');
    try {
        await storage.objectStore.putBytes(key, expected, 'text/plain');
        const actual = await storage.objectStore.getBytes(key);
        if (!actual?.equals(expected)) throw new Error('Archive connection check returned different bytes.');
        await storage.objectStore.remove(key);
        return { status: 'OK', detail: null };
    } catch (error) {
        return classifyStorageError(error, storage.provider);
    } finally {
        // Best effort: a check object left behind is untidy, not dangerous, and
        // failing the test because the cleanup failed would report the wrong thing.
        await storage.objectStore.remove(key).catch(() => undefined);
    }
}

/**
 * How much this table is keeping, counted on its own bucket.
 *
 * It replaces a `ListBuckets` over a whole tenancy, which under BYOB would mean
 * enumerating somebody's entire account to answer a question about one bucket —
 * and would return a number that means nothing here.
 *
 * The quota it is compared against is **declared, not discovered**: no provider
 * exposes the free allowance of a plan, so the table types it and this only
 * says how close to it they are.
 */
/**
 * The sessions of this guild, whose id is the second segment of an older key.
 *
 * Two layouts live on a bucket. The newer one names the guild
 * (`recordings/<guildId>/…`); the older one names the session
 * (`recordings/<sessionId>/…`) and can only be attributed by asking the
 * database whose session that was. Anything counting or copying a table's
 * objects has to know both, and `storageMigration.ts#prefixesFor` is the other
 * caller: when these two disagree, the disagreement is silent and expensive.
 */
/**
 * Whether an object on a shared bucket is this table's.
 *
 * A bucket may be shared between two of the same person's tables, and what must
 * not be shared is the number a quota is measured against, because that number
 * drives a deletion.
 *
 * Both layouts count, and treating only the newer one as this table's was not a
 * rounding error: on the table this was found on, the page said 9 MB in 109
 * objects while the bucket held 2 GB in 204 — every raw session recording is in
 * the older shape. Three things believed the small number: the page, the quota
 * the pressure pass deletes against, and the estimate shown before a transfer
 * the table pays for.
 */
const APPLICATION_STORAGE_PREFIXES = new Set([
    'recordings', 'transcripts', 'logs', 'batch-results', 'media',
    'scenes', 'ai-jobs', 'references', 'transcription_temp', 'datasets',
]);

export function belongsToGuild(key: string, guildId: string, sessionIds: Set<string>): boolean {
    const [prefix, owner] = key.split('/');
    // A user may reuse one bucket for several guilds and for unrelated files.
    // Merely having a directory named like a guild/session must not make those
    // unrelated bytes count toward this table's quota or migration.
    return APPLICATION_STORAGE_PREFIXES.has(prefix) && (owner === guildId || sessionIds.has(owner));
}

/** The prefixes whose older shape names a session where the newer names the guild. */
const SESSION_SCOPED_PREFIXES = ['recordings', 'transcripts'];

/**
 * The key an object would have if it had been written today.
 *
 * `recordings/<sessionId>/…` became `recordings/<guildId>/<sessionId>/…` when
 * prefixes gained a guild, and both shapes still hold objects. Readers try both
 * (`backup.ts#findS3Object`), so nothing is broken by the older one — what it
 * costs is that whose an object is can only be answered by asking the database,
 * and every place that forgets to answers 200× too small.
 *
 * Idempotent on purpose: a key already carrying the guild comes back unchanged,
 * so a pass interrupted halfway agrees with itself when it is run again.
 */
export function normalizedObjectKey(key: string, guildId: string, sessionIds: Set<string>): string {
    const [prefix, second, ...rest] = key.split('/');
    if (!SESSION_SCOPED_PREFIXES.includes(prefix) || rest.length === 0) return key;
    return sessionIds.has(second) ? [prefix, guildId, second, ...rest].join('/') : key;
}

export function guildSessionIds(guildId: string): Set<string> {
    return new Set((db.prepare('SELECT session_id FROM sessions WHERE guild_id = ?')
        .all(guildId) as { session_id: string }[]).map(row => row.session_id));
}

export async function tenantStorageUsage(guildId: string): Promise<{
    bytes: number;
    objects: number;
    percentUsed: number | null;
    error: string | null;
}> {
    const empty = { bytes: 0, objects: 0, percentUsed: null };

    let storage: TenantStorage;
    try {
        storage = resolveTenantStorage(guildId);
    } catch (error) {
        return { ...empty, error: (error as Error).message };
    }

    let bytes = 0;
    let objects = 0;
    let token: string | undefined;
    const sessions = guildSessionIds(guildId);

    try {
        do {
            const page = await storage.objectStore.list('', token);
            for (const object of page.objects) {
                if (!belongsToGuild(object.key, guildId, sessions)) continue;
                bytes += object.size;
                objects++;
            }
            token = page.continuationToken;
        } while (token);
    } catch (error) {
        // Reported as a failure, never as «empty»: the janitor decides whether to
        // delete from this number, and an error read as zero would mean it never
        // cleans a bucket it cannot see.
        return { ...empty, error: classifyStorageError(error, storage.provider).detail };
    }

    const quotaGb = storageSettingsFor(guildId)?.janitor?.quotaGb;
    const percentUsed = quotaGb && quotaGb > 0
        ? (bytes / (quotaGb * 1024 ** 3)) * 100
        : null;

    return { bytes, objects, percentUsed, error: null };
}

/**
 * What the provider's refusal actually means, for a check somebody is watching.
 *
 * The split that earns its keep is bucket from credential: a mistyped bucket
 * name answers with a permission error, and reporting that as «authentication
 * failed» sends somebody to regenerate a key that was right all along — the
 * same mistake `QUOTA_EXHAUSTED` exists to avoid one layer up.
 *
 * It used to do that reading with a second set of regexes, private to this
 * file, and the second set did not know what `storageFailure.ts` knows: that a
 * Backblaze free tier answers an exhausted daily counter with a 403. So a table
 * that pressed «test connection» on a capped evening was told its bucket was
 * invalid, that verdict went into `verify_status`, and `hasTenantStorage` read
 * it back and refused to record — over a counter that cleared at midnight and a
 * bucket that was never wrong. One classifier now, and a cap reports as a wait.
 */
function classifyStorageError(
    error: unknown,
    provider?: StorageProvider,
): { status: SecretVerifyStatus; detail: string | null } {
    const failure = classifyStorageFailure(provider ?? { errorPolicy: 'generic-s3' }, error);
    const detail = failure.detail.slice(0, 300) || null;

    switch (failure.kind) {
        case 'authentication':
            return { status: 'AUTH_FAILED', detail };
        case 'bucket_missing':
            return { status: 'BUCKET_INVALID', detail };
        // A permission error is the mistyped-bucket case above far more often
        // than it is a revoked key, which is why it does not read AUTH_FAILED.
        case 'permission':
            return { status: 'BUCKET_INVALID', detail };
        // Nothing here is the credential's fault and nothing here is permanent:
        // a cap, a throttle, a blip, a bucket that is simply full. Reporting
        // them as unreachable keeps `hasTenantStorage` from latching on a
        // verdict that tonight disproves.
        default:
            return { status: 'UNREACHABLE', detail };
    }
}
