import { sessionPhaseManager } from './SessionPhaseManager';
import { getSessionGuildId, resetUnfinishedRecordings } from '../db';
import { removeSessionJobs } from './queue';
import { enqueueSessionFinalization, enqueueSessionProcessing } from './sessionProcessing';

export interface SessionRecoveryOutcome {
    /** Where it restarts, or null when there is nothing to restart. */
    from: 'TRANSCRIBING' | 'SUMMARIZING' | null;
    /** Fragments put back in line. Zero for a summary-only resume. */
    requeued: number;
}

/**
 * Put a stopped session back in line, from wherever its own rows say it stopped.
 *
 * This was the body of `$recover` and only that, which meant the one way to
 * restart a session was for somebody to know the command exists and to still
 * remember the session id weeks later. It is now also what runs by itself when
 * the thing that stopped the session gets repaired — see `parkedWorkResume.ts`.
 *
 * Safe to run twice, and that is not incidental: the queues are cleared first,
 * the transcription path skips anything already PROCESSED or SKIPPED, and the
 * finalization path is gated step by step on `session_pipeline_steps`. Nothing
 * that was already bought is bought again.
 */
export async function recoverSession(
    sessionId: string,
    channelId?: string,
): Promise<SessionRecoveryOutcome> {
    const phaseInfo = sessionPhaseManager.getPhase(sessionId);
    if (!phaseInfo) return { from: null, requeued: 0 };

    const recoveryPhase = sessionPhaseManager.getRecoveryStartPhase(sessionId, phaseInfo.phase);
    if (!recoveryPhase) return { from: null, requeued: 0 };

    const guildId = getSessionGuildId(sessionId);
    if (!guildId) return { from: null, requeued: 0 };

    await removeSessionJobs(sessionId);

    if (recoveryPhase === 'TRANSCRIBING') {
        const filesToProcess = resetUnfinishedRecordings(sessionId);
        sessionPhaseManager.setPhase(sessionId, 'TRANSCRIBING');
        await enqueueSessionProcessing(sessionId, guildId, channelId);
        return { from: 'TRANSCRIBING', requeued: filesToProcess.length };
    }

    sessionPhaseManager.setPhase(sessionId, 'SUMMARIZING');
    await enqueueSessionFinalization(sessionId, guildId, channelId);
    return { from: 'SUMMARIZING', requeued: 0 };
}
