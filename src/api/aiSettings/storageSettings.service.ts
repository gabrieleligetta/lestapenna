import {
    BadRequestException,
    ConflictException,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { type TenantAiSettings, type TenantJanitorSettings, invalidateTenant } from '../../bard/ai/resolver';
import { requiresPublicRemoteMachine } from '../../config';
import { tenantAiSettingsRepository } from '../../db/repositories/TenantAiSettingsRepository';
import { tenantSecretsRepository } from '../../db/repositories/TenantSecretsRepository';
import { guildArchiveBacklog, resumeGuildArchiveUploads } from '../../services/archiveUploadOutbox';
import {
    neverWorked,
    OBJECT_STORAGE_RESOURCE,
    resourceProtection,
    wasInUse,
} from '../../services/resourceProtection';
import { secretVault } from '../../services/secretVault';
import {
    STORAGE_SECRET_KEY,
    StorageEndpointError,
    listStorageProviders,
    storageEndpoint,
    storageFieldValues,
    storageProvider,
} from '../../services/storageProviders';
import { ensureActiveStorageProfile, storageProfiles } from '../../services/storageProfiles';
import {
    scheduleStorageInventory,
    storageInventorySummary,
    storageInventoryUnavailable,
    type StorageInventoryStatus,
} from '../../services/storageInventory';
import {
    scheduleStorageMigration,
    scheduleStorageRemoval,
    StorageMigrationConflictError,
} from '../../services/storageMigration';
import {
    forgetTenantStorage,
    hasTenantStorage,
    storageSettingsFor,
    testTenantStorage,
} from '../../services/tenantStorage';
import {
    type JanitorPatchDto,
    type PutStorageSettingsDto,
    type StartStorageMigrationDto,
    type StorageInventoryJobDto,
    type StorageInventorySummaryDto,
    type StorageProfileDto,
    type StorageProfileExclusiveDto,
    type StorageProviderDto,
    type StorageSettingsDto,
    type StorageTestResultDto,
    type StorageUsageDto,
} from './aiSettings.dto';
import { toResourceChangeDto } from './resourceChangeDto';

const MAX_RETENTION_DAYS = 3650;

function inventoryDto(summary: ReturnType<typeof storageInventorySummary>): StorageInventorySummaryDto {
    return {
        state: summary.state, indexed_at: summary.indexedAt,
        objects: summary.objects, bytes: summary.bytes,
        owned_objects: summary.ownedObjects, owned_bytes: summary.ownedBytes,
        exclusive_objects: summary.exclusiveObjects, exclusive_bytes: summary.exclusiveBytes,
        probable_duplicates: summary.probableDuplicates,
        confirmed_duplicates: summary.confirmedDuplicates,
        conflicts: summary.conflicts, unassigned_objects: summary.unassignedObjects,
        categories: summary.categories, error: summary.error,
    };
}

function inventoryJobDto(status: StorageInventoryStatus): StorageInventoryJobDto {
    return {
        id: status.id, profile_id: status.profileId, state: status.state, reason: status.reason,
        objects: status.objects, bytes: status.bytes, error: status.error,
        created_at: status.createdAt, completed_at: status.completedAt,
    };
}

/** Storage settings concern inherited by the public AI settings facade. */
export class StorageSettingsService {
    /** The stores a table can bring, with what each one costs and asks for. */
    storageProviders(): StorageProviderDto[] {
        return listStorageProviders().map(provider => ({
            id: provider.id,
            label: provider.label,
            description: provider.description,
            free_tier_gb: provider.freeTierGb,
            card_at_signup: provider.cardAtSignup,
            console_url: provider.consoleUrl,
            credential_hint: provider.credentialHint,
            fields: provider.fields.map(field => ({
                name: field.name,
                kind: field.kind,
                label: field.label,
                hint: field.hint ?? null,
                placeholder: field.placeholder ?? null,
                options: field.options ?? null,
                optional: field.optional === true,
            })),
        }));
    }

    /**
     * What this table has configured, without a word of the secret half.
     *
     * `endpoint` is recomputed here rather than read back: it is the same value
     * the resolver will build, so a settings page that shows one thing and a
     * worker that uses another is not a state this can reach.
     */
    readStorage(guildId: string): StorageSettingsDto {
        const stored = storageSettingsFor(guildId);
        const meta = tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
        });

        let endpoint: string | null = null;
        if (stored) {
            try {
                const provider = storageProvider(stored.provider);
                if (provider) {
                    endpoint = storageEndpoint(
                        provider,
                        storageFieldValues(provider, stored.endpointFields),
                        { allowPrivateAddress: !requiresPublicRemoteMachine(guildId) },
                    );
                }
            } catch {
                // A row that no longer resolves is shown as «no endpoint» rather
                // than breaking the page: the form is where it gets fixed.
                endpoint = null;
            }
        }

        return {
            provider: stored?.provider ?? null,
            endpoint_fields: stored?.endpointFields ?? null,
            // `||`, not `??`: a half-filled draft stores the empty string, and
            // «not chosen yet» has to arrive as one value rather than two.
            bucket: stored?.bucket || null,
            access_key_id: stored?.accessKeyId || null,
            endpoint,
            secret_configured: meta !== undefined,
            managed_change_required: !neverWorked(guildId, STORAGE_SECRET_KEY, OBJECT_STORAGE_RESOURCE)
                && (meta !== undefined || storageProfiles.byStatus(guildId, 'active').length > 0
                    || storageProfiles.byStatus(guildId, 'fallback').length > 0),
            active_profile_id: storageProfiles.byStatus(guildId, 'active')[0]?.id ?? null,
            secret_hint: meta?.hint ?? null,
            verify_status: meta?.verifyStatus ?? null,
            verify_error: meta?.verifyError ?? null,
            last_verified_at: meta?.lastVerifiedAt ?? null,
            janitor: {
                enabled: stored?.janitor?.enabled ?? true,
                quota_gb: stored?.janitor?.quotaGb ?? null,
                raw_audio_retention_days: stored?.janitor?.rawAudioRetentionDays ?? null,
                decided_by: stored?.janitor?.decidedBy ?? null,
                decided_at: stored?.janitor?.decidedAt ?? null,
            },
            usable: hasTenantStorage(guildId),
            backlog: guildArchiveBacklog(guildId),
        };
    }

    /**
     * Saves where this table keeps its own bytes.
     *
     * The endpoint is built and checked before anything is stored, so a set of
     * values that cannot produce a valid address is refused at the form instead
     * of failing later inside a worker, where nobody is looking.
     */
    putStorage(guildId: string, body: PutStorageSettingsDto, actorUserId: string): StorageSettingsDto {
        const provider = storageProvider(body?.provider);
        if (!provider) {
            throw new BadRequestException({
                message: `Unknown storage provider: ${body?.provider}`,
                code: 'PROVIDER_UNKNOWN',
            });
        }

        const bucket = typeof body.bucket === 'string' ? body.bucket.trim() : '';
        // It goes into a URL path on every request; a name with a slash in it
        // would address something else entirely. Checked whenever there is one
        // to check — an empty bucket is «not chosen yet», not a bad name.
        if (bucket && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,254}$/.test(bucket)) {
            throw new BadRequestException({
                message: 'That is not a valid bucket name',
                code: 'BUCKET_INVALID',
            });
        }

        const accessKeyId = typeof body.access_key_id === 'string' ? body.access_key_id.trim() : '';

        /**
         * A half-filled configuration is stored, not refused.
         *
         * The wizard asks for the bucket on one step and the key on the next, and
         * a form that only saves when it is whole loses the first step to a closed
         * tab — which is exactly what the key wizard does not do, since it stores
         * each key as it is pasted. Nothing downstream is fooled by the draft:
         * `hasTenantStorage` wants provider, bucket, access key AND the secret, so
         * a partial row leaves the table unable to record, and the janitor's
         * sweep skips it, precisely as before it existed.
         *
         * The endpoint is therefore validated only once the configuration claims
         * to be complete: mid-draft the region is half typed by definition, and
         * refusing every keystroke would be worse than storing an address nobody
         * is going to use yet.
         */
        const complete = bucket !== '' && accessKeyId !== '';

        let endpointFields: Record<string, string>;
        try {
            endpointFields = storageFieldValues(provider, body.endpoint_fields);
            if (complete) {
                storageEndpoint(provider, endpointFields, {
                    allowPrivateAddress: !requiresPublicRemoteMachine(guildId),
                });
            }
        } catch (error) {
            // The site says this in its own language, from the code; the text
            // is what a caller without translations gets.
            if (error instanceof StorageEndpointError) {
                if (!complete) {
                    // A draft whose fields do not resolve yet: keep what was typed
                    // rather than throw away the step somebody just filled in.
                    endpointFields = Object.fromEntries(
                        Object.entries(body.endpoint_fields ?? {})
                            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
                    );
                } else {
                    throw new BadRequestException({
                        message: error.message,
                        code: error.code,
                        params: error.params,
                    });
                }
            } else {
                throw error;
            }
        }

        const current = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.settings ?? {};
        const locationChanged = !!current.storage && (
            current.storage.provider !== provider.id
            || current.storage.bucket !== bucket
            || current.storage.accessKeyId !== accessKeyId
            || JSON.stringify(current.storage.endpointFields ?? {}) !== JSON.stringify(endpointFields)
        );
        const unused = neverWorked(guildId, STORAGE_SECRET_KEY, OBJECT_STORAGE_RESOURCE);
        const activeStorageEstablished = !unused && (storageProfiles.byStatus(guildId, 'active').length > 0
            || storageProfiles.byStatus(guildId, 'fallback').length > 0
            || (!!current.storage?.bucket
            && !!current.storage.accessKeyId
            && tenantSecretsRepository.getMeta({
                scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
            }) !== undefined));
        if (activeStorageEstablished && locationChanged) {
            throw new ConflictException({
                code: 'STORAGE_MIGRATION_REQUIRED',
                message: 'Use the managed migration to change an active archive profile.',
            });
        }
        const janitor = this.validateJanitor(body.janitor, current.storage?.janitor, actorUserId);

        if (unused) storageProfiles.forgetUnused(guildId);
        tenantAiSettingsRepository.put('guild', guildId, {
            ...current,
            storage: { provider: provider.id, endpointFields, bucket, accessKeyId, janitor },
        }, actorUserId);
        invalidateTenant(guildId);
        forgetTenantStorage(guildId);

        return this.readStorage(guildId);
    }

    async migrateStorage(
        guildId: string,
        body: StartStorageMigrationDto,
        actorUserId: string,
    ) {
        if (!secretVault.isEnabled()) {
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }
        const provider = storageProvider(body?.provider);
        if (!provider) throw new BadRequestException({ code: 'PROVIDER_UNKNOWN', message: 'Unknown storage provider' });
        const bucket = typeof body.bucket === 'string' ? body.bucket.trim() : '';
        const accessKeyId = typeof body.access_key_id === 'string' ? body.access_key_id.trim() : '';
        const secretAccessKey = typeof body.secret_access_key === 'string' ? body.secret_access_key.trim() : '';
        const mode = body?.mode;
        if (!bucket || !accessKeyId || !secretAccessKey) {
            throw new BadRequestException('Provider, bucket and both credential halves are required');
        }
        if (!['copy', 'keep_readonly', 'detach'].includes(mode)) {
            throw new BadRequestException({ code: 'STORAGE_MODE_REQUIRED', message: 'Choose how to handle the old archive' });
        }
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,254}$/.test(bucket)) {
            throw new BadRequestException({ code: 'BUCKET_INVALID', message: 'That is not a valid bucket name' });
        }
        let endpointFields: Record<string, string>;
        try {
            endpointFields = storageFieldValues(provider, body.endpoint_fields);
            storageEndpoint(provider, endpointFields, {
                allowPrivateAddress: !requiresPublicRemoteMachine(guildId),
            });
        } catch (error) {
            if (error instanceof StorageEndpointError) {
                throw new BadRequestException({ message: error.message, code: error.code, params: error.params });
            }
            throw error;
        }
        try {
            return toResourceChangeDto(await scheduleStorageMigration({
                guildId,
                settings: { provider: provider.id, endpointFields, bucket, accessKeyId },
                secretAccessKey,
                actorUserId,
                mode,
            }));
        } catch (error) {
            if (error instanceof StorageMigrationConflictError) {
                throw new ConflictException({ code: 'RESOURCE_CHANGE_PENDING', message: error.message });
            }
            throw error;
        }
    }

    /**
     * The deletion policy, which is a decision and is therefore recorded.
     *
     * `decidedBy`/`decidedAt` do not reuse `tenant_ai_settings.updated_by`,
     * because that one moves on any other settings change: switching the
     * janitor off means taking on the retention of other people's voices, and
     * that has to stay attached to the choice that was made rather than to
     * whoever last touched a model select.
     */
    private validateJanitor(
        patch: JanitorPatchDto | undefined,
        current: TenantJanitorSettings | undefined,
        actorUserId: string,
    ): TenantJanitorSettings {
        // Absent means «leave it alone», so that saving a rotated key does not
        // silently re-enable deletion a table had switched off. With nothing
        // stored either, the default policy applies and NOBODY has decided
        // anything yet — which is what an unstamped `decidedAt` means, and what
        // the setup page reads to know the cleanup step is still owed.
        if (!patch) return current ?? { enabled: true };

        const enabled = patch.enabled !== false;

        const quotaGb = patch.quota_gb ?? undefined;
        if (quotaGb !== undefined && (!Number.isFinite(quotaGb) || quotaGb <= 0)) {
            throw new BadRequestException({
                message: 'The quota has to be a positive number of GB',
                code: 'QUOTA_INVALID',
            });
        }
        // A first draft carries the default switch, which nobody has decided on yet: refusing it
        // would refuse the bucket typed beside it, two steps before the quota is even asked for.
        const undecidedDraft = !patch.decided && enabled && current?.enabled !== false
            && current?.decidedAt === undefined && current?.quotaGb === undefined;
        if (enabled && quotaGb === undefined && !undecidedDraft) {
            // The pressure pass has nothing to aim below without it, and asking
            // for it here is what makes «turn it on» a considered answer.
            throw new BadRequestException({
                message: 'Turning the cleanup on needs the free space your plan includes',
                code: 'QUOTA_REQUIRED',
            });
        }

        const retention = patch.raw_audio_retention_days ?? undefined;
        if (retention !== undefined
            && (!Number.isInteger(retention) || retention < 0 || retention > MAX_RETENTION_DAYS)) {
            throw new BadRequestException({
                message: `Retention has to be between 0 and ${MAX_RETENTION_DAYS} days`,
                code: 'RETENTION_INVALID',
                params: { max: String(MAX_RETENTION_DAYS) },
            });
        }

        /**
         * Who decided, and when — stamped by a decision, not by a draft.
         *
         * Two things count as one: the switch actually moving, and the person
         * saying so on the cleanup step (`decided`). Everything else — a bucket
         * typed on the first step, a rotated key, a quota corrected — is
         * housekeeping and leaves the record alone.
         *
         * Without this, the first draft of the wizard stamped a decision on
         * behalf of somebody who had not yet seen the step, and the setup page
         * then called the storage finished while its last step had never been
         * opened.
         */
        const decided = patch.decided === true || (current !== undefined && current.enabled !== enabled);
        return {
            enabled,
            quotaGb,
            rawAudioRetentionDays: retention,
            decidedBy: decided ? actorUserId : current?.decidedBy,
            decidedAt: decided ? Date.now() : current?.decidedAt,
        };
    }

    /** Stores the secret access key. Write-only, like every credential here. */
    putStorageSecret(guildId: string, value: string, actorUserId: string): void {
        if (!secretVault.isEnabled()) {
            throw new ServiceUnavailableException('The secret vault is not configured on this instance');
        }
        const trimmed = value?.trim();
        if (!trimmed) throw new BadRequestException('The value must not be empty');

        const unused = neverWorked(guildId, STORAGE_SECRET_KEY, OBJECT_STORAGE_RESOURCE);
        if (!unused && tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY,
        })) {
            throw new ConflictException({
                code: 'STORAGE_MIGRATION_REQUIRED',
                message: 'Use the managed archive change to replace active storage credentials.',
            });
        }

        if (unused) storageProfiles.forgetUnused(guildId);
        tenantSecretsRepository.put(
            { scope: 'guild', scopeId: guildId, secretKey: STORAGE_SECRET_KEY }, trimmed, actorUserId,
        );
        invalidateTenant(guildId);
        forgetTenantStorage(guildId);
    }

    removeStorageSecret(guildId: string, actorUserId: string): void {
        try {
            scheduleStorageRemoval(guildId, actorUserId);
        } catch (error) {
            if (error instanceof StorageMigrationConflictError) {
                throw new ConflictException({ code: 'RESOURCE_CHANGE_PENDING', message: error.message });
            }
            throw error;
        }
    }

    /** Writes, reads back and removes one small object, from the server. */
    async testStorage(guildId: string): Promise<StorageTestResultDto> {
        const identity = { scope: 'guild' as const, scopeId: guildId, secretKey: STORAGE_SECRET_KEY };
        const version = tenantSecretsRepository.getMeta(identity)?.updatedAt;
        const settingsVersion = tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.updatedAt;
        const outcome = await testTenantStorage(guildId);

        if (tenantSecretsRepository.getMeta(identity)?.updatedAt !== version
            || tenantAiSettingsRepository.get<TenantAiSettings>('guild', guildId)?.updatedAt !== settingsVersion
            || resourceProtection.activeChanges(guildId).some(change => change.resource === OBJECT_STORAGE_RESOURCE)) {
            throw new ConflictException('The archive changed during verification. Verify the current archive again.');
        }
        const inUse = wasInUse(guildId, STORAGE_SECRET_KEY, OBJECT_STORAGE_RESOURCE);
        if (tenantSecretsRepository.getMeta(identity)) {
            // Persisted so the page still says it after a reload, exactly as the
            // provider keys do.
            tenantSecretsRepository.markVerification(identity, outcome.status, outcome.detail ?? '');
        }
        if (outcome.status === 'OK') {
            resourceProtection.resolveIncident(guildId, OBJECT_STORAGE_RESOURCE);
            resumeGuildArchiveUploads(guildId);
        } else if (inUse && outcome.status !== 'UNREACHABLE') {
            resourceProtection.openIncident(guildId, OBJECT_STORAGE_RESOURCE, outcome.status, outcome.detail);
        }
        invalidateTenant(guildId);

        return outcome;
    }

    /** How full the table's own bucket is, against the quota it declared. */
    async storageUsage(guildId: string): Promise<StorageUsageDto> {
        const profile = ensureActiveStorageProfile(guildId);
        if (!profile) return { bytes: 0, objects: 0, percent_used: null, error: 'PROFILE_UNRESOLVED' };
        const summary = storageInventorySummary(profile);
        if (summary.indexedAt === null) {
            scheduleStorageInventory(profile.id, guildId, 'manual');
            return { bytes: 0, objects: 0, percent_used: null, error: summary.error ?? 'INVENTORY_NOT_READY' };
        }
        const quotaGb = storageSettingsFor(guildId)?.janitor?.quotaGb;
        return {
            bytes: summary.ownedBytes,
            objects: summary.ownedObjects,
            percent_used: quotaGb ? (summary.ownedBytes / (quotaGb * 1024 ** 3)) * 100 : null,
            error: summary.error,
        };
    }

    /**
     * Every bucket this table has written to, and what each one is doing now.
     *
     * `fallback` ones remain readable after that explicit migration choice;
     * detached ones stay visible so the user can review or reconnect them.
     */
    storageProfileList(guildId: string): StorageProfileDto[] {
        return (['active', 'fallback', 'detached'] as const)
            .flatMap(status => storageProfiles.byStatus(guildId, status))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(profile => {
                const provider = storageProvider(profile.provider);
                let endpoint: string | null = null;
                try {
                    endpoint = provider
                        ? storageEndpoint(provider, storageFieldValues(provider, profile.endpointFields), {
                            allowPrivateAddress: !requiresPublicRemoteMachine(guildId),
                        })
                        : null;
                } catch {
                    // Same reasoning as `readStorage`: a row that no longer
                    // resolves is shown without an endpoint, not hidden.
                    endpoint = null;
                }
                return {
                    id: profile.id,
                    provider: profile.provider,
                    provider_label: provider?.label ?? null,
                    bucket: profile.bucket,
                    endpoint,
                    status: profile.status as 'active' | 'fallback' | 'detached',
                    verify_status: profile.verifyStatus ?? null,
                    created_at: profile.createdAt,
                    updated_at: profile.updatedAt,
                    inventory: inventoryDto(storageInventorySummary(profile)),
                };
            });
    }

    storageProfileInventory(guildId: string, profileId: string): StorageInventorySummaryDto {
        const profile = storageProfiles.get(profileId);
        if (!profile || profile.guildId !== guildId) {
            throw new NotFoundException({ message: 'Unknown storage profile', code: 'PROFILE_UNKNOWN' });
        }
        return inventoryDto(storageInventorySummary(profile));
    }

    rebuildStorageProfileInventory(guildId: string, profileId: string): StorageInventoryJobDto {
        const profile = storageProfiles.get(profileId);
        if (!profile || profile.guildId !== guildId) {
            throw new NotFoundException({ message: 'Unknown storage profile', code: 'PROFILE_UNKNOWN' });
        }
        return inventoryJobDto(scheduleStorageInventory(profileId, guildId, 'manual'));
    }

    /**
     * Stops reading an old bucket, or starts again.
     *
     * Detaching keeps both the bucket and its credential: it is a decision about
     * where this software looks, not a deletion, and it is meant to be
     * reversible by the same person who took it. Only the two read states can be
     * set — becoming the store that is *written* to is what a migration is for,
     * and letting it be relabelled here would put a table's recordings on a
     * bucket without anything having copied them there.
     */
    setStorageProfileStatus(
        guildId: string,
        profileId: string,
        status: 'fallback' | 'detached',
    ): StorageProfileDto[] {
        const profile = storageProfiles.get(profileId);
        if (!profile || profile.guildId !== guildId) {
            throw new NotFoundException({ message: 'Unknown storage profile', code: 'PROFILE_UNKNOWN' });
        }
        if (profile.status !== 'fallback' && profile.status !== 'detached') {
            throw new BadRequestException({
                message: `A ${profile.status} profile cannot be relabelled; migrate instead`,
                code: 'PROFILE_NOT_RELABELLABLE',
            });
        }
        storageProfiles.setStatus(profileId, status);
        if (status === 'fallback') scheduleStorageInventory(profileId, guildId, 'profile_change');
        return this.storageProfileList(guildId);
    }

    /**
     * What would stop being readable if this profile were detached.
     *
     * Two listings and a set difference, deliberately: asking the old bucket for
     * one `HEAD` per object is exactly the pattern that emptied a provider's
     * daily transaction cap, and a listing is metered on a different counter and
     * answers a thousand keys at a time.
     *
     * The difference is taken the way a *reader* resolves a key, not on the raw
     * string. `recordings/<session>/x` and `recordings/<guild>/<session>/x` are
     * the same object under two layouts — `findS3Object` tries both — and the
     * newer bucket holds the guild-scoped form. Comparing the strings reported
     * 93 objects as exclusive on a bucket that had been copied in full: the kind
     * of false alarm that keeps somebody paying for a store they do not need,
     * and that teaches them to distrust the number on the day it says zero.
     *
     * Size is part of identity here. A counterpart of a different length is not
     * the copy this one is: the three that survived that comparison were the
     * only three that genuinely mattered.
     */
    async storageProfileExclusive(guildId: string, profileId: string): Promise<StorageProfileExclusiveDto> {
        const profile = storageProfiles.get(profileId);
        if (!profile || profile.guildId !== guildId) {
            throw new NotFoundException({ message: 'Unknown storage profile', code: 'PROFILE_UNKNOWN' });
        }
        const summary = storageInventorySummary(profile);
        if (summary.state !== 'completed') {
            scheduleStorageInventory(profileId, guildId, 'manual');
            return { objects: 0, bytes: 0, samples: [], error: summary.error ?? 'INVENTORY_NOT_READY' };
        }
        return { ...storageInventoryUnavailable(profile), error: null };
    }

}
