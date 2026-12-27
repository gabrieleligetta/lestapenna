/**
 * Real token counting via tiktoken, replacing the `CHARS_PER_TOKEN = 4`/
 * `APPROX_CHARS_PER_TOKEN = 4` copies that used to live independently in
 * `config.ts`, `resolver.ts` and `aiCostTransparency.ts` — see
 * `docs/INPUT-TOKEN-COMPRESSION.md`.
 *
 * `countTokens()` is the primitive: it encodes real text and is what backs
 * every cost estimate shown to the user (`estimateAgentCost`). `charsPerToken`/
 * `tokensForChars`/`charsForTokens` exist only for the handful of call sites
 * that convert a *configured* token/char budget with no real text yet
 * (chunk sizing at config time, a worst-case tool-result cap) — a tokenizer
 * can't run on a bare number, so those use a ratio measured once from a
 * representative sample instead of a hand-picked constant.
 */

import { getEncoding, type Tiktoken } from 'js-tiktoken';

const ENCODING_NAME = 'o200k_base';
const FALLBACK_CHARS_PER_TOKEN = 4;

// Mixed narration + JSON, matching the two dominant shapes on the ratio-based
// call sites (session/prompt prose, tool-schema JSON) — not this app's actual
// data, just representative of it.
//
// The prose half is Italian because a transcript is in whatever language the
// table speaks, and Italian sits in the middle of the six for how densely
// o200k_base packs it; the JSON half is English because a tool schema now
// always is (`agent/tools.ts`). It used to be Italian here, which measured a
// payload that is no longer sent.
const SAMPLE_TEXT = `Il gruppo avanza lungo il corridoio di pietra, torce alla mano. "Sento qualcosa muoversi oltre quella porta" sussurra il ranger, l'orecchio premuto contro il legno marcio. Il mago controlla il proprio grimorio in cerca dell'incantesimo giusto, mentre il chierico prepara una preghiera di protezione per tutto il gruppo prima di procedere oltre.
{"name":"search_session_rag","description":"Searches the current session's transcript for relevant fragments","parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"integer"}}}}`;

let encodingCache: Tiktoken | null | undefined; // undefined = not tried yet, null = load failed
let charsPerTokenCache: number | undefined;

function getEncoder(): Tiktoken | null {
    if (encodingCache !== undefined) return encodingCache;
    try {
        encodingCache = getEncoding(ENCODING_NAME);
    } catch (e) {
        console.error(
            `[TokenEstimate] tiktoken encoding "${ENCODING_NAME}" unavailable, falling back to ${FALLBACK_CHARS_PER_TOKEN} chars/token everywhere:`,
            e,
        );
        encodingCache = null;
    }
    return encodingCache;
}

/** Real token count for `text`, via tiktoken. Char-based estimate only if the encoder failed to load. */
export function countTokens(text: string): number {
    if (!text) return 0;
    const encoder = getEncoder();
    if (!encoder) return Math.ceil(text.length / FALLBACK_CHARS_PER_TOKEN);
    return encoder.encode(text).length;
}

function measureCharsPerToken(): number {
    if (charsPerTokenCache !== undefined) return charsPerTokenCache;
    const encoder = getEncoder();
    charsPerTokenCache = encoder
        ? SAMPLE_TEXT.length / encoder.encode(SAMPLE_TEXT).length
        : FALLBACK_CHARS_PER_TOKEN;
    return charsPerTokenCache;
}

/** Chars-per-token ratio measured via tiktoken; `4` only if the encoder fails to load. */
export function charsPerToken(): number {
    return measureCharsPerToken();
}

/** Token estimate for a known character count, when no real text is available (e.g. a config cap). */
export function tokensForChars(chars: number): number {
    return Math.ceil(chars / charsPerToken());
}

/** Character budget for a token count (inverse of `tokensForChars`). */
export function charsForTokens(tokens: number): number {
    return Math.round(tokens * charsPerToken());
}
