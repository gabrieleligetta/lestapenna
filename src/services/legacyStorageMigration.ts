import { config } from '../config';
import { operatorObjectStore } from './storageAdapters/s3';
import { copyAndVerifyObject, objectDigest } from './objectStoreTransfer';
import { withArchiveOperation } from './archiveOperations';
import { resolveTenantStorage, type TenantStorage } from './tenantStorage';

/**
 * Moving what is left of a table's data off the system bucket, in three steps.
 *
 * The steps are separate scripts on purpose. One command that copied, checked
 * and deleted was correct and unusable: the moment it finished there was
 * nothing left to look at, and the only way to gain confidence in a deletion of
 * somebody's recordings is to be able to stop before it and go and look. So:
 * copy, then verify, then purge — each runnable on its own, each idempotent,
 * and the purge re-checks every object itself so it is safe even run alone.
 *
 * This module is the part all three share. It has **no side effects at import**:
 * the scripts open the database and talk to two providers, and a test that
 * wanted to check the key arithmetic should not have to.
 */

export interface LegacyPlan {
    /** Where the objects are now: one of the operator's own buckets. */
    sourceBucket: string;
    prefixes: string[];
}

export interface LegacyObject {
    sourceBucket: string;
    key: string;
    /** Where it has to land. The same key, except for the one layout below. */
    destinationKey: string;
    size: number;
}

/**
 * Where an object has to land on the table's own bucket.
 *
 * The same key, except for the one layout that never named a guild.
 * `EntityMediaStorage` decides which bucket to look in **from the key**, so a
 * `references/{campaignId}/…` copied unchanged would be searched for on the
 * operator's bucket for ever: present, paid for, invisible — and silently, since
 * a missing picture raises nothing.
 *
 * Idempotent, and it has to be: a second pass over an object already moved must
 * agree with the first, or it files it one level deeper every time.
 */
export function destinationKey(key: string, guildId: string): string {
    const parts = key.split('/');
    if (parts[0] === 'references' && /^\d{1,9}$/.test(parts[1] ?? '')) {
        return ['references', guildId, ...parts.slice(1)].join('/');
    }
    return key;
}

/** True when moving this object also means moving the row that names it. */
export function isRenamed(key: string, guildId: string): boolean {
    return destinationKey(key, guildId) !== key;
}

/**
 * The prefixes that name this guild, on each of the two legacy buckets.
 *
 * The layouts that start at the session or the campaign are resolved from the
 * database instead — nothing in those keys says whose they are, which is the
 * reason this whole exercise needs a database at all.
 */
export function legacyPlans(guildId: string): LegacyPlan[] {
    const plans: LegacyPlan[] = [];

    if (config.oci.bucketName) {
        plans.push({
            sourceBucket: config.oci.bucketName,
            prefixes: [
                `recordings/${guildId}/`,
                `transcripts/${guildId}/`,
                `logs/${guildId}/`,
                `batch-results/${guildId}/`,
                ...sessionPrefixes(guildId),
            ],
        });
    }

    if (config.mediaStorage.bucketName) {
        plans.push({
            sourceBucket: config.mediaStorage.bucketName,
            prefixes: [
                `media/${guildId}/`,
                `scenes/${guildId}/`,
                `ai-jobs/${guildId}/`,
                `references/${guildId}/`,
                ...campaignPrefixes(guildId),
            ],
        });
    }

    return plans;
}

function sessionPrefixes(guildId: string): string[] {
    const { db } = require('../db/client') as typeof import('../db/client');
    const rows = db.prepare('SELECT session_id FROM sessions WHERE guild_id = ?')
        .all(guildId) as { session_id: string }[];
    return rows.flatMap(row => [`recordings/${row.session_id}/`, `transcripts/${row.session_id}/`]);
}

function campaignPrefixes(guildId: string): string[] {
    const { db } = require('../db/client') as typeof import('../db/client');
    const rows = db.prepare('SELECT id FROM campaigns WHERE guild_id = ?')
        .all(guildId) as { id: number }[];
    return rows.map(row => `references/${row.id}/`);
}

/** Everything still sitting on the system buckets for this table. */
export async function listLegacyObjects(guildId: string): Promise<LegacyObject[]> {
    const found: LegacyObject[] = [];
    // A key can be reached by two prefixes — `recordings/{guildId}/` and the
    // per-session one — and counting it twice would make every report lie.
    const seen = new Set<string>();

    for (const plan of legacyPlans(guildId)) {
        for (const prefix of plan.prefixes) {
            let token: string | undefined;
            do {
                const page = await operatorObjectStore(plan.sourceBucket).list(prefix, token);
                for (const object of page.objects) {
                    const id = `${plan.sourceBucket}/${object.key}`;
                    if (seen.has(id)) continue;
                    seen.add(id);
                    found.push({
                        sourceBucket: plan.sourceBucket,
                        key: object.key,
                        destinationKey: destinationKey(object.key, guildId),
                        size: object.size,
                    });
                }
                token = page.continuationToken;
            } while (token);
        }
    }

    return found;
}

/** The object's size on the table's own bucket, or `null` when it is not there. */
export async function destinationSize(
    storage: TenantStorage,
    key: string,
): Promise<number | null> {
    return (await storage.objectStore.head(key))?.size ?? null;
}

export type CheckResult =
    | { state: 'arrived' }
    | { state: 'missing' }
    | { state: 'mismatch'; found: number };

/** Purge authorization requires the bytes to agree, including equal-size corruption. */
export async function checkArrived(
    storage: TenantStorage,
    object: LegacyObject,
): Promise<CheckResult> {
    const found = await destinationSize(storage, object.destinationKey);
    if (found === null) return { state: 'missing' };
    if (found !== object.size) return { state: 'mismatch', found };
    const sourceHash = await objectDigest(operatorObjectStore(object.sourceBucket), object.key);
    const destinationHash = await objectDigest(storage.objectStore, object.destinationKey);
    if (!sourceHash || sourceHash !== destinationHash) return { state: 'mismatch', found };
    return { state: 'arrived' };
}

/**
 * Copies one object across, and points the database at it when the key changed.
 *
 * A server-side copy would be one call and cannot be used: the two buckets are
 * different accounts at different providers, so the bytes go through this
 * process. The row is repointed **after** the copy is verified and the original
 * is not touched here at all — that is the purge's job, and separating them is
 * the whole reason these are three scripts.
 */
export async function copyObject(
    storage: TenantStorage,
    object: LegacyObject,
    guildId: string,
): Promise<void> {
    await withArchiveOperation(guildId, async () => {
        await copyAndVerifyObject(operatorObjectStore(object.sourceBucket), storage.objectStore,
            object.key, object.destinationKey);
        if (isRenamed(object.key, guildId)) repointReference(object.key, object.destinationKey);
    });
}

/**
 * Points the database at the key the object now has.
 *
 * Only the reference images need it: every other layout keeps its key, and the
 * bucket is resolved from the guild when the object is read, so nothing else in
 * the database knows or cares that the bytes moved.
 */
export function repointReference(oldKey: string, newKey: string): void {
    const { db } = require('../db/client') as typeof import('../db/client');
    db.prepare('UPDATE reference_image SET object_key = ? WHERE object_key = ?').run(newKey, oldKey);
    db.prepare('UPDATE image_reference_scratch SET object_key = ? WHERE object_key = ?').run(newKey, oldKey);
}

/** Rows still naming a key that no longer holds anything: the migration's own loose ends. */
export function danglingReferences(guildId: string): string[] {
    const { db } = require('../db/client') as typeof import('../db/client');
    const rows = db.prepare(`
        SELECT object_key FROM reference_image
        WHERE campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)
        UNION
        SELECT object_key FROM image_reference_scratch
        WHERE campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)
    `).all(guildId, guildId) as { object_key: string }[];

    return rows.map(row => row.object_key).filter(key => isRenamed(key, guildId));
}

export async function deleteSource(object: LegacyObject): Promise<void> {
    await operatorObjectStore(object.sourceBucket).remove(object.key);
}

/** The table's own storage, or a refusal that says what to configure. */
export function tenantStorageOrThrow(guildId: string): TenantStorage {
    return resolveTenantStorage(guildId);
}
