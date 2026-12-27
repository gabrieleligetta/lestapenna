/**
 * One-shot: take the wrong place off the memory fragments, and put the right one where there
 * is one.
 *
 *   npm run rag:repair-places                        # dry run: says what it would change
 *   npm run rag:repair-places -- --campaign 2        # one campaign
 *   npm run rag:repair-places -- --campaign 2 --apply
 *
 * Point it at a copy first: `DB_PATH=data/copy.db npm run rag:repair-places`.
 *
 * **Why.** Until 2026-09-13 ingestion stamped `location_updates[0]` — the first place act
 * one described — onto every chunk of the evening, including the ones three hours and two
 * rooms later. That column is not decoration: `rag/search.ts` adds a ranking bonus to a
 * fragment whose place matches where the party is standing now, so a place that is wrong for
 * most of the session is a boost fired on the wrong scenes, which is worse than no boost.
 *
 * The evening's real cut is in `location_history`, written by the places pass. One place in
 * it, one answer. More than one, and no fragment of that evening can say which — so the
 * honest column is `NULL`, until a chunk can name its own act.
 *
 * **It costs nothing.** Only metadata moves; the indexed text is untouched, so every stored
 * vector still describes exactly its stored content and nothing is re-embedded.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { sessionPlaceTimeline } from '../db';

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

const show = (macro: string | null, micro: string | null) =>
    macro || micro ? `${macro ?? '—'} | ${micro ?? '—'}` : '(nessuno)';

/**
 * The kinds that were written into the place column, exhaustively.
 *
 * `ingestGenericEvent` and `ingestEntitySnapshot` took a `microLoc` argument and not one
 * caller ever passed a place into it — every one passed what kind of thing was being written.
 * The parameter is gone now; these are the values it left behind, and they are matched
 * exactly rather than by shape, because a real place could be called anything.
 */
const KIND_MARKERS = [
    'ARTIFACT', 'ATLAS', 'BESTIARY', 'BIOGRAPHY', 'DOSSIER', 'FACTION',
    'INVENTORY', 'LOOT', 'PARTY', 'QUEST', 'SESSION_LOG', 'WORLD',
];

/** Takes the kind out of the place column, wherever it is — cards included. */
function clearKindMarkers(campaignId: number): number {
    const where = `campaign_id = ? AND micro_location IN (${KIND_MARKERS.map(() => '?').join(',')})`;
    const found = db.prepare(`SELECT COUNT(*) AS n FROM knowledge_fragments WHERE ${where}`)
        .get(campaignId, ...KIND_MARKERS) as { n: number };
    if (found.n > 0 && APPLY) {
        db.prepare(`UPDATE knowledge_fragments SET micro_location = NULL WHERE ${where}`)
            .run(campaignId, ...KIND_MARKERS);
    }
    return found.n;
}

function repairCampaign(campaignId: number): void {
    // Only real sessions: a card's `session_id` is a marker like `DOSSIER_UPDATE`, and a
    // card's place is about its subject, not about an evening.
    const sessions = db.prepare(`
        SELECT DISTINCT k.session_id AS id
        FROM knowledge_fragments k JOIN sessions s ON s.session_id = k.session_id
        WHERE k.campaign_id = ? ORDER BY k.session_id
    `).all(campaignId) as Array<{ id: string }>;

    const update = db.prepare(`
        UPDATE knowledge_fragments SET macro_location = ?, micro_location = ?
        WHERE campaign_id = ? AND session_id = ?
    `);

    let changed = 0;
    let cleared = 0;
    let corrected = 0;
    console.log(`\n=== campagna ${campaignId}: ${sessions.length} sessioni con frammenti ===`);

    for (const session of sessions) {
        const distinct = [...new Map(
            sessionPlaceTimeline(session.id).map(place => [`${place.macro ?? ''}|${place.micro ?? ''}`, place]),
        ).values()];
        const macro = distinct.length === 1 ? distinct[0].macro || null : null;
        const micro = distinct.length === 1 ? distinct[0].micro || null : null;

        const stale = db.prepare(`
            SELECT COUNT(*) AS n FROM knowledge_fragments
            WHERE campaign_id = ? AND session_id = ?
              AND (COALESCE(macro_location, '') <> COALESCE(?, '') OR COALESCE(micro_location, '') <> COALESCE(?, ''))
        `).get(campaignId, session.id, macro, micro) as { n: number };
        if (stale.n === 0) continue;

        const current = db.prepare(`
            SELECT macro_location AS macro, micro_location AS micro FROM knowledge_fragments
            WHERE campaign_id = ? AND session_id = ? LIMIT 1
        `).get(campaignId, session.id) as { macro: string | null; micro: string | null };

        changed += stale.n;
        if (macro || micro) corrected += stale.n; else cleared += stale.n;
        console.log(
            `  ${String(stale.n).padStart(4)}  ${session.id}  ${show(current.macro, current.micro)} ` +
            `→ ${show(macro, micro)}   (${distinct.length} luoghi nella serata)`,
        );
        if (APPLY) update.run(macro, micro, campaignId, session.id);
    }

    const markers = clearKindMarkers(campaignId);

    console.log(`\n${changed} frammenti: ${cleared} azzerati, ${corrected} corretti.`);
    if (markers > 0) console.log(`${markers} frammenti portavano un tipo al posto del luogo.`);
    if ((changed > 0 || markers > 0) && !APPLY) console.log('(dry run — rilancia con --apply per scrivere)');
}

initDatabase();
const campaigns = CAMPAIGN !== null
    ? [CAMPAIGN]
    : (db.prepare('SELECT id FROM campaigns ORDER BY id').all() as Array<{ id: number }>).map(row => row.id);
for (const campaignId of campaigns) repairCampaign(campaignId);
