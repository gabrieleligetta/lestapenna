import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMyAiJobs } from '../api/hooks';
import type { AiJob } from '../api/types';
import { useLocale, useT } from '../i18n';
import { ConfirmModal } from './ConfirmModal';
import { formatAiMoney } from './aiCostFormatting';
import { Icon } from './icons';

/** How long a finished job keeps its card before the bell takes over. */
const KEEP_FINISHED_MS = 10 * 60 * 1000;

/**
 * The card in the corner: what the AI is doing for you, right now.
 *
 * It lives in `AppShell`, above the router — which is the whole design. The
 * panel that starts a portrait sits inside a dialog on an entity's sheet, and
 * people close that dialog, open another sheet, or wander off to read the
 * journal while they wait. Anything that reported progress from inside the panel
 * would disappear with it; this does not.
 *
 * Clicking a finished card goes to the sheet that has something to accept, which
 * is the only place the decision can be taken. That is deliberately the same
 * destination the bell offers: two ways in, one place to decide.
 *
 * It is fed by the live stream in `useMyAiJobs`, so a picture turns green the
 * moment it is ready rather than at the next poll — but the query underneath is
 * what it trusts, because a stream can be closed by any proxy in between.
 */
export function AiJobDock() {
    const t = useT();
    const { data, cancel, retry } = useMyAiJobs();
    const [dismissed, setDismissed] = useState<string[]>([]);

    const jobs = (data?.items ?? []).filter((job) => {
        if (dismissed.includes(job.id)) return false;
        if (job.status === 'queued' || job.status === 'running') return true;
        // A decision still to take stays until it is taken; anything else fades
        // out of the corner and lives on in the bell.
        if (job.status === 'awaiting_review') return true;
        if (job.seen_at !== null) return false;
        return job.finished_at !== null && Date.now() - job.finished_at < KEEP_FINISHED_MS;
    });

    if (jobs.length === 0) return null;

    return (
        <div className="ai-job-dock" aria-live="polite" aria-label={t.aiJobs.dockLabel}>
            {jobs.map((job) => (
                <AiJobCard
                    key={job.id}
                    job={job}
                    onCancel={() => cancel(job)}
                    onRetry={() => retry(job)}
                    onDismiss={() => setDismissed((ids) => [...ids, job.id])}
                />
            ))}
        </div>
    );
}

function AiJobCard({
    job,
    onCancel,
    onRetry,
    onDismiss,
}: {
    job: AiJob;
    onCancel: () => Promise<void>;
    onRetry: () => Promise<void>;
    onDismiss: () => void;
}) {
    const t = useT();
    const { locale } = useLocale();
    const [cancelling, setCancelling] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [retrying, setRetrying] = useState(false);
    // Cancel and retry used to swallow their own failure: the spinner stopped,
    // the modal closed, and the job was exactly where it had been. From the
    // outside that is a button that does nothing, which is the one thing a
    // button must never be.
    const [actionFailed, setActionFailed] = useState(false);
    const working = job.status === 'queued' || job.status === 'running';
    // Queued again after nobody answered: still working, and worth saying why
    // it is taking this long.
    const waiting = job.status === 'queued' && job.attempts > 0;
    const decide = job.status === 'awaiting_review';
    const failed = job.status === 'failed';

    const tone = working ? 'working' : decide ? 'ready' : failed ? 'failed' : 'done';
    const body = (
        <>
            <span className="ai-job-card__icon" aria-hidden="true">
                <Icon name={working ? 'loading' : decide ? 'sparkles' : failed ? 'error' : 'check'} />
            </span>
            <span className="ai-job-card__text">
                <strong>{t.aiJobs.kind[job.kind]}</strong>
                {job.target_label && <span className="ai-job-card__subject">{job.target_label}</span>}
                <small>
                    {working && (waiting ? t.aiJobs.retrying(job.attempts) : t.aiJobs.working)}
                    {decide && t.aiJobs.readyToReview}
                    {failed && (job.error_kind === 'interrupted' ? t.aiJobs.interrupted : t.aiJobs.failed)}
                    {job.status === 'succeeded' && t.aiJobs.done}
                    {job.status === 'cancelled' && t.aiJobs.cancelled}
                </small>
                {actionFailed && <small role="alert">{t.aiJobs.actionFailed}</small>}
            </span>
        </>
    );

    return (
        <div className={`ai-job-card ai-job-card--${tone}`}>
            {decide ? (
                // Straight to the sheet, where the picture can be accepted. A
                // card that announces a decision and does not lead to it would
                // be a notification about nothing.
                <Link className="ai-job-card__body" to={targetPath(job)}>{body}</Link>
            ) : (
                <span className="ai-job-card__body">{body}</span>
            )}
            {job.status === 'queued' ? (
                <button
                    type="button"
                    className="icon-button ai-job-card__close"
                    disabled={cancelling}
                    onClick={() => {
                        setCancelling(true);
                        setActionFailed(false);
                        void onCancel()
                            .catch(() => setActionFailed(true))
                            .finally(() => setCancelling(false));
                    }}
                    aria-label={t.aiJobs.cancel}
                    title={t.aiJobs.cancel}
                >
                    <Icon name="close" />
                </button>
            ) : !working && (
                <>
                    {failed && (
                        <button
                            type="button"
                            className="icon-button ai-job-card__close"
                            disabled={retrying}
                            onClick={() => setConfirming(true)}
                            aria-label={t.aiJobs.retry}
                            title={t.aiJobs.retry}
                        >
                            <Icon name="retry" />
                        </button>
                    )}
                    <button
                        type="button"
                        className="icon-button ai-job-card__close"
                        onClick={onDismiss}
                        aria-label={t.common.close}
                    >
                        <Icon name="close" />
                    </button>
                </>
            )}
            <ConfirmModal
                open={confirming}
                title={t.aiJobs.retry}
                // What it already cost is the fact that decides this, so it is the
                // question itself and not a footnote: the job most worth retrying
                // is the one a restart killed with the money already gone.
                question={
                    job.charged && (job.cost_eur !== null || job.cost_usd !== null)
                        ? t.aiJobs.retryConfirmCharged(formatAiMoney(
                            job.cost_eur ?? job.cost_usd!,
                            job.cost_eur === null ? 'USD' : 'EUR',
                            locale,
                        ))
                        : t.aiJobs.retryConfirm
                }
                busy={retrying}
                confirmLabel={t.aiJobs.retry}
                busyLabel={t.aiJobs.retry}
                onConfirm={() => {
                    setRetrying(true);
                    setActionFailed(false);
                    void onRetry()
                        .catch(() => setActionFailed(true))
                        .finally(() => {
                            setRetrying(false);
                            setConfirming(false);
                        });
                }}
                onClose={() => setConfirming(false)}
            />
        </div>
    );
}

/** Where a job's outcome can be acted on. */
export function targetPath(job: AiJob): string {
    const base = `/guilds/${job.guild_id}/campaigns/${job.campaign_id}`;
    // Two kinds belong to the campaign rather than to a sheet, so the target
    // type cannot say where they are read: a scene is in the gallery, and an
    // answer is in the conversation it was asked in.
    if (job.kind === 'scene') return `${base}/scenes`;
    if (job.kind === 'faction-rebuild') return `${base}/factions/${job.target_key.replace(/^faction:/, '')}`;
    if (job.kind === 'ask') {
        const conversation = job.target_key.replace(/^ask:/, '');
        return `${base}/bard?conversation=${encodeURIComponent(conversation)}`;
    }
    switch (job.target_type) {
        case 'npc': return `${base}/npcs/${job.target_key}`;
        case 'location': return `${base}/locations/${job.target_key}`;
        case 'artifact': return `${base}/artifacts/${job.target_key}`;
        case 'monster': return `${base}/bestiary/${job.target_key}`;
        // A character sheet is reached through the party page, which is where
        // its portrait and biography are edited.
        case 'character': return `${base}/party`;
        default: return `${base}/quests`;
    }
}
