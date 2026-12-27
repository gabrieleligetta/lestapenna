import { db } from '../client';
import {
    SessionNavigation,
    SessionNavigationItem,
    SessionNote,
    SessionParticipant,
    SessionSummary,
} from '../types';
import type { BatchResultArchiveRef } from '../../services/batchResultArchive';

/** The `sessions.batch_transcription_job` JSON shape. */
export interface BatchTranscriptionJobRecord {
    provider: 'gemini';
    jobName: string;
    submittedAt: number;
    model: string;
    fileCount: number;
    /** Durable positional correlation for replaying an archived inline result. */
    keys?: string[];
    /** Uploads rejected before batch creation; these need direct point retries too. */
    failedUploadKeys?: string[];
    /** File API resources survive Redis loss and can still be cleaned up. */
    uploadedFileNames?: string[];
    /** Verified gzip snapshot of the complete successful Batch API payload. */
    resultArchive?: BatchResultArchiveRef;
    /** Prevents cost telemetry from being counted twice when replaying the archive. */
    batchUsageLogged?: boolean;
    /**
     * Adopted after a restart from a submit intent: `keys` is what was meant to
     * go, not what the upload let through, so the real order is read back from
     * the responses once the batch succeeds.
     */
    keysFromResponses?: boolean;
}

/** The `sessions.batch_submit_intent` JSON shape. */
export interface BatchSubmitIntent {
    displayName: string;
    keys: string[];
    model: string;
    submittedAt: number;
}

export type SetSessionNumberResult =
    | { ok: true }
    | { ok: false; reason: 'invalid' | 'not_found' }
    | { ok: false; reason: 'taken'; takenBy: string };

export const sessionRepository = {
    getAvailableSessions: (guildId?: string, campaignId?: number, limit: number = 5, offset: number = 0): SessionSummary[] => {
        const params: any[] = [];

        /*
         * An evening is listed once it has words, or while it is still trying to
         * get them.
         *
         * `PROCESSED` alone hid exactly the session that needed a reader most: one
         * stopped before a single fragment was transcribed does not appear in the
         * archive, and `getSessionDetail` searches this same list, so its page
         * answers 404 too — the table is told nothing happened on a night it
         * played. The phase clause is deliberately session-level and ORed, so a
         * finished session still counts only its PROCESSED fragments and its
         * numbers do not move.
         */
        const whereClauses = ["(r.status = 'PROCESSED' OR s.processing_phase NOT IN ('IDLE', 'DONE'))"];

        if (campaignId) {
            whereClauses.push("s.campaign_id = ?");
            params.push(campaignId);
        } else if (guildId) {
            whereClauses.push("(c.guild_id = ? OR c.guild_id IS NULL)");
            params.push(guildId);
        }

        const sql = `
            SELECT 
                r.session_id, 
                MIN(r.timestamp) as start_time, 
                COUNT(*) as fragments,
                c.name as campaign_name,
                s.campaign_id,
                s.session_number,
                s.title,
                s.processing_phase,
                CASE WHEN COALESCE(TRIM(s.audio_mix_warning), '') <> '' THEN 1 ELSE 0 END AS audio_degraded,
                CASE WHEN COALESCE(TRIM(s.summary_data), '') <> '' THEN 1 ELSE 0 END AS chronicle_ready,
                MAX(CASE WHEN COALESCE(TRIM(r.transcription_text), '') <> '' THEN 1 ELSE 0 END) AS transcript_ready
            FROM recordings r
            LEFT JOIN sessions s ON r.session_id = s.session_id
            LEFT JOIN campaigns c ON s.campaign_id = c.id
            WHERE ${whereClauses.join(' AND ')}
            GROUP BY r.session_id
            ORDER BY start_time DESC
            LIMIT ? OFFSET ?
        `;

        // SQLite treats -1 as no limit, but 0 as 0 rows.
        if (limit <= 0) limit = -1;
        params.push(limit, offset);

        return db.prepare(sql).all(...params) as SessionSummary[];
    },

    getExplicitSessionNumber: (sessionId: string): number | null => {
        const row = db.prepare('SELECT session_number FROM sessions WHERE session_id = ?').get(sessionId) as { session_number: number } | undefined;
        return row ? row.session_number : null;
    },

    /**
     * The numbers of many sessions at once, for the rows that reference a
     * session by id — history events and world events. They are shown as
     * "Session 12", so a page of them would otherwise be one query per row.
     * Ids with no number (or no session) are simply absent from the map.
     */
    getSessionNumbers: (sessionIds: readonly string[]): Map<string, number> => {
        const unique = [...new Set(sessionIds.filter(Boolean))];
        if (unique.length === 0) return new Map();
        const placeholders = unique.map(() => '?').join(',');
        const rows = db.prepare(
            `SELECT session_id, session_number FROM sessions
             WHERE session_id IN (${placeholders}) AND session_number IS NOT NULL`,
        ).all(...unique) as { session_id: string; session_number: number }[];
        return new Map(rows.map((row) => [row.session_id, row.session_number]));
    },

    /** A campaign's latest session (by session_number), or null when there is none. */
    getLatestSessionId: (campaignId: number): string | null => {
        const row = db.prepare(`
            SELECT session_id FROM sessions
            WHERE campaign_id = ? AND session_number IS NOT NULL
            ORDER BY session_number DESC LIMIT 1
        `).get(campaignId) as { session_id: string } | undefined;
        return row ? row.session_id : null;
    },

    /**
     * The one writer of a session's number, and therefore the one place that can
     * refuse a bad one. A number is what the table calls a session out loud, so
     * two sessions of a campaign may not share it — the unique index says the
     * same thing, but a constraint error thrown inside a Discord modal handler
     * is not an answer anybody can act on.
     *
     * Setting a number by hand is the way a table that played 119 sessions
     * before the bot continues from 120, so it also carries the campaign's
     * counter forward: the next automatic number follows the manual one.
     */
    setSessionNumber: (sessionId: string, num: number): SetSessionNumberResult => {
        if (!Number.isInteger(num) || num <= 0) return { ok: false, reason: 'invalid' };
        return db.transaction((): SetSessionNumberResult => {
            const session = db.prepare('SELECT campaign_id FROM sessions WHERE session_id = ?')
                .get(sessionId) as { campaign_id: number | null } | undefined;
            if (!session) return { ok: false, reason: 'not_found' };
            const taken = db.prepare(`SELECT session_id FROM sessions
                WHERE campaign_id IS ? AND session_number = ? AND session_id <> ?`)
                .get(session.campaign_id, num, sessionId) as { session_id: string } | undefined;
            if (taken) return { ok: false, reason: 'taken', takenBy: taken.session_id };
            db.prepare('UPDATE sessions SET session_number = ? WHERE session_id = ?').run(num, sessionId);
            if (session.campaign_id !== null) {
                db.prepare(`UPDATE campaigns SET last_session_number = MAX(COALESCE(last_session_number, 0), ?)
                    WHERE id = ?`).run(num, session.campaign_id);
            }
            return { ok: true };
        })();
    },

    updateSessionTitle: (sessionId: string, title: string): void => {
        db.prepare('UPDATE sessions SET title = ? WHERE session_id = ?').run(title, sessionId);
    },

    createSession: (sessionId: string, guildId: string, campaignId: number): void => {
        db.prepare(`
            INSERT OR IGNORE INTO sessions (session_id, guild_id, campaign_id)
            VALUES (?, ?, ?)
        `).run(sessionId, guildId, campaignId);
    },

    /** Compensates a failed recorder start without ever deleting captured audio. */
    deleteEmptySession: (sessionId: string): boolean => {
        const result = db.prepare(`DELETE FROM sessions
            WHERE session_id = ?
              AND NOT EXISTS (SELECT 1 FROM recordings WHERE recordings.session_id = sessions.session_id)`)
            .run(sessionId);
        return result.changes > 0;
    },

    getSessionAuthor: (sessionId: string): string | null => {
        const row = db.prepare('SELECT user_id FROM recordings WHERE session_id = ? LIMIT 1').get(sessionId) as { user_id: string } | undefined;
        return row ? row.user_id : null;
    },

    getSessionStartTime: (sessionId: string): number | null => {
        const row = db.prepare('SELECT MIN(timestamp) as start FROM recordings WHERE session_id = ?').get(sessionId) as { start: number } | undefined;
        return row ? row.start : null;
    },

    getSessionCampaignId: (sessionId: string): number | undefined => {
        const row = db.prepare('SELECT campaign_id FROM sessions WHERE session_id = ?').get(sessionId) as { campaign_id: number } | undefined;
        return row ? row.campaign_id : undefined;
    },

    /**
     * The instant the session master's first sample corresponds to.
     *
     * Written by the mixer, which is the only thing that knows it: the master lays
     * each stem at `timestamp - min(timestamp)` over the fragments that were valid
     * when it ran. Sessions mixed before this column existed fall back to the
     * earliest fragment still on record — the same number in every ordinary case,
     * and wrong only if the earliest fragment has since been deleted, which is
     * exactly why the mixer writes it down now instead of leaving it to be guessed.
     */
    getMasterStartsAt: (sessionId: string): number | null => {
        const row = db.prepare('SELECT master_starts_at FROM sessions WHERE session_id = ?')
            .get(sessionId) as { master_starts_at?: number | null } | undefined;
        if (row?.master_starts_at != null) return row.master_starts_at;

        const earliest = db.prepare('SELECT MIN(timestamp) AS t FROM recordings WHERE session_id = ?')
            .get(sessionId) as { t?: number | null } | undefined;
        return earliest?.t ?? null;
    },

    setMasterStartsAt: (sessionId: string, startsAt: number): void => {
        db.prepare('UPDATE sessions SET master_starts_at = ? WHERE session_id = ?').run(startsAt, sessionId);
    },

    belongsToCampaign: (sessionId: string, campaignId: number): boolean => {
        return Boolean(
            db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND campaign_id = ?').get(sessionId, campaignId),
        );
    },

    /**
     * Previous/next available chronicles in their reading order.
     *
     * Explicit session numbers are authoritative. Legacy sessions without one
     * follow numbered sessions and are ordered by their first processed
     * recording, with session_id as a deterministic final tie-breaker.
     */
    getSessionNavigation: (campaignId: number, sessionId: string): SessionNavigation => {
        const rows = db.prepare(`
            SELECT
                r.session_id,
                MIN(r.timestamp) AS start_time,
                s.session_number,
                s.title
            FROM recordings r
            INNER JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ? AND r.status = 'PROCESSED'
            GROUP BY r.session_id
            ORDER BY
                CASE WHEN s.session_number IS NULL THEN 1 ELSE 0 END ASC,
                s.session_number ASC,
                start_time ASC,
                r.session_id ASC
        `).all(campaignId) as SessionNavigationItem[];

        const index = rows.findIndex((row) => row.session_id === sessionId);
        if (index < 0) return { previous: null, next: null };

        return {
            previous: index > 0 ? rows[index - 1] : null,
            next: index < rows.length - 1 ? rows[index + 1] : null,
        };
    },

    /**
     * Unique speakers in first-seen order. The immutable recording snapshot is
     * preferred; old recordings fall back to the campaign's current character.
     *
     * `character_id` is the sheet the recording froze (1011), not the player's, so
     * an evening played by somebody who has since died keeps their face, and a
     * renamed sheet keeps its speaker. The player's current character is only the
     * fallback for recordings that froze no sheet (the narrator, or older ones).
     */
    getSessionParticipants: (sessionId: string): SessionParticipant[] => {
        return db.prepare(`
            WITH speakers AS (
                SELECT
                    r.user_id AS user_id,
                    s.campaign_id AS campaign_id,
                    MIN(r.timestamp) AS first_at,
                    MIN(r.id) AS first_id,
                    (
                        SELECT snapshot.character_name_snapshot
                        FROM recordings snapshot
                        WHERE snapshot.session_id = r.session_id
                          AND snapshot.user_id = r.user_id
                          AND snapshot.character_name_snapshot IS NOT NULL
                        ORDER BY snapshot.timestamp ASC, snapshot.id ASC
                        LIMIT 1
                    ) AS snapshot_name,
                    (
                        SELECT snapshot.character_id
                        FROM recordings snapshot
                        WHERE snapshot.session_id = r.session_id
                          AND snapshot.user_id = r.user_id
                          AND snapshot.character_id IS NOT NULL
                        ORDER BY snapshot.timestamp ASC, snapshot.id ASC
                        LIMIT 1
                    ) AS snapshot_character_id
                FROM recordings r
                INNER JOIN sessions s ON s.session_id = r.session_id
                WHERE r.session_id = ? AND r.user_id IS NOT NULL
                GROUP BY r.user_id
            )
            SELECT
                sp.user_id,
                COALESCE(sp.snapshot_name, playing.character_name) AS character_name,
                COALESCE(bore.id, playing.id) AS character_id,
                COALESCE(bore.short_id, playing.short_id) AS character_short_id
            FROM speakers sp
            LEFT JOIN characters bore ON bore.id = sp.snapshot_character_id
            LEFT JOIN characters playing
                   ON playing.campaign_id = sp.campaign_id
                  AND playing.user_id = sp.user_id
                  AND playing.status = 'ACTIVE'
            ORDER BY sp.first_at ASC, sp.first_id ASC
        `).all(sessionId) as SessionParticipant[];
    },

    getSessionGuildId: (sessionId: string): string | undefined => {
        const row = db.prepare('SELECT guild_id FROM sessions WHERE session_id = ?').get(sessionId) as { guild_id: string } | undefined;
        return row ? row.guild_id : undefined;
    },

    // 🆕 Audio files lost or skipped during the mix (see sessionMixer.ts), if any.
    getAudioMixWarning: (sessionId: string): { filename: string, reason: string }[] | null => {
        const row = db.prepare('SELECT audio_mix_warning FROM sessions WHERE session_id = ?').get(sessionId) as { audio_mix_warning: string | null } | undefined;
        if (!row?.audio_mix_warning) return null;
        try {
            return JSON.parse(row.audio_mix_warning);
        } catch {
            return null;
        }
    },

    /**
     * The Gemini batch job currently outstanding for this session's
     * transcription, if any. BullMQ's `job.data` (Redis) is the primary
     * resume source; this is the audit/observability mirror — what backs the
     * processing-status/retry UI, and what lets boot recovery notice an
     * already-submitted batch instead of resubmitting it if Redis ever loses
     * the parked job.
     */
    getBatchTranscriptionJob: (sessionId: string): BatchTranscriptionJobRecord | null => {
        const row = db.prepare('SELECT batch_transcription_job FROM sessions WHERE session_id = ?')
            .get(sessionId) as { batch_transcription_job: string | null } | undefined;
        if (!row?.batch_transcription_job) return null;
        try {
            return JSON.parse(row.batch_transcription_job);
        } catch {
            return null;
        }
    },

    /** `null` clears it — called once the batch resolves (success, failure, or manual retry). */
    setBatchTranscriptionJob: (sessionId: string, job: BatchTranscriptionJobRecord | null): void => {
        db.prepare('UPDATE sessions SET batch_transcription_job = ? WHERE session_id = ?')
            .run(job ? JSON.stringify(job) : null, sessionId);
    },

    getBatchSubmitIntent: (sessionId: string): BatchSubmitIntent | null => {
        const row = db.prepare('SELECT batch_submit_intent FROM sessions WHERE session_id = ?')
            .get(sessionId) as { batch_submit_intent: string | null } | undefined;
        if (!row?.batch_submit_intent) return null;
        try {
            return JSON.parse(row.batch_submit_intent);
        } catch {
            return null;
        }
    },

    setBatchSubmitIntent: (sessionId: string, intent: BatchSubmitIntent | null): void => {
        db.prepare('UPDATE sessions SET batch_submit_intent = ? WHERE session_id = ?')
            .run(intent ? JSON.stringify(intent) : null, sessionId);
    },

    findSessionByTimestamp: (timestamp: number): string | null => {
        const row = db.prepare(`
            SELECT session_id FROM recordings 
            ORDER BY ABS(timestamp - ?) ASC 
            LIMIT 1
        `).get(timestamp) as { session_id: string } | undefined;

        if (row) {
            const rec = db.prepare('SELECT timestamp FROM recordings WHERE session_id = ? LIMIT 1').get(row.session_id) as { timestamp: number };
            // If diff > 12 hours, ignore
            if (Math.abs(rec.timestamp - timestamp) > 12 * 3600 * 1000) return null;
            return row.session_id;
        }
        return null;
    },

    addSessionNote: (sessionId: string, user_id: string, content: string, timestamp: number) => {
        db.prepare(`
            INSERT INTO session_notes (session_id, user_id, content, timestamp, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(sessionId, user_id, content, timestamp, Date.now());
    },

    getSessionNotes: (sessionId: string): SessionNote[] => {
        return db.prepare('SELECT * FROM session_notes WHERE session_id = ? ORDER BY timestamp ASC').all(sessionId) as SessionNote[];
    },

    clearSessionDerivedData: (sessionId: string): void => db.transaction((): void => {
        const tables = [
            'character_history',
            'npc_history',
            'world_history',
            'location_history',
            'quests',
            'inventory',
            'bestiary'
        ];

        for (const table of tables) {
            db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
        }

        // Also clear logs
        db.prepare(`DELETE FROM session_logs WHERE session_id = ?`).run(sessionId);
        db.prepare(`DELETE FROM quest_lifecycle_suggestions WHERE session_id = ?`).run(sessionId);
        db.prepare(`DELETE FROM session_summary_checkpoints WHERE session_id = ?`).run(sessionId);
    }).immediate(),

    /** Session logs are append-only, so any rewrite of a session must clear first. */
    clearSessionLog: (sessionId: string): void => {
        db.prepare('DELETE FROM session_logs WHERE session_id = ?').run(sessionId);
    },

    addSessionLog: (sessionId: string, content: string): void => {
        db.prepare('INSERT INTO session_logs (session_id, content) VALUES (?, ?)').run(sessionId, content);
    },

    getSessionLog: (sessionId: string): string[] => {
        const rows = db.prepare('SELECT content FROM session_logs WHERE session_id = ? ORDER BY id ASC').all(sessionId) as { content: string }[];
        return rows.map(r => r.content);
    },

    saveSessionAIOutput: (sessionId: string, analystData: any, summaryData: any): void => {
        db.prepare(`
            UPDATE sessions 
            SET analyst_data = ?, 
                summary_data = ?, 
                last_generated_at = ? 
            WHERE session_id = ?
        `).run(
            JSON.stringify(analystData),
            JSON.stringify(summaryData),
            Date.now(),
            sessionId
        );
    },

    /** Rewrites the stored analysis alone, leaving the summary and its generation time as they are. */
    updateAnalystData: (sessionId: string, analystData: unknown): void => {
        db.prepare('UPDATE sessions SET analyst_data = ? WHERE session_id = ?').run(JSON.stringify(analystData), sessionId);
    },

    getSessionAIOutput: (sessionId: string): { analystData: any, summaryData: any, lastGeneratedAt: number } | null => {
        const row = db.prepare(`
            SELECT analyst_data, summary_data, last_generated_at 
            FROM sessions 
            WHERE session_id = ?
        `).get(sessionId) as { analyst_data: string, summary_data: string, last_generated_at: number } | undefined;

        if (row && row.analyst_data && row.summary_data) {
            try {
                return {
                    analystData: JSON.parse(row.analyst_data),
                    summaryData: JSON.parse(row.summary_data),
                    lastGeneratedAt: row.last_generated_at
                };
            } catch (e) {
                console.error(`[DB] Failed to parse session AI output for ${sessionId}:`, e);
                return null;
            }
        }
        return null;
    },

    getSessionSummaryCheckpoint: <T>(
        sessionId: string,
        actNumber: number,
        role: 'analyst' | 'writer',
        inputHash: string,
    ): T | null => {
        const row = db.prepare(`
            SELECT result_json
            FROM session_summary_checkpoints
            WHERE session_id = ? AND act_number = ? AND role = ? AND input_hash = ?
        `).get(sessionId, actNumber, role, inputHash) as { result_json: string } | undefined;
        if (!row) return null;
        try {
            return JSON.parse(row.result_json) as T;
        } catch (error) {
            console.error(`[DB] Failed to parse ${role} checkpoint for ${sessionId} act ${actNumber}:`, error);
            return null;
        }
    },

    saveSessionSummaryCheckpoint: (
        sessionId: string,
        actNumber: number,
        role: 'analyst' | 'writer',
        inputHash: string,
        result: unknown,
    ): void => {
        db.prepare(`
            INSERT INTO session_summary_checkpoints (
                session_id, act_number, role, input_hash, result_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, act_number, role) DO UPDATE SET
                input_hash = excluded.input_hash,
                result_json = excluded.result_json,
                updated_at = excluded.updated_at
        `).run(sessionId, actNumber, role, inputHash, JSON.stringify(result), Date.now());
    },

    clearSessionSummaryCheckpoints: (sessionId: string): void => {
        db.prepare('DELETE FROM session_summary_checkpoints WHERE session_id = ?').run(sessionId);
    }
};
