import { useState } from 'react';
import { Modal } from './Modal';
import { Empty, ErrorState, Loading } from './StateViews';
import { useDuplicateClusters } from '../api/hooks';
import { useLocale, useT } from '../i18n';
import type { MergeableEntityType } from '../api/types';

interface Props {
    open: boolean;
    onClose: () => void;
    campaignId: string;
    entityType: MergeableEntityType;
    /** The records of one group, handed to the merge wizard as if ticked in the list. */
    onPick: (shortIds: string[]) => void;
}

/**
 * The server's duplicate detection, offered as a starting point. It proposes groups; a
 * person opens one in the same wizard a manual selection opens, with its preview and its
 * confirmation. Nothing is merged from here.
 */
export function DuplicateFinderModal({ open, onClose, campaignId, entityType, onPick }: Props) {
    const t = useT();
    const { locale } = useLocale();
    const [semantic, setSemantic] = useState(false);
    const { data, isLoading, isError, error, refetch } = useDuplicateClusters(campaignId, entityType, semantic, open);
    const percent = new Intl.NumberFormat(locale, { style: 'percent' });
    const clusters = data?.clusters ?? [];

    return (
        <Modal open={open} onClose={onClose} title={t.merge.findDuplicates} wide>
            <div className="merge-modal">
                <header className="merge-modal__header">
                    <div>
                        <span className="merge-modal__eyebrow">{t.merge.button}</span>
                        <h2>{t.merge.findDuplicates}</h2>
                    </div>
                </header>
                <p className="merge-modal__hint">{t.merge.duplicatesHint}</p>
                <label className="merge-modal__semantic">
                    <input
                        type="checkbox"
                        checked={semantic}
                        onChange={(event) => setSemantic(event.currentTarget.checked)}
                    />
                    {t.merge.semanticToggle}
                </label>

                {isLoading ? (
                    <Loading />
                ) : isError ? (
                    <ErrorState error={error} onRetry={() => void refetch()} />
                ) : clusters.length === 0 ? (
                    <Empty message={t.merge.noDuplicates} />
                ) : (
                    <ul className="merge-modal__clusters">
                        {clusters.map((cluster) => {
                            // The server puts its suggested survivor first; the wizard picks again.
                            const [first, ...others] = cluster.members;
                            return (
                                <li key={cluster.id} className="merge-cluster">
                                    <button
                                        type="button"
                                        className="merge-cluster__header"
                                        onClick={() => onPick(cluster.members.map((member) => member.short_id))}
                                    >
                                        <span className="merge-cluster__title">{first.name}</span>
                                        <span className="merge-cluster__count">
                                            {others
                                                .map((member) => `${member.name} · ${t.merge.scoreLabel} ${percent.format(member.score)}`)
                                                .join(', ')}
                                        </span>
                                        <span className="merge-btn">{t.merge.reviewCluster}</span>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Modal>
    );
}
