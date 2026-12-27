import { useRetrySessionBatch } from '../api/hooks';
import type { SessionProcessingStatus as SessionProcessingStatusData } from '../api/types';
import { Badge } from './Badge';
import { Link } from 'react-router-dom';
import { useLocale, useT } from '../i18n';

const FAILED_BATCH_STATES = new Set(['JOB_STATE_FAILED', 'JOB_STATE_CANCELLED', 'JOB_STATE_EXPIRED']);
/* «This is the slow part — it can take hours» is true of a batch that is still
   out, and false the moment it comes back. It was shown on state alone, so a
   session whose results were already bought, archived and waiting only for the
   next five-minute poll told its table to expect hours. */
const PENDING_BATCH_STATES = new Set(['JOB_STATE_PENDING', 'JOB_STATE_RUNNING', 'JOB_STATE_QUEUED']);

/**
 * The pipeline's own vocabulary, in the three groups a reader can act on.
 *
 * `recordings.status` has eight values and they are the worker's words:
 * SECURED means uploaded, TRANSCRIBED means transcribed but not yet corrected,
 * SKIPPED means nobody spoke in that fragment. They were printed straight onto
 * the page — untranslated, because `technicalStateLabel` only lowercases a
 * constant — on the one screen a table sees when its chronicle has not arrived.
 * «Secured: 3 · Transcribed: 5» answers a question nobody asked; how many are
 * finished, how many are still moving and how many went wrong is the question
 * they came with.
 */
const DONE = ['PROCESSED', 'SKIPPED'];
const FAILED = ['ERROR', 'FAILED'];

function group(counts: Record<string, number>): {
    done: number; working: number; failed: number; silent: number; total: number;
} {
    let done = 0;
    let failed = 0;
    let total = 0;
    for (const [status, count] of Object.entries(counts)) {
        total += count;
        if (DONE.includes(status)) done += count;
        else if (FAILED.includes(status)) failed += count;
    }
    // Finished, but by being dropped rather than read: the voice filter judged
    // these silent. They belong in `done` — nothing is waiting on them — but
    // counted only there they inflate the figure into a claim the engines never
    // made. On a real session «117 of 613 ready» was read, twice, as «the
    // provider only managed 117», when those 117 are exactly the ones it was
    // never asked about.
    const silent = counts.SKIPPED ?? 0;
    return { done: done - silent, working: total - done - failed, failed, silent, total };
}

/**
 * What the session is doing, in the reader's terms rather than the state
 * machine's. Twelve phases collapse to the five stages that look different from
 * outside; the rest of the distinctions matter to the queue, not to the table.
 */
function stageFor(phase: string | null, t: ReturnType<typeof useT>): string | null {
    if (phase === 'RECORDING') return t.sessionProcessing.stageRecording;
    if (phase === 'MIXING') return t.sessionProcessing.stageMixing;
    if (phase === 'TRANSCRIBING' || phase === 'CORRECTING') return t.sessionProcessing.stageTranscribing;
    if (phase === 'SUMMARIZING' || phase === 'VALIDATING') return t.sessionProcessing.stageWriting;
    if (phase === 'INGESTING' || phase === 'SYNCING') return t.sessionProcessing.stageFiling;
    if (phase === 'PUBLISHING') return t.sessionProcessing.stagePublishing;
    return null;
}

/**
 * A session that isn't published yet — still transcribing/correcting — shown
 * where `SessionReaderPage` would otherwise render a plain "not found" for
 * it. The caller fetches `data` (via `useSessionProcessingStatus`, polled
 * while mounted since there is no push for this) and decides whether to
 * render this or the generic error; this component is purely presentational
 * plus the one piece of local state a retry button needs.
 */
export function SessionProcessingStatus({
    campaignId, sessionId, data,
}: {
    campaignId: string;
    sessionId: string;
    data: SessionProcessingStatusData;
}) {
    const t = useT();
    const { locale } = useLocale();
    const { retry, busy, error } = useRetrySessionBatch(campaignId, sessionId);

    const counts = group(data.recordingCounts);
    const stopped = data.stoppedReason !== null;
    /*
     * The button appears when there is something to resume *to*.
     *
     * A stopped session can always be picked up again — asking for a failed
     * recording first left the worst case with no way out, one unreadable
     * fragment stopping the run while everything else sat behind a batch that
     * had finished. But while a fragment is still in ERROR the evening is
     * waiting for a person, and resuming would write a chronicle with a hole in
     * it. So: nothing pending means press it; holes mean fix them first, and the
     * line above says so.
     */
    const canRetry = (stopped || (data.batch !== null && FAILED_BATCH_STATES.has(data.batch.state)))
        && counts.failed === 0;
    const stage = stageFor(data.phase, t);
    const resume = !stopped && data.automaticResume && data.automaticResume.resumesAt > Date.now()
        ? data.automaticResume : null;
    const resumeTime = resume ? new Date(resume.resumesAt).toLocaleString(locale, {
        dateStyle: 'medium', timeStyle: 'short',
    }) : null;
    const waitingMessage = resume && resumeTime
        ? resume.resource === 'gemini' ? t.sessionProcessing.waitGeminiDaily(resumeTime)
            : resume.reason === 'daily_limit' ? t.sessionProcessing.waitStorageDaily(resumeTime)
                : t.sessionProcessing.waitStorageRate(resumeTime)
        : null;

    return (
        <section className="settings-section">
            <h2>{waitingMessage ? t.sessionProcessing.pausedTitle : t.sessionProcessing.title}</h2>

            {/* A stop nobody at this table caused deserves different words from
                a crash: there is a thing to fix, and fixing it is all it takes. */}
            <p className={waitingMessage ? 'settings-hint settings-hint--warn' : 'settings-hint'} role="status">
                {data.stoppedReason === 'blocked_gave_up' ? t.sessionProcessing.blocked
                    : data.stoppedReason === 'failed' ? t.sessionProcessing.stopped
                        : waitingMessage ?? stage ?? t.sessionProcessing.working}
            </p>

            {counts.total > 0 && (
                <div className="ai-tier">
                    <Badge tone="success">{t.sessionProcessing.countDone(counts.done)}</Badge>
                    {counts.working > 0 && !stopped && (
                        <Badge tone="accent">{t.sessionProcessing.countWorking(counts.working)}</Badge>
                    )}
                    {counts.silent > 0 && (
                        <Badge tone="neutral">{t.sessionProcessing.countSilent(counts.silent)}</Badge>
                    )}
                    {counts.failed > 0 && (
                        <Badge tone="danger">{t.sessionProcessing.countFailed(counts.failed)}</Badge>
                    )}
                </div>
            )}

            {/* Only while it is running: a batch state is the one piece of
                machinery worth naming, because it is where the hours go. */}
            {data.batch && !stopped && !waitingMessage && PENDING_BATCH_STATES.has(data.batch.state) && (
                <p className="settings-hint">{t.sessionProcessing.batchWaiting(data.batch.fileCount)}</p>
            )}

            {/* The way to the words themselves. A stopped session shows nothing
                but this panel, so without it the fragments a reader is being
                told about — including the ones they can listen to and type out
                by hand — are not reachable from anywhere. */}
            {/* The problem is only half of it. A table reading «this session
                stopped» can do nothing with that sentence: this one says what
                the stop costs — nothing, the audio is archived — and the two
                moves that end it. */}
            {stopped && (
                <p className="settings-hint">
                    {counts.failed > 0
                        ? t.sessionProcessing.howToFixWithHoles(counts.failed)
                        : t.sessionProcessing.howToFix}
                </p>
            )}

            {counts.total > 0 && (
                <p className="settings-hint">
                    {/* Relative on purpose: the transcript always hangs off the
                        session being shown, and this panel is rendered from routes
                        that do not all carry the same prefix. The filter comes
                        along because somebody clicking this came to see what went
                        wrong, not to read three hours from the beginning. */}
                    <Link className="arcane-button" to="transcript?filter=suspect">
                        {t.sessions.transcript}
                    </Link>
                </p>
            )}

            {canRetry && (
                <>
                    <button type="button" disabled={busy} onClick={() => void retry()}>
                        {t.sessionProcessing.retry}
                    </button>
                    {error && <p className="form-error" role="alert">{error}</p>}
                </>
            )}
        </section>
    );
}
