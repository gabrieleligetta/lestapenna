import { ENTITY_TYPES, EntityRef, EntityType } from './types';
import { parseStoredJsonArray } from '../utils/storedJson';

// --- SISTEMA ENTITY REFS (Typed Prefixes for RAG) ---

/**
 * Crea un entity ref (es. "npc:1")
 */
export const createEntityRef = (type: EntityType, id: number): string => {
    return `${type}:${id}`;
};

/**
 * Parsa un entity ref (es. "npc:1" -> { type: 'npc', id: 1 })
 */
export const parseEntityRef = (ref: string): EntityRef | null => {
    if (!ref) return null;
    const parts = ref.split(':');
    if (parts.length !== 2) return null;

    const type = parts[0] as EntityType;
    const id = parseInt(parts[1], 10);

    if (isNaN(id)) return null;

    // Against the single list, never a second copy: the copy that used to live
    // here had lost `faction`, so a faction ref parsed to null and the fragment
    // it was on became unreachable by reference without anything reporting it.
    if (!(ENTITY_TYPES as readonly string[]).includes(type)) return null;

    return { type, id };
};

/**
 * Parses an entity-refs string (e.g. "npc:1,npc:2,pc:5")
 */
export const parseEntityRefs = (refs: string | null): EntityRef[] => {
    if (!refs) return [];
    return refs.split(',')
        .map(s => s.trim())
        .filter(s => s.length > 0)
        .map(parseEntityRef)
        .filter((r): r is EntityRef => r !== null);
};

/**
 * Builds an entity-refs string from an array
 */
export const serializeEntityRefs = (refs: EntityRef[]): string => {
    return refs.map(r => createEntityRef(r.type, r.id)).join(',');
};

/**
 * Filtra entity refs per tipo
 */
export const filterEntityRefsByType = (refs: EntityRef[], type: EntityType): number[] => {
    return refs.filter(r => r.type === type).map(r => r.id);
};

// --- LIKE ESCAPING ---

/**
 * Escapes the LIKE metacharacters (`%`, `_`, `\`) — ALWAYS use with `ESCAPE '\'`.
 *
 * It existed four times: here in spirit, in `RecordingRepository`, in
 * `KnowledgeRepository` and inline in `repositories/shared.ts`. Three escaped
 * the backslash and the fourth — the exported one in `api/common/sorting.ts`,
 * which nothing ever imported — did not, so a term carrying a backslash would
 * have matched by accident. One copy is the only way that stays fixed.
 */
export const escapeLike = (term: string): string => term.replace(/[\\%_]/g, char => `\\${char}`);

/** `escapeLike` wrapped in the `%…%` a contains-search binds. */
export const likePattern = (term: string): string => `%${escapeLike(term)}%`;

// --- FUZZY MATCHING & HELPERS ---

export const levenshteinDistance = (a: string, b: string): number => {
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) == a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1)
                );
            }
        }
    }
    return matrix[b.length][a.length];
};

export const calculateSimilarity = (a: string, b: string): number => {
    const longer = a.length > b.length ? a : b;
    const shorter = a.length > b.length ? b : a;
    if (longer.length === 0) return 1.0;
    return (longer.length - levenshteinDistance(longer, shorter)) / parseFloat(String(longer.length));
};

export const cleanQuestTitle = (title: string): string => {
    return title.replace(/\s*\[(COMPLETED|FAILED|OPEN|SUCCEEDED|DONE)\]\s*$/i, '').trim();
};

export const mergeJsonArrays = (json1: string | null, json2: string | null): string | null => {
    // A side that fails to parse is dropped from the merge, which is how a merge
    // loses data without saying so: `parseStoredJsonArray` counts and logs it.
    const arr1 = parseStoredJsonArray<string>(json1, 'mergeJsonArrays.left');
    const arr2 = parseStoredJsonArray<string>(json2, 'mergeJsonArrays.right');

    const set = new Set([...arr1, ...arr2]);
    return JSON.stringify(Array.from(set));
};

