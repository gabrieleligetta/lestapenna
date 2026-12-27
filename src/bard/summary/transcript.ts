/**
 * Input preparation: chunking, truncation, chronological merge of transcripts+notes,
 * clean text for the summary pipeline.
 */

import {
    getSessionTranscript,
    getSessionNotes,
    getSessionStartTime,
    getSessionCampaignId
} from '../../db';
import { filterWhisperHallucinations } from '../../utils/filters/whisper';
import { cleanTranscriptForNarrative, processChronologicalSession } from '../../utils/transcript';

/*
 * This file used to carry its own `processChronologicalSession`, plus a
 * `splitTextInChunks` nobody imported (the live one is in `bard/helpers.ts`) and
 * an unused `smartTruncate`. The copy read `n.note_text` and `n.author_name`,
 * two columns `session_notes` does not have — `getSessionNotes` selects `*`, so
 * every user note arrived here as `undefined` text and was dropped by the
 * `s.text || ''` filter below. The canonical one in `utils/transcript.ts` reads
 * `n.content`, labels the author with the name they answered to that evening,
 * and unwraps Whisper's JSON envelope instead of passing it on.
 */

/** Turns between two elapsed-time markers in the text the Analyst reads. */
const MARKER_EVERY = 20;

/**
 * CLEAN TEXT PREPARATION
 */
export function prepareCleanText(sessionId: string): string | undefined {
    const campaignId = getSessionCampaignId(sessionId);
    if (!campaignId) return undefined;

    const transcriptions = getSessionTranscript(sessionId);
    const notes = getSessionNotes(sessionId);
    const startTime = getSessionStartTime(sessionId) || 0;

    if (transcriptions.length === 0 && notes.length === 0) return undefined;

    const processed = processChronologicalSession(transcriptions, notes, startTime, campaignId);

    // Both cleanups, in the order the linear path uses them. `filterWhisperHallucinations` removes
    // what Whisper invented; `cleanTranscriptForNarrative` removes what the *storage* left behind —
    // and only the second one knows about JSON artifacts.
    //
    // Without it this function, which is the one the production pipeline feeds the Analyst from,
    // handed over every turn wrapped in its raw Whisper envelope:
    //     [DM] [{"start":0,"end":72.46000000000001,"text":"Salve, come vi avevo anticipato…
    // 913 of them on session 1, 641 on session 17 — a quarter of the characters the model reads,
    // and it paid for all of them. `linearText` had been calling this all along, which is why the
    // two paths disagreed and why measurements taken through the scripts looked cleaner than what
    // production actually sends.
    const cleanedSegments = processed.segments
        .map(s => ({
            ...s,
            text: cleanTranscriptForNarrative(filterWhisperHallucinations(s.text || ''))
        }))
        .filter(s => s.text.length > 0);

    /*
     * A clock every twenty turns, and nothing else added.
     *
     * The Analyst has always been able to say the party moved — `travel_sequence` carries
     * the right places and the right reasons — and never *when*, because this text had no
     * clock in it: every row of `location_history` ends up stamped with the session's
     * start. A marker every MARKER_EVERY turns is the cheapest anchor that answers it:
     * about six hundred tokens on a session, against the thirty-odd thousand a second
     * reading of the whole transcript would cost.
     */
    const lines: string[] = [];
    cleanedSegments.forEach((segment, index) => {
        if (index % MARKER_EVERY === 0) {
            lines.push(`[t=${Math.max(0, Math.floor((segment.absoluteTime - startTime) / 60_000))}m]`);
        }
        lines.push(`[${segment.character}] ${segment.text}`);
    });

    return lines.join('\n\n');
}
