/**
 * Parsing for JSON that this application itself wrote — a SQLite column, a
 * JSONL diagnostic line — as opposed to a model's answer, which is allowed to
 * be malformed and has `safeJsonParse` for that.
 *
 * A row we wrote has no business being unparsable. Where these parses used to
 * sit inside an empty catch, a corrupted value simply disappeared: out of a
 * merge, out of a dossier, out of a RAG search, leaving nothing behind to
 * explain the gap. The value is still dropped — callers degrade exactly the way
 * they did — but the drop is now counted and logged under a fixed tag, so
 * `grep CORRUPT_STORED_JSON` finds every one of them and `/health` reports that
 * it happened at all.
 */

import { logger } from './logger';

const log = logger('StoredJson');

/** The one string every corruption log carries. Grep this. */
export const CORRUPT_STORED_JSON = 'CORRUPT_STORED_JSON';

const counts = new Map<string, number>();
let lastAt: number | null = null;
let lastWhere: string | null = null;

function record(where: string, reason: string, raw: string, ctx?: Record<string, unknown>): void {
    const count = (counts.get(where) ?? 0) + 1;
    counts.set(where, count);
    lastAt = Date.now();
    lastWhere = where;
    // Loud the first time, then every hundredth. One corrupt row read inside a
    // loop over thousands of fragments must not become the entire log file —
    // the counter keeps the true total for /health either way.
    if (count === 1 || count % 100 === 0) {
        log.warn(`${CORRUPT_STORED_JSON} ${where} (#${count}): ${reason}`, {
            ...ctx,
            sample: raw.slice(0, 120),
        });
    }
}

/**
 * Parses a stored JSON value, returning null when it cannot be read.
 *
 * `where` names the column or file it came from (e.g. `recordings.audio_probe`)
 * and is what the counter groups by, so keep it stable and not per-row.
 */
export function parseStoredJson<T>(
    raw: string | null | undefined,
    where: string,
    ctx?: Record<string, unknown>,
): T | null {
    if (raw === null || raw === undefined || raw === '') return null;
    try {
        return JSON.parse(raw) as T;
    } catch (error) {
        record(where, (error as Error).message, raw, ctx);
        return null;
    }
}

/**
 * The same, for a column that is supposed to hold a JSON array.
 *
 * A value that parses into something else is as corrupt as one that does not
 * parse at all, and used to be the shape that crashed on the spread rather than
 * degrading: both now return an empty array and are counted.
 */
export function parseStoredJsonArray<T>(
    raw: string | null | undefined,
    where: string,
    ctx?: Record<string, unknown>,
): T[] {
    const parsed = parseStoredJson<unknown>(raw, where, ctx);
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) {
        record(where, `expected an array, got ${typeof parsed}`, String(raw), ctx);
        return [];
    }
    return parsed as T[];
}

/** What `/health` reports: whether stored JSON has failed to parse, and where. */
export function corruptStoredJsonStats() {
    let total = 0;
    for (const n of counts.values()) total += n;
    return {
        total,
        sites: Object.fromEntries(counts),
        lastAt: lastAt ? new Date(lastAt).toISOString() : null,
        lastWhere,
    };
}

/** Tests only. */
export function resetCorruptStoredJsonStats(): void {
    counts.clear();
    lastAt = null;
    lastWhere = null;
}
