import { randomBytes } from 'crypto';
import { db } from '../db/client';
import { tenantAiSettingsRepository } from '../db/repositories/TenantAiSettingsRepository';
import { tenantSecretsRepository } from '../db/repositories/TenantSecretsRepository';
import type { TenantAiSettings, TenantStorageSettings } from '../bard/ai/resolver';
import { invalidateTenant } from '../bard/ai/resolver';
import { redactKeyLike } from '../bard/ai/providerErrors';
import { STORAGE_SECRET_KEY } from './storageProviders';
import { forgetTenantStorage, guildSessionIds, normalizedObjectKey, storageSettingsFor } from './tenantStorage';
import { OBJECT_STORAGE_RESOURCE, resourceProtection, type ResourceChange } from './resourceProtection';
import {
    objectStoreForProfile, storageProfileLocation, storageProfileSecretKey,
    storageProfiles, type StorageProfile,
} from './storageProfiles';
import type { ObjectInfo, ObjectStore } from './objectStore';
import { archiveHasWriters, archiveRevision } from './archiveOperations';
import { withResourceChangeLease } from './resourceChangeLease';
import { copyAndVerifyObject, objectDigest } from './objectStoreTransfer';
import { logger } from '../utils/logger';
import { scheduleStorageInventory, storageObjectBelongsToGuild } from './storageInventory';

export class StorageMigrationConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StorageMigrationConflictError';
    }
}

interface MigrationCandidate {
    sourceProfileId: string;
    destinationProfileId: string;
    mode: 'copy' | 'keep_readonly' | 'detach';
}

function candidateOf(change: ResourceChange): MigrationCandidate {
    const sourceProfileId = String(change.candidate?.sourceProfileId ?? '');
    const destinationProfileId = String(change.candidate?.destinationProfileId ?? '');
    if (!sourceProfileId || !destinationProfileId) throw new Error('Archive change profiles are unavailable.');
    const rawMode = String(change.candidate?.mode ?? 'copy');
    const mode = ['copy', 'keep_readonly', 'detach'].includes(rawMode)
        ? rawMode as MigrationCandidate['mode'] : 'copy';
    return { sourceProfileId, destinationProfileId, mode };
}

function currentProfile(guildId: string, actorUserId: string): StorageProfile {
    const active = storageProfiles.byStatus(guildId, 'active')[0];
    if (active) return active;
    const settings = storageSettingsFor(guildId);
    if (!settings?.bucket || !settings.accessKeyId) throw new Error('Source archive is not configured.');
    // A disconnected archive already owns a retained identity. Do not replace
    // it with a profile whose now-removed live credential cannot be cloned.
    const retained = storageProfiles.byStatus(guildId, 'fallback').find(profile =>
        profile.provider === settings.provider && profile.bucket === settings.bucket
        && profile.accessKeyId === settings.accessKeyId
        && storageProfileLocation(profile) === storageProfileLocation({ ...profile, endpointFields: settings.endpointFields ?? {} }));
    if (retained) return retained;
    const profile = storageProfiles.create({ guildId, settings, status: 'active', createdBy: actorUserId });
    // Preserve even an undecryptable profile: re-entering credentials for the
    // SAME destination must remain possible when the old vault key was lost.
    tenantSecretsRepository.clone(
        { scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY },
        { scope: 'guild', scopeId: guildId, secretKey: storageProfileSecretKey(profile.id) },
        actorUserId,
    );
    return profile;
}

async function verifyStore(store: ObjectStore, guildId: string): Promise<void> {
    const key = `_lestapenna_migration_check/${guildId}/${randomBytes(16).toString('hex')}`;
    const expected = randomBytes(32);
    try {
        await store.putBytes(key, expected, 'application/octet-stream');
        const read = await store.getBytes(key);
        if (!read?.equals(expected)) throw new Error('archiveRoundTripFailed');
        await store.list(`recordings/${guildId}/`);
    } finally {
        await store.remove(key);
    }
}

/** Explicit write/probe authorization is provided by the POST that calls this. */
export async function scheduleStorageMigration(input: {
    guildId: string;
    settings: Pick<TenantStorageSettings, 'provider' | 'endpointFields' | 'bucket' | 'accessKeyId'>;
    secretAccessKey: string;
    actorUserId: string;
    mode?: 'copy' | 'keep_readonly' | 'detach';
}): Promise<ResourceChange> {
    const change = db.transaction(() => {
        if (resourceProtection.activeChanges(input.guildId).some(item => item.resource === OBJECT_STORAGE_RESOURCE)) {
            throw new StorageMigrationConflictError('An archive change is already in progress.');
        }
        const source = currentProfile(input.guildId, input.actorUserId);
        const destination = storageProfiles.create({
            guildId: input.guildId, settings: input.settings, status: 'candidate', createdBy: input.actorUserId,
        });
        tenantSecretsRepository.put({
            scope: 'guild', scopeId: input.guildId, secretKey: storageProfileSecretKey(destination.id),
        }, input.secretAccessKey, input.actorUserId);
        return resourceProtection.createChange({
            guildId: input.guildId, resource: OBJECT_STORAGE_RESOURCE, action: 'migrate', state: 'verifying',
            candidate: {
                sourceProfileId: source.id,
                destinationProfileId: destination.id,
                mode: input.mode ?? 'copy',
            },
            createdBy: input.actorUserId,
        });
    })();
    return (await verifyStorageCandidate(change)) ?? resourceProtection.change(change.id)!;
}

/** The persisted verifying state is replayable after a gateway crash. */
async function verifyStorageCandidate(change: ResourceChange): Promise<ResourceChange | null> {
    return withResourceChangeLease(change.id, async ownsLease => {
    const candidate = candidateOf(change);
    const destination = storageProfiles.get(candidate.destinationProfileId)!;
    try {
        const store = objectStoreForProfile(destination);
        if (!store) throw new Error('archiveCandidateUndecryptable');
        await verifyStore(store, change.guildId);
        if (!ownsLease() || resourceProtection.change(change.id)?.state !== 'verifying') return resourceProtection.change(change.id)!;
        storageProfiles.markVerification(destination.id, 'OK', null);
        // The worker picks this up. No copy, large download or paid AI call in
        // the HTTP request or in the gateway's notification loop.
        return resourceProtection.updateChange(change.id, { state: 'copying', error: null });
    } catch (error) {
        if (!ownsLease() || resourceProtection.change(change.id)?.state !== 'verifying') return resourceProtection.change(change.id)!;
        const secret = tenantSecretsRepository.getDecrypted({
            scope: 'guild', scopeId: change.guildId, secretKey: storageProfileSecretKey(destination.id),
        });
        const raw = String((error as Error).message ?? error);
        const detail = redactKeyLike(secret ? secret.scrubFrom(raw) : raw).slice(0, 500);
        storageProfiles.markVerification(destination.id, 'FAILED', detail);
        storageProfiles.setStatus(destination.id, 'detached');
        tenantSecretsRepository.remove({
            scope: 'guild', scopeId: change.guildId, secretKey: storageProfileSecretKey(destination.id),
        });
        return resourceProtection.updateChange(change.id, { state: 'failed', error: detail });
    }
    });
}

type Inventory = Map<string, ObjectInfo>;
async function inventoryFor(store: ObjectStore, guildId: string): Promise<Inventory> {
    const inventory: Inventory = new Map();
    const sessions = guildSessionIds(guildId);
    const seenTokens = new Set<string>();
    let token: string | undefined;
    do {
        const page = await store.list('', token);
        if (!page || !Array.isArray(page.objects)) throw new Error('archiveInvalidListing');
        for (const info of page.objects) {
            if (!info || typeof info.key !== 'string' || info.key.length === 0
                || !Number.isSafeInteger(info.size) || info.size < 0) {
                throw new Error('archiveInvalidObject');
            }
            if (storageObjectBelongsToGuild(info.key, guildId, sessions)) inventory.set(info.key, info);
        }
        token = page.continuationToken;
        if (token) {
            if (seenTokens.has(token)) throw new Error('archivePaginationLoop');
            seenTokens.add(token);
        }
    } while (token);
    return inventory;
}

function versionOf(info: ObjectInfo): string {
    return JSON.stringify([info.size, info.etag ?? null, info.lastModified?.getTime() ?? null]);
}

interface JournalRow { object_key: string; state: string; sha256: string | null; source_version: string | null }

function journalRows(changeId: string): JournalRow[] {
    return db.prepare('SELECT object_key, state, sha256, source_version FROM storage_migration_object WHERE change_id = ?')
        .all(changeId) as JournalRow[];
}

function stillRunning(change: ResourceChange, ownsLease: () => boolean): boolean {
    return ownsLease() && ['copying', 'reconciling'].includes(resourceProtection.change(change.id)?.state ?? '');
}

function cutover(
    change: ResourceChange, source: StorageProfile, destination: StorageProfile,
    revision: number, ownsLease: () => boolean, sourceStatus: 'fallback' | 'detached',
): boolean {
    const completed = db.transaction(() => {
        if (!stillRunning(change, ownsLease)
            || archiveHasWriters(change.guildId)
            || archiveRevision(change.guildId) !== revision) return false;
        const current = tenantAiSettingsRepository.get<TenantAiSettings>('guild', change.guildId)?.settings ?? {};
        if (!tenantSecretsRepository.clone(
            { scope: 'guild', scopeId: change.guildId, secretKey: storageProfileSecretKey(destination.id) },
            { scope: 'guild', scopeId: change.guildId, secretKey: STORAGE_SECRET_KEY }, change.createdBy,
        )) throw new Error('Candidate credential became unavailable before activation.');
        tenantSecretsRepository.markVerification(
            { scope: 'guild', scopeId: change.guildId, secretKey: STORAGE_SECRET_KEY }, 'OK', null,
        );
        tenantAiSettingsRepository.put('guild', change.guildId, {
            ...current,
            storage: {
                provider: destination.provider, endpointFields: destination.endpointFields,
                bucket: destination.bucket, accessKeyId: destination.accessKeyId,
                janitor: current.storage?.janitor ?? { enabled: true },
            },
        }, change.createdBy);
        storageProfiles.setStatus(source.id, sourceStatus);
        storageProfiles.setStatus(destination.id, 'active');
        resourceProtection.updateChange(change.id, { state: 'completed', dependencies: 0, error: null });
        return true;
    })();
    if (completed) {
        forgetTenantStorage(change.guildId);
        invalidateTenant(change.guildId);
        resourceProtection.resolveIncident(change.guildId, OBJECT_STORAGE_RESOURCE);
        scheduleStorageInventory(source.id, change.guildId, 'profile_change');
        scheduleStorageInventory(destination.id, change.guildId, 'profile_change');
    }
    return completed;
}

/** One durable pass. A concurrent mutation causes another pass, never a recursive worker. */
export async function processStorageMigration(changeId: string): Promise<ResourceChange | null> {
    const change = resourceProtection.change(changeId);
    if (!change || change.resource !== OBJECT_STORAGE_RESOURCE || change.action !== 'migrate') return null;
    if (change.state === 'verifying') return verifyStorageCandidate(change);
    if (!['copying', 'reconciling'].includes(change.state)) return change;
    return withResourceChangeLease(changeId, async ownsLease => {
        try {
            const candidate = candidateOf(change);
            const source = storageProfiles.get(candidate.sourceProfileId);
            const destination = storageProfiles.get(candidate.destinationProfileId);
            if (!source || !destination || source.guildId !== change.guildId || destination.guildId !== change.guildId) {
                throw new Error('archiveProfilesMismatch');
            }
            const destinationStore = objectStoreForProfile(destination);
            if (!destinationStore) throw new Error('archiveCandidateUndecryptable');
            const revision = archiveRevision(change.guildId);
            if (archiveHasWriters(change.guildId)) return change;

            // A credential change for the SAME physical archive needs no copy
            // and must also work when the previous credential was revoked.
            if (storageProfileLocation(source) === destinationStore.location) {
                cutover(change, source, destination, revision, ownsLease, 'detached');
                return resourceProtection.change(changeId)!;
            }
            if (candidate.mode !== 'copy') {
                cutover(
                    change, source, destination, revision, ownsLease,
                    candidate.mode === 'keep_readonly' ? 'fallback' : 'detached',
                );
                return resourceProtection.change(changeId)!;
            }
            const sourceStore = objectStoreForProfile(source);
            if (!sourceStore) throw new Error('archiveSourceUnreadable');
            const inventory = await inventoryFor(sourceStore, change.guildId);
            const sessions = guildSessionIds(change.guildId);
            const destinationInventory = await inventoryFor(destinationStore, change.guildId);
            const destinationByLogical = new Map(
                [...destinationInventory].map(([key, info]) => [
                    normalizedObjectKey(key, change.guildId, sessions), { key, info },
                ]),
            );
            const journal = new Map(journalRows(change.id).map(row => [row.object_key, row]));
            for (const [key, info] of inventory) {
                if (!stillRunning(change, ownsLease)) return resourceProtection.change(changeId);
                // Pause at a stable boundary if a writer started since listing.
                if (archiveRevision(change.guildId) !== revision || archiveHasWriters(change.guildId)) return change;
                const previous = journal.get(key);
                const logicalKey = normalizedObjectKey(key, change.guildId, sessions);
                const indexedDestination = destinationByLogical.get(logicalKey);
                if (previous?.state === 'verified' && previous.source_version === versionOf(info)
                    && indexedDestination
                    && previous.sha256 === await objectDigest(destinationStore, indexedDestination.key)) continue;
                const existing = indexedDestination?.info ?? await destinationStore.head(key);
                if (existing) {
                    const sourceHash = await objectDigest(sourceStore, key);
                    const destinationKey = indexedDestination?.key ?? key;
                    const destinationHash = await objectDigest(destinationStore, destinationKey);
                    if (sourceHash !== destinationHash && (!previous?.sha256 || previous.sha256 !== destinationHash)) {
                        // The DM is told the destination is not empty; which object
                        // it was is an operator's question, so it goes to the log.
                        logger('Archive').warn(`Destination already holds different data at ${key}`);
                        throw new StorageMigrationConflictError('archiveDestinationOccupied');
                    }
                    if (sourceHash === destinationHash) {
                    db.prepare(`INSERT INTO storage_migration_object
                        (change_id, object_key, size, sha256, source_version, state, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'verified', ?)
                        ON CONFLICT(change_id, object_key) DO UPDATE SET state = 'verified',
                        sha256 = excluded.sha256, size = excluded.size, source_version = excluded.source_version,
                        updated_at = excluded.updated_at`)
                        .run(change.id, key, info.size, sourceHash, versionOf(info), Date.now());
                    continue;
                    }
                }
                db.prepare(`INSERT INTO storage_migration_object
                    (change_id, object_key, size, state, updated_at) VALUES (?, ?, ?, 'pending', ?)
                    ON CONFLICT(change_id, object_key) DO UPDATE SET state = 'pending', updated_at = excluded.updated_at`)
                    .run(change.id, key, info.size, Date.now());
                const sha256 = await copyAndVerifyObject(sourceStore, destinationStore, key);
                destinationByLogical.set(logicalKey, { key, info });
                db.prepare(`UPDATE storage_migration_object SET state = 'verified', sha256 = ?, source_version = ?,
                    size = ?, error = NULL, updated_at = ? WHERE change_id = ? AND object_key = ?`)
                    .run(sha256, versionOf(info), info.size, Date.now(), change.id, key);
            }
            if (!stillRunning(change, ownsLease)) return resourceProtection.change(changeId);
            resourceProtection.updateChange(change.id, { state: 'reconciling' });
            const latest = await inventoryFor(sourceStore, change.guildId);
            const unchanged = latest.size === inventory.size
                && [...latest].every(([key, info]) => inventory.has(key) && versionOf(inventory.get(key)!) === versionOf(info));
            if (!unchanged || archiveRevision(change.guildId) !== revision || archiveHasWriters(change.guildId)) return change;
            // Deleted sources are deliberately NOT resurrected. Leave their copied
            // objects untouched and refuse cutover for explicit operator review.
            if (journalRows(change.id).some(row => !latest.has(row.object_key))) {
                throw new Error('archiveSourceRemoved');
            }
            cutover(change, source, destination, revision, ownsLease, 'detached');
            return resourceProtection.change(changeId)!;
        } catch (error) {
            if (!stillRunning(change, ownsLease)) return resourceProtection.change(changeId);
            return resourceProtection.updateChange(change.id, {
                state: 'paused', error: redactKeyLike(String((error as Error).message ?? error)).slice(0, 500),
            });
        }
    });
}

export async function processStorageMigrations(): Promise<void> {
    for (const change of resourceProtection.activeChangesForResource(OBJECT_STORAGE_RESOURCE)) {
        if (change.action === 'remove' && change.state === 'waiting_for_drain') finishStorageRemoval(change);
        if (['verifying', 'copying', 'reconciling'].includes(change.state)) await processStorageMigration(change.id);
    }
}

export function scheduleStorageRemoval(guildId: string, actorUserId: string): ResourceChange {
    const change = db.transaction(() => {
        if (resourceProtection.activeChanges(guildId).some(item => item.resource === OBJECT_STORAGE_RESOURCE)) {
            throw new StorageMigrationConflictError('An archive change is already in progress.');
        }
        const source = currentProfile(guildId, actorUserId);
        return resourceProtection.createChange({
            guildId, resource: OBJECT_STORAGE_RESOURCE, action: 'remove', state: 'waiting_for_drain',
            candidate: { sourceProfileId: source.id }, createdBy: actorUserId,
            dependencies: resourceProtection.dependencyCount(guildId),
        });
    })();
    finishStorageRemoval(change);
    return resourceProtection.change(change.id)!;
}

function finishStorageRemoval(change: ResourceChange): void {
    const removed = db.transaction(() => {
        if (resourceProtection.change(change.id)?.state !== 'waiting_for_drain') return false;
        const dependencies = resourceProtection.dependencyCount(change.guildId);
        resourceProtection.updateChange(change.id, { dependencies });
        if (dependencies || archiveHasWriters(change.guildId)) return false;
        storageProfiles.setStatus(String(change.candidate?.sourceProfileId), 'fallback');
        tenantSecretsRepository.remove({ scope: 'guild', scopeId: change.guildId, secretKey: STORAGE_SECRET_KEY });
        resourceProtection.updateChange(change.id, { state: 'completed', dependencies: 0 });
        return true;
    })();
    if (removed) {
        forgetTenantStorage(change.guildId);
        resourceProtection.openIncident(change.guildId, OBJECT_STORAGE_RESOURCE, 'DISCONNECTED',
            'Archive disconnected for new work. Previous profiles are retained for reading.', change.createdBy);
    }
}

export function controlStorageMigration(guildId: string, changeId: string, action: 'resume' | 'cancel'): ResourceChange {
    const change = resourceProtection.change(changeId, guildId);
    if (!change || change.resource !== OBJECT_STORAGE_RESOURCE
        || (action === 'resume' && (change.action !== 'migrate' || change.state !== 'paused'))
        || (action === 'cancel' && !['verifying', 'waiting_for_drain', 'paused', 'copying', 'reconciling'].includes(change.state))) {
        throw new StorageMigrationConflictError('This archive change cannot be resumed or cancelled.');
    }
    // Cancellation never deletes source or destination objects/credentials:
    // a copy already in flight may complete, and the audit record remains.
    return resourceProtection.updateChange(changeId, {
        state: action === 'cancel' ? 'cancelled' : 'copying', error: null,
    });
}
