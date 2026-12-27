import { getSessionTranscript } from '../../db';
import { expandTranscriptLines } from '../../utils/transcript';

/**
 * One line of the session, numbered, so a model can point at it.
 *
 * The Analyst reads `[character] text` and nothing else (`summary/transcript.ts`),
 * which is why its `travel_sequence` has never been anchorable to a moment: it can
 * say the party moved, never where in the evening. These turns carry the two things
 * that were dropped — an index and a clock — and the fragment they came from, which
 * is what the answer is written back onto.
 */
export interface PlacesTurn {
    /** Position in the session, and the only handle the model is given. */
    index: number;
    /** Minutes since the first spoken line, for a reader that has no clock. */
    minute: number;
    /** Wall clock of the line, the same one the transcript page sorts on. */
    time: number;
    speaker: string;
    text: string;
    /** The recording this line was expanded from; null only for rows without one. */
    filename: string | null;
    /** The place frozen on that recording — the value this pass exists to replace, kept
     *  only so the session can open somewhere while the first move is still ahead. */
    macro: string | null;
    micro: string | null;
}

/** Longest stretch of transcript sent in one call, in characters. */
const CHUNK_CHARS = 14_000;
/**
 * Turns repeated at the head of the next chunk.
 *
 * A move is announced in a handful of lines («scendiamo», «siamo arrivati»), and a cut
 * landing inside them would leave both chunks without the evidence. The overlap is
 * cheap — the stitcher drops whatever the previous chunk already placed.
 */
const OVERLAP_TURNS = 25;

/** The session as numbered turns, in the order the reader hears them. */
export function buildPlacesTurns(sessionId: string): PlacesTurn[] {
    const lines = expandTranscriptLines(getSessionTranscript(sessionId));
    if (lines.length === 0) return [];

    const origin = lines[0].absoluteTime;
    return lines.map((line, index) => ({
        index,
        minute: Math.max(0, Math.round((line.absoluteTime - origin) / 60_000)),
        time: line.absoluteTime,
        speaker: line.characterName || 'Sconosciuto',
        text: line.text,
        filename: line.filename,
        macro: line.macroLocation,
        micro: line.microLocation,
    }));
}

/** One turn as the model reads it: the index first, because that is what it must answer with. */
export function renderTurn(turn: PlacesTurn): string {
    return `#${turn.index} [t=${turn.minute}m] [${turn.speaker}] ${turn.text}`;
}

/** Ranges of turns to send, each overlapping the previous one. */
export function chunkTurns(turns: PlacesTurn[]): Array<{ from: number; to: number }> {
    const chunks: Array<{ from: number; to: number }> = [];
    let from = 0;

    while (from < turns.length) {
        let chars = 0;
        let to = from;
        while (to < turns.length && chars < CHUNK_CHARS) {
            chars += renderTurn(turns[to]).length + 1;
            to += 1;
        }
        chunks.push({ from, to });
        if (to >= turns.length) break;
        from = Math.max(from + 1, to - OVERLAP_TURNS);
    }

    return chunks;
}
