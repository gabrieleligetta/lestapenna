import * as fs from 'fs';
import { Type } from '@google/genai';
import { getGeminiAi } from './geminiNativeGenerate';
import { createInteraction, generateContentOutputTokens, outputTextOf, usageFrom } from './ai/geminiInteractions';
import { geminiTransport, serviceTierFor } from './ai/resolver';
import type { ResolvedCredentials } from './ai/types';

/**
 * Transcription with Gemini, through the native SDK.
 *
 * It exists for a product reason and not a technical one: **one key for the
 * whole flow**. With OpenAI transcription has a dedicated endpoint, but a table
 * that chose Gemini for summary and chat would otherwise have to open a second
 * account just to turn audio into text.
 *
 * Gemini has no transcription endpoint: audio is an input like any other to a
 * general-purpose model, and the timings are obtained by asking for
 * **structured output**. Hence two differences worth stating:
 *
 *  - the timestamps arrive as `MM:SS`, so with **per-second precision**;
 *    OpenAI returns floats. On the recorder's three-minute segments that is
 *    enough, but it is a real loss compared with the dedicated path;
 *  - the model can wander, whereas a transcription model cannot. The rigid schema
 *    is what holds it. A temperature of zero used to be sent alongside it and is
 *    not any more: Google's Gemini 3 guide asks for the default of 1.0 and warns
 *    that going below it can make the model loop — which is a worse failure on
 *    audio than a loose word, and the schema plus the verbatim instruction are
 *    what were actually doing the work.
 *
 * In exchange it costs less: audio is worth 32 tokens per second, that is 1,920
 * tokens per minute — on a flash model, a fraction of OpenAI's per-minute price.
 */

/** The maximum the API accepts inline. Beyond that the Files API would be needed. */
const MAX_INLINE_BYTES = 20 * 1024 * 1024;

/** Exported: the batch pipeline (`geminiNativeBatchTranscribe.ts`) needs the identical schema. */
export const TRANSCRIPT_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        segments: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    start: { type: Type.STRING, description: 'Start time as MM:SS' },
                    end: { type: Type.STRING, description: 'End time as MM:SS' },
                    text: { type: Type.STRING, description: 'What is said, verbatim' },
                },
                required: ['start', 'end', 'text'],
            },
        },
    },
    required: ['segments'],
} as const;

const MIME_BY_EXTENSION: Record<string, string> = {
    flac: 'audio/flac',
    wav: 'audio/wav',
    mp3: 'audio/mp3',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    pcm: 'audio/wav',
};

/** Exported: the batch pipeline uploads each file itself and needs the same guess. */
export function mimeTypeFor(filePath: string): string {
    const extension = filePath.toLowerCase().split('.').pop() ?? '';
    return MIME_BY_EXTENSION[extension] ?? 'audio/flac';
}

/**
 * The least reasoning the model accepts, stated on every request.
 *
 * Left unset the model decides for itself, and what it decides is a burst of
 * 800-1,900 thought tokens on roughly one request in three — on the quiet
 * fragments nearly every time — whatever the length of the audio. Thought tokens
 * are billed as output: on the session of 2026-11-09 they were about three
 * quarters of the 426k output tokens of speech-to-text, the largest line of the
 * bill. Measured on four of its fragments, three runs each on `gemini-3.8-flash`:
 * unset averaged 220 thought tokens on speech and 1,203 on silence, `medium` 123
 * and 1,155, `low` zero and zero, with the same words on the page.
 *
 * The levels are per model (https://ai.google.dev/gemini-api/docs/thinking):
 * `minimal` exists only on the list below — `gemini-3.8-flash`, the 4 family and
 * every Pro start at `low`. An unknown model gets `low`, which every thinking
 * model accepts; one that predates thinking levels gets nothing at all.
 */
const MINIMAL_THINKING_MODELS = /^gemini-(3[.]6-flash|3[.]5-flash-lite|3[.]1-flash-lite|3-flash)/;
const THINKING_LEVEL_MODELS = /^gemini-(2[.]5|[3-9])/;

export function transcriptionThinkingLevel(model: string): 'minimal' | 'low' | undefined {
    if (MINIMAL_THINKING_MODELS.test(model)) return 'minimal';
    return THINKING_LEVEL_MODELS.test(model) ? 'low' : undefined;
}

/** The exact prompt both the sync and batch paths send — kept in one place so they can't drift. */
export function transcriptionPrompt(languageName: string): string {
    return `Transcribe this audio verbatim in ${languageName}. `
        + 'Split it into short segments, each with its start and end time as MM:SS. '
        + 'Transcribe only what is actually said: do not summarise, do not translate, '
        + 'do not add commentary, and do not invent speech during silence. '
        + 'If the audio contains no intelligible speech, return an empty list.';
}

/**
 * The response text into the same filtered `segments` array both paths return.
 * The batch path extracts this string from the response's candidate parts; see
 * `geminiNativeBatchTranscribe.ts` for why its nested response has no `.text`
 * getter in the JavaScript SDK.
 */
export function parseTranscriptSegments(
    responseText: string | undefined,
    avgLogprob: number | null = null,
): GeminiTranscriptionResult['segments'] {
    if (typeof responseText !== 'string' || !responseText.trim()) {
        throw new Error('GEMINI_TRANSCRIPTION_MISSING_TEXT: risposta senza contenuto testuale');
    }
    const parsed: unknown = JSON.parse(responseText);
    if (!parsed || typeof parsed !== 'object' || !('segments' in parsed)
        || !Array.isArray(parsed.segments)) {
        throw new Error('GEMINI_TRANSCRIPTION_INVALID_SEGMENTS: elenco assente');
    }
    // A malformed segment — including a timed one with no words — fails the whole
    // fragment on purpose: it sends it to a retry or to Whisper instead of silently
    // dropping speech the model said was there.
    return parsed.segments.map((entry: unknown) => {
        const segment = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
        const start = parseClockTime(segment?.start);
        const end = parseClockTime(segment?.end);
        const text = typeof segment?.text === 'string' ? segment.text.trim() : '';
        if (start === null || end === null || end < start || !text) {
            throw new Error('GEMINI_TRANSCRIPTION_INVALID_SEGMENTS: segmento non valido');
        }
        // The engine's own confidence, for the hallucination dataset (17-10-2026): Gemini
        // gives one average log-probability per response, so every segment carries it.
        return { start, end, text, engine: 'gemini', ...(avgLogprob !== null ? { avgLogprob } : {}) };
    });
}

/** Gemini's average log-probability of a response, when the API reports one. */
export function avgLogprobOf(response: { candidates?: Array<{ avgLogprobs?: number | null }> } | undefined): number | null {
    const value = response?.candidates?.[0]?.avgLogprobs;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `MM:SS` (or `HH:MM:SS`) into seconds. Returns `null` on an unexpected format. */
export function parseClockTime(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value !== 'string') return null;

    const raw = value.trim().split(':');
    if (raw.length !== 2 && raw.length !== 3) return null;
    if (!raw.slice(0, -1).every(part => /^\d+$/.test(part))
        || !/^\d+(?:\.\d+)?$/.test(raw[raw.length - 1])) return null;
    const parts = raw.map(Number);
    if (parts[parts.length - 1] >= 60 || (parts.length === 3 && parts[1] >= 60)) return null;

    return parts.reduce((total, part) => total * 60 + part, 0);
}

export interface GeminiTranscriptionResult {
    segments: Array<{ start: number; end: number; text: string; engine?: string; avgLogprob?: number }>;
    usage: { input: number; output: number };
}

export async function transcribeWithGemini(
    creds: ResolvedCredentials,
    filePath: string,
    model: string,
    languageName: string,
): Promise<GeminiTranscriptionResult> {
    const stats = fs.statSync(filePath);
    if (stats.size > MAX_INLINE_BYTES) {
        throw new Error(
            `TRANSCRIPTION_FILE_TOO_LARGE: ${Math.round(stats.size / 1024 / 1024)} MB, ` +
            `il massimo inline è ${MAX_INLINE_BYTES / 1024 / 1024} MB`,
        );
    }

    const thinkingLevel = transcriptionThinkingLevel(model);

    if (geminiTransport(creds.scope) === 'interactions') {
        // Once: the resolver walks the guild and campaign settings rows to answer it.
        const serviceTier = serviceTierFor(creds.scope);
        const reply = await createInteraction(creds, {
            model,
            input: [
                {
                    type: 'audio',
                    mime_type: mimeTypeFor(filePath),
                    data: fs.readFileSync(filePath).toString('base64'),
                },
                { type: 'text', text: transcriptionPrompt(languageName) },
            ],
            responseSchema: TRANSCRIPT_SCHEMA as any,
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            store: false,
        });
        const spent = usageFrom(reply.usage);
        return {
            segments: parseTranscriptSegments(outputTextOf(reply)),
            usage: { input: spent.input, output: spent.output },
        };
    }

    const ai = getGeminiAi(creds);
    const response = await ai.models.generateContent({
        model,
        contents: [{
            role: 'user',
            parts: [
                {
                    inlineData: {
                        mimeType: mimeTypeFor(filePath),
                        data: fs.readFileSync(filePath).toString('base64'),
                    },
                },
                { text: transcriptionPrompt(languageName) },
            ],
        }],
        config: {
            responseMimeType: 'application/json',
            responseSchema: TRANSCRIPT_SCHEMA as any,
            ...(thinkingLevel ? { thinkingConfig: { thinkingLevel: thinkingLevel as any } } : {}),
        },
    });

    return {
        // Observed, never requested: asking Gemini 3.x for logprobs is a 400 on some models.
        segments: parseTranscriptSegments(response.text, avgLogprobOf(response)),
        usage: {
            input: response.usageMetadata?.promptTokenCount ?? 0,
            output: generateContentOutputTokens(response.usageMetadata),
        },
    };
}
