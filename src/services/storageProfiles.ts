import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { tenantSecretsRepository } from '../db/repositories/TenantSecretsRepository';
import type { TenantStorageSettings } from '../bard/ai/resolver';
import { createTenantStorageForProfile } from './tenantStorage';
import type { ObjectStore } from './objectStore';
import { STORAGE_SECRET_KEY, storageEndpoint, storageFieldValues, storageProvider } from './storageProviders';
import { requiresPublicRemoteMachine } from '../config';
import { logger } from '../utils/logger';
import { tenantAiSettingsRepository } from '../db/repositories/TenantAiSettingsRepository';

export type StorageProfileStatus = 'candidate' | 'active' | 'fallback' | 'detached';

export interface StorageProfile {
    id: string;
    guildId: string;
    provider: string;
    endpointFields: Record<string, string>;
    bucket: string;
    accessKeyId: string;
    status: StorageProfileStatus;
    verifyStatus: string | null;
    verifyError: string | null;
    createdAt: number;
    updatedAt: number;
    createdBy: string | null;
}

interface Row {
    id: string;
    guild_id: string;
    provider: string;
    endpoint_fields_json: string;
    bucket: string;
    access_key_id: string;
    status: StorageProfileStatus;
    verify_status: string | null;
    verify_error: string | null;
    created_at: number;
    updated_at: number;
    created_by: string | null;
}

function fromRow(row: Row): StorageProfile {
    return {
        id: row.id,
        guildId: row.guild_id,
        provider: row.provider,
        endpointFields: JSON.parse(row.endpoint_fields_json),
        bucket: row.bucket,
        accessKeyId: row.access_key_id,
        status: row.status,
        verifyStatus: row.verify_status,
        verifyError: row.verify_error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        createdBy: row.created_by,
    };
}

export function storageProfileSecretKey(profileId: string): string {
    return `storage.profile.${profileId}.secretAccessKey`;
}

export function storageProfileLocation(profile: StorageProfile): string {
    const provider = storageProvider(profile.provider);
    if (!provider) throw new Error('Unknown archive adapter');
    const endpoint = storageEndpoint(provider, storageFieldValues(provider, profile.endpointFields), {
        allowPrivateAddress: !requiresPublicRemoteMachine(profile.guildId),
    });
    return `${endpoint}/${profile.bucket}`;
}

export const storageProfiles = {
    create(input: {
        guildId: string;
        settings: Pick<TenantStorageSettings, 'provider' | 'endpointFields' | 'bucket' | 'accessKeyId'>;
        status: StorageProfileStatus;
        createdBy?: string | null;
    }): StorageProfile {
        const id = randomUUID();
        const now = Date.now();
        db.prepare(`INSERT INTO storage_profile (
            id, guild_id, provider, endpoint_fields_json, bucket, access_key_id,
            status, created_at, updated_at, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id,
            input.guildId,
            input.settings.provider,
            JSON.stringify(input.settings.endpointFields ?? {}),
            input.settings.bucket,
            input.settings.accessKeyId,
            input.status,
            now,
            now,
            input.createdBy ?? null,
        );
        return storageProfiles.get(id)!;
    },

    get(id: string): StorageProfile | null {
        const row = db.prepare('SELECT * FROM storage_profile WHERE id = ?').get(id) as Row | undefined;
        return row ? fromRow(row) : null;
    },

    byStatus(guildId: string, status: StorageProfileStatus): StorageProfile[] {
        return (db.prepare('SELECT * FROM storage_profile WHERE guild_id = ? AND status = ? ORDER BY created_at DESC')
            .all(guildId, status) as Row[]).map(fromRow);
    },

    forGuild(guildId: string): StorageProfile[] {
        return (db.prepare('SELECT * FROM storage_profile WHERE guild_id = ? ORDER BY created_at DESC')
            .all(guildId) as Row[]).map(fromRow);
    },

    all(): StorageProfile[] {
        return (db.prepare('SELECT * FROM storage_profile ORDER BY created_at')
            .all() as Row[]).map(fromRow);
    },

    setStatus(id: string, status: StorageProfileStatus): void {
        db.prepare('UPDATE storage_profile SET status = ?, updated_at = ? WHERE id = ?')
            .run(status, Date.now(), id);
    },

    /** Drops what a bucket that never answered left behind: nothing was ever written there. */
    forgetUnused(guildId: string): void {
        for (const { id } of storageProfiles.byStatus(guildId, 'active')) {
            tenantSecretsRepository.remove({ scope: 'guild', scopeId: guildId, secretKey: storageProfileSecretKey(id) });
            db.prepare('DELETE FROM storage_profile WHERE id = ?').run(id);
        }
    },

    markVerification(id: string, status: string, error: string | null): void {
        db.prepare('UPDATE storage_profile SET verify_status = ?, verify_error = ?, updated_at = ? WHERE id = ?')
            .run(status, error, Date.now(), id);
    },
};

/**
 * Gives pre-profile BYOB installations a durable archive identity.
 *
 * A profile is per guild even when the physical bucket is shared.  In
 * particular, changing its role must never change another guild's view of the
 * same endpoint/bucket.  Disconnected storage has no stable credential and is
 * deliberately not resurrected by this backfill.
 */
export function ensureActiveStorageProfile(guildId: string, createdBy: string | null = null): StorageProfile | null {
    const active = storageProfiles.byStatus(guildId, 'active')[0];
    if (active) return active;
    const current = tenantAiSettingsRepository.get<{ storage?: TenantStorageSettings }>('guild', guildId)?.settings;
    const settings = current?.storage;
    if (!settings?.bucket || !settings.accessKeyId) return null;
    const stableSecret = { scope: 'guild' as const, scopeId: guildId, secretKey: STORAGE_SECRET_KEY };
    if (!tenantSecretsRepository.getMeta(stableSecret)) return null;

    const retained = storageProfiles.forGuild(guildId).find(profile => {
        if (profile.status === 'candidate') return false;
        try {
            return profile.provider === settings.provider
                && profile.bucket === settings.bucket
                && profile.accessKeyId === settings.accessKeyId
                && storageProfileLocation(profile) === storageProfileLocation({
                    ...profile, endpointFields: settings.endpointFields ?? {},
                });
        } catch (error) {
            // Not matching means a brand new profile row instead of reusing the
            // one that is already there: worth a line, because the duplicate is
            // the only visible symptom and it looks like the user's doing.
            logger('StorageProfiles').warn(
                `PROFILE_MATCH_FAILED for ${profile.id}, treating it as a different bucket: ${(error as Error).message}`,
                { guildId },
            );
            return false;
        }
    });
    if (retained) {
        storageProfiles.setStatus(retained.id, 'active');
        return storageProfiles.get(retained.id);
    }

    const profile = storageProfiles.create({ guildId, settings, status: 'active', createdBy });
    tenantSecretsRepository.clone(
        stableSecret,
        { scope: 'guild', scopeId: guildId, secretKey: storageProfileSecretKey(profile.id) },
        createdBy,
    );
    return profile;
}

/**
 * One store per profile, rebuilt only when the profile or its secret changes.
 *
 * Every archive read goes through here (`indexedLocations`), and a store is an S3
 * client with its own keep-alive pool: building one per read left one idle socket
 * open per audio line played. Garage never closes idle connections, so on
 * 18-10-2026 a few hundred lines of listening plus two days of uptime ran it out
 * of file descriptors and its S3 API died. Same fingerprint idea as
 * `tenantStorage.ts#resolveTenantStorage`.
 */
const profileStores = new Map<string, { fingerprint: string; store: ObjectStore }>();

export function objectStoreForProfile(profile: StorageProfile): ObjectStore | null {
    const identity = { scope: 'guild' as const, scopeId: profile.guildId, secretKey: storageProfileSecretKey(profile.id) };
    const meta = tenantSecretsRepository.getMeta(identity);
    if (!meta) return null;
    const fingerprint = [profile.provider, JSON.stringify(profile.endpointFields ?? {}), profile.bucket,
        profile.accessKeyId, meta.updatedAt].join('|');
    const cached = profileStores.get(profile.id);
    if (cached && cached.fingerprint === fingerprint) return cached.store;

    const secret = tenantSecretsRepository.getDecrypted(identity);
    if (!secret) return null;
    const store = createTenantStorageForProfile(profile.guildId, {
        provider: profile.provider,
        endpointFields: profile.endpointFields,
        bucket: profile.bucket,
        accessKeyId: profile.accessKeyId,
    }, secret, profile.id).objectStore;
    profileStores.set(profile.id, { fingerprint, store });
    return store;
}

export function fallbackObjectStores(guildId: string): ObjectStore[] {
    return storageProfiles.byStatus(guildId, 'fallback')
        .map(profile => {
            try { return objectStoreForProfile(profile); }
            catch { logger('Archive').warn(`Fallback profile ${profile.id} is unavailable`); return null; }
        })
        .filter((store): store is ObjectStore => store !== null);
}
