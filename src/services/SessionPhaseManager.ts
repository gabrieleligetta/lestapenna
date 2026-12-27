/**
 * Session Phase Manager - Tracks processing phases for crash recovery
 */

import { db } from '../db/client';
// A failure reason is often a provider's own words, and providers echo the key
// back inside them. Same guard `openIncident` puts on an incident detail.
import { redactKeyLike } from '../bard/ai/providerErrors';

export type SessionPhase =
    | 'IDLE'
    | 'RECORDING'
    | 'MIXING'
    | 'PENDING_PAYMENT'
    | 'TRANSCRIBING'
    | 'CORRECTING'
    | 'SUMMARIZING'
    | 'VALIDATING'
    | 'INGESTING'
    | 'SYNCING'
    | 'PUBLISHING'
    | 'ERROR' // 🆕 New Error Phase
    | 'DONE';

// Phases where transcripts are considered complete and valid
const POST_TRANSCRIPT_PHASES: SessionPhase[] = [
    'SUMMARIZING', 'VALIDATING', 'INGESTING', 'SYNCING', 'PUBLISHING', 'DONE'
];

// Phases that can be recovered
const RECOVERABLE_PHASES: SessionPhase[] = [
    'RECORDING', 'MIXING', 'TRANSCRIBING', 'CORRECTING', 'SUMMARIZING', 'VALIDATING',
    'INGESTING', 'SYNCING', 'PUBLISHING'
];

export interface SessionPhaseInfo {
    sessionId: string;
    phase: SessionPhase;
    startedAt: number;
    guildId: string | null;
    /** Why it stopped, for a phase that stopped. Null once it moves again. */
    lastError?: string | null;
}

// All phases in order for progress display (matches actual execution order)
const ALL_PHASES: SessionPhase[] = [
    'RECORDING', 'MIXING', 'PENDING_PAYMENT', 'TRANSCRIBING', 'CORRECTING', 'SUMMARIZING',
    'INGESTING', 'VALIDATING', 'SYNCING', 'PUBLISHING', 'DONE', 'ERROR'
];

class SessionPhaseManagerImpl {
    private hasIncompleteTranscripts(sessionId: string): boolean {
        const row = db.prepare(`
            SELECT COUNT(*) AS count
            FROM recordings
            WHERE session_id = ?
            AND status IN ('CAPTURING', 'PENDING', 'SECURED', 'QUEUED', 'PROCESSING', 'TRANSCRIBED', 'FAILED', 'ERROR')
        `).get(sessionId) as { count: number };

        return row.count > 0;
    }

    /**
     * Updates the current processing phase for a session
     */
    setPhase(sessionId: string, phase: SessionPhase): void {
        // Advancing clears the last failure: a session that moved on is no
        // longer described by why it once stopped, and this is also what makes
        // recovery drop the old reason without a second call.
        db.prepare(`
            UPDATE sessions
            SET processing_phase = ?, phase_started_at = ?, last_error = NULL
            WHERE session_id = ?
        `).run(phase, Date.now(), sessionId);

        this.printPhaseProgress(sessionId, phase);
    }

    /**
     * Prints a visual progress indicator for the current session
     */
    private printPhaseProgress(sessionId: string, currentPhase: SessionPhase): void {
        const shortId = sessionId.length > 20 ? sessionId.substring(0, 20) + '...' : sessionId;
        const phaseIndex = ALL_PHASES.indexOf(currentPhase);

        // Build progress bar
        const progressBar = ALL_PHASES.map((p, i) => {
            if (i < phaseIndex) return '✓';
            if (i === phaseIndex) return '▶';
            return '○';
        }).join(' ');

        console.log(`┌─────────────────────────────────────────────────────────────────────────────┐`);
        console.log(`│ 📍 ${shortId.padEnd(24)} │ ${currentPhase.padEnd(12)} │ ${progressBar.padEnd(30)} │`);
        console.log(`└─────────────────────────────────────────────────────────────────────────────┘`);
    }

    /**
     * Gets the current phase info for a session
     */
    /**
     * The mix, entered only from a phase before it. It used to have no phase of
     * its own: a session sat at RECORDING for the whole mix, indistinguishable
     * from a stuck one, and paged `sessions_stuck` as soon as it stopped, since
     * RECORDING's clock started when the recording did (2026-09-30).
     */
    enterMixing(sessionId: string): void {
        const current = this.getPhase(sessionId)?.phase;
        if (!current || current === 'IDLE' || current === 'RECORDING') {
            this.setPhase(sessionId, 'MIXING');
        }
    }

    /**
     * Transcription, entered only from a phase before it and never moved back
     * from a later one. Called by every engine — the batch path used to leave
     * the session at RECORDING until the correction worker moved it on.
     */
    enterTranscribing(sessionId: string): void {
        const current = this.getPhase(sessionId)?.phase;
        if (!current || current === 'IDLE' || current === 'RECORDING' || current === 'MIXING') {
            this.setPhase(sessionId, 'TRANSCRIBING');
        }
    }

    getPhase(sessionId: string): SessionPhaseInfo | null {
        const row = db.prepare(`
            SELECT session_id, processing_phase, phase_started_at, guild_id, last_error
            FROM sessions WHERE session_id = ?
        `).get(sessionId) as {
            session_id: string;
            processing_phase: string;
            phase_started_at: number;
            guild_id: string | null;
            last_error: string | null;
        } | undefined;

        return row ? {
            sessionId: row.session_id,
            phase: row.processing_phase as SessionPhase,
            startedAt: row.phase_started_at || 0,
            guildId: row.guild_id,
            lastError: row.last_error,
        } : null;
    }

    /**
     * Gets all sessions that are not IDLE, DONE, or ERROR
     */
    getIncompleteSessions(): SessionPhaseInfo[] {
        const rows = db.prepare(`
            SELECT session_id, processing_phase, phase_started_at, guild_id
            FROM sessions 
            WHERE processing_phase NOT IN ('IDLE', 'DONE', 'ERROR', '')
            AND processing_phase IS NOT NULL
        `).all() as Array<{
            session_id: string;
            processing_phase: string;
            phase_started_at: number;
            guild_id: string | null;
        }>;

        return rows.map(row => ({
            sessionId: row.session_id,
            phase: row.processing_phase as SessionPhase,
            startedAt: row.phase_started_at || 0,
            guildId: row.guild_id
        }));
    }

    /**
     * Determines from which phase recovery should start
     * 
     * If crashed during transcription/correction: restart from transcription
     * If crashed after transcription: restart from summarization (transcripts are valid)
     */
    getRecoveryStartPhase(sessionId: string, currentPhase: SessionPhase): 'TRANSCRIBING' | 'SUMMARIZING' | null {
        // A session may have been marked DONE by an older worker even though a
        // retryable recording was already ERROR. Treat the recording rows as
        // the source of truth: a genuinely complete DONE session remains
        // immutable, while an incomplete one can safely resume from audio.
        if (currentPhase === 'DONE') {
            return this.hasIncompleteTranscripts(sessionId) ? 'TRANSCRIBING' : null;
        }

        // ERROR phase: inspect the real state of the transcriptions instead of
        // blindly restarting from TRANSCRIBING (which includes the audio mix).
        // When the transcriptions are complete, jump straight to the summary —
        // this is needed to recover sessions stuck on a Gemini/OpenAI error after
        // Whisper has already finished.
        if (currentPhase === 'ERROR') {
            return this.hasIncompleteTranscripts(sessionId) ? 'TRANSCRIBING' : 'SUMMARIZING';
        }

        if (!this.isRecoverable(currentPhase)) {
            return null;
        }

        // If we crashed during recording (disconnect hang) or the mix, treat as
        // transcription start — that path mixes first, unless the master exists.
        if (currentPhase === 'RECORDING' || currentPhase === 'MIXING') {
            return 'TRANSCRIBING';
        }

        // If we crashed during transcription or correction, we need to redo transcription
        if (currentPhase === 'TRANSCRIBING') {
            return 'TRANSCRIBING';
        }

        if (currentPhase === 'CORRECTING') {
            return this.hasIncompleteTranscripts(sessionId) ? 'TRANSCRIBING' : 'SUMMARIZING';
        }

        // If we crashed after transcription is complete, just redo summary
        if (POST_TRANSCRIPT_PHASES.includes(currentPhase)) {
            return 'SUMMARIZING';
        }

        return null;
    }

    /**
     * Whether the boot scan may put this session back in line.
     *
     * The scan reads the recordings directory and the non-terminal rows, so it
     * finds sessions that are deliberately at rest. A DONE one resumes only when
     * a transcript is genuinely missing, since re-running it re-posts the recap
     * and re-syncs its entities. One given up after the owner deadline keeps its
     * recordings non-terminal on purpose, and re-queuing it restarted the whole
     * wait on every deploy: it comes back when the repair lands
     * (`parkedWorkResume`) or when somebody resumes it.
     */
    resumesAtBoot(sessionId: string): boolean {
        const info = this.getPhase(sessionId);
        if (info?.phase === 'ERROR' && (
            info.lastError?.startsWith('BLOCKED_GAVE_UP')
            || info.lastError?.startsWith('TRANSCRIPTION_HOLES')
        )) return false;
        if (info?.phase !== 'DONE') return true;
        return this.getRecoveryStartPhase(sessionId, 'DONE') !== null;
    }

    /**
     * Checks if a phase is recoverable
     */
    isRecoverable(phase: SessionPhase): boolean {
        return RECOVERABLE_PHASES.includes(phase);
    }

    /**
     * Checks if transcripts are considered complete for a given phase
     */
    areTranscriptsComplete(phase: SessionPhase): boolean {
        return POST_TRANSCRIPT_PHASES.includes(phase);
    }

    /**
     * Marks a session as failed
     */
    markFailed(sessionId: string, reason: string): void {
        console.error(`[Phase] ❌ ${sessionId} FAILED: ${reason}`);
        db.prepare(`
            UPDATE sessions
            SET processing_phase = 'ERROR', phase_started_at = ?, last_error = ?
            WHERE session_id = ?
        `).run(Date.now(), redactKeyLike(reason).slice(0, 500), sessionId);
    }

    /**
     * Resets a session to IDLE state (e.g., after successful recovery or manual reset)
     */
    reset(sessionId: string): void {
        db.prepare(`
            UPDATE sessions 
            SET processing_phase = 'IDLE', phase_started_at = NULL
            WHERE session_id = ?
        `).run(sessionId);
        console.log(`[Phase] 🔄 ${sessionId}: Reset to IDLE`);
    }
}

export const sessionPhaseManager = new SessionPhaseManagerImpl();
