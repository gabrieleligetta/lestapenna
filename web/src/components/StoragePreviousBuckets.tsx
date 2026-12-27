import { useState } from 'react';
import { useStorageActions, useStorageProfiles } from '../api/hooks';
import type { StorageProfile } from '../api/types';
import { useLocale, useT } from '../i18n';
import { Badge } from './Badge';
import { ConfirmModal } from './ConfirmModal';
import { formatSize } from './aiLabels';

/**
 * The buckets this table used to write to.
 *
 * A migration never deletes the old store. Depending on the explicit choice it
 * can remain a read target or be detached; either way it remains visible here,
 * because a bucket that quietly answers reads is one whose bills and quotas
 * nobody attributes.
 *
 * So the two things this shows are the two a person needs in order to decide:
 * its current role and what it contains. Those counts come from the durable
 * index, so opening the page does not list a sleeping or capped provider.
 */
export function StoragePreviousBuckets({ guildId, readOnly }: { guildId: string; readOnly: boolean }) {
    const t = useT();
    const { data } = useStorageProfiles(guildId);
    const previous = (data ?? []).filter(profile => profile.status !== 'active');

    if (previous.length === 0) return null;

    return (
        <div className="ai-credential">
            <div className="ai-credential__head">
                <strong>{t.storage.previousTitle}</strong>
            </div>
            <p className="settings-hint">{t.storage.previousIntro}</p>
            {previous.map(profile => (
                <PreviousBucket key={profile.id} guildId={guildId} profile={profile} readOnly={readOnly} />
            ))}
        </div>
    );
}

function PreviousBucket({
    guildId, profile, readOnly,
}: { guildId: string; profile: StorageProfile; readOnly: boolean }) {
    const t = useT();
    const { locale } = useLocale();
    const [detaching, setDetaching] = useState(false);
    const { setProfileStatus, rebuildProfileInventory, busy } = useStorageActions(guildId);

    const readable = profile.status === 'fallback';
    const active = profile.status === 'active';
    const inventory = profile.inventory;

    return (
        <div className="ai-credential__row">
            <div className="storage-previous__details">
                <strong>{profile.bucket}</strong>{' '}
                <Badge tone={readable || active ? 'accent' : 'neutral'}>
                    {active ? t.storage.previousStatusActive
                        : readable ? t.storage.previousStatusFallback : t.storage.previousStatusDetached}
                </Badge>
                <p className="settings-hint">
                    {profile.provider_label ?? profile.provider}
                    {' · '}
                    {t.storage.previousReplaced(new Date(profile.updated_at).toLocaleDateString(locale))}
                </p>
                {!inventory || inventory.state === 'missing' ? (
                    <p className="settings-hint">{t.storage.inventoryMissing}</p>
                ) : inventory.state === 'queued' || inventory.state === 'running' ? (
                    <p className="settings-hint">{t.storage.inventoryRunning}</p>
                ) : inventory.state === 'failed' ? (
                    <p className="settings-hint settings-hint--warn">{t.storage.previousExclusiveUnknown}</p>
                ) : (
                    <>
                        <p className="settings-hint">
                            {t.storage.inventoryOwned(
                                inventory.owned_objects,
                                formatSize(inventory.owned_bytes / (1024 * 1024)),
                            )}
                        </p>
                        <p className="settings-hint">
                            {t.storage.inventoryCopies(
                                inventory.exclusive_objects,
                                inventory.probable_duplicates,
                                inventory.confirmed_duplicates,
                                inventory.conflicts,
                            )}
                        </p>
                        {inventory.unassigned_objects > 0 && (
                            <p className="settings-hint">{t.storage.inventoryUnassigned(inventory.unassigned_objects)}</p>
                        )}
                        {inventory.error && (
                            <p className="settings-hint settings-hint--warn">{t.storage.previousExclusiveUnknown}</p>
                        )}
                    </>
                )}
            </div>
            <div className="row-actions">
                {!readOnly && (
                    <button type="button" onClick={() => rebuildProfileInventory(profile.id)} disabled={busy}>
                        {t.storage.inventoryRebuild}
                    </button>
                )}
                {!readOnly && !active && (readable ? (
                    <button type="button" onClick={() => setDetaching(true)}>
                        {t.storage.previousDetach}
                    </button>
                ) : (
                    <button type="button" onClick={() => setProfileStatus(profile.id, 'fallback')} disabled={busy}>
                        {t.storage.previousReattach}
                    </button>
                ))}
            </div>

            {/*
              * `ConfirmModal` here and not for the way back: this direction is
              * the one that can make an old session stop playing, and the count
              * beside the button is what says whether it will.
              */}
            <ConfirmModal
                open={detaching}
                title={t.storage.previousDetach}
                question={t.storage.previousDetachConfirm}
                busy={busy}
                confirmLabel={t.storage.previousDetach}
                busyLabel={t.common.loading}
                onClose={() => setDetaching(false)}
                onConfirm={async () => {
                    await setProfileStatus(profile.id, 'detached');
                    setDetaching(false);
                }}
            />
        </div>
    );
}
