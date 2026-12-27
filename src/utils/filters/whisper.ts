/**
 * VERSION OPTIMIZED FOR WHISPER SEGMENTS
 * Filters hallucinations out of single text segments (timestamps not included)
 */

/**
 * What Whisper says when nobody is speaking.
 *
 * The decoder was trained on subtitle corpora, so on silence and noise it emits
 * the credits of those corpora — the Amara.org line, a broadcaster's tag, a
 * YouTube outro — and the audio markers a subtitler writes in brackets.
 *
 * **These are matched in every language at once, deliberately.** The list used
 * to be Italian, which meant a table playing in Spanish kept every one of these
 * in its transcript, and from there in its RAG and its summary. It is not gated
 * on the campaign's locale for two reasons: the strings are language-exclusive
 * by construction, so «Untertitel der Amara.org-Community» cannot fire on a
 * French sentence and needs no guard; and the decoder emits the *wrong*
 * language's credit often enough that a locale gate would let those through.
 * One list, no plumbing, and it catches more.
 */
const HALLUCINATION_PATTERNS = [
    // === SUBTITLE CREDITS: the Amara.org family, in each language ===
    /Sottotitoli\s+(e\s+revisione\s+)?(creati\s+dalla\s+comunit[àa]\s+(di\s+)?)?Amara\.org\.?/gi,
    /Subtitles?\s+by\s+the\s+Amara\.org\s+community\.?/gi,
    /Subt[íi]tulos?\s+(realizados\s+)?por\s+la\s+comunidad\s+de\s+Amara\.org\.?/gi,
    /Sous-titres?\s+(réalisés\s+)?par\s+la\s+communauté\s+d[e']\s?Amara\.org\.?/gi,
    /Untertitel(ung)?\s+(der|aufgrund\s+der|von\s+der)\s+Amara\.org[-\s]?Community\.?/gi,
    /Legendas?\s+(pela|feitas\s+pela)\s+comunidade\s+Amara\.org\.?/gi,

    // === SUBTITLE CREDITS: attributions to a person or a broadcaster ===
    /\[?Sottotitoli(\s+e\s+revisione)?\s*:?\s*(a\s+cura\s+)?di\s+[A-Za-z\s]+\]?/gi,
    /Sottotitoli\s+(di|e\s+revisione\s+a\s+cura\s+di\s+QTSS)/gi,
    /Autore\s+dei(\s+sottotitoli)?.*/gi,
    /Sottotitoli.*/gi, // catch-all for any remaining Italian variant
    /Sous-titrage\s+(ST'?\s*501|Société\s+Radio-Canada|MFP)\.?/gi,
    /Untertitel(ung)?\s+(im\s+Auftrag\s+des\s+ZDF|des\s+ZDF)[^\n]*/gi,
    /Subt[íi]tulos?\s+(realizados\s+)?por\s*:?\s*[A-Za-zÁÉÍÓÚÑáéíóúñ\s]+$/gim,
    /Legendado\s+por\s*:?\s*[A-Za-zÃÁÉÍÓÚÇãáéíóúç\s]+$/gim,

    // === CHANNEL OUTROS: "thanks for watching", in each language ===
    /^\s*Grazie\s+(a\s+(tutti|voi)|per\s+(la\s+visione|aver\s+guardato))[^\n]*$/gim,
    /^\s*Thanks?\s+(for\s+watching|you\s+for\s+watching)[^\n]*$/gim,
    /^\s*(¡)?Gracias\s+por\s+(ver|haber\s+visto)[^\n]*$/gim,
    /^\s*Merci\s+d[e']avoir\s+regardé[^\n]*$/gim,
    /^\s*Vielen\s+Dank\s+f[üu]r'?s?\s+Zuschauen[^\n]*$/gim,
    /^\s*Obrigad[oa]\s+por\s+(assistir|ver)[^\n]*$/gim,
    /^\s*(Please\s+)?subscribe[^\n]*$/gim,
    /^\s*Inscreva-se\s+no\s+canal[^\n]*$/gim,

    // === AUDIO MARKERS ===
    // A segment that is ONLY a bracketed or asterisked marker is a subtitler's
    // annotation in any language — [Musica], [Música], [Applause], *laughs*.
    // One rule instead of the dozen Italian literals that used to be here, and
    // it does not need to know the word. Anchored to the whole segment: the
    // same brackets mid-sentence can be a real aside.
    /^\s*[\[(*][^\])*\n]{1,40}[\])*]\s*$/g,
    // Bare, unbracketed markers: only the Italian ones were ever observed.
    /^\s*(SILENZIO|Silenzio|Risate?|Musica|SIGLA|sigla)\.?\s*$/gim,

    // "A te.", "Ah", "Oh" and "Mille." used to be deleted here as hallucinations. They are ordinary
    // table talk — "a te" is how a turn gets handed over, "ah"/"oh" are in-character reactions —
    // and a player line that happens to be exactly one of them was silently and permanently lost.
    // Deciding this from the text alone is impossible; the audio gate in `services/audioConvert.ts`
    // now answers the same question where it can actually be answered, on the sound itself.

    // === REPEATED HALLUCINATIONS (aggressive patterns) ===
    // Only the repetitions: a loop of "A tutti. A tutti. A tutti." is a decoder artefact, while a
    // single "a tutti" is a sentence.
    /A tutti[\.,]?\s*(A tutti[\.,]?\s*){2,}/gi,
    /A te[\.,]?\s*(A te[\.,]?\s*){2,}/gi,
    /A voi[\.,]?\s*(A voi[\.,]?\s*){2,}/gi,

    // === CORPUS-SPECIFIC ARTEFACTS (Italian; proper nouns, harmless elsewhere) ===
    /Concentrazione\s+di\s+Chieti/gi,
    /Noblesse\s+anatema/gi,
    /Salomando/gi,

    // === LOOPING (language-independent) ===
    /(\b\w{4,}\b)(\s+\1){3,}/gi,
];

export function filterWhisperHallucinations(text: string, logStats = false): string {
    if (!text || text.trim().length === 0) return '';
    
    let cleaned = text;
    let removedCount = 0;

    // Apply every pattern
    for (const pattern of HALLUCINATION_PATTERNS) {
        const before = cleaned;
        cleaned = cleaned.replace(pattern, '');
        if (before !== cleaned) removedCount++;
    }

    // Pulizia spazi
    cleaned = cleaned
        .replace(/\s+/g, ' ')
        .trim();

    return cleaned;
}

/**
 * Drops a filler word the decoder got stuck on, when it repeats across segments.
 *
 * The patterns above work inside one segment's text. This is the other shape of
 * the same fault: a run of *separate* short segments, all "ok", produced when
 * the model loops on background noise. Neither one catches the other.
 *
 * It used to run on the table's computer, where the phrase list was Italian and
 * hardcoded — a generic speech server that knew which Italian words are filler.
 * The mechanism moved here whole, because this is where knowing the language is
 * the application's job rather than a leak.
 *
 * Two guards make it safe on real dialogue: only phrases from the list, and only
 * when repeated enough times to be a loop rather than a conversation. A player
 * genuinely saying "ok" eight times in short segments is not something these
 * numbers can distinguish from an artefact — which is why the bar is eight and
 * not three.
 *
 * The list covers the six locales at once, for the same reason the patterns
 * above do: a phrase list is not a language gate, the two guards are. This
 * closes the `ponytail:` note that used to stand here saying Italian-only.
 */
const FILLER_PHRASES = new Set([
    'ok', 'okay',
    'ah ok', 'ok perfetto', 'ok vai',            // it
    'ok so', 'okay so', 'all right', 'alright',  // en
    'vale', 'ok vale', 'venga',                  // es
    'ok voila', 'ok voilà', 'daccord', "d'accord", // fr
    'okay also', 'na gut', 'gut',                // de
    'ta bom', 'tá bom', 'beleza',                // pt-BR
]);
/** Below this many repetitions it is dialogue, not a stuck decoder. */
const FILLER_MIN_REPEAT = 8;
/** A filler artefact is short. A real sentence containing "ok" is not. */
const FILLER_MAX_DURATION_S = 1.8;

interface TimedSegment {
    start?: number;
    end?: number;
    text?: string;
}

/** Letters, digits and single spaces: "Ok, perfetto!" and "ok perfetto" are one thing. */
function normalizeSegmentText(text: string): string {
    return text
        .split('')
        .map(character => (/[\p{L}\p{N}\s]/u.test(character) ? character.toLowerCase() : ' '))
        .join('')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ');
}

export function dropRepeatedFillerSegments<T extends TimedSegment>(segments: T[]): T[] {
    const isShortFiller = (segment: T): string | null => {
        const normalized = normalizeSegmentText(segment.text ?? '');
        if (!FILLER_PHRASES.has(normalized)) return null;
        const duration = (segment.end ?? 0) - (segment.start ?? 0);
        return duration <= FILLER_MAX_DURATION_S ? normalized : null;
    };

    const counts = new Map<string, number>();
    for (const segment of segments) {
        const phrase = isShortFiller(segment);
        if (phrase) counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    }

    const looping = new Set(
        [...counts.entries()].filter(([, count]) => count >= FILLER_MIN_REPEAT).map(([phrase]) => phrase),
    );
    if (looping.size === 0) return segments;

    const kept = segments.filter(segment => {
        const phrase = isShortFiller(segment);
        return !(phrase && looping.has(phrase));
    });
    console.log(`[HallucinationFilter] 🔁 Rimossi ${segments.length - kept.length} segmenti in loop`);
    return kept;
}
