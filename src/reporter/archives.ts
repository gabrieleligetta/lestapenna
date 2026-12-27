/**
 * Reporter - Archives (Transcription Backup)
 */

import * as path from 'path';
import * as fs from 'fs';
import { getSessionTranscript, getSessionNotes, getSessionStartTime, db } from '../db';
import { processChronologicalSession } from '../utils/transcript';
import { archivedObjectSize, transcriptKey, uploadToArchive } from '../services/backup';
import { ArchiveResult } from './types';

export class TranscriptArchiveUnavailableError extends Error {
    readonly finalizationRetry = { provider: 'object-storage', model: 'archive', kind: 'UNAVAILABLE' };
    constructor(sessionId: string, fileName: string, cause?: unknown) {
        super(`Archive upload failed for ${sessionId}/${fileName}`);
        this.name = 'TranscriptArchiveUnavailableError';
        if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
    }
}

/**
 * Generates and archives the transcripts in the guild's configured object store.
 */
export async function archiveSessionTranscripts(
    sessionId: string,
    campaignId: number,
    summaryNarrative?: string
): Promise<ArchiveResult> {
    console.log(`[Reporter] 📦 Archiviazione trascrizioni per sessione ${sessionId}...`);

    // 1. Data retrieval
    const transcripts = getSessionTranscript(sessionId);
    const notes = getSessionNotes(sessionId);
    const startTime = getSessionStartTime(sessionId);

    if (!transcripts || transcripts.length === 0) {
        throw new Error(`Nessuna trascrizione trovata per ${sessionId}`);
    }

    // 2. Text generation
    // --- CLEANED PROCESSING (regex-filtered, no AI) ---
    const processedCleaned = processChronologicalSession(transcripts, notes, startTime, campaignId);
    const cleanedText = processedCleaned.formattedText;

    // --- ELABORAZIONE RAW ---
    //
    // Only while the database still has it. Once the janitor has archived the
    // raw text and cleared the column (`archiveRawTranscripts`), regenerating
    // this file would mean writing «[Trascrizione grezza non disponibile]» on
    // every line and uploading that over the good copy already on the bucket:
    // the rebuild would be the thing that destroyed it.
    const hasRawInDb = (db.prepare(`
        SELECT COUNT(*) AS n FROM recordings
         WHERE session_id = ? AND raw_transcription_text IS NOT NULL
    `).get(sessionId) as { n: number }).n > 0;

    const rawTranscripts = transcripts.map(t => {
        const recording = db.prepare(`
            SELECT raw_transcription_text
            FROM recordings
            WHERE session_id = ? AND user_id = ? AND timestamp = ?
        `).get(sessionId, t.user_id, t.timestamp) as { raw_transcription_text: string | null } | undefined;

        return {
            ...t,
            transcription_text: recording?.raw_transcription_text || "[Trascrizione grezza non disponibile]"
        };
    });

    const processedRaw = processChronologicalSession(rawTranscripts, notes, startTime, campaignId, true);
    const rawText = processedRaw.formattedText;

    // 3. Temporary save
    const tempDir = path.join(__dirname, '..', '..', 'temp_emails'); // Adjust path if needed
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const cleanedPath = path.join(tempDir, `${sessionId}_cleaned.txt`);
    const rawPath = hasRawInDb ? path.join(tempDir, `${sessionId}_raw_whisper.txt`) : undefined;
    const summaryPath = summaryNarrative ? path.join(tempDir, `${sessionId}_summary.txt`) : undefined;

    fs.writeFileSync(cleanedPath, cleanedText, 'utf-8');
    if (rawPath) fs.writeFileSync(rawPath, rawText, 'utf-8');
    if (summaryPath && summaryNarrative) {
        fs.writeFileSync(summaryPath, summaryNarrative, 'utf-8');
    }

    // 4. Upload to Cloud. In local replays/E2E it can be disabled to avoid external side effects.
    if (process.env.STORAGE_DRY_RUN === 'true' || process.env.DISABLE_CLOUD_ARCHIVE === 'true') {
        console.log(`[Reporter] 🧪 Storage dry-run: upload trascrizioni saltato.`);
    } else {
        try {
            await archiveWithoutShrinking(cleanedPath, 'transcript_cleaned.txt', sessionId);
            if (rawPath) {
                await archiveWithoutShrinking(rawPath, 'transcript_raw.txt', sessionId);
            } else {
                console.log(`[Reporter] 📦 Grezzo già archiviato per ${sessionId}: lascio il file che c'è sul bucket.`);
            }
            if (summaryPath) {
                await archiveWithoutShrinking(summaryPath, 'summary_narrative.txt', sessionId);
            }
        } catch (error) {
            if ((error as any)?.finalizationRetry) throw error;
            throw new TranscriptArchiveUnavailableError(sessionId, 'transcript set', error);
        }
        console.log(`[Reporter] ☁️ Trascrizioni archiviate nello storage della gilda.`);
    }

    return {
        raw: rawPath,
        cleaned: cleanedPath,
        summary: summaryPath
    };
}

/**
 * Uploads a rebuilt transcript, unless it is shorter than the one on the bucket.
 *
 * A regeneration is not automatically an improvement. `hasRawInDb` above guards
 * the case it was written for — the raw column emptied by retention — but it
 * asks whether *any* row still has raw text, and a session where three rows out
 * of nine hundred had it passed: the rebuild wrote «[Trascrizione grezza non
 * disponibile]» on every other line and put that over the complete copy, 189 KB
 * down to 42 KB, on a bucket whose only other copy was about to be detached.
 *
 * The general form of that mistake is a rewrite that makes the archive worse, so
 * this compares before writing. Shrinking a transcript on purpose is a
 * deliberate operation; it is never a side effect of re-running a pipeline.
 */
async function archiveWithoutShrinking(
    localPath: string,
    fileName: string,
    sessionId: string,
): Promise<void> {
    const key = transcriptKey(sessionId, fileName);
    const rebuilt = fs.statSync(localPath).size;
    const archived = await archivedObjectSize(key, sessionId);
    if (archived !== null && rebuilt < archived) {
        console.warn(
            `[Reporter] ⚠️ ${sessionId}/${fileName}: keeping the archived ${archived} bytes `
            + `rather than replacing them with a ${rebuilt}-byte rebuild.`,
        );
        return;
    }
    const uploaded = await uploadToArchive(localPath, fileName, sessionId, key);
    if (!uploaded) throw new TranscriptArchiveUnavailableError(sessionId, fileName);
}
