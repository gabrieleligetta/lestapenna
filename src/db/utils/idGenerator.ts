import { db } from '../client';

/**
 * Generates a unique 5-character alphanumeric ID for an entity in a table.
 *
 * The uniqueness probe is case-insensitive (`lower(short_id)`) to match the
 * per-campaign unique index and `getByShortId`'s lookup semantics. The probe is
 * global across the table (stricter than the per-campaign index): it is an
 * optimistic fast path only — the DB unique index is the actual guarantee, and
 * `withShortIdRetry` recovers the near-impossible race where two concurrent
 * writers pass the probe and then collide on insert.
 *
 * @param table The database table name
 * @returns A unique 5-character string
 */
export function generateShortId(table: string): string {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789'; // No 'i', 'l', 'o', '1', '0' for clarity
    let shortId = '';

    while (true) {
        shortId = '';
        for (let i = 0; i < 5; i++) {
            shortId += chars.charAt(Math.floor(Math.random() * chars.length));
        }

        // Check uniqueness (case-insensitive, matching the unique index + lookup)
        const existing = db.prepare(`SELECT count(*) as count FROM ${table} WHERE lower(short_id) = ?`).get(shortId) as { count: number };
        if (existing.count === 0) {
            break;
        }
    }

    return shortId;
}

/**
 * Runs `run(shortId)` with a freshly generated short_id, retrying on a unique
 * constraint violation. The per-campaign unique index on `(campaign_id,
 * lower(short_id))` is the guarantee that no duplicate short_id can ever be
 * committed; this helper is the recovery path for the once-in-28.6M race where
 * two concurrent writers both pass `generateShortId`'s optimistic probe and then
 * collide on the insert.
 *
 * Returns the short_id that was used, so callers can log/return it.
 *
 * @param table The database table name (for `generateShortId`)
 * @param run Inserts the row with the given short_id; should throw on conflict
 * @param attempts Max regenerations on SQLITE_CONSTRAINT_UNIQUE before rethrowing
 */
export function withShortIdRetry(
    table: string,
    run: (shortId: string) => unknown,
    attempts = 5
): string {
    for (let i = 0; ; i++) {
        const shortId = generateShortId(table);
        try {
            run(shortId);
            return shortId;
        } catch (e: any) {
            if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' && i < attempts) continue;
            throw e;
        }
    }
}