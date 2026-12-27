import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { tenantSecretsRepository } from '../db/repositories/TenantSecretsRepository';
import { redactKeyLike } from '../bard/ai/providerErrors';
import { ProviderCallError } from '../bard/ai/providerErrors';
import type { AIProvider } from '../config';
import { resourcePolicy } from './resourcePolicy';
import { parseStoredJson } from '../utils/storedJson';
import { logger } from '../utils/logger';

export const OBJECT_STORAGE_RESOURCE = 'object-storage' as const;
export type ProtectedResource = `ai:${AIProvider}` | typeof OBJECT_STORAGE_RESOURCE;
export type OperationalState = 'healthy' | 'maintenance' | 'degraded' | 'recovering';

export class ResourceAdmissionBlockedError extends Error {
    readonly code = 'RESOURCE_DEPENDENCY_BLOCKED';
    constructor(readonly guildId: string, readonly resource: ProtectedResource) {
        super('This operation is paused until the server dependency is restored or its change completes.');
        this.name = 'ResourceAdmissionBlockedError';
    }
}

export function aiResource(provider: AIProvider): ProtectedResource {
    return `ai:${provider}`;
}

export function providerFromResource(resource: ProtectedResource): AIProvider | null {
    return resource.startsWith('ai:') ? resource.slice(3) as AIProvider : null;
}

/** A durable configuration pause presented through the existing retry boundaries. */
export class ResourceDependencyBlockedError extends ProviderCallError {
    readonly resource: ProtectedResource;

    constructor(readonly guildId: string, readonly provider: AIProvider) {
        const resource = aiResource(provider);
        super({
            provider,
            status: null,
            raw: `RESOURCE_DEPENDENCY_BLOCKED:${resource}`,
            kind: 'UNREACHABLE',
            retryable: true,
            actionableByUser: true,
        }, 'configuration');
        this.resource = resource;
        this.name = 'ResourceDependencyBlockedError';
    }
}

/** A user-repairable dependency must park work, never exhaust its attempts. */
export function isCredentialFailure(error: unknown): error is ProviderCallError {
    return error instanceof ProviderCallError
        && ['AUTH_FAILED', 'QUOTA_EXHAUSTED'].includes(error.classification.kind);
}

export function rethrowResourcePause(error: unknown): void {
    if (error instanceof ResourceDependencyBlockedError || isCredentialFailure(error)) throw error;
}

export function recordCredentialIncident(guildId: string, error: unknown): void {
    if (isCredentialFailure(error)) {
        resourceProtection.openIncident(guildId, aiResource(error.classification.provider),
            error.classification.kind, error.classification.raw);
    }
}

export interface ResourceIncident {
    id: string;
    guildId: string;
    resource: ProtectedResource;
    reason: string;
    detail: string | null;
    status: 'open' | 'resolved';
    openedAt: number;
    updatedAt: number;
    resolvedAt: number | null;
    lastDiscordAt: number | null;
    openedBy: string | null;
    acknowledged: boolean;
}

export interface ResourceChange {
    id: string;
    guildId: string;
    resource: ProtectedResource;
    action: 'replace' | 'remove' | 'disable' | 'migrate';
    state: 'verifying' | 'waiting_for_drain' | 'copying' | 'reconciling' | 'cutover'
        | 'completed' | 'paused' | 'blocked' | 'failed' | 'cancelled';
    candidate: Record<string, unknown> | null;
    dependencies: number;
    error: string | null;
    createdAt: number;
    updatedAt: number;
    completedAt: number | null;
    createdBy: string | null;
}

interface IncidentRow {
    id: string;
    guild_id: string;
    resource: ProtectedResource;
    reason: string;
    detail: string | null;
    status: 'open' | 'resolved';
    opened_at: number;
    updated_at: number;
    resolved_at: number | null;
    last_discord_at: number | null;
    opened_by: string | null;
    acknowledged?: number;
}

interface ChangeRow {
    id: string;
    guild_id: string;
    resource: ProtectedResource;
    action: ResourceChange['action'];
    state: ResourceChange['state'];
    candidate_json: string | null;
    dependencies: number;
    error: string | null;
    created_at: number;
    updated_at: number;
    completed_at: number | null;
    created_by: string | null;
}

const listeners = new Set<(incident: ResourceIncident, event: 'opened' | 'resolved') => void>();
const changeListeners = new Set<(change: ResourceChange) => void>();

const log = logger('ResourceProtection');

/**
 * A listener throwing means one notification was never delivered.
 *
 * The durable state is unaffected and polling will catch up, which is why this
 * is not fatal — but it used to be an empty catch, and a table that was never
 * told its dependency broke looked exactly like a table that was.
 */
function listenerFailed(event: string, error: unknown, guildId: string): void {
    log.warn(`LISTENER_DROPPED ${event}: ${(error as Error).message}`, { guildId });
}

function incidentFrom(row: IncidentRow): ResourceIncident {
    return {
        id: row.id,
        guildId: row.guild_id,
        resource: row.resource,
        reason: row.reason,
        detail: row.detail,
        status: row.status,
        openedAt: row.opened_at,
        updatedAt: row.updated_at,
        resolvedAt: row.resolved_at,
        lastDiscordAt: row.last_discord_at,
        openedBy: row.opened_by,
        acknowledged: row.acknowledged === 1,
    };
}

function changeFrom(row: ChangeRow): ResourceChange {
    const candidate = parseStoredJson<Record<string, unknown>>(
        row.candidate_json,
        'resource_change.candidate_json',
        { changeId: row.id, guildId: row.guild_id },
    );
    return {
        id: row.id,
        guildId: row.guild_id,
        resource: row.resource,
        action: row.action,
        state: row.state,
        candidate,
        dependencies: row.dependencies,
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completedAt: row.completed_at,
        createdBy: row.created_by,
    };
}

/**
 * A credential whose every check has failed: nothing was ever done with it.
 *
 * A first key pasted wrong is a typo, not an outage. Nothing depends on it, so it can be
 * overwritten in place and nobody is told that a system has degraded. One that did work and
 * stopped goes through the managed change, whatever its latest check said.
 */
export function neverWorked(guildId: string, secretKey: string, resource: ProtectedResource): boolean {
    const status = tenantSecretsRepository.getMeta({ scope: 'guild', scopeId: guildId, secretKey })?.verifyStatus;
    return !!status && status !== 'OK' && !wasInUse(guildId, secretKey, resource);
}

/** Whether a check that just failed is news: the credential worked before, or is known to be broken. */
export function wasInUse(guildId: string, secretKey: string, resource: ProtectedResource): boolean {
    return !!tenantSecretsRepository.getMeta({ scope: 'guild', scopeId: guildId, secretKey })?.workedAt
        || resourceProtection.openIncidents(guildId).some(incident => incident.resource === resource)
        // An upload that landed proves the archive better than any check.
        || (resource === OBJECT_STORAGE_RESOURCE && !!db.prepare(
            "SELECT 1 FROM archive_upload WHERE guild_id = ? AND status = 'completed' LIMIT 1").get(guildId));
}

export const resourceProtection = {
    assertAdmission(guildId: string): void {
        const incident = resourceProtection.openIncidents(guildId)[0];
        const change = resourceProtection.activeChanges(guildId).find(item => item.action !== 'migrate');
        const resource = incident?.resource ?? change?.resource;
        if (resource) throw new ResourceAdmissionBlockedError(guildId, resource);
    },
    onIncident(listener: (incident: ResourceIncident, event: 'opened' | 'resolved') => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },

    /**
     * A change reaching its end, once, where it ends.
     *
     * An incident is a state and can be re-read; a change finishing is an
     * event, and it used to be observable only by watching a panel at the
     * moment it happened. Somebody who started a copy and closed the tab was
     * told nothing, ever — not that it worked, not that it stopped.
     */
    onChangeSettled(listener: (change: ResourceChange) => void): () => void {
        changeListeners.add(listener);
        return () => changeListeners.delete(listener);
    },

    /** What finished recently, so a page reopened after it can still say so. */
    recentlySettled(guildId: string, since: number): ResourceChange[] {
        return (db.prepare(`SELECT * FROM resource_change WHERE guild_id = ?
            AND state IN ('completed', 'failed', 'cancelled') AND completed_at > ?
            ORDER BY completed_at DESC`).all(guildId, since) as ChangeRow[]).map(changeFrom);
    },

    openIncident(
        guildId: string,
        resource: ProtectedResource,
        reason: string,
        detail?: string | null,
        openedBy?: string | null,
    ): ResourceIncident {
        const result = db.transaction(() => {
        const now = Date.now();
        const safeDetail = detail ? redactKeyLike(detail).slice(0, 500) : null;
        const existing = db.prepare(
            `SELECT * FROM resource_incident WHERE guild_id = ? AND resource = ? AND status = 'open'`,
        ).get(guildId, resource) as IncidentRow | undefined;

        if (existing) {
            db.prepare(`UPDATE resource_incident SET reason = ?, detail = ?, updated_at = ? WHERE id = ?`)
                .run(reason, safeDetail, now, existing.id);
            return { incident: incidentFrom({ ...existing, reason, detail: safeDetail, updated_at: now }), opened: false };
        }

        const id = randomUUID();
        db.prepare(`INSERT INTO resource_incident (
            id, guild_id, resource, reason, detail, status, opened_at, updated_at, opened_by
        ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
            .run(id, guildId, resource, reason, safeDetail, now, now, openedBy ?? null);
        const incident = incidentFrom(db.prepare('SELECT * FROM resource_incident WHERE id = ?').get(id) as IncidentRow);
        return { incident, opened: true };
        })();
        // Notification delivery is independent of the durable state. Polling
        // retries it even if a listener or the gateway process fails.
        if (result.opened) for (const listener of listeners) {
            try { listener(result.incident, 'opened'); } catch (error) { listenerFailed('incident.opened', error, result.incident.guildId); }
        }
        return result.incident;
    },

    resolveIncident(guildId: string, resource: ProtectedResource): ResourceIncident | null {
        const incident = db.transaction(() => {
        const row = db.prepare(
            `SELECT * FROM resource_incident WHERE guild_id = ? AND resource = ? AND status = 'open'`,
        ).get(guildId, resource) as IncidentRow | undefined;
        if (!row) return null;
        const now = Date.now();
        db.prepare(`UPDATE resource_incident SET status = 'resolved', updated_at = ?, resolved_at = ? WHERE id = ?`)
            .run(now, now, row.id);
        return incidentFrom({ ...row, status: 'resolved', updated_at: now, resolved_at: now });
        })();
        if (incident) for (const listener of listeners) {
            try { listener(incident, 'resolved'); } catch (error) { listenerFailed('incident.resolved', error, incident.guildId); }
        }
        return incident;
    },

    openIncidents(guildId: string, userId?: string): ResourceIncident[] {
        const rows = userId
            ? db.prepare(`SELECT i.*, CASE WHEN a.user_id IS NULL THEN 0 ELSE 1 END AS acknowledged
                FROM resource_incident i
                LEFT JOIN resource_incident_ack a ON a.incident_id = i.id AND a.user_id = ?
                WHERE i.guild_id = ? AND i.status = 'open' ORDER BY i.opened_at`)
                .all(userId, guildId) as IncidentRow[]
            : db.prepare(`SELECT * FROM resource_incident
                WHERE guild_id = ? AND status = 'open' ORDER BY opened_at`)
                .all(guildId) as IncidentRow[];
        return rows.map(incidentFrom);
    },

    /** Every open incident on one resource, across guilds. */
    openIncidentsFor(resource: ProtectedResource): ResourceIncident[] {
        return (db.prepare(`SELECT * FROM resource_incident
            WHERE resource = ? AND status = 'open' ORDER BY opened_at`)
            .all(resource) as IncidentRow[]).map(incidentFrom);
    },

    acknowledge(incidentId: string, guildId: string, userId: string): boolean {
        const incident = db.prepare(
            `SELECT id FROM resource_incident WHERE id = ? AND guild_id = ? AND status = 'open'`,
        ).get(incidentId, guildId) as { id: string } | undefined;
        if (!incident) return false;
        db.prepare(`INSERT INTO resource_incident_ack (incident_id, user_id, acknowledged_at)
            VALUES (?, ?, ?) ON CONFLICT(incident_id, user_id) DO UPDATE SET acknowledged_at = excluded.acknowledged_at`)
            .run(incidentId, userId, Date.now());
        return true;
    },

    markDiscordNotified(incidentId: string, at = Date.now(), resolved = false): void {
        const column = resolved ? 'resolved_discord_at' : 'last_discord_at';
        db.prepare(`UPDATE resource_incident SET ${column} = ? WHERE id = ?`).run(at, incidentId);
    },

    dueDiscordReminders(now = Date.now(), cadenceMs = resourcePolicy.reminderIntervalMs): ResourceIncident[] {
        return (db.prepare(`SELECT * FROM resource_incident WHERE (status = 'open'
            AND (last_discord_at IS NULL OR last_discord_at <= ?))
            OR (status = 'resolved' AND resolved_discord_at IS NULL) ORDER BY opened_at`)
            .all(now - cadenceMs) as IncidentRow[]).map(incidentFrom);
    },

    createChange(input: {
        guildId: string;
        resource: ProtectedResource;
        action: ResourceChange['action'];
        state: ResourceChange['state'];
        candidate?: Record<string, unknown> | null;
        dependencies?: number;
        createdBy?: string | null;
    }): ResourceChange {
        const now = Date.now();
        const id = randomUUID();
        db.prepare(`INSERT INTO resource_change (
            id, guild_id, resource, action, state, candidate_json, dependencies,
            created_at, updated_at, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, input.guildId, input.resource, input.action, input.state,
                input.candidate ? JSON.stringify(input.candidate) : null,
                input.dependencies ?? 0, now, now, input.createdBy ?? null);
        return changeFrom(db.prepare('SELECT * FROM resource_change WHERE id = ?').get(id) as ChangeRow);
    },

    change(id: string, guildId?: string): ResourceChange | null {
        const row = guildId
            ? db.prepare('SELECT * FROM resource_change WHERE id = ? AND guild_id = ?').get(id, guildId)
            : db.prepare('SELECT * FROM resource_change WHERE id = ?').get(id);
        return row ? changeFrom(row as ChangeRow) : null;
    },

    activeChanges(guildId: string): ResourceChange[] {
        return (db.prepare(`SELECT * FROM resource_change WHERE guild_id = ?
            AND state NOT IN ('completed', 'failed', 'cancelled') ORDER BY created_at`)
            .all(guildId) as ChangeRow[]).map(changeFrom);
    },

    activeChangesForResource(resource: ProtectedResource): ResourceChange[] {
        return (db.prepare(`SELECT * FROM resource_change WHERE resource = ?
            AND state NOT IN ('completed', 'failed', 'cancelled') ORDER BY created_at`)
            .all(resource) as ChangeRow[]).map(changeFrom);
    },

    pendingChanges(resource?: ProtectedResource): ResourceChange[] {
        const rows = resource
            ? db.prepare(`SELECT * FROM resource_change WHERE resource = ?
                AND state IN ('waiting_for_drain', 'blocked', 'cutover') ORDER BY created_at`).all(resource)
            : db.prepare(`SELECT * FROM resource_change
                WHERE state IN ('waiting_for_drain', 'blocked', 'cutover') ORDER BY created_at`).all();
        return (rows as ChangeRow[]).map(changeFrom);
    },

    expiredVerifications(before: number): ResourceChange[] {
        return (db.prepare("SELECT * FROM resource_change WHERE state = 'verifying' AND updated_at < ?")
            .all(before) as ChangeRow[]).map(changeFrom);
    },

    blocks(guildId: string, resource: ProtectedResource): boolean {
        return resourceProtection.openIncidents(guildId).some(incident => incident.resource === resource);
    },

    /** Planned changes stop admission but deliberately let in-flight work drain. */
    blocksNewWork(guildId: string, resource: ProtectedResource): boolean {
        return resourceProtection.blocks(guildId, resource)
            || resourceProtection.activeChanges(guildId).some(change =>
                change.resource === resource && change.action !== 'migrate');
    },

    updateChange(
        id: string,
        patch: { state?: ResourceChange['state']; dependencies?: number; error?: string | null; candidate?: Record<string, unknown> | null },
    ): ResourceChange {
        const current = resourceProtection.change(id);
        if (!current) throw new Error(`Resource change ${id} not found`);
        const updated = db.transaction(() => {
        if (['completed', 'failed', 'cancelled'].includes(current.state)) return current;
        const state = patch.state ?? current.state;
        const terminal = ['completed', 'failed', 'cancelled'].includes(state);
        db.prepare(`UPDATE resource_change SET state = ?, dependencies = ?, error = ?, candidate_json = ?,
            updated_at = ?, completed_at = ? WHERE id = ?`).run(
            state,
            patch.dependencies ?? current.dependencies,
            patch.error === undefined ? current.error : patch.error,
            patch.candidate === undefined ? (current.candidate ? JSON.stringify(current.candidate) : null)
                : (patch.candidate ? JSON.stringify(patch.candidate) : null),
            Date.now(), terminal ? Date.now() : null, id,
        );
        return resourceProtection.change(id)!;
        })();
        if (!['completed', 'failed', 'cancelled'].includes(current.state)
            && ['completed', 'failed', 'cancelled'].includes(updated.state)) {
            for (const listener of changeListeners) {
                try { listener(updated); } catch (error) { listenerFailed('change.settled', error, updated.guildId); }
            }
        }
        return updated;
    },

    dependencyCount(guildId: string): number {
        const sessions = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE guild_id = ?
            AND processing_phase NOT IN ('IDLE', 'DONE', 'ERROR', '') AND processing_phase IS NOT NULL`)
            .get(guildId) as { n: number };
        const jobs = db.prepare(`SELECT COUNT(*) AS n FROM ai_job j JOIN campaigns c ON c.id = j.campaign_id
            WHERE c.guild_id = ? AND j.status IN ('queued', 'running')`).get(guildId) as { n: number };
        return sessions.n + jobs.n;
    },

    /** Requests already admitted in any process must finish before promotion. */
    activeAiUses(guildId: string, resource: ProtectedResource): number {
        return (db.prepare('SELECT COUNT(*) AS n FROM ai_resource_use WHERE guild_id = ? AND resource = ? AND expires_at > ?')
            .get(guildId, resource, Date.now()) as { n: number }).n;
    },

    state(guildId: string): OperationalState {
        if (resourceProtection.openIncidents(guildId).length > 0) return 'degraded';
        const changes = resourceProtection.activeChanges(guildId);
        if (changes.some(change => change.state === 'cutover' || change.state === 'reconciling')) return 'recovering';
        if (changes.length > 0) return 'maintenance';
        return 'healthy';
    },
};
