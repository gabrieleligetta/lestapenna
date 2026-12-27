import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMyAiJobs } from '../api/hooks';
import type { AiJob } from '../api/types';
import { useLocale, useT } from '../i18n';
import { formatAiMoney } from './aiCostFormatting';
import { targetPath } from './AiJobDock';
import { ConfirmModal } from './ConfirmModal';
import { Empty } from './StateViews';
import { FormFeedback } from './FormFeedback';
import { Icon } from './icons';
import { Modal } from './Modal';
import { jobErrorMessage } from '../aiJobError';

/**
 * What the AI did for you while you were not looking.
 *
 * The card in the corner covers "I am here now"; this covers "I came back
 * later" — a picture generated before dinner is still waiting, and the badge is
 * how somebody finds out without remembering which sheet they were on. Every row
 * leads to the same place the card does: the sheet where the decision is taken.
 *
 * Opening it marks everything finished as read, which is what the badge counts.
 * A job still running is deliberately left unread: its outcome has not happened
 * yet, and silencing it now would suppress the notification it is about to
 * produce.
 */
export function AiJobBell() {
    const t = useT();
    const { locale } = useLocale();
    const { data, markSeen, retry } = useMyAiJobs();
    // One modal for the whole list, holding the row it was opened from: a
    // confirmation per row would be one mounted dialog per job in the bell.
    const [pending, setPending] = useState<AiJob | null>(null);
    const [retrying, setRetrying] = useState(false);
    const [open, setOpen] = useState(false);
    // A retry that fails used to close the dialog and leave the row failed, which
    // reads as the button having worked and the job having failed again.
    const [retryFailed, setRetryFailed] = useState(false);

    const unseen = data?.unseen_count ?? 0;
    const items = data?.items ?? [];

    function show() {
        setOpen(true);
        if (unseen > 0) void markSeen();
    }

    return (
        <>
            <button
                type="button"
                className="icon-button ai-job-bell"
                onClick={show}
                aria-label={unseen > 0 ? t.aiJobs.bellWithCount(unseen) : t.aiJobs.bellLabel}
                title={t.aiJobs.bellLabel}
            >
                <Icon name="bell" />
                {unseen > 0 && <span className="ai-job-bell__count">{unseen}</span>}
            </button>

            <Modal open={open} onClose={() => setOpen(false)} title={t.aiJobs.bellLabel}>
                <FormFeedback error={retryFailed ? t.aiJobs.actionFailed : null} />
                {items.length === 0 ? (
                    <Empty message={t.aiJobs.empty} />
                ) : (
                    <ul className="ai-job-list">
                        {items.map((job) => (
                            <li key={job.id} className="ai-job-list__item">
                                <Link to={targetPath(job)} onClick={() => setOpen(false)}>
                                    <strong>{t.aiJobs.kind[job.kind]}</strong>
                                    {job.target_label && <span> · {job.target_label}</span>}
                                </Link>
                                <small>
                                    {jobStatusLabel(job, t)}
                                    {' · '}
                                    {new Date(job.created_at).toLocaleString(locale)}
                                    {job.charged && (
                                        <>
                                            {' · '}
                                            {job.cost_usd === null && job.cost_eur === null
                                                ? t.media.costUnknown
                                                : formatAiMoney(
                                                    job.cost_eur ?? job.cost_usd!,
                                                    job.cost_eur === null ? 'USD' : 'EUR',
                                                    locale,
                                                )}
                                        </>
                                    )}
                                </small>
                                {/*
                                  * The bell, not just the corner card, because this
                                  * is where a job from before dinner still exists:
                                  * the card fades after ten minutes, and the row
                                  * that most needs running again is an old one.
                                  */}
                                {job.status === 'failed' && (
                                    <button
                                        type="button"
                                        className="icon-button"
                                        onClick={() => setPending(job)}
                                        aria-label={t.aiJobs.retry}
                                        title={t.aiJobs.retry}
                                    >
                                        <Icon name="retry" />
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                )}
            </Modal>

            <ConfirmModal
                open={pending !== null}
                title={t.aiJobs.retry}
                // What it already cost is the fact that decides this, so it is
                // the question itself and not a footnote: the row most worth
                // running again is the one a restart killed with the money gone.
                question={
                    pending?.charged && (pending.cost_eur !== null || pending.cost_usd !== null)
                        ? t.aiJobs.retryConfirmCharged(formatAiMoney(
                            pending.cost_eur ?? pending.cost_usd!,
                            pending.cost_eur === null ? 'USD' : 'EUR',
                            locale,
                        ))
                        : t.aiJobs.retryConfirm
                }
                busy={retrying}
                confirmLabel={t.aiJobs.retry}
                busyLabel={t.aiJobs.retry}
                onConfirm={() => {
                    if (!pending) return;
                    setRetrying(true);
                    setRetryFailed(false);
                    void retry(pending)
                        .catch(() => setRetryFailed(true))
                        .finally(() => {
                            setRetrying(false);
                            setPending(null);
                        });
                }}
                onClose={() => setPending(null)}
            />
        </>
    );
}

/** Not `statusPresentation.ts#statusLabel`: that one names an entity's workflow
 *  status, this one an AI job's state in the queue. */
function jobStatusLabel(job: AiJob, t: ReturnType<typeof useT>): string {
    switch (job.status) {
        case 'queued': return job.attempts > 0 ? t.aiJobs.retrying(job.attempts) : t.aiJobs.working;
        case 'running': return t.aiJobs.working;
        case 'awaiting_review': return t.aiJobs.readyToReview;
        case 'succeeded': return t.aiJobs.done;
        case 'discarded': return t.aiJobs.discarded;
        case 'cancelled': return t.aiJobs.cancelled;
        case 'expired': return t.aiJobs.expired;
        default: return jobErrorMessage(job, t);
    }
}
