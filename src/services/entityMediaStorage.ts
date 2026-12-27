import { promises as fs } from 'fs';
import * as path from 'path';
import { config } from '../config';
import { assertTenantStorageReachable, resolveTenantStorage, StorageNotConfiguredError, flagTenantStorageFailure } from './tenantStorage';
import { logger } from '../utils/logger';
import type { ObjectStore } from './objectStore';
import { operatorObjectStore } from './storageAdapters/s3';
import { fallbackObjectStores } from './storageProfiles';
import { withArchiveOperation } from './archiveOperations';
import { forgetStorageObject, indexedLocations, recordStorageObject } from './storageInventory';
import { assertObjectKey, localObjectPath } from './storageObjectKey';

const log = logger('EntityMediaStorage');

/**
 * Prefixes whose second segment is the guild the object belongs to.
 *
 * The key has always been the tenant discriminator here — the erasure paths
 * sweep `media/{guildId}/` and `ai-jobs/{guildId}/` precisely because of it —
 * and under BYOB it is also what decides which bucket a request goes to. Making
 * that total, rather than true of three prefixes out of four, is what lets one
 * place do the routing instead of thirty-seven call sites carrying a guild id
 * they would each have to look up.
 */
const GUILD_SCOPED_PREFIXES = ['media', 'scenes', 'ai-jobs', 'references'];

/**
 * The guild an object key belongs to, or `undefined` for a key written before
 * the layout carried one.
 *
 * `references/{campaignId}/…` is that exception: it is the layout
 * `dataErasure.ts` already documents as a trap, and rows written under it stay
 * readable on the operator's bucket rather than being rewritten. New references
 * carry the guild like everything else.
 */
export function guildFromMediaKey(key: string): string | undefined {
    const parts = key.split('/');
    const [prefix, second] = parts;
    // Three segments, not a non-empty third one. `deleteByPrefix` asks this
    // about `media/{guildId}/` — a prefix, trailing slash and all — and the
    // stricter test answered «no guild» for every one of them, which sent the
    // whole erasure to the operator's legacy bucket and reported the deletion
    // as done. Objects that survive an erasure are the one outcome that must
    // never be rounded up to success.
    if (!GUILD_SCOPED_PREFIXES.includes(prefix) || !second || parts.length < 3) return undefined;
    // A legacy `references/{campaignId}/{scope}/…` has a numeric second segment;
    // a guild id is a Discord snowflake and never one of those in this position,
    // because a campaign id is small and sequential.
    if (prefix === 'references' && /^\d{1,9}$/.test(second)) return undefined;
    return second;
}

/**
 * Always the bytes: nothing hands the browser a store URL any more, because a
 * table's store need not be one the browser can reach. `kind` is what is left of
 * the redirect variant, kept so the callers read explicitly.
 */
export type EntityMediaReadResult = { kind: 'buffer'; body: Buffer };

const validateObjectKey = (key: string) => assertObjectKey(key, 'media');
const localPathFor = (key: string) => localObjectPath(key, config.mediaStorage.localDirectory, 'media');

/** Files under a local directory, counted so the local driver can report the same number the OCI one does. */
async function countLocalFiles(target: string): Promise<number> {
    let entries;
    try {
        entries = await fs.readdir(target, { withFileTypes: true });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // A prefix that is a single file, or one that never existed.
        if (code === 'ENOTDIR') return 1;
        if (code === 'ENOENT') return 0;
        throw error;
    }

    let count = 0;
    for (const entry of entries) {
        count += entry.isDirectory() ? await countLocalFiles(path.join(target, entry.name)) : 1;
    }
    return count;
}

/**
 * What still has to be true before this class is usable.
 *
 * It runs in the constructor, and five `@Injectable()` services build one in a
 * field initializer, so anything thrown here happens **during Nest's dependency
 * injection**: it is a boot failure, not a request failure. That is worth
 * remembering before adding a rule to it.
 *
 * `OCI_MEDIA_BUCKET_NAME` used to be one of those rules, and after BYOB it
 * cannot be. New pictures go to the bucket the table brought; the operator's
 * media bucket is a read-through for what was drawn before that, and a fresh
 * instance has none — demanding one would mean an installation that refuses to
 * start until it invents a bucket it will never write to. Its absence is
 * handled where it is read, by `readTargets` skipping a target that is not
 * there.
 *
 * The production rule stays: pictures on the local disk of a shared instance
 * are still the wrong answer, whoever owns the bucket.
 */
function assertConfigured(): void {
    const { driver } = config.mediaStorage;
    if (process.env.NODE_ENV === 'production' && driver !== 'oci') {
        throw new Error('[MediaStorage] Production requires MEDIA_STORAGE_DRIVER=oci');
    }
}

/**
 * Entity media uses the table's archive abstraction. Local storage exists only
 * for tests and explicitly opted-in development; legacy media remains readable.
 */
export class EntityMediaStorage {
    constructor() {
        assertConfigured();
    }

    /**
     * Which store an object key belongs to.
     *
     * The table's own, when the key names a guild that brought one. Otherwise
     * the operator's media bucket, which after BYOB is a **read-and-clean-up**
     * surface only: everything drawn before the cutover is still there and the
     * pictures a table already has must not disappear from their own sheets.
     *
     * `write` is the difference that matters. A write with nowhere of the
     * table's own to go is an error, never a quiet landing on the operator's
     * account — the same rule the recordings follow, for the same reason.
     */
    private targetFor(key: string, mode: 'read' | 'write'): ObjectStore {
        const guildId = guildFromMediaKey(key);
        if (guildId) {
            try {
                const storage = resolveTenantStorage(guildId, { ignoreProtection: mode === 'read' });
                return storage.objectStore;
            } catch (error) {
                if (!(error instanceof StorageNotConfiguredError) || mode === 'write') throw error;
            }
        } else if (mode === 'write') {
            throw new Error(`[MediaStorage] Key without a guild cannot be written: ${key}`);
        }

        const bucket = config.mediaStorage.bucketName;
        if (!bucket) {
            throw new StorageNotConfiguredError(guildId ?? '(chiave senza gilda)', 'not_configured');
        }
        return operatorObjectStore(bucket);
    }

    /** Every store an object could be in, the table's own first. */
    private readTargets(key: string): ObjectStore[] {
        const targets: ObjectStore[] = [];
        const guildId = guildFromMediaKey(key);
        if (guildId) {
            try {
                const storage = resolveTenantStorage(guildId, { ignoreProtection: true });
                targets.push(storage.objectStore);
            } catch (error) {
                if (!(error instanceof StorageNotConfiguredError)) throw error;
            }
            targets.push(...fallbackObjectStores(guildId));
        }
        if (config.mediaStorage.bucketName) {
            targets.push(operatorObjectStore(config.mediaStorage.bucketName));
        }
        return targets;
    }

    /** Indexed per-guild locations; the operator legacy bucket is the only unindexed compatibility target. */
    private indexedReadTargets(key: string): Array<{ store: ObjectStore; key: string }> {
        const guildId = guildFromMediaKey(key);
        const targets = guildId
            ? indexedLocations(guildId, [key]).map(location => ({ store: location.store, key: location.key }))
            : [];
        if (config.mediaStorage.bucketName) {
            targets.push({ store: operatorObjectStore(config.mediaStorage.bucketName), key });
        }
        return targets;
    }

    isEnabled(): boolean {
        return config.mediaStorage.driver !== 'disabled';
    }

    private requireEnabled(): void {
        if (!this.isEnabled()) {
            throw new Error(
                '[MediaStorage] Disabled. Configure a private OCI_MEDIA_BUCKET_NAME or opt into MEDIA_STORAGE_DRIVER=local in development.',
            );
        }
    }

    async put(key: string, body: Buffer, contentType = 'image/webp'): Promise<void> {
        return withArchiveOperation(guildFromMediaKey(key), () => this.putObject(key, body, contentType));
    }

    private async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.mediaStorage.driver === 'local') {
            const target = localPathFor(key);
            await fs.mkdir(path.dirname(target), { recursive: true });
            const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
            await fs.writeFile(temporary, body, { flag: 'wx' });
            await fs.rename(temporary, target);
            return;
        }

        const target = this.targetFor(key, 'write');
        try {
            await target.putBytes(key, body, contentType);
            const guildId = guildFromMediaKey(key);
            if (guildId) recordStorageObject(guildId, key, body.byteLength);
        }
        catch (error) {
            const guildId = guildFromMediaKey(key);
            if (guildId) flagTenantStorageFailure(guildId, error);
            throw error;
        }
    }

    /**
     * The bytes themselves, server-side.
     *
     * Distinct from `read()`, and it has to be: on the OCI driver that one hands
     * the browser a presigned URL, which is the right answer for showing a
     * picture and no answer at all for the one caller that must *hold* the
     * bytes — accepting a generated portrait, which feeds them back through the
     * very same upload path an uploaded file takes.
     */
    async getBuffer(key: string): Promise<Buffer | null> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.mediaStorage.driver === 'local') {
            try {
                return await fs.readFile(localPathFor(key));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
            }
        }

        let failure: unknown;
        for (const location of this.indexedReadTargets(key)) {
            try {
                const body = await location.store.getBytes(location.key);
                if (body) return body;
            } catch (error) {
                log.error(`Media fetch failed for ${key}`, error as Error);
                failure = error;
            }
        }
        if (failure) throw failure;
        return null;
    }

    async delete(key: string): Promise<void> {
        return withArchiveOperation(guildFromMediaKey(key), () => this.deleteObject(key));
    }

    private async deleteObject(key: string): Promise<void> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.mediaStorage.driver === 'local') {
            try {
                await fs.unlink(localPathFor(key));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            return;
        }

        const guildId = guildFromMediaKey(key);
        if (guildId) assertTenantStorageReachable(guildId);

        // Both stores: a picture drawn before the table brought its own bucket
        // still has to go when somebody deletes it.
        for (const store of this.readTargets(key)) {
            await store.remove(key);
        }
        if (guildId) forgetStorageObject(guildId, key);
    }

    /**
     * Every object under a prefix, on the **media** bucket.
     *
     * `backup.ts#deleteByPrefix` looks like it would do, and that resemblance is
     * exactly how the erasure paths came to sweep `media/{guildId}/` against
     * `OCI_BUCKET_NAME` — the recordings bucket, where no picture has ever been
     * written. A bucket is not a parameter there, so the only way to delete a
     * prefix from the right bucket is to own the loop here.
     *
     * Returns how many objects went, so a caller reporting an erasure can say
     * something true about the storage rather than only about the database.
     *
     * `writtenBefore` spares what is newer: a deletion retried days later must not
     * take the pictures of a server that has since come back.
     */
    async deleteByPrefix(prefix: string, writtenBefore?: number): Promise<number> {
        return withArchiveOperation(guildFromMediaKey(prefix), () => this.deleteObjectsByPrefix(prefix, writtenBefore));
    }

    private async deleteObjectsByPrefix(prefix: string, writtenBefore = Infinity): Promise<number> {
        this.requireEnabled();
        validateObjectKey(prefix);

        if (config.mediaStorage.driver === 'local') {
            const target = localPathFor(prefix);
            const count = await countLocalFiles(target);
            await fs.rm(target, { recursive: true, force: true });
            return count;
        }

        const guildId = guildFromMediaKey(prefix);
        if (guildId) assertTenantStorageReachable(guildId);

        // Oracle Object Storage rejects the bulk DeleteObjectsCommand ("Missing
        // required header ... Content-MD5"), so objects go one at a time.
        const CONCURRENCY = 25;
        let deleted = 0;

        try {
            for (const store of this.readTargets(prefix)) {
            let continuationToken: string | undefined = undefined;
            do {
                const response = await store.list(prefix, continuationToken);
                const keys = response.objects
                    .filter(object => (object.lastModified?.getTime() ?? 0) <= writtenBefore)
                    .map(object => object.key);

                for (let i = 0; i < keys.length; i += CONCURRENCY) {
                    const batch = keys.slice(i, i + CONCURRENCY);
                    await Promise.all(batch.map(key => store.remove(key)));
                    deleted += batch.length;
                }

                continuationToken = response.continuationToken;
            } while (continuationToken);
            }

            return deleted;
        } catch (error) {
            // Erasure has to report a partial failure — data that survives a
            // deletion is the one outcome nobody may round down to success.
            log.error(`Media prefix deletion failed for ${prefix}`, error as Error);
            throw error;
        }
    }

    async read(key: string): Promise<EntityMediaReadResult | null> {
        this.requireEnabled();
        validateObjectKey(key);
        if (config.mediaStorage.driver === 'local') {
            try {
                return { kind: 'buffer', body: await fs.readFile(localPathFor(key)) };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
            }
        }

        let failure: unknown;
        for (const location of this.indexedReadTargets(key)) {
            try {
                // Not a signed URL: it points the browser at the table's own bucket, and a
                // self-hosted store on a private network is reachable by this process and by
                // nobody else's browser — the link is valid and the portrait is a broken image.
                // Same reason the session audio is streamed rather than redirected. Pictures are
                // small enough to hand over whole, so this needs no Range.
                const body = await location.store.getBytes(location.key);
                if (!body) continue;
                return { kind: 'buffer', body };
            } catch (error) {
                log.error(`Media read failed for ${key}`, error as Error);
                failure = error;
            }
        }
        if (failure) throw failure;
        return null;
    }
}
