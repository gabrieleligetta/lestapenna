import { useState } from 'react';
import { useResourceStatus, useResourceChangeControl } from '../api/hooks';
import { useT } from '../i18n';
import { Modal } from './Modal';
import { serverDetail } from './RemotePcPanel';

/** Progress and explicit controls; readers see the same state as administrators. */
export function ResourceChangePanel({ guildId, canManage }: { guildId: string; canManage: boolean }) {
    const status = useResourceStatus(guildId);
    const control = useResourceChangeControl(guildId);
    const [cancelling, setCancelling] = useState<string | null>(null);
    const t = useT();
    const changes = status.data?.changes ?? [];
    const recent = status.data?.recent ?? [];
    if (changes.length === 0 && recent.length === 0) return null;
    return (
        <section className="settings-section" aria-label={t.resourceProtection.maintenanceTitle}>
            <h2>{t.resourceProtection.maintenanceTitle}</h2>
            {changes.map(change => (
                <div key={change.id} className="ai-credential">
                    <strong>{change.resource === 'object-storage'
                        ? t.resourceProtection.storageResource
                        : t.resourceProtection.aiResource(change.resource.replace(/^ai:/, ''))}</strong>
                    <p>{t.resourceProtection.changeActions[change.action]}</p>
                    <p role="status">{t.resourceProtection.changeStates[change.state] ?? change.state}</p>
                    {change.action === 'migrate' && <p className="settings-hint">{t.resourceProtection.migrationBody}</p>}
                    {change.dependencies > 0 && <p>{t.resourceProtection.dependencies}: {change.dependencies}</p>}
                    {serverDetail(t, { detail: change.error, detail_key: change.error_key })
                        && <p className="form-error" role="alert">
                            {serverDetail(t, { detail: change.error, detail_key: change.error_key })}
                        </p>}
                    {canManage && <div className="modal-actions">
                        {change.state === 'paused' && change.action === 'migrate' && (
                            <button disabled={control.isPending}
                                onClick={() => control.mutate({ id: change.id, action: 'resume' })}>
                                {t.resourceProtection.resume}
                            </button>
                        )}
                        <button disabled={control.isPending || !(change.resource === 'object-storage'
                            ? ['verifying', 'waiting_for_drain', 'paused', 'copying', 'reconciling']
                            : ['verifying', 'waiting_for_drain', 'blocked']).includes(change.state)}
                            onClick={() => setCancelling(change.id)}>
                            {t.resourceProtection.cancelChange}
                        </button>
                    </div>}
                </div>
            ))}
            {/* What just ended, for the hour after it ended. Long enough for
                somebody who was away from the page to come back and find out;
                short enough that it is never mistaken for something running. */}
            {recent.map(change => (
                <div key={change.id} className="ai-credential">
                    <strong>{change.resource === 'object-storage'
                        ? t.resourceProtection.storageResource
                        : t.resourceProtection.aiResource(change.resource.replace(/^ai:/, ''))}</strong>
                    <p className={change.state === 'completed' ? 'status' : 'form-error'} role="status">
                        {t.resourceProtection.outcome[change.state === 'completed' ? 'completed'
                            : change.state === 'cancelled' ? 'cancelled' : 'stopped']}
                    </p>
                    {serverDetail(t, { detail: change.error, detail_key: change.error_key })
                        && <p className="settings-hint">
                            {serverDetail(t, { detail: change.error, detail_key: change.error_key })}
                        </p>}
                </div>
            ))}

            {control.error && <p className="form-error" role="alert">{control.error.message}</p>}
            <Modal open={cancelling !== null} title={t.resourceProtection.cancelChange}
                onClose={() => setCancelling(null)}>
                <h2>{t.resourceProtection.cancelChange}</h2>
                <p>{t.resourceProtection.cancelConfirm}</p>
                <div className="modal-actions">
                    <button onClick={() => setCancelling(null)}>{t.common.back}</button>
                    <button disabled={control.isPending} onClick={() => {
                        if (cancelling && changes.some(change => change.id === cancelling)) control.mutate({ id: cancelling, action: 'cancel' }, {
                            onSuccess: () => setCancelling(null),
                        });
                    }}>{t.resourceProtection.cancelChange}</button>
                </div>
                {control.error && <p className="form-error" role="alert">{control.error.message}</p>}
            </Modal>
        </section>
    );
}
