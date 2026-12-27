/**
 * One number per session, per campaign.
 *
 * The number is what the table calls a session out loud ("session 12"), it is
 * printed on the recap, the email and the journal, and the RAG quotes it back.
 * Two sessions sharing one is not a cosmetic clash: every later reference is
 * ambiguous, and the auto-assignment — which takes MAX + 1 — hands the same
 * number out twice more the moment it is not sure which row is the real 12.
 *
 * The unique index in `initDatabase` is what actually enforces it, and this pass
 * runs just before it is created, exactly like `dedupeShortIds`: a database that
 * already holds a duplicate would make `CREATE UNIQUE INDEX` throw at boot.
 *
 * Repair rule: the session that happened first keeps the contested number, and
 * the others are pushed to the end of the campaign's numbering. Nothing is ever
 * cleared — a session without a number would silently disappear from the
 * chronicle, which is worse than one whose number moved.
 */

import { db } from '../client';

export function dedupeSessionNumbers(): void {
    db.transaction(() => {
        const groups = db.prepare(`
            SELECT campaign_id, session_number, COUNT(*) AS cnt
            FROM sessions
            WHERE session_number IS NOT NULL AND campaign_id IS NOT NULL
            GROUP BY campaign_id, session_number
            HAVING COUNT(*) > 1
        `).all() as { campaign_id: number; session_number: number }[];

        if (groups.length === 0) return;

        const update = db.prepare('UPDATE sessions SET session_number = ? WHERE session_id = ?');
        let repaired = 0;

        for (const group of groups) {
            const rows = db.prepare(`
                SELECT s.session_id
                FROM sessions s
                WHERE s.campaign_id = ? AND s.session_number = ?
                ORDER BY COALESCE(
                    (SELECT MIN(r.timestamp) FROM recordings r WHERE r.session_id = s.session_id),
                    9223372036854775807
                ) ASC, s.session_id ASC
            `).all(group.campaign_id, group.session_number) as { session_id: string }[];

            // rows[0] keeps the number; the rest go to the tail, one at a time so
            // that the MAX below sees each reassignment.
            for (const row of rows.slice(1)) {
                const max = db.prepare(`SELECT MAX(session_number) AS n FROM sessions WHERE campaign_id = ?`)
                    .get(group.campaign_id) as { n: number | null };
                const moved = (max.n || 0) + 1;
                update.run(moved, row.session_id);
                console.warn(
                    `[DB] 🔧 Session ${row.session_id} shared number ${group.session_number} `
                    + `in campaign ${group.campaign_id}: moved to ${moved}`,
                );
                repaired++;
            }
        }

        db.prepare(`UPDATE campaigns SET last_session_number = MAX(
            COALESCE(last_session_number, 0),
            COALESCE((SELECT MAX(session_number) FROM sessions WHERE sessions.campaign_id = campaigns.id), 0))`)
            .run();

        console.log(`[DB] 🔧 Repaired ${repaired} duplicate session number(s)`);
    })();
}
