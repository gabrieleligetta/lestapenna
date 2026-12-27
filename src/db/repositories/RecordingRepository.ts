import { db } from '../client';
import { parseSegmentEnvelope } from '../../utils/segmentEnvelope';
import { AudioProbe, Recording, TranscriptEntry } from '../types';
import { parseStoredJson } from '../../utils/storedJson';
import { likePattern } from '../utils';
import { isStudyGuild } from '../../utils/guildAccess';

/** At most this many passages from one evening, so the answer covers more than one. */
const MAX_PASSAGES_PER_SESSION = 2;

/** How many ranked rows to consider per requested passage, before spreading them. */
const CANDIDATES_PER_SLOT = 10;

/**
 * Every name the register knows for whoever `term` names.
 *
 * `present_npcs` records who was on stage under the name the analyst wrote down that
 * evening, and that name drifts. Measured on a production campaign: the register calls
 * her «Dama Pallida», the two sessions of her fight tag all 853 of their recordings
 * «Dama Bianca», and a literal search for the register's own name reaches nine rows —
 * none of them the fight. The scene agent then reported, correctly for what it could
 * see, that the records held nothing.
 *
 * The resolution rules are `rag/search.ts#searchKnowledge`'s, which has resolved a
 * question to a subject this way since it was written: the full name, any significant
 * word of it, or one of the aliases. What comes back is not those words but the
 * register's own names for the subjects they hit — a short curated list, safe to match
 * against a column that holds only names. The spoken words are searched literally and
 * stay that way: widening *those* is what fills six slots with «lasciare».
 */
function registerNamesFor(campaignId: number, term: string): string[] {
    const asked = term.toLowerCase();
    const words = asked.split(/\s+/).filter(word => word.length >= 4);
    const rows = db.prepare(
        'SELECT name, aliases FROM npc_dossier WHERE campaign_id = ?',
    ).all(campaignId) as Array<{ name: string; aliases: string | null }>;

    const names = new Set<string>();
    for (const row of rows) {
        const known = [row.name, ...(row.aliases?.split(',') ?? [])]
            .map(name => name.trim())
            .filter(Boolean);
        const hit = known.some(name => {
            const lower = name.toLowerCase();
            if (asked.includes(lower)) return true;
            // The subject was asked for by part of its name — «la Dama», «il Retore».
            return lower.split(/\s+/).some(word => word.length >= 4 && words.includes(word));
        });
        if (hit) known.forEach(name => names.add(name));
    }
    names.delete(term.trim());
    return [...names];
}

/**
 * Picks `wanted` rows without letting a single session take them all.
 *
 * Input order is the ranking, and it decides everything here: an evening keeps
 * its first rows, not its longest ones. That used to be a length sort of its
 * own, from when the caller ordered by time and the input carried no quality
 * signal at all — the three session-6 recordings that name a certain doll run
 * 2666, 349 and 302 characters, the account of how it was given away sits in
 * the middle of the long one, and by time it lost its own evening to two lines
 * of chatter. Length is now a tier of the query's own ORDER BY, which is where
 * it belongs, because a second sort here **inverted** the tiers above it:
 * measured on a subject present for two whole evenings, session 11's cap went
 * to two four-thousand-character recordings that never say her name, throwing
 * out the one that does. Best-first in, best-first out.
 *
 * Rows over the cap go to the tail rather than being thrown away: when only one
 * session mentions the subject at all, a short answer would be worse than a
 * lopsided one.
 */
function spreadAcrossSessions<T extends {
    session_id: string | null;
    transcription_text?: string | null;
}>(rows: T[], wanted: number): T[] {
    const keepers = new Set<T>();
    const bySession = new Map<string, T[]>();

    for (const row of rows) {
        const key = String(row.session_id ?? '');
        const group = bySession.get(key);
        if (group) group.push(row);
        else bySession.set(key, [row]);
    }

    for (const group of bySession.values()) {
        group.slice(0, MAX_PASSAGES_PER_SESSION).forEach(row => keepers.add(row));
    }

    const picked = rows.filter(row => keepers.has(row));
    const spare = rows.filter(row => !keepers.has(row));

    return picked.concat(spare).slice(0, wanted);
}

/**
 * The mark that says a fragment is sitting in a provider batch, and in which one.
 *
 * It lives here rather than in the batch service because it is the shape of a
 * `recordings` column, and because the reset below has to recognise it: two
 * spellings of the same string, in two modules, is how one of them ends up
 * wiping what the other is relying on.
 */
export function batchSubmittedNote(jobName: string): string {
    return `batch:submitted:${jobName}`;
}

/**
 * A person's verdict on a fragment, with what the rule had said and the evidence it had.
 * 2 = corrected: real voice, but the engine's words were wrong. The words kept are the
 * engine's, frozen at the first verdict; clearing the badge afterwards does not turn a
 * corrected line into a «real» one.
 *
 * The words are kept only on the servers of the study. Elsewhere the row just remembers the
 * verdict, for the badge and its undo, and a deleted line leaves nothing behind.
 */
function saveVerdict(row: Recording, verdict: 0 | 1 | 2): void {
    const session = db.prepare('SELECT guild_id FROM sessions WHERE session_id = ?')
        .get(row.session_id ?? null) as { guild_id: string | null } | undefined;
    const forStudy = isStudyGuild(session?.guild_id);
    if (!forStudy && verdict === 1) {
        db.prepare('DELETE FROM hallucination_label WHERE filename = ?').run(row.filename);
        return;
    }
    db.prepare(`INSERT INTO hallucination_label
            (filename, session_id, flagged_reason, verdict, transcription_text, audio_probe, labelled_at,
             raw_text, status, skip_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(filename) DO UPDATE SET
            verdict = CASE WHEN hallucination_label.verdict = 2 AND excluded.verdict = 0 THEN 2 ELSE excluded.verdict END,
            labelled_at = excluded.labelled_at`)
        .run(row.filename, row.session_id ?? null, row.hallucination_reason ?? null, verdict,
            forStudy ? row.transcription_text ?? null : null, row.audio_probe ?? null, Date.now(),
            forStudy ? row.raw_transcription_text ?? null : null, row.status ?? null,
            row.status === 'SKIPPED' ? row.error_log ?? null : null);
}

export const recordingRepository = {
    beginRecording: (sessionId: string, filename: string, filepath: string, userId: string, timestamp: number) => {
        db.transaction(() => {
            const updated = db.prepare(`UPDATE recordings SET session_id = ?, filepath = ?, user_id = ?,
                timestamp = ?, status = 'CAPTURING' WHERE filename = ?`).run(
                sessionId, filepath, userId, timestamp, filename,
            );
            if (updated.changes === 0) {
                db.prepare(`INSERT INTO recordings
                    (session_id, filename, filepath, user_id, timestamp, status)
                    VALUES (?, ?, ?, ?, ?, 'CAPTURING')`).run(
                    sessionId, filename, filepath, userId, timestamp,
                );
            }
        })();
    },

    /**
     * Writes the place a set of fragments belongs to, replacing whatever they carry.
     *
     * Deliberately without the `COALESCE(?, col)` the two writes below use: that shape
     * keeps the old value only when the new one is null, and this caller's whole job is
     * to overwrite a value that was frozen at recording time from the campaign's
     * current location — a location nobody moves, because nobody runs `/luogo`. The
     * places pass (`bard/places`) is the one place allowed to decide this.
     */
    setRecordingPlaces: (filenames: string[], macro: string | null, micro: string | null) => {
        if (filenames.length === 0) return;
        const stmt = db.prepare('UPDATE recordings SET macro_location = ?, micro_location = ? WHERE filename = ?');
        db.transaction(() => {
            for (const filename of filenames) stmt.run(macro, micro, filename);
        })();
    },

    /**
     * Writes the scene a set of fragments belongs to.
     *
     * Its own write, and not a fourth argument to the one above, because a scene and a
     * place are two different cuts of the same evening: a chase crosses three rooms
     * without changing scene, and a room holds four scenes without anyone moving.
     * Rewriting the headings must therefore be possible without touching a single
     * location — and the reverse.
     */
    setRecordingScene: (filenames: string[], sceneTitle: string | null) => {
        if (filenames.length === 0) return;
        const stmt = db.prepare('UPDATE recordings SET scene_title = ? WHERE filename = ?');
        db.transaction(() => {
            for (const filename of filenames) stmt.run(sceneTitle, filename);
        })();
    },

    addRecording: (sessionId: string, filename: string, filepath: string, userId: string, timestamp: number, macro: string | null = null, micro: string | null = null, year: number | null = null) => {
        // The first packet creates the durable association before more bytes are
        // accepted. The close path calls this again with the final location
        // snapshot; UPSERT makes crash recovery and normal finalization share one
        // idempotent operation.
        db.transaction(() => {
            const updated = db.prepare(`UPDATE recordings SET
                session_id = ?, filepath = ?, user_id = ?, timestamp = ?, status = 'PENDING',
                macro_location = COALESCE(?, macro_location),
                micro_location = COALESCE(?, micro_location),
                year = COALESCE(?, year)
                WHERE filename = ?`).run(sessionId, filepath, userId, timestamp, macro, micro, year, filename);
            if (updated.changes === 0) {
                db.prepare(`INSERT INTO recordings
                    (session_id, filename, filepath, user_id, timestamp, status, macro_location, micro_location, year)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                    sessionId, filename, filepath, userId, timestamp, 'PENDING', macro, micro, year,
                );
            }
        })();
    },

    getSessionRecordings: (sessionId: string): Recording[] => {
        return db.prepare('SELECT * FROM recordings WHERE session_id = ? ORDER BY timestamp ASC').all(sessionId) as Recording[];
    },

    /** `status` → count, for one session — the processing-status view's breakdown. */
    getSessionStatusCounts: (sessionId: string): Record<string, number> => {
        const rows = db.prepare(
            'SELECT status, COUNT(*) as n FROM recordings WHERE session_id = ? GROUP BY status',
        ).all(sessionId) as { status: string; n: number }[];
        return Object.fromEntries(rows.map(row => [row.status, row.n]));
    },

    nextDailyTranscriptionRetryAt: (sessionId: string, now = Date.now()): number | null => {
        const row = db.prepare(`SELECT MIN(transcription_retry_at) AS retryAt FROM recordings
            WHERE session_id = ? AND status IN ('QUEUED', 'TRANSCRIBED') AND transcription_retry_at > ?`)
            .get(sessionId, now) as { retryAt: number | null };
        return row.retryAt;
    },

    setDailyTranscriptionRetryAt: (filename: string, retryAt: number): void => {
        db.prepare(`UPDATE recordings SET transcription_retry_at = ?
            WHERE filename = ? AND status IN ('QUEUED', 'TRANSCRIBED')
              AND COALESCE(is_manual, 0) = 0`)
            .run(retryAt, filename);
    },

    /**
     * True while any recording of this session is still short of terminal —
     * i.e. the session is genuinely mid-pipeline, not just old. The janitor's
     * retention passes gate on this: age and storage pressure are about the
     * *bucket*, not about whether a table's audio has actually been turned
     * into text yet, and the two are allowed to disagree.
     */
    hasNonTerminalRecordings: (sessionId: string): boolean => {
        const row = db.prepare(
            `SELECT 1 FROM recordings
             WHERE session_id = ? AND status IN ('CAPTURING', 'PENDING', 'SECURED', 'QUEUED', 'PROCESSING', 'TRANSCRIBED', 'FAILED', 'ERROR')
             LIMIT 1`,
        ).get(sessionId);
        return row !== undefined;
    },

    getRecording: (filename: string): Recording | undefined => {
        return db.prepare('SELECT * FROM recordings WHERE filename = ?').get(filename) as Recording | undefined;
    },

    /**
     * Writes down what the audio measured, while the audio still exists.
     *
     * The batch path reads its transcriptions back hours later, across restarts,
     * from a file that has been deleted in the meantime — so judging the words
     * against the sound is only possible if the sound's numbers were kept.
     */
    saveAudioProbe: (filename: string, probe: AudioProbe): void => {
        db.prepare('UPDATE recordings SET audio_probe = ? WHERE filename = ?').run(JSON.stringify(probe), filename);
    },

    getAudioProbe: (filename: string): AudioProbe | null => {
        const row = db.prepare('SELECT audio_probe FROM recordings WHERE filename = ?').get(filename) as
            { audio_probe?: string | null } | undefined;
        return parseStoredJson<AudioProbe>(row?.audio_probe, 'recordings.audio_probe', { filename });
    },

    /**
     * Records that a fragment's words are doubted, or clears the doubt.
     *
     * Separate from `status` on purpose: the fragment WAS transcribed and its
     * words are in the transcript. What is being written here is that the audio
     * underneath them could not be vouched for — a judgement the reader is meant
     * to see and settle, not one the pipeline settles by deleting.
     */
    markHallucinationSuspect: (filename: string, reason: string | null): void => {
        db.prepare('UPDATE recordings SET hallucination_reason = ? WHERE filename = ?').run(reason, filename);
    },

    /**
     * The reader clears a doubt: the fragment is real. Kept as a verdict before the
     * mark goes, otherwise the row looks exactly like one nobody ever doubted.
     */
    clearHallucinationMark: (filename: string): void => {
        const row = db.prepare('SELECT * FROM recordings WHERE filename = ?').get(filename) as Recording | undefined;
        if (!row) return;
        db.transaction(() => {
            saveVerdict(row, 0);
            db.prepare('UPDATE recordings SET hallucination_reason = NULL WHERE filename = ?').run(filename);
        })();
    },

    /**
     * A fragment a rule threw away after the engine wrote words, heard by the reader and
     * found real: the engine's words go back into the transcript and the verdict is
     * «real», which is the rule's mistake on record. Refused without words to restore.
     */
    restoreSkipped: (filename: string, characterName: string | null, characterId: number | null = null): boolean => {
        const row = db.prepare('SELECT * FROM recordings WHERE filename = ?').get(filename) as Recording | undefined;
        if (!row || row.status !== 'SKIPPED' || !row.raw_transcription_text) return false;
        db.transaction(() => {
            saveVerdict(row, 0);
            db.prepare(`UPDATE recordings
                SET status = 'PROCESSED', transcription_text = raw_transcription_text, error_log = NULL,
                    hallucination_reason = NULL, character_name_snapshot = COALESCE(character_name_snapshot, ?),
                    character_id = CASE WHEN character_name_snapshot IS NULL THEN COALESCE(character_id, ?) ELSE character_id END
                WHERE filename = ?`).run(characterName, characterId, filename);
        })();
        return true;
    },

    /**
     * Takes back a «real» verdict given by mistake: the fragment returns to what it was
     * before the click — its doubt back on, or back among the discarded if the check had
     * restored it — and the label is gone. Only «real» is undone: a bin deletes the row.
     */
    undoVerdict: (filename: string): boolean => {
        const label = db.prepare('SELECT * FROM hallucination_label WHERE filename = ? AND verdict = 0')
            .get(filename) as { flagged_reason: string | null; status: string | null; skip_reason: string | null } | undefined;
        if (!label) return false;
        db.transaction(() => {
            if (label.status === 'SKIPPED') {
                db.prepare(`UPDATE recordings SET status = 'SKIPPED', error_log = ?, transcription_text = NULL,
                    hallucination_reason = ? WHERE filename = ?`).run(label.skip_reason, label.flagged_reason, filename);
            } else {
                db.prepare('UPDATE recordings SET hallucination_reason = ? WHERE filename = ?').run(label.flagged_reason, filename);
            }
            db.prepare('DELETE FROM hallucination_label WHERE filename = ?').run(filename);
        })();
        return true;
    },

    getSuspectRecordings: (sessionId: string): Recording[] => {
        return db.prepare(
            // The grey zone, the random sample and the disputed words are raised to be listened
            // to, never to be thrown away in bulk (services/audioConvert.ts).
            "SELECT * FROM recordings WHERE session_id = ? AND hallucination_reason IS NOT NULL AND hallucination_reason NOT IN ('uncertain_density', 'random_sample', 'short_fragment', 'words_disputed') ORDER BY timestamp ASC",
        ).all(sessionId) as Recording[];
    },

    /**
     * Removes one fragment's row and hands it back, so its audio can be removed too.
     *
     * And leaves a tombstone. The local copy on the bot's disk survives this delete,
     * and the orphan scan at boot treats a file with no row as work to recover: without
     * the note, a fragment thrown away comes back as PENDING, contextless, ready to be
     * transcribed into the transcript it was removed from.
     *
     * Only a reader deletes (the per-fragment bin and the suspect bin), so the delete
     * is also their verdict: hallucination, kept in `hallucination_label`.
     */
    deleteRecording: (filename: string, reason: string | null = null): Recording | undefined => {
        const row = db.prepare('SELECT * FROM recordings WHERE filename = ?').get(filename) as Recording | undefined;
        if (!row) return undefined;
        db.transaction(() => {
            saveVerdict(row, 1);
            db.prepare('DELETE FROM recordings WHERE filename = ?').run(filename);
            db.prepare(`INSERT INTO recording_tombstone (filename, session_id, deleted_at, reason)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(filename) DO UPDATE SET deleted_at = excluded.deleted_at, reason = excluded.reason`)
                .run(filename, row.session_id ?? null, Date.now(), reason);
        })();
        return row;
    },

    /** Whether this file was thrown away on purpose. */
    isTombstoned: (filename: string): boolean =>
        Boolean(db.prepare('SELECT 1 FROM recording_tombstone WHERE filename = ?').get(filename)),

    updateRecordingStatus: (
        filename: string,
        status: string,
        text: string | null = null,
        error: string | null = null,
        macro: string | null = null,
        micro: string | null = null,
        npcs: string[] = [],
        characterNameSnapshot: string | null = null,
        characterId: number | null = null,
    ) => {
        const npcsJson = npcs.length > 0 ? JSON.stringify(npcs) : null;

        db.prepare(`
            UPDATE recordings 
            SET status = ?, transcription_text = COALESCE(?, transcription_text), error_log = ?,
                transcription_retry_at = NULL,
                macro_location = COALESCE(?, macro_location), micro_location = COALESCE(?, micro_location),
                present_npcs = COALESCE(?, present_npcs),
                character_name_snapshot = COALESCE(?, character_name_snapshot),
                character_id = COALESCE(?, character_id)
            WHERE filename = ? AND COALESCE(is_manual, 0) = 0
        `).run(status, text, error, macro, micro, npcsJson, characterNameSnapshot, characterId, filename);
    },

    saveRawTranscription: (filename: string, rawJson: string) => {
        db.prepare('UPDATE recordings SET raw_transcription_text = ? WHERE filename = ? AND COALESCE(is_manual, 0) = 0')
            .run(rawJson, filename);
    },

    requestTranscriptRecovery: (filename: string): void => {
        db.prepare(`UPDATE recordings SET transcript_recovery_state = 'needed'
            WHERE filename = ? AND status = 'TRANSCRIBED' AND COALESCE(is_manual, 0) = 0
              AND transcript_recovery_state IS NULL`).run(filename);
    },

    claimTranscriptRecoveryAttempt: (filename: string): boolean => {
        return db.prepare(`UPDATE recordings SET transcript_recovery_attempts = transcript_recovery_attempts + 1
            WHERE filename = ? AND transcript_recovery_state = 'needed'
              AND transcript_recovery_attempts < 2 AND COALESCE(is_manual, 0) = 0`).run(filename).changes > 0;
    },

    releaseTranscriptRecoveryAttempt: (filename: string): void => {
        db.prepare(`UPDATE recordings SET transcript_recovery_attempts = transcript_recovery_attempts - 1
            WHERE filename = ? AND transcript_recovery_state = 'needed'
              AND transcript_recovery_attempts > 0 AND COALESCE(is_manual, 0) = 0`).run(filename);
    },

    claimTranscriptRemoteFallback: (filename: string): boolean => {
        return db.prepare(`UPDATE recordings SET transcript_recovery_state = 'remote_attempted'
            WHERE filename = ? AND transcript_recovery_state = 'needed'
              AND COALESCE(is_manual, 0) = 0`).run(filename).changes > 0;
    },

    completeTranscriptRecovery: (filename: string): void => {
        db.prepare(`UPDATE recordings SET transcript_recovery_state = NULL
            WHERE filename = ? AND COALESCE(is_manual, 0) = 0`).run(filename);
    },

    exhaustTranscriptRecovery: (filename: string, reason: string): void => {
        db.prepare(`UPDATE recordings SET status = 'ERROR', error_log = ?, transcript_recovery_state = 'exhausted'
            WHERE filename = ? AND transcript_recovery_state IS NOT NULL
              AND COALESCE(is_manual, 0) = 0`).run(reason, filename);
    },

    updateSessionPresentNPCs: (sessionId: string, npcs: string[]) => {
        const npcsJson = JSON.stringify(npcs);
        db.prepare(`
            UPDATE recordings 
            SET present_npcs = ? 
            WHERE session_id = ? AND status = 'PROCESSED'
        `).run(npcsJson, sessionId);
    },

    getUnprocessedRecordings: (): Recording[] => {
        return db.prepare(`
            SELECT * FROM recordings
            WHERE status IN ('CAPTURING', 'PENDING', 'SECURED', 'QUEUED', 'PROCESSING', 'TRANSCRIBED')
        `).all() as Recording[];
    },

    /**
     * QUEUED is in the list because of what it means once Redis is gone.
     *
     * A fragment parked by a transient retry is QUEUED and nothing else: its
     * only thread back into the pipeline is a delayed BullMQ job. Flush Redis,
     * or lose it to a deploy, and the row is non-terminal forever — invisible
     * to the boot recovery, counted as unfinished by the janitor, so its audio
     * is pinned against retention and its session can never complete. Both
     * callers re-enqueue after this: `$recover` clears the queues first, and
     * the deterministic jobId makes the boot path a no-op rather than a
     * duplicate.
     */
    resetUnfinishedRecordings: (sessionId: string): Recording[] => db.transaction((): Recording[] => {
        /*
         * Everything unfinished goes back to the start, except what a paid batch
         * is still holding.
         *
         * A fragment sitting in a provider batch is QUEUED and carries that
         * batch's note; the two together are how the batch pass recognises the
         * files it covers. This reset wiped both unconditionally, and it runs at
         * boot — so a redeploy turned a session mid-batch into one that looked
         * like it had never been transcribed, and the next pass would have sent
         * all of it to Gemini a second time. Measured on a real session: 496
         * fragments, an archive already bought and paid for, and nothing left
         * tying the two together.
         *
         * Matching on the live batch's own note is one parameter and says
         * exactly the right thing: a note from an older batch does not match,
         * and is rewound as before.
         */
        const live = db.prepare('SELECT batch_transcription_job FROM sessions WHERE session_id = ?')
            .get(sessionId) as { batch_transcription_job: string | null } | undefined;
        let heldNote: string | null = null;
        try {
            const jobName = live?.batch_transcription_job
                ? (JSON.parse(live.batch_transcription_job) as { jobName?: string }).jobName
                : null;
            heldNote = jobName ? batchSubmittedNote(jobName) : null;
        } catch {
            heldNote = null;
        }

        db.prepare(`
             UPDATE recordings
             SET status = 'PENDING', error_log = NULL
             WHERE session_id = ?
             AND status IN ('CAPTURING', 'PROCESSING', 'QUEUED', 'FAILED', 'ERROR')
             AND COALESCE(transcript_recovery_state, '') NOT IN ('needed', 'remote_attempted', 'exhausted')
             AND NOT (status = 'QUEUED' AND error_log IS ? AND ? IS NOT NULL)
         `).run(sessionId, heldNote, heldNote);

        db.prepare(`UPDATE recordings SET status = 'TRANSCRIBED', error_log = NULL
            WHERE session_id = ? AND status IN ('PROCESSING', 'QUEUED')
              AND transcript_recovery_state IN ('needed', 'remote_attempted')
              AND COALESCE(is_manual, 0) = 0`).run(sessionId);

        return recordingRepository.getSessionRecordings(sessionId);
    }).immediate(),

    getSessionTranscript: (sessionId: string): TranscriptEntry[] => {
        // File-level order. A file holds many phrases spread over up to three minutes, so this
        // is only a pre-order: the real chronology comes from each segment's own offset inside
        // the file (`expandTranscriptLines`, utils/transcript.ts), on the same clock the mixer
        // uses — `timestamp` is the file's first decoded audio chunk, i.e. its sample 0.
        const rows = db.prepare(`
            SELECT transcription_text, user_id, timestamp, character_name_snapshot, character_id, macro_location, micro_location, scene_title, filename, hallucination_reason,
                EXISTS (SELECT 1 FROM hallucination_label l WHERE l.filename = recordings.filename AND l.verdict = 0) AS verified
            FROM recordings
            WHERE session_id = ? AND status = 'PROCESSED' AND transcription_text IS NOT NULL
            ORDER BY timestamp ASC
        `).all(sessionId) as any[];

        return rows.map(r => ({
            transcription_text: r.transcription_text,
            timestamp: r.timestamp,
            user_id: r.user_id,
            character_name: r.character_name_snapshot || null, // Map snapshot to character_name
            character_name_snapshot: r.character_name_snapshot,
            character_id: r.character_id ?? null,
            macro_location: r.macro_location,
            micro_location: r.micro_location,
            // Selected above and, until this line existed, dropped right here: every line the
            // reader and the places pass ever saw came back with no heading at all.
            scene_title: r.scene_title,
            filename: r.filename,
            hallucination_reason: r.hallucination_reason,
            verified: Boolean(r.verified),
        }));
    },

    /**
     * The evening's holes: fragments no engine could turn into words.
     *
     * Deliberately not part of `getSessionTranscript`, which feeds the summary,
     * the places pass and the archives — those want what was said, and a hole
     * has nothing to say. This is for the reader's page, which is the one place
     * where a hole has to be visible: the audio still exists, so somebody can
     * listen to it and write it down by hand, or decide it was noise and throw
     * it away. Left out on purpose: SKIPPED, which is not a failure but the
     * voice filter's verdict — a session ships hundreds of those and they would
     * bury the transcript. Except the ones a rule discarded after the engine wrote
     * words (raw text kept since 17-10-2026): the page shows them only under their
     * own «Scartati» filter, so the reader can check the rule, never in the evening.
     */
    getSessionLostFragments: (sessionId: string): Array<{
        filename: string;
        user_id: string | null;
        timestamp: number | null;
        character_name_snapshot: string | null;
        macro_location: string | null;
        micro_location: string | null;
        error_log: string | null;
        status: string;
        raw_transcription_text: string | null;
        hallucination_reason: string | null;
    }> => {
        return db.prepare(`
            SELECT filename, user_id, timestamp, character_name_snapshot,
                   macro_location, micro_location, error_log, status, raw_transcription_text, hallucination_reason
            FROM recordings
            WHERE session_id = ?
              AND (status = 'ERROR' OR (status = 'SKIPPED' AND raw_transcription_text IS NOT NULL))
            ORDER BY timestamp ASC
        `).all(sessionId) as any[];
    },

    /**
     * The words a person wrote: for a fragment no engine could read, or over a
     * line whose words were wrong.
     *
     * `offsetStart` is what makes the second case safe. A fragment can hold
     * several phrases — 165 of 413 on the session this was built for — and the
     * page shows each as its own line, so rewriting the fragment as plain text
     * to fix one of them would silently delete the others and every phrase's
     * timing with them. With an offset, only the phrase that starts there is
     * rewritten and the rest is left exactly as it was.
     *
     * It lands as PROCESSED so the rest of the pipeline treats it as any other
     * transcribed fragment — summary, RAG and search included — and carries
     * `is_manual`, which keeps a later re-transcription from painting over
     * somebody's typing. The hallucination mark is deliberately *not* cleared:
     * correcting the words and declaring the line settled are two decisions,
     * and the second one is the reader's to make separately.
     */
    saveManualTranscription: (
        filename: string, text: string, offsetStart?: number | null,
        speaker?: { name: string | null; characterId: number | null },
    ): boolean => {
        let stored: string = text;
        if (offsetStart !== undefined && offsetStart !== null) {
            const current = db.prepare('SELECT transcription_text FROM recordings WHERE filename = ?')
                .get(filename) as { transcription_text: string | null } | undefined;
            const parsed = parseSegmentEnvelope(current?.transcription_text || '');
            if (Array.isArray(parsed)) {
                // Nearest start wins: the offsets travel through JSON and back,
                // so asking for an exact float match would miss the line the
                // reader actually clicked.
                let bestIndex = -1;
                let bestDistance = Number.POSITIVE_INFINITY;
                parsed.forEach((segment: any, index: number) => {
                    const start = typeof segment?.start === 'number' ? segment.start : null;
                    if (start === null) return;
                    const distance = Math.abs(start - offsetStart);
                    if (distance < bestDistance) { bestDistance = distance; bestIndex = index; }
                });
                // No match means the caller named a phrase this fragment does
                // not have, and the one thing that must not happen then is the
                // fallback: writing plain text over an array deletes every
                // other phrase in the fragment and all their timings. Refusing
                // is the only safe answer, and the caller is told.
                if (bestIndex < 0 || bestDistance > 0.5) return false;
                parsed[bestIndex] = { ...parsed[bestIndex], text };
                stored = JSON.stringify(parsed);
            }
        }
        // Correcting words the engine wrote is a verdict on them: the engine's version is
        // kept as a label before it is overwritten. Writing words for a hole is not.
        const row = db.prepare('SELECT * FROM recordings WHERE filename = ?').get(filename) as Recording | undefined;
        return db.transaction(() => {
            // A discarded fragment keeps the engine's words in raw_transcription_text only.
            if (row && row.status !== 'ERROR' && (row.transcription_text?.trim() || row.raw_transcription_text)) saveVerdict(row, 2);
            const result = db.prepare(`
                UPDATE recordings
                SET transcription_text = ?, status = 'PROCESSED', is_manual = 1, error_log = NULL
                WHERE filename = ?
            `).run(stored, filename);
            // A hole was never transcribed, so nobody has stamped who was speaking.
            if (row?.status === 'ERROR' && !row.character_name_snapshot && speaker?.name) {
                db.prepare('UPDATE recordings SET character_name_snapshot = ?, character_id = ? WHERE filename = ?')
                    .run(speaker.name, speaker.characterId, filename);
            }
            return result.changes > 0;
        })();
    },

    /**
     * Verbatim passages from the table's own recordings that mention a subject.
     *
     * This is the material nothing else in the product can reach. The RAG holds
     * entity cards, summaries and events — prose written *about* a session — so
     * the moment somebody actually said «ha i capelli bianchi» survives only
     * here, in the transcript, and only here can a description be traced back to
     * a sentence a person spoke.
     *
     * `term` is matched against the spoken words as a literal substring: it is
     * escaped for LIKE and bound as a parameter, never interpolated. Against
     * `present_npcs` — who was on stage, so a scene counts even when the name is
     * never repeated in the words themselves — it is matched together with every
     * other name the register carries for the same subject; see
     * `registerNamesFor` for why the two halves are deliberately not symmetric.
     *
     * Two rules decide *which* passages come back, and both were paid for. It
     * used to be `ORDER BY timestamp DESC` alone, and a scene agent looking for
     * a gift given in session 6 was handed six passages from session 13 — the
     * six most recent, not the six most relevant — and correctly concluded the
     * records held nothing. So:
     *
     *  - **Spoken beats present.** A recording matched only through
     *    `present_npcs` does not contain the name anywhere in the words, and its
     *    excerpt is therefore the head of an arbitrary half-hour file. Those
     *    rows are the fallback, never the answer, and they used to crowd out the
     *    ones where somebody actually said it: a session with the subject on
     *    stage lists them in every one of its recordings.
     *  - **At most two per evening.** Six results drawn from one session are one
     *    conversation; spread across three they are a campaign. Leftovers still
     *    fill the tail rather than being dropped.
     *
     * The ceiling that remains: the pool is ranked before it is spread, so a
     * name spoken in hundreds of recent recordings still cannot reach the oldest
     * session. Ranking by mention count per session would fix that, and costs a
     * second query nobody has needed yet.
     */
    searchTranscripts: (
        campaignId: number,
        term: string,
        limit: number = 8,
        windowChars: number = 700,
    ): Array<{ session_id: string | null; session_number: number | null; timestamp: number | null; excerpt: string }> => {
        const needle = term.trim();
        if (!needle) return [];
        const pattern = likePattern(needle);
        const wanted = Math.max(1, Math.min(limit, 20));

        // The term itself first, then whatever else the register calls the same subject.
        // Only this half is widened: `present_npcs` holds names, `transcription_text` holds
        // speech, and the two tolerate very different amounts of guessing.
        //
        // `character_name_snapshot` is the same idea for the other half of the table.
        // `present_npcs` never lists the party — by design, the analyst is told not to —
        // so before this clause a player character was reachable only by being named out
        // loud, and nobody at a table says their own character's name: «Kanuii» matched
        // zero of 8.119 recordings, while the snapshot marks every line he ever spoke.
        // That is the column the cigar and the dice are in.
        const onStage = [needle, ...registerNamesFor(campaignId, needle)].map(likePattern);

        // A whole-word hit outranks a substring one. «ascia» matches 159 recordings of this
        // campaign and 130 of them are «lasciare», «lasciamo», «lasciapassare»: enough to
        // fill every slot before the axe is ever mentioned. This is a preference and not a
        // filter, so a term that only ever occurs inside a longer word still answers, and it
        // sits in the ORDER BY rather than in JS because the LIMIT below decides what a later
        // pass would even get to rank. GLOB has no ESCAPE clause, so a term carrying its own
        // metacharacters simply forgoes the preference.
        const glob = /[*?[\]]/.test(needle)
            ? { sql: '0', params: [] as string[] }
            : { sql: `('.' || lower(r.transcription_text) || '.') GLOB ?`, params: [`*[^a-zàèéìòùáéíóú]${needle.toLowerCase()}[^a-zàèéìòùáéíóú]*`] };

        const rows = db.prepare(`
            SELECT r.session_id, s.session_number, r.timestamp, r.transcription_text,
                   (r.transcription_text LIKE ? ESCAPE '\\') AS spoken,
                   (${glob.sql}) AS whole_word
            FROM recordings r
            LEFT JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ?
              AND r.transcription_text IS NOT NULL
              AND (r.transcription_text LIKE ? ESCAPE '\\'
                   OR r.character_name_snapshot LIKE ? ESCAPE '\\'
                   OR ${onStage.map(() => `r.present_npcs LIKE ? ESCAPE '\\'`).join(' OR ')})
            ORDER BY whole_word DESC, spoken DESC, LENGTH(r.transcription_text) DESC
            LIMIT ?
        `).all(
            pattern, ...glob.params, campaignId, pattern, pattern, ...onStage,
            wanted * CANDIDATES_PER_SLOT,
        ) as any[];

        return spreadAcrossSessions(rows, wanted).map(row => {
            const text: string = row.transcription_text ?? '';
            // Return the neighbourhood of the mention rather than the head of a
            // half-hour recording: the description of somebody is next to their
            // name, not at the start of the file. The word wins over the substring
            // here too — the first «ascia» in a long recording is usually inside
            // «lasciapassare», and centring there returns the one part of the row
            // that is not about the axe.
            const lower = text.toLowerCase();
            const word = new RegExp(`(?<![\\p{L}\\p{N}])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu').exec(text);
            const at = word ? word.index : lower.indexOf(needle.toLowerCase());
            const from = at < 0 ? 0 : Math.max(0, at - Math.floor(windowChars / 2));
            return {
                session_id: row.session_id ?? null,
                session_number: row.session_number ?? null,
                timestamp: row.timestamp ?? null,
                excerpt: text.substring(from, from + windowChars),
            };
        });
    },

    /**
     * The evening these subjects were on stage together, and the place it carries.
     *
     * Every recording is stamped with the location the table was in, on every row, by
     * the correction worker — so «where did this happen» is a fact the database already
     * holds and nobody was asking it. The scene agent was searching for it instead, and
     * running out of tool calls before it got there: measured on a five-subject scene,
     * the five names and one RAG query consumed all eight calls, and all seven scene
     * fields came back «not recorded» while the subject fields came back full. The place
     * is a property of the evening, not of the cast, and it should not have to compete
     * with the cast for a budget.
     *
     * Matched on the curated columns only — who was on stage, and who spoke — never on
     * the spoken words: the question is where these people *were*, and a name said in
     * passing three evenings later is not an answer to it. `registerNamesFor` resolves
     * the register's other names, so a subject the transcript calls something else still
     * counts, which is the whole reason this can find anything at all.
     */
    sceneSetting: (
        campaignId: number,
        terms: string[],
    ): { session_number: number | null; macro_location: string | null; micro_location: string | null } | null => {
        // Which **place**, not which evening. An evening walks through several rooms —
        // the one this fight is in covers a governor's private chambers and then the
        // ruins under them — so a session is not an answer to «where did this happen»
        // even when it is the right session. The place is, and the recordings stamp it
        // on every row.
        //
        // Scored by **which** subjects were seen there rather than how many. A player
        // character stands in almost every room the table has ever visited, so four of
        // the five are no evidence at all: counting them picks the room with the most
        // talking in it. Each subject is therefore weighted by how few places it appears
        // in — the ordinary rule that a rare word identifies a document and a common one
        // does not — and here the Dama Pallida, seen in two rooms out of many, is worth
        // several of her own party. Rows break a tie, which is what separates the two
        // rooms she does appear in: 896 against 509.
        const groups = terms
            .map(term => term.trim())
            .filter(Boolean)
            .map(term => [term, ...registerNamesFor(campaignId, term)].map(likePattern));
        if (groups.length === 0) return null;

        type Seen = { macro_location: string | null; micro_location: string; rows_seen: number };
        const seen = groups.map(group => db.prepare(`
            SELECT r.macro_location, r.micro_location, COUNT(*) AS rows_seen
            FROM recordings r
            LEFT JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ?
              AND r.micro_location IS NOT NULL
              AND (${group.map(() =>
                  `r.present_npcs LIKE ? ESCAPE '\\' OR r.character_name_snapshot LIKE ? ESCAPE '\\'`,
              ).join(' OR ')})
            GROUP BY r.macro_location, r.micro_location
        `).all(campaignId, ...group.flatMap(needle => [needle, needle])) as Seen[]);

        const key = (row: { macro_location: string | null; micro_location: string }) =>
            `${row.macro_location ?? ''}\u0000${row.micro_location}`;
        const score = new Map<string, { place: Seen; weight: number; rows: number }>();
        for (const places of seen) {
            if (places.length === 0) continue;
            const weight = 1 / places.length;
            for (const place of places) {
                const at = score.get(key(place))
                    ?? { place, weight: 0, rows: 0 };
                at.weight += weight;
                at.rows = Math.max(at.rows, place.rows_seen);
                score.set(key(place), at);
            }
        }
        const best = [...score.values()].sort((a, b) => b.weight - a.weight || b.rows - a.rows)[0];
        if (!best) return null;

        // The evening that contributed most of this room, for the reader: a place the
        // party visited twice is named by the visit this moment belongs to.
        const session = db.prepare(`
            SELECT s.session_number, COUNT(*) AS n
            FROM recordings r
            LEFT JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ? AND r.micro_location = ?
            GROUP BY s.session_number
            ORDER BY n DESC
            LIMIT 1
        `).get(campaignId, best.place.micro_location) as any;

        return {
            session_number: session?.session_number ?? null,
            macro_location: best.place.macro_location,
            micro_location: best.place.micro_location,
        };
    },

    /**
     * The evening a phrase was said in, whole, so a reader can follow what happened.
     *
     * `searchTranscripts` above answers «is it there», and it answers it one **row** at
     * a time — and a row is one speaker's segment. Measured on a real campaign: 8.119
     * rows averaging **262 characters**, about twenty seconds of one voice. That is why
     * a window parameter could not help: `substring` cannot cross a row boundary, so
     * asking for three thousand characters around a mention returned whatever that one
     * row held, and the caller that needed to read a scene was handed a quarter of a line.
     *
     * The cost of that was not theoretical. A scene the table had plainly played — the
     * Retore introduces himself in session 18, and the forty rows around it hold the
     * whole meeting — came back from the reading agent as «not recorded», because the
     * one row it could see contained an introduction and nothing else.
     *
     * So this returns the session's rows instead of an excerpt, and leaves the assembling
     * to `utils/transcript.ts#expandTranscriptLines`, which already knows how to put
     * per-speaker fragments back on one clock and handles both the JSON-segment rows and
     * the plain-text ones. Null when nothing in the campaign says it.
     *
     * `sessionNumber` narrows it to one evening, and it is what makes the pair of tools a
     * chain rather than two guesses: `searchTranscripts` answers with the sessions the
     * subject is in, and until this argument existed there was no way to say «that one».
     * Without it the anchor is the whole campaign's longest mention, which for a name
     * repeated across a dozen evenings is decided by chatter — measured: «Dama Pallida»
     * anchored on a session-12 aside about a book, while the fight is in session 11.
     *
     * When the phrase itself is never spoken, `present_npcs` answers instead, under the
     * same name resolution `searchTranscripts` uses: the evening she was on stage for is
     * the evening to read, whatever the transcript happened to call her.
     */
    transcriptSessionAround: (
        campaignId: number,
        term: string,
        sessionNumber?: number | null,
    ): { session_number: number | null; anchorTimestamp: number; entries: TranscriptEntry[] } | null => {
        const needle = term.trim();
        if (!needle) return null;
        const pattern = likePattern(needle);
        const inSession = typeof sessionNumber === 'number' ? 'AND s.session_number = ?' : '';
        const sessionParam = typeof sessionNumber === 'number' ? [sessionNumber] : [];

        // The longest row that says it, not the latest: the same rule `spreadAcrossSessions`
        // settled on, and for the same measured reason — the account of a moment sits in a
        // long recording, while the short ones around it are chatter.
        const spokenAnchor = db.prepare(`
            SELECT r.session_id, r.timestamp, s.session_number
            FROM recordings r
            LEFT JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ?
              AND r.transcription_text IS NOT NULL
              AND r.transcription_text LIKE ? ESCAPE '\\'
              ${inSession}
            ORDER BY LENGTH(r.transcription_text) DESC
            LIMIT 1
        `);

        const onStage = [needle, ...registerNamesFor(campaignId, needle)].map(likePattern);
        const presentAnchor = db.prepare(`
            SELECT r.session_id, r.timestamp, s.session_number
            FROM recordings r
            LEFT JOIN sessions s ON s.session_id = r.session_id
            WHERE s.campaign_id = ?
              AND r.transcription_text IS NOT NULL
              AND (${onStage.map(() => `r.present_npcs LIKE ? ESCAPE '\\'`).join(' OR ')})
              ${inSession}
            ORDER BY LENGTH(r.transcription_text) DESC
            LIMIT 1
        `);

        const anchor = (spokenAnchor.get(campaignId, pattern, ...sessionParam)
            ?? presentAnchor.get(campaignId, ...onStage, ...sessionParam)) as any;
        if (!anchor?.session_id) return null;

        const rows = db.prepare(`
            SELECT transcription_text, user_id, timestamp, character_name_snapshot,
                   macro_location, micro_location, filename
            FROM recordings
            WHERE session_id = ? AND transcription_text IS NOT NULL
            ORDER BY timestamp ASC
        `).all(anchor.session_id) as any[];

        return {
            session_number: anchor.session_number ?? null,
            anchorTimestamp: anchor.timestamp,
            entries: rows.map(row => ({
                transcription_text: row.transcription_text,
                timestamp: row.timestamp,
                user_id: row.user_id,
                character_name: row.character_name_snapshot || null,
                character_name_snapshot: row.character_name_snapshot,
                macro_location: row.macro_location,
                micro_location: row.micro_location,
                filename: row.filename,
            })),
        };
    },

};
