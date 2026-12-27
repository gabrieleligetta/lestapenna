import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { isRawSegmentKey } from './segmentSink';
import { flagTenantStorageFailure, resolveTenantStorage, assertTenantStorageReachable, StorageNotConfiguredError } from './tenantStorage';
import { withRetry } from '../utils/retry';
import { isStudyGuild } from '../utils/guildAccess';
import { logger } from '../utils/logger';
import type { ObjectRange, ObjectStore } from './objectStore';
import { operatorObjectStore } from './storageAdapters/s3';
export { getS3Client } from './storageAdapters/s3';
import { fallbackObjectStores, storageProfiles } from './storageProfiles';
import { storageProvider } from './storageProviders';
import { classifyStorageFailure, nextStorageRetryAt } from './storageFailure';
import { withArchiveOperation } from './archiveOperations';
import { OBJECT_STORAGE_RESOURCE, resourceProtection } from './resourceProtection';
import { forgetStorageObject, indexedLocations, recordStorageObject } from './storageInventory';

const log = logger('Custode');

const MAX_CONCURRENT_UPLOADS = config.audioPipeline.uploadConcurrency;
let activeUploads = 0;
const uploadWaiters: Array<() => void> = [];

async function withUploadSlot<T>(work: () => Promise<T>): Promise<T> {
    if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
        await new Promise<void>(resolve => uploadWaiters.push(resolve));
    }
    activeUploads++;
    try {
        return await work();
    } finally {
        activeUploads--;
        uploadWaiters.shift()?.();
    }
}

/**
 * The operator's own client, for the operator's own objects.
 *
 * After BYOB it is no longer where a table's recordings go: those live on
 * storage the table brought, resolved per guild by `tenantStorage.ts`. What is
 * left here is what genuinely belongs to whoever runs the instance — the bug
 * reports, the database snapshots — plus read-only access to objects written
 * before a table brought its own bucket. See `legacyTarget`.
 */
export const getBucketName = () => config.oci.bucketName;

/** A client and the bucket to use it against. */
type StorageTarget = ObjectStore;

/**
 * Where this session's files belong: the table's own store, and nowhere else.
 *
 * Throws when the table has none. That is deliberate and it is the same
 * argument `bard/ai/credentials.ts` makes about keys — a fallback the code
 * knows how to take is a way for one table's recordings to end up on somebody
 * else's account, and here that somebody else answers for the personal data of
 * players they have never met. `checkAiReadiness` is what keeps this from ever
 * being reached mid-session: `$listen` refuses before recording, when the only
 * thing lost is a second.
 */
function tenantTarget(sessionId?: string, guildId?: string, readOnly = false): StorageTarget {
    const guild = guildId ?? resolveGuildId(sessionId);
    if (!guild) {
        throw new StorageNotConfiguredError(sessionId ?? '(sessione ignota)', 'not_configured');
    }
    const storage = resolveTenantStorage(guild, { ignoreProtection: readOnly });
    return storage.objectStore;
}

/**
 * The operator's bucket, **for reading only**.
 *
 * Everything recorded before a table connected its own storage is still there,
 * and it is the operator's to hand back rather than to hide: a session archived
 * the day before the switch has to stay playable. Writes never come here — they
 * would rebuild exactly the arrangement BYOB exists to end.
 *
 * ponytail: read-through for objects older than the cutover. It expires by
 * itself, since raw audio is pruned by retention; remove it once the media is
 * migrated too.
 */
function legacyTarget(): StorageTarget | null {
    const bucket = config.oci.bucketName;
    if (!bucket) return null;
    return operatorObjectStore(bucket);
}

/** Where to look for something, newest arrangement first. */
function readTargets(sessionId?: string, guildId?: string): StorageTarget[] {
    const targets: StorageTarget[] = [];
    const guild = guildId ?? resolveGuildId(sessionId);
    try {
        targets.push(tenantTarget(sessionId, guild, true));
    } catch (err) {
        if (!(err instanceof StorageNotConfiguredError)) throw err;
        // A table with no storage of its own can still have a past on the
        // operator's bucket, and that past is what this list is for.
    }
    if (guild) targets.push(...fallbackObjectStores(guild));
    const legacy = legacyTarget();
    if (legacy) targets.push(legacy);
    return targets;
}

/**
 * Stores that have answered «cap exceeded», and when it is worth asking again.
 *
 * A cap is the one refusal that gets worse the more you ignore it. The probe
 * asks up to three keys per store, so a session being read through a capped
 * bucket spends three billable calls per lookup to be told three times that the
 * quota is spent — and on Backblaze the Class B cap is *itself* counted in
 * HEADs, so the requests investigating the outage are what keep extending it.
 * Once a store says so, stop asking it until the reset and read from wherever
 * else the object is.
 */
const cappedStores = new Map<string, number>();

function storeIsCapped(target: StorageTarget, now = Date.now()): boolean {
    const until = cappedStores.get(target.id);
    if (until === undefined) return false;
    if (until > now) return true;
    cappedStores.delete(target.id);
    return false;
}

/**
 * What a refused read means, in the vocabulary the write path already speaks.
 *
 * Reads used to swallow every error and answer `false`, which turned a spent
 * quota into «the file is not there» — the one answer that is both wrong and
 * plausible, and that the caller has no way to tell from a genuine absence.
 */
function noteReadRefusal(target: StorageTarget, error: unknown, guildId?: string): void {
    const errorPolicy = storageProvider(target.provider)?.errorPolicy ?? 'generic-s3';
    const failure = classifyStorageFailure({ errorPolicy }, error);
    if (failure.kind !== 'daily_cap' && failure.kind !== 'capacity') return;

    const until = failure.kind === 'daily_cap'
        ? nextStorageRetryAt(failure, 1, { baseMs: 60_000, maxMs: 60_000, jitter: 0, errorPolicy })
        : Date.now() + 3_600_000;
    cappedStores.set(target.id, until);
    log.warn(
        `${target.container}: ${failure.kind} (${failure.detail}). `
        + `Reads skip this store until ${new Date(until).toISOString()}.`,
    );
    if (guildId) {
        resourceProtection.openIncident(guildId, OBJECT_STORAGE_RESOURCE, failure.kind, failure.detail);
    }
}

async function headExists(target: StorageTarget, key: string, guildId?: string): Promise<boolean> {
    try {
        return await target.has(key);
    } catch (err: any) {
        noteReadRefusal(target, err, guildId);
        log.error(`Errore verifica existence per ${key} su ${target.container}`, err);
        return false;
    }
}

/**
 * Resolve the guildId for a session from DB (lazy, cached per-call).
 * Returns undefined if DB module not loaded yet or session not found.
 */
function resolveGuildId(sessionId?: string): string | undefined {
    if (!sessionId) return undefined;
    try {
        // Dynamic import to avoid circular dependency at module load time
        const { getSessionGuildId } = require('../db');
        return getSessionGuildId(sessionId);
    } catch {
        return undefined;
    }
}

/**
 * Utility to get the preferred S3 key.
 * New structure: recordings/{guildId}/{sessionId}/{fileName}
 * Fallback when guildId is unavailable: recordings/{sessionId}/{fileName}
 */
export function archiveRecordingKey(fileName: string, sessionId?: string, guildId?: string): string {
    if (sessionId && guildId) {
        return `recordings/${guildId}/${sessionId}/${fileName}`;
    }
    if (sessionId) {
        // Try to resolve guildId from DB
        const resolved = resolveGuildId(sessionId);
        if (resolved) {
            return `recordings/${resolved}/${sessionId}/${fileName}`;
        }
        return `recordings/${sessionId}/${fileName}`;
    }
    return `recordings/${fileName}`;
}

/**
 * Where a session's transcripts go.
 *
 * Guild first, like every other prefix. Two tables may point at the same
 * bucket — one person running three servers on one storage account is the
 * obvious case — and a prefix that starts at the session belongs to nobody in
 * particular: the janitor lists by prefix, and so does erasure.
 *
 * Falls back to the old shape only when the guild cannot be resolved, which
 * after BYOB means a write that is about to fail anyway.
 */
export function transcriptKey(sessionId: string, fileName: string): string {
    const guildId = resolveGuildId(sessionId);
    return guildId
        ? `transcripts/${guildId}/${sessionId}/${fileName}`
        : `transcripts/${sessionId}/${fileName}`;
}

/** Where a session's run metrics go. Same reasoning as {@link transcriptKey}. */
export function logsKey(sessionId: string, fileName: string): string {
    const guildId = resolveGuildId(sessionId);
    return guildId ? `logs/${guildId}/${fileName}` : `logs/${fileName}`;
}

/**
 * Whether an object under a table's bucket is that table's, by its key alone.
 *
 * The claim this used to make — «every prefix this software writes names the
 * guild in its second segment» — is not true of what is already on the buckets:
 * `recordings/<sessionId>/…` and `transcripts/<sessionId>/…` predate that rule
 * and hold, on the table this was measured on, 2 GB of the 2.02 GB there.
 *
 * So this answers for the newer layout only, and nothing in the application
 * uses it — its callers are its own tests. Anything deciding a quota, a count
 * or a deletion must use `tenantStorage.ts#belongsToGuild`, which is given the
 * table's session ids and therefore answers for both layouts.
 */
export function objectBelongsToGuild(key: string, guildId: string): boolean {
    return key.split('/')[1] === guildId;
}

/**
 * The object's actual home: which store, which bucket, which key.
 *
 * Three key layouts have existed and all three still have objects under them,
 * so the lookup was always a sequence of probes. BYOB adds a second axis: the
 * table's own store first, the operator's bucket after, because that is where
 * anything recorded before the cutover still lives. Returning the target rather
 * than the key alone is what lets the caller read from wherever it actually is
 * without having to ask again.
 */
interface ObjectLocation {
    store: StorageTarget;
    key: string;
}

/**
 * Where an object was last found.
 *
 * The probe costs up to three HEADs per store, and a HEAD is billable on the
 * providers a table is likely to pick — on Backblaze it is a Class B
 * transaction against a free cap of 2 500 a day. Every `Range` the player asks
 * for used to pay the whole sequence again for a file that had not moved since
 * the previous request.
 *
 * Only hits are cached, and deliberately: a miss is precisely what the next
 * upload is about to change, and caching it would make `uploadFile` skip an
 * object that had just appeared. The TTL is what keeps a deletion performed
 * somewhere else — another process, a console — from staying invisible.
 */
const FOUND_LOCATION_TTL_MS = 5 * 60_000;
const foundLocations = new Map<string, { at: number; location: ObjectLocation }>();

const locationCacheKey = (fileName: string, sessionId?: string, guildId?: string) =>
    `${guildId ?? ''}|${sessionId ?? ''}|${fileName}`;

/** Drops what an upload or a delete has just made stale. */
function forgetObjectLocation(fileName: string, sessionId?: string, guildId?: string): void {
    foundLocations.delete(locationCacheKey(fileName, sessionId, guildId));
}

async function findS3Object(
    fileName: string,
    sessionId?: string,
    guildId?: string,
): Promise<ObjectLocation | null> {
    const cacheKey = locationCacheKey(fileName, sessionId, guildId);
    const cached = foundLocations.get(cacheKey);
    if (cached && Date.now() - cached.at <= FOUND_LOCATION_TTL_MS) return cached.location;

    const candidates: string[] = [];

    const guild = guildId ?? resolveGuildId(sessionId);

    if (fileName.includes('/')) {
        // Already a full key (transcripts/…, logs/…, batch-results/…). A key
        // whose second segment is the session — the layout everything used
        // before the prefixes gained a guild — also gets its guild-scoped form,
        // so a reader can keep asking with the key it has always used while the
        // writers move underneath it.
        const [prefix, second, ...rest] = fileName.split('/');
        if (guild && rest.length > 0 && second === sessionId) {
            candidates.push([prefix, guild, second, ...rest].join('/'));
        }
        candidates.push(fileName);
    } else {
        if (sessionId) {
            if (guild) candidates.push(`recordings/${guild}/${sessionId}/${fileName}`);
            candidates.push(`recordings/${sessionId}/${fileName}`);
        }
        candidates.push(`recordings/${fileName}`);
    }

    if (guild) {
        const indexed = indexedLocations(guild, candidates).find(location => !storeIsCapped(location.store));
        if (indexed) {
            const location = { store: indexed.store, key: indexed.key };
            if (foundLocations.size > 2_000) foundLocations.clear();
            foundLocations.set(cacheKey, { at: Date.now(), location });
            return location;
        }
    }

    // The operator's pre-BYOB bucket has no per-guild profile and therefore no
    // inventory. It is the sole compatibility probe left in the read path.
    const legacy = legacyTarget();
    if (legacy) for (const key of candidates) {
        if (storeIsCapped(legacy)) break;
        if (await headExists(legacy, key, guild)) return { store: legacy, key };
    }

    return null;
}

/**
 * How big the archived copy is, or null when there is none.
 *
 * The question a regeneration has to ask before it uploads: what is already
 * there, and is what I am about to write worse than it?
 */
export async function archivedObjectSize(
    fileNameOrKey: string,
    sessionId?: string,
    guildId?: string,
): Promise<number | null> {
    const found = await findS3Object(fileNameOrKey, sessionId, guildId);
    if (!found) return null;
    return (await found.store.head(found.key))?.size ?? null;
}

/**
 * Checks whether a downloadable object exists without minting a signed URL.
 *
 * Full keys are checked exactly. Bare filenames retain the tenant/session/
 * legacy lookup used by the existing download helpers.
 */
export async function cloudObjectExists(
    fileNameOrKey: string,
    sessionId?: string,
    guildId?: string,
): Promise<boolean> {
    return (await findS3Object(fileNameOrKey, sessionId, guildId)) !== null;
}

/**
 * Uploads a file to the session owner's configured archive, only when it is not already there.
 */
export function uploadToArchive(
    filePath: string,
    fileName: string,
    sessionId?: string,
    customKey?: string,
    guildId?: string,
): Promise<string | null> {
    return withArchiveOperation(guildId ?? resolveGuildId(sessionId), () =>
        uploadFile(filePath, fileName, sessionId, customKey, guildId));
}

/** Compatibility for existing integrations; new code uses the archive API. */
export const uploadToOracle = uploadToArchive;

async function uploadFile(
    filePath: string,
    fileName: string,
    sessionId?: string,
    customKey?: string,
    guildId?: string,
): Promise<string | null> {
    try {
        // 1. Check whether the file already exists in the Cloud (in any location)
        // When customKey is supplied we skip the "smart" existence check and trust it
        if (!customKey) {
            const existing = await findS3Object(fileName, sessionId, guildId);
            if (existing) {
                log.info(`Salto upload, file già presente: ${existing.key}`);
                return fileName;
            }
        }

        // 2. Check whether the local file exists
        if (!fs.existsSync(filePath)) {
            log.error(`Impossibile caricare: file locale non trovato ${filePath}`);
            return null;
        }

        // Writes only ever go to the table's own store. Resolved before the
        // stream is opened so a table without storage fails here, loudly, rather
        // than halfway through a file.
        const target = tenantTarget(sessionId, guildId);
        const targetKey = customKey ? customKey : archiveRecordingKey(fileName, sessionId, guildId);
        // Determine the content type from the extension
        const extension = path.extname(fileName).toLowerCase();
        const contentType = extension === '.ogg' ? 'audio/ogg' :
            extension === '.mp3' ? 'audio/mpeg' :
                extension === '.flac' ? 'audio/flac' :
                    extension === '.gz' ? 'application/gzip' :
                    extension === '.json' ? 'application/json' :
                        extension === '.txt' ? 'text/plain' :
                            'audio/x-pcm';

        await withUploadSlot(async () => {
            // The adapter creates a fresh stream per retry and declares its size.
            await withRetry(
                () => target.putFile(targetKey, filePath, contentType),
                3,
                1000,
                `upload ${targetKey}`,
            );
        });
        // A write can land on a different store than the copy a reader found
        // before it: keeping the old location would keep serving the old copy.
        forgetObjectLocation(fileName, sessionId, guildId);
        const ownerGuild = guildId ?? resolveGuildId(sessionId);
        if (ownerGuild) recordStorageObject(ownerGuild, targetKey, fs.statSync(filePath).size);
        log.info(`Backup completato su ${target.container}: ${targetKey}`);

        return fileName;
    } catch (err) {
        const guild = guildId ?? resolveGuildId(sessionId);
        if (err instanceof StorageNotConfiguredError && err.reason === 'degraded') throw err;
        if (guild && flagTenantStorageFailure(guild, err)) {
            throw new StorageNotConfiguredError(guild, 'degraded');
        }
        log.error(`Errore upload nello storage configurato per ${fileName}`, err as Error);
        return null;
    }
}

/**
 * Deletes a file from the configured archive.
 * It looks for the file in both the session and the legacy path and removes it.
 */
export function deleteFromArchive(fileName: string, sessionId?: string, guildId?: string): Promise<boolean> {
    return withArchiveOperation(guildId ?? resolveGuildId(sessionId), () => deleteArchiveObject(fileName, sessionId, guildId));
}

export const deleteFromOracle = deleteFromArchive;

/**
 * Copies a fragment's audio into the hallucination dataset before a verdict lets it go.
 *
 * `datasets/{guild}/hallucination/{session}/{file}`: outside `recordings/`, so neither
 * the retention pass nor a delete touches it, and guild-first like every other prefix,
 * so it counts toward the table's quota and leaves with the table on erasure.
 * Only on the servers of the study; elsewhere there is nothing to keep, which is a success.
 * Best effort: a failed copy is logged and never blocks the reader's delete.
 */
export function copyToHallucinationDataset(fileName: string, sessionId: string): Promise<boolean> {
    const guildId = resolveGuildId(sessionId);
    if (!isStudyGuild(guildId)) return Promise.resolve(true);
    return withArchiveOperation(guildId, async () => {
        try {
            const found = await findS3Object(fileName, sessionId, guildId);
            const bytes = found ? await found.store.getBytes(found.key) : null;
            if (!bytes || !guildId) return false;
            const key = `datasets/${guildId}/hallucination/${sessionId}/${fileName}`;
            await tenantTarget(sessionId, guildId).putBytes(key, bytes);
            recordStorageObject(guildId, key, bytes.length);
            return true;
        } catch (err) {
            log.error(`Copia nel dataset allucinazioni fallita per ${fileName}`, err as Error);
            return false;
        }
    });
}

async function deleteArchiveObject(
    fileName: string,
    sessionId?: string,
    guildId?: string,
): Promise<boolean> {
    try {
        // Deleted where it actually is, which may be the operator's bucket for
        // anything older than the cutover: deleting only from the table's own
        // store would report success over a file that survives.
        const found = await findS3Object(fileName, sessionId, guildId);
        const location = found ?? {
            store: tenantTarget(sessionId, guildId),
            key: archiveRecordingKey(fileName, sessionId, guildId),
        };

        await withRetry(() => location.store.remove(location.key), 3, 1000, `delete ${location.key}`);
        forgetObjectLocation(fileName, sessionId, guildId);
        const ownerGuild = guildId ?? resolveGuildId(sessionId);
        if (ownerGuild) forgetStorageObject(ownerGuild, location.key);

        log.info(`Eliminato da ${location.store.container}: ${location.key}`);
        return true;
    } catch (err: any) {
        // Ignore 404s on deletion
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
            return true;
        }
        log.error(`Errore eliminazione ${fileName}`, err);
        return false;
    }
}

/**
 * Downloads a file from the configured archive into the local directory.
 */
export const downloadFromOracle = downloadFromArchive;

export async function downloadFromArchive(
    fileName: string,
    localPath: string,
    sessionId?: string,
    guildId?: string,
): Promise<boolean> {
    try {
        const found = await findS3Object(fileName, sessionId, guildId);
        if (!found) {
            log.error(`File non trovato nel Cloud (né in sessione né legacy): ${fileName}`);
            return false;
        }

        const stream = await withRetry(
            () => found.store.getStream(found.key), 3, 1000, `download ${found.key}`,
        );

        if (stream) {
            // Make sure the directory exists
            const dir = path.dirname(localPath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }

            const fileStream = fs.createWriteStream(localPath);

            return new Promise((resolve, reject) => {
                const cleanup = () => {
                    try { stream.destroy(); } catch {}
                    try { fileStream.destroy(); } catch {}
                };

                stream.on('error', (err) => {
                    log.error(`Errore lettura stream S3 ${fileName}`, err);
                    cleanup();
                    reject(err);
                });

                fileStream.on('error', (err) => {
                    log.error(`Errore scrittura file locale ${fileName}`, err);
                    cleanup();
                    // Remove partially written file
                    try { fs.unlinkSync(localPath); } catch {}
                    reject(err);
                });

                stream.pipe(fileStream)
                    .on('finish', () => {
                        log.info(`File ripristinato dallo storage configurato: ${fileName}`);
                        resolve(true);
                    });
            });
        }
        return false;
    } catch (err: any) {
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
            log.error(`File non trovato nel Cloud: ${fileName}`);
        } else {
            log.error(`Errore download dallo storage configurato per ${fileName}`, err);
        }
        return false;
    }
}

/**
 * Generates a signed URL (Pre-Authenticated Request) to download a file.
 * The URL expires after the given time (default 1 hour).
 */
export async function getPresignedUrl(
    fileNameOrKey: string,
    sessionId?: string,
    expiresInSeconds: number = 3600,
    guildId?: string,
): Promise<string | null> {
    try {
        // A signed URL for a GetObject is only worth minting over an object that
        // exists — otherwise the link 404s in somebody's inbox — so this is the
        // same lookup as a download, and it is what decides which store signs.
        const found = await findS3Object(fileNameOrKey, sessionId, guildId);
        if (!found) return null;

        const url = await found.store.signedGetUrl(found.key, expiresInSeconds);
        log.info(`URL generato per ${found.key} (valido ${expiresInSeconds}s)`);
        return url;

    } catch (err) {
        log.error(`Errore URL firmato per ${fileNameOrKey}`, err as Error);
        return null;
    }
}

/**
 * The object's bytes, served by us instead of by the store.
 *
 * `getPresignedUrl` sends the browser straight at the table's own bucket, which
 * only works when that bucket answers on the public internet. A self-hosted
 * store on a private network — Garage on a tailnet — is reachable by this
 * process and by nobody else's browser: the signed URL is valid and the page
 * still cannot play a note, which is also why the CSP host list can never be
 * enough on its own. So audio comes through here, `Range` and all, so the
 * player can seek inside a stem without downloading the whole session.
 */
export async function getObjectRange(
    fileNameOrKey: string,
    sessionId?: string,
    range?: string,
    guildId?: string,
): Promise<ObjectRange | null> {
    const found = await findS3Object(fileNameOrKey, sessionId, guildId);
    if (!found) return null;
    return found.store.getRange(found.key, range);
}

/** New Opus master first, then the immutable MP3 layout used by old sessions. */
export const sessionMasterNames = (sessionId: string): readonly string[] => [
    `session_${sessionId}_master.ogg`,
    `session_${sessionId}_master.mp3`,
];

export async function getSessionMasterRange(
    sessionId: string,
    range?: string,
    guildId?: string,
): Promise<ObjectRange | null> {
    for (const name of sessionMasterNames(sessionId)) {
        const found = await findS3Object(name, sessionId, guildId);
        if (found) {
            const response = await found.store.getRange(found.key, range);
            return response ? { ...response, fileName: path.basename(found.key) } : null;
        }
    }
    return null;
}

export async function sessionMasterExists(sessionId: string, guildId?: string): Promise<boolean> {
    for (const name of sessionMasterNames(sessionId)) {
        if (await findS3Object(name, sessionId, guildId)) return true;
    }
    return false;
}

/**
 * Basenames archived for a session across the active, fallback and legacy
 * stores. A migration must not make a healthy old object look missing merely
 * because the active profile changed.
 *
 * Errors intentionally propagate: callers that report loss must distinguish
 * "not present" from "the archive could not be inspected".
 */
export async function archivedRecordingSizes(
    sessionId: string,
    guildId?: string,
): Promise<Map<string, Set<number>>> {
    const guild = guildId ?? resolveGuildId(sessionId);
    const targets = readTargets(sessionId, guild);
    if (targets.length === 0) {
        throw new StorageNotConfiguredError(guild ?? sessionId, 'not_configured');
    }
    const sizes = new Map<string, Set<number>>();
    const prefixes = guild
        ? [`recordings/${guild}/${sessionId}/`, `recordings/${sessionId}/`]
        : [`recordings/${sessionId}/`];
    const seen = new Set<string>();
    for (const store of targets) {
        if (seen.has(store.id)) continue;
        seen.add(store.id);
        for (const prefix of prefixes) {
            let continuationToken: string | undefined;
            do {
                const page = await store.list(prefix, continuationToken);
                for (const object of page.objects) {
                    const name = path.basename(object.key);
                    const known = sizes.get(name);
                    if (known) known.add(object.size); else sizes.set(name, new Set([object.size]));
                }
                continuationToken = page.continuationToken;
            } while (continuationToken);
        }
    }
    return sizes;
}

export async function archivedRecordingNames(sessionId: string, guildId?: string): Promise<Set<string>> {
    return new Set((await archivedRecordingSizes(sessionId, guildId)).keys());
}

/**
 * How much a table is keeping, and how close to what it declared.
 *
 * What used to be here ran `ListBuckets` over the whole tenancy and compared
 * the sum with Oracle's 10 GB free tier, hardcoded. Under BYOB that would mean
 * enumerating somebody's entire account to answer a question about one bucket,
 * and returning a number that means nothing here. It lives in
 * `tenantStorage.ts#tenantStorageUsage` now, counted on the one bucket that is
 * actually ours to ask about.
 */

/**
 * A raw per-speaker stem, not a whole-session archive.
 *
 * `.flac` is unambiguous — `recorder.ts` has exactly one place that names a
 * stem and it has always been `.flac`. `.mp3` stems only exist as history
 * from before that: sessions recorded before the format switch. Matching
 * them too (excluding the two whole-session names explicitly) is what lets
 * retention actually clean those up instead of letting them sit forever —
 * a blind `.endsWith('.mp3')` would delete `_master.mp3`/`_full.mp3` right
 * along with them, which is exactly the file this whole retention pass
 * exists to keep.
 */
const isRawStemKey = isRawSegmentKey;

export async function deleteRawSessionFiles(sessionId: string, guildId?: string): Promise<number> {
    const guild = guildId ?? resolveGuildId(sessionId);
    if (guild && resourceProtection.activeChanges(guild).some(change => change.resource === OBJECT_STORAGE_RESOURCE)) return 0;
    return withArchiveOperation(guild, () => deleteRawFiles(sessionId, guild));
}

async function deleteRawFiles(sessionId: string, guildId?: string): Promise<number> {
    let deletedCount = 0;

    // Build list of prefixes to scan (tenant path + legacy path)
    const prefixes: string[] = [];
    const guild = guildId ?? resolveGuildId(sessionId);
    if (guild) {
        prefixes.push(`recordings/${guild}/${sessionId}/`);
    }
    prefixes.push(`recordings/${sessionId}/`);

    log.info(`Pulizia file RAW per sessione ${sessionId}...`);

    // Both stores: stems recorded before the table brought its own bucket are
    // still the ones retention exists to remove, and skipping them would keep
    // exactly the audio this pass is about.
    const fallbackIds = new Set(guild ? fallbackObjectStores(guild).map(store => store.id) : []);
    const targets = readTargets(sessionId, guild).filter(store => !fallbackIds.has(store.id));

    try {
        for (const store of targets) {
        for (const prefix of prefixes) {
            let continuationToken: string | undefined = undefined;
            do {
                const response = await store.list(prefix, continuationToken);

                if (response.objects.length > 0) {
                    const objectsToDelete = response.objects
                        .filter(obj => isRawStemKey(obj.key))
                        .map(obj => obj.key);

                    if (objectsToDelete.length > 0) {
                        for (let i = 0; i < objectsToDelete.length; i += 1000) {
                            const batch = objectsToDelete.slice(i, i + 1000);
                            await Promise.all(batch.map(key => store.remove(key)));
                            deletedCount += batch.length;
                        }
                    }
                }
                continuationToken = response.continuationToken;
            } while (continuationToken);
        }
        }

        log.info(`Eliminati ${deletedCount} file RAW (.flac) per sessione ${sessionId}.`);
        return deletedCount;

    } catch (err: any) {
        log.error(`Errore pulizia RAW sessione ${sessionId}`, err);
        return 0;
    }
}

/**
 * Deletes every object under a prefix, optionally filtered.
 *
 * The generic counterpart of {@link deleteRawSessionFiles}: erasing a guild or a
 * campaign has to sweep several prefixes whose layout is not uniform (raw audio
 * is under `recordings/{guildId}/{sessionId}/`, masters and transcripts only
 * under `recordings/{sessionId}/` and `transcripts/{sessionId}/`), and each of
 * them would otherwise grow its own copy of this loop.
 *
 * `keep` lets a caller spare part of the prefix — retention passes the object's
 * age, erasure passes nothing and takes everything.
 *
 * Note: Oracle Object Storage rejects DeleteObjectsCommand (bulk) with
 * "Missing required header for this request: Content-MD5 ...", so objects are
 * deleted one at a time with limited concurrency.
 */
export async function deleteByPrefix(
    guildId: string | undefined,
    prefix: string,
    keep?: (key: string, lastModified?: Date) => boolean,
): Promise<number> {
    return withArchiveOperation(guildId, () => deleteArchivePrefix(guildId, prefix, keep));
}

/**
 * Every store an erasure has to reach.
 *
 * `readTargets` skips a table's bucket it cannot open, which is right for reading and wrong
 * here: with a key that no longer decrypts, the sweep would run on the operator's bucket
 * alone, find nothing, and call that a deletion.
 */
function erasureTargets(guildId: string | undefined): StorageTarget[] {
    if (guildId) assertTenantStorageReachable(guildId);
    const targets = readTargets(undefined, guildId);
    // A table that never connected a bucket has nothing anywhere: there is nothing to owe.
    if (targets.length === 0 && !(guildId && storageProfiles.forGuild(guildId).length === 0)) {
        throw new StorageNotConfiguredError(guildId ?? '(gilda ignota)', 'not_configured');
    }
    return targets;
}

/**
 * Edits the transcripts under a prefix in place, on every store that has them.
 *
 * Not the narrative summary: it is the table's shared account, and no line of it is anyone's.
 */
export async function rewriteTranscripts(
    guildId: string | undefined,
    prefix: string,
    edit: (text: string) => string,
): Promise<void> {
    await withArchiveOperation(guildId, async () => {
        for (const store of erasureTargets(guildId)) {
            let continuationToken: string | undefined = undefined;
            do {
                const page = await store.list(prefix, continuationToken);
                for (const { key } of page.objects) {
                    if (!/\/transcript_\w+\.txt$/.test(key)) continue;
                    const before = (await store.getBytes(key))?.toString('utf-8');
                    if (before === undefined) continue;
                    const after = edit(before);
                    if (after === before) continue;
                    await store.putBytes(key, Buffer.from(after, 'utf-8'), 'text/plain; charset=utf-8');
                }
                continuationToken = page.continuationToken;
            } while (continuationToken);
        }
    });
}

async function deleteArchivePrefix(
    guildId: string | undefined,
    prefix: string,
    keep?: (key: string, lastModified?: Date) => boolean,
): Promise<number> {
    const CONCURRENCY = 25;
    let deletedCount = 0;

    // Erasure has to reach both stores. A guild that migrated mid-life has its
    // older sessions on the operator's bucket, and a sweep that skipped them
    // would report a deletion that did not happen — the one direction this must
    // never get wrong.
    //
    // `guildId` is optional because a campaign whose guild row is already gone
    // still has objects to erase; with none, only the operator's bucket can be
    // reached, which is what `readTargets` resolves to.
    const targets = erasureTargets(guildId);

    try {
        for (const store of targets) {
        let continuationToken: string | undefined = undefined;
        do {
            const response = await store.list(prefix, continuationToken);
            const keys = response.objects
                .filter(obj => !keep || !keep(obj.key, obj.lastModified))
                .map(obj => obj.key);

            for (let i = 0; i < keys.length; i += CONCURRENCY) {
                const batch = keys.slice(i, i + CONCURRENCY);
                await Promise.all(batch.map(key => store.remove(key)));
                if (guildId) for (const key of batch) forgetStorageObject(guildId, key);
                deletedCount += batch.length;
            }

            continuationToken = response.continuationToken;
        } while (continuationToken);
        }

        return deletedCount;
    } catch (err: any) {
        // The caller decides what a partial failure means: erasure has to report
        // it (data survives), retention can shrug and retry tomorrow.
        log.error(`Error deleting objects under ${prefix}`, err);
        throw err;
    }
}

/**
 * Deletes the files left orphaned in transcription_temp/ (temporary filtered-audio uploads
 * used to generate the presigned URL for the remote PC). They are normally
 * deleted right after use by scriba.ts, but a process crash before the
 * cleanup leaves them there forever: no other component touches them.
 *
 * Note: Oracle Object Storage rejects DeleteObjectsCommand (bulk) with
 * "Missing required header for this request: Content-MD5 ...", so files are
 * deleted one at a time with limited concurrency.
 */
export async function deleteStaleTranscriptionTempFiles(
    maxAgeHours: number,
    guildId: string,
): Promise<number> {
    if (resourceProtection.activeChanges(guildId).some(change => change.resource === OBJECT_STORAGE_RESOURCE)) return 0;
    return withArchiveOperation(guildId, () => deleteStaleTempFiles(maxAgeHours, guildId));
}

async function deleteStaleTempFiles(maxAgeHours: number, guildId: string): Promise<number> {
    const store = tenantTarget(undefined, guildId);
    // Scoped: on a bucket two tables share, a flat prefix would have one table's
    // cycle deleting the other's uploads while they were still being fetched.
    const prefix = `transcription_temp/${guildId}/`;
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    const CONCURRENCY = 25;
    let deletedCount = 0;

    try {
        let continuationToken: string | undefined = undefined;
        do {
            const response = await store.list(prefix, continuationToken);
            const staleKeys = response.objects
                .filter(obj => obj.lastModified && obj.lastModified.getTime() < cutoff)
                .map(obj => obj.key);

            for (let i = 0; i < staleKeys.length; i += CONCURRENCY) {
                const batch = staleKeys.slice(i, i + CONCURRENCY);
                await Promise.all(batch.map(key => store.remove(key)));
                deletedCount += batch.length;
            }

            continuationToken = response.continuationToken;
        } while (continuationToken);

        if (deletedCount > 0) {
            console.log(`[Custode] 🧹 Eliminati ${deletedCount} file orfani in transcription_temp/ (più vecchi di ${maxAgeHours}h).`);
        }
        return deletedCount;

    } catch (err: any) {
        console.error(`[Custode] ❌ Errore pulizia transcription_temp/:`, err);
        return deletedCount;
    }
}

/**
 * Hands the table's PC a short-lived link to a local file, and cleans up after.
 *
 * This flow existed twice — once in the Scriba worker, once in the batch
 * fallback — with its own key convention, its own TTL constant and its own
 * `finally` in each copy. Two copies of an upload path is how one of them
 * quietly keeps writing to the wrong place, which under BYOB would mean one
 * table's raw voice audio on somebody else's account.
 *
 * The key now always carries the session. Inside a table's own bucket that is
 * no longer about collisions between tables — there are none — but two sessions
 * of the same table can still record a file with the same name, and the second
 * upload would land on the first one's link.
 *
 * The object is removed in a `finally`: the sweep in the janitor exists for the
 * crash that skips it, not as the normal path.
 */
export async function withTemporaryAudioLink<T>(
    localPath: string,
    sessionId: string,
    expiresInSeconds: number,
    use: (url: string) => Promise<T>,
): Promise<T> {
    // The guild leads it, like every other prefix: two tables may point at the
    // same bucket, and the sweep below deletes by prefix.
    const guildId = resolveGuildId(sessionId);
    const tempKey = guildId
        ? `transcription_temp/${guildId}/${sessionId}/${path.basename(localPath)}`
        : `transcription_temp/${sessionId}/${path.basename(localPath)}`;

    try {
        const uploaded = await uploadToOracle(localPath, path.basename(localPath), sessionId, tempKey);
        if (!uploaded) throw new Error(`TEMP_UPLOAD_FAILED: ${tempKey}`);

        const url = await getPresignedUrl(tempKey, sessionId, expiresInSeconds);
        if (!url) throw new Error(`TEMP_URL_FAILED: ${tempKey}`);

        return await use(url);
    } finally {
        // Fire and forget: failing the transcription because the cleanup failed
        // would throw away work that already succeeded.
        deleteFromOracle(tempKey, sessionId)
            .catch(err => log.error(`Pulizia ${tempKey} fallita`, err as Error));
    }
}
