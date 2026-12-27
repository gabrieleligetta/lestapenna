/**
 * The stored shape of a transcription, read leniently.
 *
 * `recordings.transcription_text` holds either a JSON array of segments or
 * plain text, and what a model returns is not always clean JSON — fences,
 * comments and trailing commas all turn up. It lives in its own file, with no
 * imports, because both the transcript reader and the repository that rewrites
 * one phrase need it, and the repository cannot reach through `utils/transcript`
 * without importing the database back into itself.
 */
export function parseSegmentEnvelope(input: string): any {
    if (!input) return null;

    let cleaned = input.replace(/```json/gi, '').replace(/```/g, '').trim();

    // Look for an array or an object
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');

    // Se sembra un array, diamo priorità a quello
    if (firstBracket !== -1 && lastBracket !== -1) {
        // A brace before the bracket could mean an object containing an array, but here we expect an array of segments
        if (firstBrace === -1 || firstBracket < firstBrace) {
            cleaned = cleaned.substring(firstBracket, lastBracket + 1);
        } else {
            cleaned = cleaned.substring(firstBrace, lastBrace + 1);
        }
    } else if (firstBrace !== -1 && lastBrace !== -1) {
        cleaned = cleaned.substring(firstBrace, lastBrace + 1);
    } else {
        // No obvious JSON structure
        return null;
    }

    try {
        return JSON.parse(cleaned);
    } catch (e) {
        try {
            // Tentativi di riparazione base
            let fixed = cleaned.replace(/\s*\/\/.*$/gm, ''); // Rimuovi commenti
            fixed = fixed.replace(/,\s*([\]}])/g, '$1'); // Rimuovi trailing commas
            return JSON.parse(fixed);
        } catch (e2) {
            return null;
        }
    }
}
