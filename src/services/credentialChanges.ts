import { db } from '../db/client';
import { tenantSecretsRepository } from '../db/repositories/TenantSecretsRepository';
import { invalidateTenant } from '../bard/ai/resolver';
import { probeProviderCredentials } from '../bard/ai/providerFactory';
import { classifyProviderError, redactKeyLike } from '../bard/ai/providerErrors';
import type { AIProvider } from '../config';
import {
    aiResource,
    providerFromResource,
    resourceProtection,
    type ResourceChange,
} from './resourceProtection';
import { Secret } from './secretVault';
import { resolveCredentials } from '../bard/ai/credentials';
import { PROVIDER_CREDENTIAL_POLICIES } from '../bard/ai/credentialPolicy';

export class ResourceChangeConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ResourceChangeConflictError';
    }
}

interface CredentialCandidate {
    provider: AIProvider;
    candidateSecretKey?: string;
    activeSecretKey: string;
    probeModel?: string;
}

function candidateOf(change: ResourceChange): CredentialCandidate | null {
    const provider = providerFromResource(change.resource);
    const activeSecretKey = String(change.candidate?.activeSecretKey ?? '');
    if (!provider || !activeSecretKey) return null;
    return {
        provider,
        activeSecretKey,
        candidateSecretKey: change.candidate?.candidateSecretKey
            ? String(change.candidate.candidateSecretKey) : undefined,
        probeModel: change.candidate?.probeModel ? String(change.candidate.probeModel) : undefined,
    };
}

function candidateSecretKey(changeId: string, activeSecretKey: string): string {
    return `candidate.${changeId}.${activeSecretKey}`;
}

function activate(change: ResourceChange): ResourceChange {
    const candidate = candidateOf(change);
    if (!candidate?.candidateSecretKey) {
        return resourceProtection.updateChange(change.id, {
            state: 'failed', error: 'changeCandidateGone',
        });
    }

    const promoted = db.transaction(() => {
        const current = resourceProtection.change(change.id)!;
        if (!['cutover', 'waiting_for_drain'].includes(current.state)) return false;
        if (resourceProtection.activeAiUses(change.guildId, change.resource) > 0) return false;
        const activeMeta = tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: change.guildId, secretKey: candidate.activeSecretKey,
        });
        if (current.candidate?.activeVersion !== (activeMeta?.updatedAt ?? null)) {
            resourceProtection.updateChange(change.id, { state: 'blocked', error: 'changeActiveMoved' });
            return false;
        }
        const recovering = resourceProtection.blocks(change.guildId, change.resource);
        if (!recovering && resourceProtection.dependencyCount(change.guildId) > 0) return false;
        // Retain the previous encrypted identity for incident investigation and
        // remote jobs whose provider account remains bound to that credential.
        tenantSecretsRepository.clone(
            { scope: 'guild', scopeId: change.guildId, secretKey: candidate.activeSecretKey },
            { scope: 'guild', scopeId: change.guildId, secretKey: `retired.${change.id}.${candidate.activeSecretKey}` },
            change.createdBy,
        );
        const ok = tenantSecretsRepository.promote(
            { scope: 'guild', scopeId: change.guildId, secretKey: candidate.candidateSecretKey! },
            { scope: 'guild', scopeId: change.guildId, secretKey: candidate.activeSecretKey },
            change.createdBy,
        );
        if (!ok) {
            resourceProtection.updateChange(change.id, {
                state: 'failed', error: 'changeCandidateUndecryptable',
            });
            return false;
        }
        tenantSecretsRepository.markVerification(
            { scope: 'guild', scopeId: change.guildId, secretKey: candidate.activeSecretKey }, 'OK', null,
        );
        resourceProtection.updateChange(change.id, { state: 'completed', dependencies: 0, error: null });
        return true;
    })();
    if (!promoted) return resourceProtection.change(change.id)!;
    invalidateTenant(change.guildId);
    resourceProtection.resolveIncident(change.guildId, change.resource);
    return resourceProtection.change(change.id)!;
}

function finishRemoval(change: ResourceChange): ResourceChange {
    const candidate = candidateOf(change);
    if (!candidate) {
        return resourceProtection.updateChange(change.id, {
            state: 'failed', error: 'changeMetadataIncomplete',
        });
    }
    const removed = db.transaction(() => {
        const current = resourceProtection.change(change.id)!;
        if (!['cutover', 'waiting_for_drain'].includes(current.state)) return false;
        if (resourceProtection.activeAiUses(change.guildId, change.resource) > 0) return false;
        const dependencies = resourceProtection.blocks(change.guildId, change.resource)
            ? 0 : resourceProtection.dependencyCount(change.guildId);
        if (dependencies > 0) {
            resourceProtection.updateChange(change.id, { state: 'waiting_for_drain', dependencies });
            return false;
        }
        tenantSecretsRepository.remove({
            scope: 'guild', scopeId: change.guildId, secretKey: candidate.activeSecretKey,
        });
        resourceProtection.updateChange(change.id, { state: 'completed', dependencies: 0 });
        return true;
    })();
    if (!removed) return resourceProtection.change(change.id)!;
    invalidateTenant(change.guildId);
    resourceProtection.openIncident(
        change.guildId,
        change.resource,
        'MISSING',
        `The ${candidate.provider} credential was removed.`,
        change.createdBy,
    );
    return resourceProtection.change(change.id)!;
}

export async function verifyAndScheduleCredentialChange(input: {
    guildId: string;
    provider: AIProvider;
    activeSecretKey: string;
    apiKey: string;
    probeModel: string;
    actorUserId: string;
}): Promise<ResourceChange> {
    const policy = PROVIDER_CREDENTIAL_POLICIES[input.provider];
    if (!policy.secretKey || policy.secretKey !== input.activeSecretKey) {
        throw new ResourceChangeConflictError('This provider does not support this credential identity.');
    }
    const resource = aiResource(input.provider);
    const trimmed = input.apiKey.trim();
    if (!trimmed) throw new Error('The key must not be empty');

    let change = db.transaction(() => {
        if (resourceProtection.activeChanges(input.guildId).some(change => change.resource === resource)) {
            throw new ResourceChangeConflictError(`A ${input.provider} change is already in progress.`);
        }
        const draft = resourceProtection.createChange({
        guildId: input.guildId,
        resource,
        action: 'replace',
        state: 'verifying',
        createdBy: input.actorUserId,
        });
    const candidateSecret = candidateSecretKey(draft.id, input.activeSecretKey);
    tenantSecretsRepository.put(
        { scope: 'guild', scopeId: input.guildId, secretKey: candidateSecret },
        trimmed,
        input.actorUserId,
    );
    return resourceProtection.updateChange(draft.id, {
        candidate: {
            provider: input.provider,
            activeSecretKey: input.activeSecretKey,
            activeVersion: tenantSecretsRepository.getMeta({ scope: 'guild', scopeId: input.guildId, secretKey: input.activeSecretKey })?.updatedAt ?? null,
            candidateSecretKey: candidateSecret,
            probeModel: input.probeModel,
        },
    });
    })();
    const candidateSecret = candidateSecretKey(change.id, input.activeSecretKey);

    try {
        await probeProviderCredentials({
            ...resolveCredentials(input.provider, { guildId: input.guildId }),
            secretKey: candidateSecret,
            apiKey: new Secret(trimmed),
            source: 'tenant',
        }, input.probeModel);
    } catch (error) {
        const classified = classifyProviderError(input.provider, error);
        tenantSecretsRepository.remove({
            scope: 'guild', scopeId: input.guildId, secretKey: candidateSecret,
        });
        if (resourceProtection.change(change.id)?.state !== 'verifying') return resourceProtection.change(change.id)!;
        return resourceProtection.updateChange(change.id, {
            state: 'failed', error: redactKeyLike(classified.raw.split(trimmed).join('***')).slice(0, 500) || classified.kind,
        });
    }

    if (resourceProtection.change(change.id)?.state !== 'verifying') {
        return resourceProtection.change(change.id)!;
    }

    const dependencies = resourceProtection.dependencyCount(input.guildId);
    change = resourceProtection.updateChange(change.id, {
        state: dependencies === 0 ? 'cutover' : 'waiting_for_drain',
        dependencies,
        error: null,
    });

    // A rejected current credential cannot drain work that it blocks. A verified
    // candidate is therefore promoted immediately as the recovery operation.
    const recovering = resourceProtection.openIncidents(input.guildId)
        .some(incident => incident.resource === resource);
    return dependencies === 0 || recovering ? activate(change) : change;
}

export function scheduleCredentialRemoval(input: {
    guildId: string;
    provider: AIProvider;
    activeSecretKey: string;
    actorUserId: string;
}): ResourceChange {
    if (PROVIDER_CREDENTIAL_POLICIES[input.provider].secretKey !== input.activeSecretKey) {
        throw new ResourceChangeConflictError('This provider does not support this credential identity.');
    }
    return db.transaction(() => {
    const resource = aiResource(input.provider);
    if (resourceProtection.activeChanges(input.guildId).some(change => change.resource === resource)) {
        throw new ResourceChangeConflictError(`A ${input.provider} change is already in progress.`);
    }
    const dependencies = resourceProtection.dependencyCount(input.guildId);
    const change = resourceProtection.createChange({
        guildId: input.guildId,
        resource,
        action: 'remove',
        state: dependencies === 0 ? 'cutover' : 'waiting_for_drain',
        dependencies,
        candidate: { provider: input.provider, activeSecretKey: input.activeSecretKey },
        createdBy: input.actorUserId,
    });
    return dependencies === 0 ? finishRemoval(change) : change;
    })();
}

export function emergencyDisableCredential(input: {
    guildId: string;
    provider: AIProvider;
    activeSecretKey: string;
    actorUserId: string;
}): void {
    for (const change of resourceProtection.activeChanges(input.guildId)) {
        if (change.resource === aiResource(input.provider)) {
            resourceProtection.updateChange(change.id, { state: 'cancelled' });
        }
    }
    const identity = {
        scope: 'guild' as const,
        scopeId: input.guildId,
        secretKey: input.activeSecretKey,
    };
    if (tenantSecretsRepository.getMeta(identity)) {
        tenantSecretsRepository.markVerification(
            identity, 'AUTH_FAILED', 'Disabilitata immediatamente da un amministratore.',
        );
    }
    invalidateTenant(input.guildId);
    resourceProtection.openIncident(
        input.guildId,
        aiResource(input.provider),
        'EMERGENCY_DISABLED',
        'The credential is kept encrypted, but every new use is blocked.',
        input.actorUserId,
    );
}

export function processPendingCredentialChanges(guildId?: string): ResourceChange[] {
    const completed: ResourceChange[] = [];
    for (const change of resourceProtection.pendingChanges()) {
        if (guildId && change.guildId !== guildId) continue;
        if (!providerFromResource(change.resource)) continue;
        const dependencies = resourceProtection.dependencyCount(change.guildId);
        const recovering = resourceProtection.blocks(change.guildId, change.resource);
        if (dependencies > 0 && !recovering) {
            resourceProtection.updateChange(change.id, { dependencies });
            continue;
        }
        if (change.action === 'replace') completed.push(activate(change));
        if (change.action === 'remove') completed.push(finishRemoval(change));
    }
    return completed;
}

export function cancelCredentialChange(guildId: string, changeId: string): ResourceChange {
    return db.transaction(() => {
        const current = resourceProtection.change(changeId, guildId);
        if (!current || !providerFromResource(current.resource)
            || !['verifying', 'waiting_for_drain', 'blocked'].includes(current.state)) {
            throw new ResourceChangeConflictError('This credential change cannot be cancelled.');
        }
        const candidate = candidateOf(current);
        if (candidate?.candidateSecretKey) tenantSecretsRepository.remove({
            scope: 'guild', scopeId: guildId, secretKey: candidate.candidateSecretKey,
        });
        return resourceProtection.updateChange(current.id, { state: 'cancelled' });
    })();
}
