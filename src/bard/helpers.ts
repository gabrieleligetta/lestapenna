/**
 * Bard Helpers - Utility functions
 */

import { levenshteinDistance as rawLevenshteinDistance } from '../db/utils';

// ============================================
// JSON PARSING & NORMALIZATION
// ============================================

/**
 * Normalizes a mixed list (strings/objects) into a list of strings only.
 */
export function normalizeStringList(list: any[]): string[] {
    if (!Array.isArray(list)) return [];

    return list.map(item => {
        if (typeof item === 'string') return item;
        if (typeof item === 'object' && item !== null) {
            return item.name || item.nome || item.item || item.description || item.value || JSON.stringify(item);
        }
        return String(item);
    }).filter(s => s && s.trim().length > 0);
}

/**
 * Normalizes a mixed list into a list of structured loot objects.
 * Handles both strings and objects, converting strings into {name: string}.
 */
export function normalizeLootList(list: any[]): Array<{ name: string; quantity?: number; description?: string }> {
    if (!Array.isArray(list)) return [];

    const result: Array<{ name: string; quantity?: number; description?: string }> = [];

    for (const item of list) {
        if (typeof item === 'string' && item.trim().length > 0) {
            result.push({ name: item.trim(), quantity: 1 });
        } else if (typeof item === 'object' && item !== null) {
            const name = item.name || item.nome || item.item || '';
            if (name && name.trim().length > 0) {
                result.push({
                    name: name.trim(),
                    quantity: typeof item.quantity === 'number' ? item.quantity : 1,
                    description: item.description || item.desc || undefined
                });
            }
        }
    }

    return result;
}

/**
 * Index of the closing bracket that balances the opening one at `start`, walking string literals
 * and escapes so a brace inside a quoted value never miscounts. `-1` if it never balances.
 *
 * Replaces a plain `lastIndexOf(close)` over the whole string, which finds the *last* occurrence
 * anywhere — including inside trailing text a model appended after a complete, valid answer. Seen
 * live: a model told "answer ONLY with valid JSON" writes the object correctly and then keeps
 * going, and the earlier extraction either grabbed a substring spanning into that trailing text
 * (any stray `}`/`]` in it pushes the cut point too far) or, when the trailing text was clean of
 * either, happened to work — non-deterministic, since it depended on what the model appended.
 */
function findBalancedEnd(text: string, start: number, open: string, close: string): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === open) depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/**
 * Safe JSON parsing that does not crash
 */
export function safeJsonParse(jsonString: unknown): any | null {
    if (!jsonString) return null;
    // Already parsed — Ollama's native API hands back objects where OpenAI hands back strings.
    // Without this the repair path below called `.replace` on an object, threw a TypeError, and
    // logged "critical error" for something that was never broken.
    if (typeof jsonString !== 'string') return jsonString;

    try {
        // Fallback rapido per JSON pulito
        return JSON.parse(jsonString);
    } catch (e) {
        // On failure, fall back to the smart extraction
        try {
            // 1. Rimuovi code block markdown (es. ```json ... ```)
            let cleanedStr = jsonString.replace(/```(?:json)?\s*([\s\S]*?)\s*```/g, '$1');

            const firstBrace = cleanedStr.indexOf('{');
            const firstBracket = cleanedStr.indexOf('[');

            if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
                const end = findBalancedEnd(cleanedStr, firstBrace, '{', '}');
                if (end !== -1) return JSON.parse(cleanedStr.substring(firstBrace, end + 1));
            } else if (firstBracket !== -1) {
                const end = findBalancedEnd(cleanedStr, firstBracket, '[', ']');
                if (end !== -1) return JSON.parse(cleanedStr.substring(firstBracket, end + 1));
            }

            return null;
        } catch (innerError) {
            console.error("[Bardo] ⚠️ Errore critico nel parsing JSON di emergenza:", innerError);
            return null;
        }
    }
}


// ============================================
// TEXT PROCESSING
// ============================================

/**
 * Splits the text into chunks.
 *
 * The sizes are mandatory: they depend on the table's provider, and a default
 * taken from the instance configuration would chunk for the wrong model without
 * that being visible anywhere. `chunkingFor(scope)` provides them.
 */
export function splitTextInChunks(text: string, chunkSize: number, overlap: number): string[] {
    const chunks = [];
    let i = 0;
    while (i < text.length) {
        if (i + chunkSize >= text.length) {
            chunks.push(text.substring(i));
            break;
        }
        let end = i + chunkSize;
        const lastNewLine = text.lastIndexOf('\n', end);
        const lastSpace = text.lastIndexOf(' ', end);

        if (lastNewLine > i + (chunkSize * 0.9)) end = lastNewLine;
        else if (lastSpace > i + (chunkSize * 0.9)) end = lastSpace;

        chunks.push(text.substring(i, end));
        i = end - overlap;
    }
    return chunks;
}

// ============================================
// RETRY & BATCH PROCESSING
// ============================================

/**
 * Retry with exponential backoff — moved to utils/retry.ts (it was generic, and reused
 * outside the AI layer too). Re-exported here so the existing call sites in bard/ stay untouched.
 */
export { withRetry } from '../utils/retry';

/**
 * Batch processing with a built-in progress bar
 */
export async function processInBatches<T, R>(
    items: T[],
    batchSize: number,
    fn: (item: T, index: number) => Promise<R>,
    taskName?: string
): Promise<R[]> {
    const results: R[] = [];
    const totalBatches = Math.ceil(items.length / batchSize);

    if (taskName) {
        console.log(`[Bardo] 🚀 Avvio ${taskName}: ${items.length} elementi in ${totalBatches} batch (Concorrenza: ${batchSize}).`);
    }

    let completedBatches = 0;

    for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize);
        const batchResults = await Promise.all(batch.map((item, batchIndex) => fn(item, i + batchIndex)));
        results.push(...batchResults);

        completedBatches++;

        if (taskName) {
            const percent = Math.round((completedBatches / totalBatches) * 100);
            const filledLen = Math.round((20 * completedBatches) / totalBatches);
            const bar = '█'.repeat(filledLen) + '░'.repeat(20 - filledLen);

            if (totalBatches < 50 || completedBatches % 5 === 0 || completedBatches === totalBatches) {
                console.log(`[Bardo] ⏳ ${taskName}: ${completedBatches}/${totalBatches} [${bar}] ${percent}%`);
            }
        }
    }

    if (taskName) console.log(`[Bardo] ✅ ${taskName} completato.`);
    return results;
}

// ============================================
// SIMILARITY FUNCTIONS
// ============================================

/**
 * Calcolo Similarità Coseno
 */
export function cosineSimilarity(vecA: ArrayLike<number>, vecB: ArrayLike<number>): number {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Dot product — the cosine of two vectors that are already unit-length.
 *
 * Every embedding model this project speaks to returns normalised vectors (the
 * 450 in production measure 1,0000 to four decimals, and `decodeFragmentVector`
 * normalises anything that does not), so recomputing both norms per comparison
 * is three multiplications and two square roots per dimension thrown away — on
 * 3072 dimensions, times every fragment, times the searches askBard fires in
 * parallel.
 *
 * `cosineSimilarity` stays where it is: its other callers do not all guarantee
 * a normalised input, and this function is wrong for them.
 */
export function dot(vecA: ArrayLike<number>, vecB: ArrayLike<number>): number {
    let sum = 0;
    for (let i = 0; i < vecA.length; i++) sum += vecA[i] * vecB[i];
    return sum;
}

/**
 * Levenshtein distance, case- and whitespace-insensitive.
 *
 * The matrix itself lives once, in `db/utils.ts`. This wrapper is the only thing
 * that was ever different about this copy: the normalization of both sides.
 */
export function levenshteinDistance(a: string, b: string): number {
    return rawLevenshteinDistance(a.toLowerCase().trim(), b.toLowerCase().trim());
}

/**
 * Computes the normalized Levenshtein distance (0-1, where 1 = identical)
 */
export function levenshteinSimilarity(a: string, b: string): number {
    if (a.toLowerCase().trim() === b.toLowerCase().trim()) return 1;

    const distance = levenshteinDistance(a, b);
    const maxLen = Math.max(a.toLowerCase().trim().length, b.toLowerCase().trim().length);

    if (maxLen === 0) return 0;
    return 1 - (distance / maxLen);
}

/**
 * Drops a bracketed gloss and collapses the whitespace: "Pari (guardiano)" -> "Pari".
 *
 * Lived twice with the same regex — `utils/normalize.ts` and
 * `agent/summaryAgents.ts` — on the two halves of the same pipeline, so a drift
 * would have meant the analyst and the reconciler disagreeing on what a name is.
 */
export function cleanName(value: unknown): string {
    return String(value || '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Checks whether one name contains the other as a substring
 */
export function containsSubstring(name1: string, name2: string): boolean {
    const n1 = name1.toLowerCase().replace(/\s+/g, '');
    const n2 = name2.toLowerCase().replace(/\s+/g, '');
    return n1.includes(n2) || n2.includes(n1);
}

/**
 * Utility per escape regex special chars
 */
export function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Cleans up an entity's name, moving the content in brackets into the extra description.
 * E.g. "Goblin (Arciere)" -> { name: "Goblin", extra: "Arciere" }
 */
export function cleanEntityName(rawName: string): { name: string; extra: string | null } {
    if (!rawName) return { name: "", extra: null };

    // Regex to find bracketed content at the end of the string
    // Handles "(text)" and also "(text) (more)"
    const parenthesizedRegex = /\s*\(([^)]+)\)$/;

    let name = rawName.trim();
    let extraParts: string[] = [];

    // Repeatedly peel off the trailing parentheses
    while (true) {
        const match = name.match(parenthesizedRegex);
        if (!match) break;

        // Append what was found (in reverse order of extraction)
        extraParts.unshift(match[1]);

        // Remove the matched part from the name
        name = name.substring(0, match.index).trim();
    }

    return {
        name: name,
        extra: extraParts.length > 0 ? extraParts.join(', ') : null
    };
}

/**
 * Strips articles and common prefixes to improve the fuzzy matching.
 */
export function stripPrefix(str: string): string {
    return str.replace(/^(il|lo|la|i|gli|le|un|uno|una|the|a|an)\s+/i, '').trim();
}
