import type { SessionTranscript } from '../api/types';

const FOLDED: Record<string, string> = {
    à: 'a', á: 'a', â: 'a', ä: 'a', ã: 'a', è: 'e', é: 'e', ê: 'e', ë: 'e',
    ì: 'i', í: 'i', î: 'i', ï: 'i', ò: 'o', ó: 'o', ô: 'o', ö: 'o', õ: 'o',
    ù: 'u', ú: 'u', û: 'u', ü: 'u', ç: 'c', ñ: 'n', '’': "'", '‘': "'",
};

/** Case- and accent-blind, while keeping indexes aligned with the source. */
export function foldTranscriptText(value: string): string {
    return value.toLowerCase().replace(/[àáâäãèéêëìíîïòóôöõùúûüçñ’‘]/g, character => FOLDED[character]);
}

const MIN_SCENE_LINES = 4;

export interface TranscriptLine {
    index: number;
    text: string;
    folded: string;
    speaker: string;
    /** Milliseconds from the session's own zero, not from the epoch. */
    at: number;
    filename: string | null;
    offsetStart: number | null;
    offsetEnd: number | null;
    reason: string | null;
    /** Settled by a person as real: the «it is real» button has nothing left to do. */
    verified: boolean;
    scene: number;
    lost: boolean;
    /** Thrown away by a rule after the engine wrote these words: shown only under «Scartati». */
    skipped: boolean;
    /** Why the rule threw it away, verbatim from the pipeline; null on any other line. */
    skipReason: string | null;
}

export type TranscriptCut = 'scene' | 'place';

export interface TranscriptScene {
    index: number;
    label: string;
    place: string;
    at: number;
    until: number;
    lines: number;
}

export interface TranscriptDocument {
    lines: TranscriptLine[];
    scenes: TranscriptScene[];
    voices: Array<{ name: string; lines: number }>;
    span: number;
    base: number | null;
}

export const EMPTY_TRANSCRIPT_DOCUMENT: TranscriptDocument = {
    lines: [], scenes: [], voices: [], span: 1, base: null,
};

/** Turn API transcript fragments into the stable document consumed by the reader. */
export function readTranscript(
    transcript: SessionTranscript,
    unknown: string,
    nowhere: string,
    cut: TranscriptCut,
): TranscriptDocument {
    const items = [
        ...transcript.items,
        ...(transcript.lostFragments ?? []).map(fragment => fragment.skipped ? {
            // Discarded by a rule after the engine wrote words: the words are kept to be judged.
            text: fragment.engineText ?? '',
            userId: fragment.userId,
            characterName: fragment.characterName,
            timestamp: fragment.timestamp ?? 0,
            macroLocation: fragment.macroLocation,
            microLocation: fragment.microLocation,
            sceneTitle: null,
            filename: fragment.filename,
            offsetStart: null,
            offsetEnd: null,
            hallucinationReason: fragment.hallucinationReason ?? null,
            verified: false,
            skipped: fragment.reason ?? '',
        } : {
            text: '',
            userId: fragment.userId,
            characterName: fragment.characterName,
            timestamp: fragment.timestamp ?? 0,
            macroLocation: fragment.macroLocation,
            microLocation: fragment.microLocation,
            sceneTitle: null,
            filename: fragment.filename,
            offsetStart: null,
            offsetEnd: null,
            hallucinationReason: null,
            verified: false,
            lost: fragment.reason ?? '',
        }),
    ].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    if (items.length === 0) return EMPTY_TRANSCRIPT_DOCUMENT;

    const master = transcript.masterStartsAt ?? null;
    const first = items[0].timestamp ?? 0;
    const zero = master ?? first;
    const lines: TranscriptLine[] = items.map((item, index) => ({
        index,
        text: item.text,
        folded: foldTranscriptText(item.text),
        speaker: item.characterName ?? item.userId ?? unknown,
        at: Math.max(0, (item.timestamp ?? zero) - zero),
        filename: item.filename,
        offsetStart: item.offsetStart,
        offsetEnd: item.offsetEnd,
        reason: item.hallucinationReason,
        verified: item.verified,
        scene: 0,
        lost: 'lost' in item,
        skipped: 'skipped' in item,
        skipReason: 'skipped' in item ? (item.skipped as string) : null,
    }));

    const places = items.map(item =>
        (item.microLocation ?? '').trim() || (item.macroLocation ?? '').trim() || nowhere,
    );
    const labels = cut === 'place'
        ? places
        : items.map((item, index) => (item.sceneTitle ?? '').trim() || places[index]);
    const runs: Array<{ from: number; to: number }> = [];
    for (let index = 0; index < lines.length; index += 1) {
        const last = runs[runs.length - 1];
        if (last && labels[last.from] === labels[index]) last.to = index;
        else runs.push({ from: index, to: index });
    }

    const scenes: TranscriptScene[] = [];
    for (const run of runs) {
        const open = scenes[scenes.length - 1];
        const name = labels[run.from];
        if (open && (run.to - run.from + 1 < MIN_SCENE_LINES || open.label === name)) {
            open.until = run.to;
            open.lines += run.to - run.from + 1;
            continue;
        }
        scenes.push({
            index: scenes.length,
            label: name,
            place: places[run.from],
            at: run.from,
            until: run.to,
            lines: run.to - run.from + 1,
        });
    }

    for (const scene of scenes) {
        for (let index = scene.at; index <= scene.until; index += 1) lines[index].scene = scene.index;
    }

    const counted = new Map<string, number>();
    // Discarded lines are not part of the evening, so they do not count towards a voice.
    for (const line of lines) if (!line.skipped) counted.set(line.speaker, (counted.get(line.speaker) ?? 0) + 1);

    return {
        lines,
        scenes,
        voices: [...counted].map(([name, count]) => ({ name, lines: count })),
        span: Math.max(1, lines[lines.length - 1].at),
        base: master,
    };
}

export const transcriptLineNeedsAttention = (line: TranscriptLine): boolean => Boolean(line.reason) || line.lost;

/**
 * The grey zone: a short sentence on under a second of voice, flagged to be listened
 * to and judged, never to be thrown away in bulk. It has its own filter and summary,
 * the same shape as the doubts', and the bin leaves it alone.
 */
const LISTEN_REASONS = ['uncertain_density', 'random_sample', 'short_fragment', 'skipped_sample', 'words_disputed'];
/** Grey zone, and lines the rule passed picked at random to measure what it misses. */
export const transcriptLineToListen = (line: TranscriptLine): boolean => LISTEN_REASONS.includes(line.reason ?? '');
/** Doubts the suspect bin will delete: everything flagged except the grey zone. */
export const transcriptLineIsSuspect = (line: TranscriptLine): boolean =>
    transcriptLineNeedsAttention(line) && !transcriptLineToListen(line) && !line.skipped;
/** Lines a rule threw away after the engine wrote words: «Scartati», never in the evening. */
export const transcriptLineSkipped = (line: TranscriptLine): boolean => line.skipped;
