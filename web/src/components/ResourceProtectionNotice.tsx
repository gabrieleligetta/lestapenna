import { Link } from 'react-router-dom';
import { useState } from 'react';
import { useAcknowledgeResourceIncident, useResourceStatus } from '../api/hooks';
import type { ResourceIncident } from '../api/types';
import { useT } from '../i18n';
import { Modal } from './Modal';

function labelFor(resource: string, t: ReturnType<typeof useT>): string {
    if (resource === 'object-storage') return t.resourceProtection.storageResource;
    if (resource.startsWith('ai:')) return t.resourceProtection.aiResource(resource.slice(3));
    return resource;
}

/**
 * What actually broke, rather than that something did.
 *
 * `reason` has been on the wire since incidents existed and was never read: the
 * banner said «a critical credential is missing or unavailable» for a spent
 * account, a revoked key and a deleted bucket alike. Two of those three are not
 * missing and one is not a credential, and the button under the sentence says
 * «fix the problem» — which, for an account that only needs paying, points at a
 * page where nothing is wrong.
 */
function degradedBodyFor(incidents: ResourceIncident[], t: ReturnType<typeof useT>): string {
    const storage = incidents.some(incident => incident.resource === 'object-storage');
    const reason = incidents[0]?.reason;
    if (reason === 'QUOTA_EXHAUSTED') return t.resourceProtection.degradedQuota;
    if (reason === 'BUCKET_INVALID') return t.resourceProtection.degradedBucket;
    if (reason === 'AUTH_FAILED') {
        return storage ? t.resourceProtection.degradedStorageAuth : t.resourceProtection.degradedAuth;
    }
    return t.resourceProtection.degradedBody;
}

/** Persistent banner plus one modal per incident/user, across every guild page. */
export function ResourceProtectionNotice({
    guildId,
    inert = false,
}: {
    guildId: string | null;
    inert?: boolean;
}) {
    const t = useT();
    const status = useResourceStatus(guildId);
    const acknowledge = useAcknowledgeResourceIncident(guildId);
    const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
    const data = status.data;
    if (!guildId || !data || data.state === 'healthy') return null;

    const degraded = data.state === 'degraded';
    const title = degraded
        ? t.resourceProtection.degradedTitle
        : data.state === 'recovering' ? t.resourceProtection.recoveringTitle : t.resourceProtection.maintenanceTitle;
    const body = degraded
        ? degradedBodyFor(data.incidents, t)
        : data.changes.length > 0 && data.changes.every(change => change.action === 'migrate')
            ? t.resourceProtection.migrationBody : t.resourceProtection.maintenanceBody;
    const firstUnacknowledged = data.incidents.find(incident => !incident.acknowledged && !dismissed.has(incident.id)) ?? null;
    const repair = data.incidents[0]?.repair_url
        ?? `/guilds/${guildId}/ai?tab=${data.changes[0]?.resource === 'object-storage' ? 'storage' : 'keys'}`;

    const dismiss = (incident: ResourceIncident) => {
        setDismissed(previous => new Set([...previous, incident.id]));
        acknowledge.mutate(incident.id);
    };

    return (
        <>
            <aside
                className={`resource-protection-banner resource-protection-banner--${data.state}`}
                role="status"
                inert={inert || undefined}
            >
                <div>
                    <strong>{title}</strong>
                    <span>{body}</span>
                    {data.incidents.length > 0 && (
                        <span className="resource-protection-banner__resources">
                            {data.incidents.map(incident => labelFor(incident.resource, t)).join(' · ')}
                        </span>
                    )}
                </div>
                {repair && <Link className="arcane-button" to={repair}>
                    {degraded ? t.resourceProtection.repair : t.resourceProtection.follow}
                </Link>}
            </aside>

            <Modal
                open={firstUnacknowledged !== null}
                title={title}
                onClose={() => firstUnacknowledged && dismiss(firstUnacknowledged)}
            >
                <h2>{title}</h2>
                <p>{body}</p>
                {firstUnacknowledged && (
                    <p><strong>{labelFor(firstUnacknowledged.resource, t)}</strong></p>
                )}
                <div className="modal-actions">
                    {firstUnacknowledged && (
                        <Link
                            className="arcane-button"
                            to={firstUnacknowledged.repair_url}
                            onClick={() => dismiss(firstUnacknowledged)}
                        >
                            {t.resourceProtection.repair}
                        </Link>
                    )}
                    <button
                        type="button"
                        onClick={() => firstUnacknowledged && dismiss(firstUnacknowledged)}
                    >
                        {t.resourceProtection.continueReading}
                    </button>
                </div>
            </Modal>
        </>
    );
}
