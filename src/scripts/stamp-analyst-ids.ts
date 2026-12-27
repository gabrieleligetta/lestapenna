/**
 * One-shot: write into every stored analysis the short id of the entities it names.
 *
 *   npm run db:stamp-analyst-ids                 # dry run: says what it would stamp
 *   npm run db:stamp-analyst-ids -- --apply      # snapshot, then writes
 *   node --run db:stamp-analyst-ids:prod -- --apply # inside the production container
 *
 * **Why.** Ingestion now stamps the ids right after it creates the evening's entities
 * (`stampAnalystIds`). Sessions ingested before that carry only the names of whatever was born
 * that night, and the book resolves them by name at every read — which follows the name to
 * whoever holds it *today*. Stamping them now freezes what today's names verifiably mean, so a
 * later rename or a reused name cannot move them. It changes nothing a name cannot already prove:
 * an entry whose name matches no entity stays as it is.
 */

import fs from 'fs';
import path from 'path';
import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { stampAnalystIds } from '../services/entityResolver';

const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
    initDatabase();
    const sessions = db.prepare(`SELECT session_id, session_number, campaign_id, analyst_data FROM sessions
        WHERE campaign_id IS NOT NULL AND analyst_data IS NOT NULL AND length(analyst_data) > 2`)
        .all() as Array<{ session_id: string; session_number: number | null; campaign_id: number; analyst_data: string }>;

    const stamped: Array<{ sessionId: string; analyst: Record<string, unknown> }> = [];
    for (const session of sessions) {
        let analyst: Record<string, unknown>;
        try {
            analyst = JSON.parse(session.analyst_data);
        } catch {
            console.warn(`[stamp] Session ${session.session_id}: analyst_data is not JSON, left alone.`);
            continue;
        }
        const before = session.analyst_data;
        if (!stampAnalystIds(session.campaign_id, analyst)) continue;
        const added = (JSON.stringify(analyst).match(/"id":/g) ?? []).length - (before.match(/"id":/g) ?? []).length;
        console.log(`[stamp] campaign ${session.campaign_id} session ${session.session_number ?? session.session_id}: ${added} ids added or corrected`);
        stamped.push({ sessionId: session.session_id, analyst });
    }
    console.log(`[stamp] ${stamped.length} of ${sessions.length} sessions ${APPLY ? 'to write' : 'would change (dry run)'}.`);
    if (!APPLY || stamped.length === 0) return;

    const backups = path.join(path.dirname(db.name), 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const snapshot = path.join(backups, `pre-stamp-analyst-ids-${Date.now()}.db`);
    await db.backup(snapshot);
    console.log(`[stamp] Snapshot ${snapshot}`);

    const update = db.prepare('UPDATE sessions SET analyst_data = ? WHERE session_id = ?');
    db.transaction(() => {
        for (const { sessionId, analyst } of stamped) update.run(JSON.stringify(analyst), sessionId);
    }).immediate();
    console.log('[stamp] Done.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
