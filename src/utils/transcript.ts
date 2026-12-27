import { SessionNote } from '../db';
import { parseSegmentEnvelope } from './segmentEnvelope';
import { campaignSpeakerName } from '../services/worldReadiness';

export interface TranscriptEntry {
    transcription_text: string | null;
    timestamp: number;
    character_name: string | null;
    macro_location?: string | null;
    micro_location?: string | null;
    user_id?: string;
    filename?: string;
    /** Why these words are doubted, or null/absent when nobody doubts them. */
    hallucination_reason?: string | null;
    verified?: boolean;
    /** What the places pass called the stretch of evening this fragment sits in. */
    scene_title?: string | null;
}

// Segmento processato (esportato per Narrative Filter)
export interface ProcessedSegment {
    absoluteTime: number;
    text: string;
    character: string;
    fileLabel: string;
    formattedTime: string;
    type: 'audio' | 'note';
    macro?: string | null;
    micro?: string | null;
}

export interface ProcessedSession {
    formattedText: string; // Script Teatrale (per Email)
    linearText: string;    // [MM:SS] Name: Text (for the AI)
    segments: ProcessedSegment[]; // Segmenti raw per Narrative Filter
}

// Alias interno per compatibilità
interface FlattenedSegment {
    absoluteTime: number;
    text: string;
    character: string;
    fileLabel: string;
    formattedTime: string;
    type: 'audio' | 'note';
    macro?: string | null;
    micro?: string | null;
}

/**
 * Whisper's segment envelope, parsed leniently.
 *
 * Not to be confused with `bard/helpers.ts#safeJsonParse`, which it used to
 * share a name with: that one extracts a balanced object out of an LLM's prose
 * and accepts already-parsed input. This one slices between the outermost
 * brackets and repairs comments and trailing commas, which is what a truncated
 * transcription file needs and what an LLM answer must not get.
 */

/**
 * One phrase, not one file — what a reader of the transcript actually expects a line to be.
 *
 * A recording only closes after ten seconds of silence (and no later than a forced three-minute
 * rotation), so a single `.flac` holds many phrases spoken minutes apart. Collapsing it into one
 * line anchored at the file's start time both glues distant sentences together and scrambles the
 * order between speakers.
 */
export interface TranscriptLine {
    text: string;
    /** Wall clock: the recording's own timestamp plus the segment's offset inside the file. */
    absoluteTime: number;
    /** Seconds into the source fragment; null when the transcriber gave no per-segment offsets. */
    offsetStart: number | null;
    offsetEnd: number | null;
    userId: string | null;
    characterName: string | null;
    macroLocation: string | null;
    microLocation: string | null;
    /** The scene's own name, when the places pass gave the stretch one. */
    sceneTitle: string | null;
    filename: string | null;
    /**
     * Why the fragment these words came from is doubted, or null.
     *
     * Carried on every line the fragment produced, because doubt is about the
     * audio and a fragment can hold several phrases: marking one of them and not
     * its neighbours would be saying something the measurement never said.
     */
    hallucinationReason: string | null;
    /** A person listened to the fragment and said its words are real. */
    verified: boolean;
}

// Two consecutive segments of the same recording closer than this are one breath, not two lines:
// without the merge a continuous speech turn shatters into a dozen micro-rows on the page.
const MERGE_GAP_MS = 1500;

/**
 * Explodes each recording's segments into their own lines and sorts them on one timeline.
 *
 * `entry.timestamp` is the file's first decoded audio chunk — its sample 0, the very reference
 * `sessionMixer` uses for each stem's `adelay` — so `timestamp + start` puts the transcript on
 * exactly the clock of the merged master: what you read is the order you hear.
 *
 * Same arithmetic as `processChronologicalSession` above, which the AI/email path already uses;
 * this one keeps the per-line fields (offsets, filename) the web page needs.
 */
export function expandTranscriptLines(entries: TranscriptEntry[]): TranscriptLine[] {
    const lines: TranscriptLine[] = [];

    for (const entry of entries) {
        const base = {
            userId: entry.user_id ?? null,
            characterName: entry.character_name,
            macroLocation: entry.macro_location ?? null,
            microLocation: entry.micro_location ?? null,
            sceneTitle: entry.scene_title ?? null,
            filename: entry.filename ?? null,
            hallucinationReason: entry.hallucination_reason ?? null,
            verified: entry.verified ?? false,
        };

        const parsed = parseSegmentEnvelope(entry.transcription_text || '');
        if (!Array.isArray(parsed)) {
            // Plain text, or unparsable: the whole recording stays one line, at the file's own time.
            const text = (typeof parsed === 'string' ? parsed : entry.transcription_text || '').trim();
            if (text) {
                lines.push({ ...base, text, absoluteTime: entry.timestamp, offsetStart: null, offsetEnd: null });
            }
            continue;
        }

        let current: TranscriptLine | null = null;
        for (const segment of parsed as any[]) {
            const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
            if (!text) continue;

            const start = typeof segment?.start === 'number' ? segment.start : 0;
            const end = typeof segment?.end === 'number' ? segment.end : start;

            if (current && current.offsetEnd !== null && (start - current.offsetEnd) * 1000 <= MERGE_GAP_MS) {
                current.text += ` ${text}`;
                current.offsetEnd = Math.max(current.offsetEnd, end);
                continue;
            }

            current = {
                ...base,
                text,
                absoluteTime: entry.timestamp + Math.round(start * 1000),
                offsetStart: start,
                offsetEnd: end,
            };
            lines.push(current);
        }
    }

    // Stable sort: segments landing on the same millisecond keep the caller's file order.
    lines.sort((a, b) => a.absoluteTime - b.absoluteTime);
    return lines;
}

export function processChronologicalSession(
    transcripts: TranscriptEntry[],
    notes: SessionNote[],
    sessionStartTime: number | null,
    campaignId?: number,
    compact: boolean = false
): ProcessedSession {
    const segments: FlattenedSegment[] = [];

    // If sessionStartTime is null, use the first transcript's timestamp as the reference
    // If there are no transcripts, use 0 (or the first note timestamp)
    let refTime = sessionStartTime;
    if (!refTime && transcripts.length > 0) {
        // Find the earliest timestamp
        refTime = Math.min(...transcripts.map(t => t.timestamp));
    }
    if (!refTime && notes.length > 0) {
        refTime = Math.min(...notes.map(n => n.timestamp));
    }
    if (!refTime) refTime = 0;

    // 1. Process Transcripts
    for (const t of transcripts) {
        const fileLabel = new Date(t.timestamp).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const charName = t.character_name || 'Sconosciuto';

        // Tenta parsing JSON
        let parsed = parseSegmentEnvelope(t.transcription_text || "");

        if (Array.isArray(parsed)) {
            // È un array di segmenti
            parsed.forEach((s: any) => {
                const segmentStart = typeof s.start === 'number' ? s.start : 0;
                const absTime = t.timestamp + Math.floor(segmentStart * 1000);

                segments.push({
                    absoluteTime: absTime,
                    text: s.text || "",
                    character: charName,
                    fileLabel: fileLabel,
                    formattedTime: formatRelativeTime(absTime, refTime!),
                    type: 'audio',
                    macro: t.macro_location,
                    micro: t.micro_location
                });
            });
        } else {
            // Fallback: the whole text, or parsing failed
            const textContent = typeof parsed === 'string' ? parsed : (t.transcription_text || "[Nessun testo]");
            segments.push({
                absoluteTime: t.timestamp,
                text: textContent,
                character: charName,
                fileLabel: fileLabel,
                formattedTime: formatRelativeTime(t.timestamp, refTime!),
                type: 'audio',
                macro: t.macro_location,
                micro: t.micro_location
            });
        }
    }

    /*
     * 2. Process Notes
     *
     * The author is the name they answered to **that evening**, taken from their
     * own lines in this same session — which already carry the recording's
     * frozen `character_name`. Asking the database who that player is instead
     * answers with the sheet they hold today, so a note written by somebody
     * whose character has since died was labelled with their successor's name,
     * inside a transcript the model reads as a record of what happened.
     *
     * A note from somebody who never spoke has no snapshot to take, and there
     * the active sheet is the best available answer.
     */
    const spokeAs = new Map<string, string>();
    for (const t of transcripts) {
        if (t.user_id && t.character_name && !spokeAs.has(t.user_id)) {
            spokeAs.set(t.user_id, t.character_name);
        }
    }
    for (const n of notes) {
        let authorName = "Giocatore";
        if (n.user_id && spokeAs.has(n.user_id)) {
            authorName = spokeAs.get(n.user_id)!;
        } else if (campaignId && n.user_id) {
            authorName = campaignSpeakerName(campaignId, n.user_id) ?? authorName;
        }

        segments.push({
            absoluteTime: n.timestamp,
            text: `[USER NOTE] ${n.content}`,
            character: authorName,
            fileLabel: "Nota",
            formattedTime: formatRelativeTime(n.timestamp, refTime!),
            type: 'note',
            macro: n.macro_location,
            micro: n.micro_location
        });
    }

    // 3. Sort
    segments.sort((a, b) => a.absoluteTime - b.absoluteTime);

    // 4. Generate Outputs
    return {
        formattedText: generateFormattedOutput(segments, compact),
        linearText: generateLinearOutput(segments),
        segments: segments as ProcessedSegment[] // Per Narrative Filter
    };
}

export function formatRelativeTime(absTime: number, refTime: number): string {
    if (refTime <= 0) return "[00:00]";
    const diff = Math.max(0, absTime - refTime);

    const totalSeconds = Math.floor(diff / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    const secs = totalSeconds % 60;

    if (hours > 0) {
        return `[${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
    } else {
        return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
    }
}

function generateFormattedOutput(segments: FlattenedSegment[], compact: boolean = false): string {
    let output = "";
    let lastHeader = "";

    segments.forEach(seg => {
        const header = `--- ${seg.character} (File: ${seg.fileLabel}) ---`;

        if (header !== lastHeader) {
            output += `\n\n${header}\n`;
            lastHeader = header;
        }

        if (compact) {
            output += `${seg.formattedTime} ${seg.text}`;
        } else {
            output += `${seg.formattedTime} ${seg.text}\n`;
        }
    });

    return output.trim();
}

function generateLinearOutput(segments: FlattenedSegment[]): string {
    let output = "";
    let lastMacro: string | null | undefined = null;
    let lastMicro: string | null | undefined = null;

    segments.forEach(seg => {
        // Marker cambio scena
        if (seg.type === 'audio' && (seg.macro !== lastMacro || seg.micro !== lastMicro)) {
            if (seg.macro || seg.micro) {
                output += `\n--- SCENE CHANGE: [${seg.macro || "Unchanged"}] - [${seg.micro || "Unchanged"}] ---\n`;
                lastMacro = seg.macro;
                lastMicro = seg.micro;
            }
        }

        const prefix = seg.type === 'note' ? '📝 ' : '';
        // MODIFICA: Usa la pulizia aggressiva
        const cleanText = cleanTranscriptForNarrative(seg.text);
        if (cleanText.length > 1) { // Ignora righe vuote o rumore (min 2 chars)
            // Script format: NAME: Line (no timestamps, to save tokens and keep focus on the story)
            output += `${prefix}${seg.character.toUpperCase()}: ${cleanText}\n\n`;
        }
    });

    return output.trim();
}

/**
 * Aggressively cleans the text by removing JSON artifacts and timestamps.
 * Returns a pure script format for maximum narrative quality.
 */
export function cleanTranscriptForNarrative(text: string): string {
    if (!text) return "";

    // 1. If it is already clean, return
    if (!text.trim().startsWith('[') && !text.includes('"text":')) return text;

    // 2. Tenta parsing JSON robusto
    try {
        // Removes any markdown wrapper or stray characters at the start/end
        let cleaner = text.replace(/```json/g, '').replace(/```/g, '').trim();
        const parsed = JSON.parse(cleaner);

        if (Array.isArray(parsed)) {
            return parsed
                .map((p: any) => p.text ? p.text.trim() : "")
                .filter((t: any) => t.length > 0)
                .join(" ");
        } else if (typeof parsed === 'object' && parsed.text) {
            return parsed.text;
        }
    } catch (e) {
        // 3. LAST-RESORT FALLBACK (regex) when the JSON is broken
        // Look for "text": "content" patterns and ignore the rest
        const regex = /"text"\s*:\s*"([^"]*)"/g;
        let match;
        let result = [];
        while ((match = regex.exec(text)) !== null) {
            result.push(match[1]);
        }
        if (result.length > 0) return result.join(" ");
    }

    // If everything fails, return the text but try to strip the outer braces
    return text;
}
