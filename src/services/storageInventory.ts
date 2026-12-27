import { randomUUID } from 'crypto';
import path from 'path';
import { db } from '../db/client';
import { redactKeyLike } from '../bard/ai/providerErrors';
import type { ObjectInfo, ObjectStore } from './objectStore';
import {
    ensureActiveStorageProfile,
    objectStoreForProfile,
    storageProfiles,
    type StorageProfile,
} from './storageProfiles';
import { belongsToGuild, guildSessionIds, guildsWithStorage, normalizedObjectKey } from './tenantStorage';
import { archiveRevision } from './archiveOperations';

export type StorageInventoryReason = 'bootstrap' | 'profile_change' | 'manual' | 'read_miss' | 'janitor';
export type StorageInventoryState = 'queued' | 'running' | 'completed' | 'failed';

export interface StorageInventoryStatus {
    id: string;
    profileId: string;
    state: StorageInventoryState;
    reason: StorageInventoryReason;
    objects: number;
    bytes: number;
    error: string | null;
    createdAt: number;
    completedAt: number | null;
}

export interface StorageInventorySummary {
    state: StorageInventoryState | 'missing';
    indexedAt: number | null;
    objects: number;
    bytes: number;
    ownedObjects: number;
    ownedBytes: number;
    exclusiveObjects: number;
    exclusiveBytes: number;
    probableDuplicates: number;
    confirmedDuplicates: number;
    conflicts: number;
    unassignedObjects: number;
    categories: Record<string, { objects: number; bytes: number }>;
    error: string | null;
}

interface ScanRow {
    id: string;
    profile_id: string;
    guild_id: string;
    reason: StorageInventoryReason;
    state: StorageInventoryState;
    object_count: number;
    byte_count: number;
    error: string | null;
    created_at: number;
    completed_at: number | null;
}

interface InventoryRow {
    object_key: string;
    normalized_key: string;
    size: number;
    sha256: string | null;
    owned_by_guild: number;
    campaign_id: number | null;
    session_id: string | null;
    category: string;
}

function statusOf(row: ScanRow): StorageInventoryStatus {
    return {
        id: row.id,
        profileId: row.profile_id,
        state: row.state,
        reason: row.reason,
        objects: row.object_count,
        bytes: row.byte_count,
        error: row.error,
        createdAt: row.created_at,
        completedAt: row.completed_at,
    };
}

function latestCompleted(profileId: string): ScanRow | undefined {
    return db.prepare(`SELECT * FROM storage_inventory_scan
        WHERE profile_id = ? AND state = 'completed'
        ORDER BY completed_at DESC LIMIT 1`).get(profileId) as ScanRow | undefined;
}

function currentScan(profileId: string): ScanRow | undefined {
    return db.prepare(`SELECT * FROM storage_inventory_scan
        WHERE profile_id = ? AND state IN ('queued', 'running')
        ORDER BY created_at DESC LIMIT 1`).get(profileId) as ScanRow | undefined;
}

export function scheduleStorageInventory(
    profileId: string,
    guildId: string,
    reason: StorageInventoryReason,
): StorageInventoryStatus {
    const profile = storageProfiles.get(profileId);
    if (!profile || profile.guildId !== guildId) throw new Error('Unknown storage profile');
    const pending = currentScan(profileId);
    if (pending) return statusOf(pending);
    const id = randomUUID();
    const now = Date.now();
    const inserted = db.prepare(`INSERT OR IGNORE INTO storage_inventory_scan
        (id, profile_id, guild_id, reason, state, created_at)
        VALUES (?, ?, ?, ?, 'queued', ?)`).run(id, profileId, guildId, reason, now);
    if (!inserted.changes) {
        const concurrent = currentScan(profileId);
        if (concurrent) return statusOf(concurrent);
        throw new Error('Unable to schedule storage inventory');
    }
    return statusOf(db.prepare('SELECT * FROM storage_inventory_scan WHERE id = ?').get(id) as ScanRow);
}

function categoryOf(key: string): string {
    const category = key.split('/')[0] || 'other';
    return [
        'recordings', 'transcripts', 'logs', 'batch-results', 'media',
        'scenes', 'ai-jobs', 'references', 'transcription_temp',
    ].includes(category) ? category : 'other';
}

function ownershipFor(key: string, guildId: string, sessions: Set<string>): {
    owned: boolean; campaignId: number | null; sessionId: string | null;
} {
    const normalized = normalizedObjectKey(key, guildId, sessions);
    const parts = normalized.split('/');
    const knownCategory = categoryOf(key) !== 'other';
    let sessionId: string | null = null;
    let campaignId: number | null = null;

    if (['recordings', 'transcripts', 'batch-results', 'transcription_temp'].includes(parts[0])
        && parts[1] === guildId && sessions.has(parts[2])) {
        sessionId = parts[2];
        const row = db.prepare('SELECT campaign_id FROM sessions WHERE session_id = ? AND guild_id = ?')
            .get(sessionId, guildId) as { campaign_id: number | null } | undefined;
        campaignId = row?.campaign_id ?? null;
    } else if (['media', 'scenes', 'ai-jobs', 'references'].includes(parts[0]) && parts[1] === guildId) {
        const candidate = Number(parts[2]);
        const row = Number.isSafeInteger(candidate)
            ? db.prepare('SELECT id FROM campaigns WHERE id = ? AND guild_id = ?')
                .get(candidate, guildId) as { id: number } | undefined
            : undefined;
        campaignId = row?.id ?? null;
    } else if (parts[0] === 'references' && /^\d+$/.test(parts[1] ?? '')) {
        const row = db.prepare('SELECT id FROM campaigns WHERE id = ? AND guild_id = ?')
            .get(Number(parts[1]), guildId) as { id: number } | undefined;
        campaignId = row?.id ?? null;
    }

    // A bucket can be shared with other guilds and can contain files that do not
    // belong to Lestapenna at all.  A coincidental second path component equal
    // to the guild id is not enough to claim (and later migrate) such a file.
    return {
        owned: knownCategory && (belongsToGuild(key, guildId, sessions) || campaignId !== null),
        campaignId,
        sessionId,
    };
}

export function storageObjectBelongsToGuild(
    key: string,
    guildId: string,
    sessions: Set<string> = guildSessionIds(guildId),
): boolean {
    return ownershipFor(key, guildId, sessions).owned;
}

async function scanProfile(scan: ScanRow): Promise<void> {
    const profile = storageProfiles.get(scan.profile_id);
    if (!profile || profile.guildId !== scan.guild_id) throw new Error('Unknown storage profile');
    const store = objectStoreForProfile(profile);
    if (!store) throw new Error('PROFILE_UNRESOLVED');
    const sessions = guildSessionIds(profile.guildId);
    const revision = archiveRevision(profile.guildId);
    let token: string | undefined;
    let objects = 0;
    let bytes = 0;
    const seenTokens = new Set<string>();
    const seenKeys = new Map<string, number>();
    const insert = db.prepare(`INSERT INTO storage_inventory_object
        (scan_id, profile_id, object_key, normalized_key, size, etag, last_modified,
         owned_by_guild, campaign_id, session_id, category)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scan_id, object_key) DO UPDATE SET
          normalized_key = excluded.normalized_key, size = excluded.size,
          etag = excluded.etag, last_modified = excluded.last_modified,
          owned_by_guild = excluded.owned_by_guild, campaign_id = excluded.campaign_id,
          session_id = excluded.session_id, category = excluded.category`);

    do {
        const page = await store.list('', token);
        if (!page || !Array.isArray(page.objects)) throw new Error('PROVIDER_INVALID_LISTING');
        const writePage = db.transaction((items: ObjectInfo[]) => {
            for (const item of items) {
                if (!item || typeof item.key !== 'string' || item.key.length === 0
                    || !Number.isSafeInteger(item.size) || item.size < 0) {
                    throw new Error('PROVIDER_INVALID_OBJECT');
                }
                const owner = ownershipFor(item.key, profile.guildId, sessions);
                const modified = item.lastModified?.getTime();
                insert.run(
                    scan.id, profile.id, item.key,
                    normalizedObjectKey(item.key, profile.guildId, sessions),
                    item.size, item.etag ?? null, Number.isFinite(modified) ? modified : null,
                    owner.owned ? 1 : 0, owner.campaignId, owner.sessionId, categoryOf(item.key),
                );
                const previousSize = seenKeys.get(item.key);
                if (previousSize === undefined) objects++;
                bytes += item.size - (previousSize ?? 0);
                seenKeys.set(item.key, item.size);
            }
        });
        writePage(page.objects);
        db.prepare('UPDATE storage_inventory_scan SET object_count = ?, byte_count = ? WHERE id = ?')
            .run(objects, bytes, scan.id);
        token = page.continuationToken;
        if (token) {
            if (seenTokens.has(token)) throw new Error('PROVIDER_PAGINATION_LOOP');
            seenTokens.add(token);
        }
    } while (token);

    if (archiveRevision(profile.guildId) !== revision) throw new Error('INVENTORY_CHANGED_DURING_SCAN');
    db.transaction(() => {
        const now = Date.now();
        db.prepare(`UPDATE storage_inventory_scan
            SET state = 'completed', object_count = ?, byte_count = ?, error = NULL, completed_at = ?
            WHERE id = ? AND state = 'running'`).run(objects, bytes, now, scan.id);
        db.prepare('DELETE FROM storage_inventory_hint WHERE profile_id = ?').run(profile.id);
        const old = db.prepare(`SELECT id FROM storage_inventory_scan
            WHERE profile_id = ? AND state IN ('completed', 'failed') AND id <> ?`)
            .all(profile.id, scan.id) as { id: string }[];
        for (const row of old) db.prepare('DELETE FROM storage_inventory_scan WHERE id = ?').run(row.id);
    })();
}

export async function processStorageInventoryScans(): Promise<void> {
    const scans = db.prepare(`SELECT * FROM storage_inventory_scan
        WHERE state = 'queued' ORDER BY CASE reason WHEN 'read_miss' THEN 0 ELSE 1 END, created_at`)
        .all() as ScanRow[];
    for (const queued of scans) {
        const claimed = db.prepare(`UPDATE storage_inventory_scan SET state = 'running', started_at = ?
            WHERE id = ? AND state = 'queued'`).run(Date.now(), queued.id);
        if (!claimed.changes) continue;
        const running = { ...queued, state: 'running' as const };
        try {
            await scanProfile(running);
        } catch (error) {
            const detail = redactKeyLike(String((error as Error).message ?? error)).slice(0, 500);
            if (detail === 'INVENTORY_CHANGED_DURING_SCAN') {
                db.transaction(() => {
                    db.prepare('DELETE FROM storage_inventory_object WHERE scan_id = ?').run(running.id);
                    db.prepare(`UPDATE storage_inventory_scan
                        SET state = 'queued', error = NULL, started_at = NULL WHERE id = ?`).run(running.id);
                })();
            } else {
                db.transaction(() => {
                    // A failed staging generation must never become a second,
                    // partial source of truth or grow the DB forever.
                    db.prepare('DELETE FROM storage_inventory_object WHERE scan_id = ?').run(running.id);
                    db.prepare(`UPDATE storage_inventory_scan
                        SET state = 'failed', object_count = 0, byte_count = 0, error = ?, completed_at = ?
                        WHERE id = ?`).run(detail, Date.now(), running.id);
                })();
            }
        }
    }
}

/** A process crash cannot leave a profile permanently locked in `running`. */
export function recoverInterruptedStorageInventoryScans(): void {
    db.transaction(() => {
        const interrupted = db.prepare("SELECT id FROM storage_inventory_scan WHERE state = 'running'")
            .all() as { id: string }[];
        for (const scan of interrupted) {
            db.prepare('DELETE FROM storage_inventory_object WHERE scan_id = ?').run(scan.id);
            db.prepare(`UPDATE storage_inventory_scan
                SET state = 'queued', object_count = 0, byte_count = 0,
                    error = NULL, started_at = NULL, completed_at = NULL
                WHERE id = ?`).run(scan.id);
        }
    })();
}

export function ensureStorageInventoryBootstrap(): void {
    for (const guildId of guildsWithStorage()) ensureActiveStorageProfile(guildId);
    for (const profile of storageProfiles.all()) {
        const everScanned = db.prepare('SELECT 1 FROM storage_inventory_scan WHERE profile_id = ? LIMIT 1')
            .get(profile.id);
        if (!everScanned) {
            scheduleStorageInventory(profile.id, profile.guildId, 'bootstrap');
        }
    }
}

/**
 * Rescans only the `active` profile.
 *
 * Nothing ever writes to a `fallback`/`detached` profile again after a
 * cutover (`recordStorageObject` only ever targets the active one), so its
 * index can never go stale past the one-time scan already taken at cutover
 * time (`aiSettings.service.ts` on `profile_change`). Relisting it here too —
 * this used to include every non-`candidate` status — meant the nightly
 * janitor cron (`janitor.ts`'s `'janitor'` reason) and a total read miss kept
 * paying a full bucket listing against a bucket a table had explicitly
 * migrated away from, forever, for free-tier transaction limits that exist
 * to be respected.
 */
export function scheduleGuildInventory(guildId: string, reason: StorageInventoryReason): void {
    for (const profile of storageProfiles.forGuild(guildId)) {
        if (profile.status === 'active') scheduleStorageInventory(profile.id, guildId, reason);
    }
}

function rowsFor(profileId: string): InventoryRow[] {
    const scan = latestCompleted(profileId);
    const rows = scan ? db.prepare(`SELECT object_key, normalized_key, size, sha256, owned_by_guild,
        campaign_id, session_id, category FROM storage_inventory_object WHERE scan_id = ?`)
        .all(scan.id) as InventoryRow[] : [];
    const hints = db.prepare(`SELECT object_key, normalized_key, size, sha256, owned_by_guild,
        campaign_id, session_id, category FROM storage_inventory_hint WHERE profile_id = ?`)
        .all(profileId) as InventoryRow[];
    const current = new Map(rows.map(row => [row.object_key, row]));
    for (const row of hints) current.set(row.object_key, row);
    return [...current.values()];
}

export function storageInventorySummary(profile: StorageProfile): StorageInventorySummary {
    const complete = latestCompleted(profile.id);
    const pending = currentScan(profile.id);
    const latestFailure = db.prepare(`SELECT * FROM storage_inventory_scan
        WHERE profile_id = ? AND state = 'failed' ORDER BY completed_at DESC LIMIT 1`)
        .get(profile.id) as ScanRow | undefined;
    const ownRows = rowsFor(profile.id);
    const alternatives = storageProfiles.forGuild(profile.guildId)
        .filter(other => other.id !== profile.id && ['active', 'fallback'].includes(other.status))
        .flatMap(other => rowsFor(other.id));
    const elsewhere = new Map<string, InventoryRow[]>();
    for (const row of alternatives) {
        if (!row.owned_by_guild) continue;
        const group = elsewhere.get(row.normalized_key);
        if (group) group.push(row); else elsewhere.set(row.normalized_key, [row]);
    }
    const categories: Record<string, { objects: number; bytes: number }> = {};
    let ownedObjects = 0;
    let ownedBytes = 0;
    let exclusiveObjects = 0;
    let exclusiveBytes = 0;
    let probableDuplicates = 0;
    let confirmedDuplicates = 0;
    let conflicts = 0;
    let unassignedObjects = 0;
    for (const row of ownRows) {
        if (!row.owned_by_guild) { unassignedObjects++; continue; }
        ownedObjects++;
        ownedBytes += row.size;
        const category = categories[row.category] ?? { objects: 0, bytes: 0 };
        category.objects++;
        category.bytes += row.size;
        categories[row.category] = category;
        const peers = elsewhere.get(row.normalized_key) ?? [];
        if (peers.length === 0) { exclusiveObjects++; exclusiveBytes += row.size; continue; }
        if (peers.some(peer => row.sha256 && peer.sha256 && row.sha256 === peer.sha256)) confirmedDuplicates++;
        else if (peers.some(peer => peer.size === row.size && (!row.sha256 || !peer.sha256))) probableDuplicates++;
        else conflicts++;
    }
    return {
        state: pending?.state ?? (complete ? 'completed' : latestFailure ? 'failed' : 'missing'),
        indexedAt: complete?.completed_at ?? null,
        objects: complete?.object_count ?? 0,
        bytes: complete?.byte_count ?? 0,
        ownedObjects,
        ownedBytes,
        exclusiveObjects,
        exclusiveBytes,
        probableDuplicates,
        confirmedDuplicates,
        conflicts,
        unassignedObjects,
        categories,
        error: latestFailure?.error ?? null,
    };
}

export function storageInventoryUnavailable(profile: StorageProfile): { objects: number; bytes: number; samples: string[] } {
    const alternatives = storageProfiles.forGuild(profile.guildId)
        .filter(other => other.id !== profile.id && ['active', 'fallback'].includes(other.status))
        .flatMap(other => rowsFor(other.id));
    const elsewhere = new Map<string, InventoryRow[]>();
    for (const row of alternatives) {
        if (!row.owned_by_guild) continue;
        const group = elsewhere.get(row.normalized_key);
        if (group) group.push(row); else elsewhere.set(row.normalized_key, [row]);
    }
    const unavailable = rowsFor(profile.id).filter(row => {
        if (!row.owned_by_guild) return false;
        const peers = elsewhere.get(row.normalized_key) ?? [];
        return !peers.some(peer => (row.sha256 && peer.sha256 && row.sha256 === peer.sha256)
            || ((!row.sha256 || !peer.sha256) && row.size === peer.size));
    });
    return {
        objects: unavailable.length,
        bytes: unavailable.reduce((total, row) => total + row.size, 0),
        samples: unavailable.slice(0, 5).map(row => row.object_key),
    };
}

export interface IndexedLocation { profile: StorageProfile; store: ObjectStore; key: string }

/** Exact indexed locations, ordered by this guild's role. Never probes a bucket. */
export function indexedLocations(guildId: string, keys: string[]): IndexedLocation[] {
    const sessions = guildSessionIds(guildId);
    const normalized = [...new Set(keys.map(key => normalizedObjectKey(key, guildId, sessions)))];
    ensureActiveStorageProfile(guildId);
    const profiles = storageProfiles.forGuild(guildId)
        .filter(profile => ['active', 'fallback'].includes(profile.status))
        .sort((a, b) => (a.status === b.status ? b.updatedAt - a.updatedAt : a.status === 'active' ? -1 : 1));
    const result: IndexedLocation[] = [];
    const seen = new Set<string>();
    for (const profile of profiles) {
        const scan = latestCompleted(profile.id);
        if (!scan) scheduleStorageInventory(profile.id, guildId, 'read_miss');
        let store: ObjectStore | null;
        try {
            store = objectStoreForProfile(profile);
        } catch {
            // One revoked or no-longer-resolvable credential must not hide an
            // indexed copy on the next fallback profile.
            continue;
        }
        if (!store) continue;
        // Candidate lists are deliberately tiny (normally the current and one
        // legacy spelling), so use the lookup index instead of materialising a
        // whole bucket inventory on every read.
        for (const logicalKey of normalized) {
            const rows = [
                ...(scan ? db.prepare(`SELECT object_key FROM storage_inventory_object
                    WHERE scan_id = ? AND normalized_key = ? AND owned_by_guild = 1
                    ORDER BY object_key`).all(scan.id, logicalKey) : []),
                ...db.prepare(`SELECT object_key FROM storage_inventory_hint
                    WHERE profile_id = ? AND normalized_key = ? AND owned_by_guild = 1
                    ORDER BY object_key`).all(profile.id, logicalKey),
            ] as Pick<InventoryRow, 'object_key'>[];
            for (const row of rows) {
                // A write hint can overlap the published generation. Also avoid
                // reading the same physical bucket twice when credentials were
                // rotated and both profiles briefly describe the same location.
                const identity = `${store.location}\0${row.object_key}`;
                if (seen.has(identity)) continue;
                seen.add(identity);
                result.push({ profile, store, key: row.object_key });
            }
        }
    }
    if (result.length === 0) scheduleGuildInventory(guildId, 'read_miss');
    return result;
}

/**
 * The recording basenames this session already has archived, read from the
 * index instead of a live bucket listing — `null` when neither the active nor
 * the fallback profile has ever completed a scan, the one case with nothing to
 * read yet.
 *
 * Deliberately does not cover the legacy pre-BYOB bucket, which has no
 * per-guild profile and therefore no index entry: a caller must treat a
 * non-null result that is missing an expected filename as "ask the bucket",
 * never as "confirmed absent", or a session recorded before BYOB would report
 * fragments as lost that are only sitting somewhere this index cannot see.
 */
export function indexedRecordingNames(guildId: string, sessionId: string): Set<string> | null {
    const profiles = storageProfiles.forGuild(guildId)
        .filter(profile => ['active', 'fallback'].includes(profile.status));
    if (profiles.length === 0) return null;
    let sawAnyScan = false;
    const names = new Set<string>();
    for (const profile of profiles) {
        const scan = latestCompleted(profile.id);
        if (scan) {
            sawAnyScan = true;
            const rows = db.prepare(`SELECT object_key FROM storage_inventory_object
                WHERE scan_id = ? AND session_id = ?`).all(scan.id, sessionId) as { object_key: string }[];
            for (const row of rows) names.add(path.basename(row.object_key));
        }
        const hints = db.prepare(`SELECT object_key FROM storage_inventory_hint
            WHERE profile_id = ? AND session_id = ?`).all(profile.id, sessionId) as { object_key: string }[];
        for (const row of hints) names.add(path.basename(row.object_key));
    }
    return sawAnyScan ? names : null;
}

function refreshScanTotals(scanId: string): void {
    const totals = db.prepare(`SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes
        FROM storage_inventory_object WHERE scan_id = ?`).get(scanId) as { objects: number; bytes: number };
    db.prepare('UPDATE storage_inventory_scan SET object_count = ?, byte_count = ? WHERE id = ?')
        .run(totals.objects, totals.bytes, scanId);
}

/** Keeps the published inventory current without relisting after every application write. */
export function recordStorageObject(guildId: string, key: string, size: number, sha256: string | null = null): void {
    const profile = ensureActiveStorageProfile(guildId);
    if (!profile) return;
    const sessions = guildSessionIds(guildId);
    const owner = ownershipFor(key, guildId, sessions);
    db.prepare(`INSERT INTO storage_inventory_hint
        (profile_id, object_key, normalized_key, size, sha256, owned_by_guild,
         campaign_id, session_id, category, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, object_key) DO UPDATE SET
          normalized_key = excluded.normalized_key, size = excluded.size,
          sha256 = COALESCE(excluded.sha256, storage_inventory_hint.sha256),
          owned_by_guild = excluded.owned_by_guild, campaign_id = excluded.campaign_id,
          session_id = excluded.session_id, category = excluded.category, updated_at = excluded.updated_at`)
        .run(
            profile.id, key, normalizedObjectKey(key, guildId, sessions), size, sha256,
            owner.owned ? 1 : 0, owner.campaignId, owner.sessionId, categoryOf(key), Date.now(),
        );
    const scan = latestCompleted(profile.id);
    if (!scan) scheduleStorageInventory(profile.id, guildId, 'read_miss');
}

/** Removes only this guild's indexed view; shared-bucket profiles of other guilds are untouched. */
export function forgetStorageObject(guildId: string, key: string): void {
    const sessions = guildSessionIds(guildId);
    const normalized = normalizedObjectKey(key, guildId, sessions);
    for (const profile of storageProfiles.forGuild(guildId)) {
        db.prepare(`DELETE FROM storage_inventory_hint
            WHERE profile_id = ? AND normalized_key = ? AND owned_by_guild = 1`).run(profile.id, normalized);
        const scan = latestCompleted(profile.id);
        if (!scan) continue;
        db.prepare(`DELETE FROM storage_inventory_object
            WHERE scan_id = ? AND normalized_key = ? AND owned_by_guild = 1`).run(scan.id, normalized);
        refreshScanTotals(scan.id);
    }
}
