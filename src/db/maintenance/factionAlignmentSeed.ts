import { db } from '../client';
import { factionRepository } from '../repositories/FactionRepository';
import { computeFactionAlignment } from '../repositories/shared';

/**
 * Turns the starting alignment label of factions created before the label
 * became an event into that event, once per faction, then recomputes every
 * such faction — which also brings in its members' actions, read live since
 * the same release.
 *
 * The party is skipped: its label has always been derived from its own
 * «Allineamento Party» events, so it is not a starting point.
 */
export function seedFactionAlignments(): void {
    const rows = db.prepare(`
        SELECT id, campaign_id, name, is_party, alignment_moral, alignment_ethical, first_session_id
        FROM factions WHERE alignment_seeded = 0
    `).all() as Array<{
        id: number; campaign_id: number; name: string; is_party: number;
        alignment_moral: string | null; alignment_ethical: string | null; first_session_id: string | null;
    }>;
    if (rows.length === 0) {
        realignDriftedFactions();
        return;
    }

    let seeded = 0;
    db.transaction(() => {
        for (const row of rows) {
            if (!row.is_party && factionRepository.seedInitialAlignment(
                row.id, row.alignment_moral, row.alignment_ethical, row.first_session_id)) {
                seeded++;
            } else {
                // seedInitialAlignment recomputes through addFactionEvent; the
                // others still need the new formula applied once.
                factionRepository.recomputeAlignments(row.campaign_id, [row.id]);
            }
            db.prepare(`UPDATE factions SET alignment_seeded = 1 WHERE id = ?`).run(row.id);
        }
    })();
    console.log(`[DB] Faction alignment seed: ${seeded} starting labels recorded, ${rows.length} factions recomputed.`);
    realignDriftedFactions();
}

/**
 * Recomputes the factions whose stored score no longer matches the rule —
 * after a release that changes what counts, or a hand edit to the database.
 * Only those: a recompute raises the RAG flag, and doing it for every faction
 * at every boot would have the hourly sweep rewrite cards that did not change.
 */
export function realignDriftedFactions(): void {
    const factions = db.prepare(`SELECT id, campaign_id, name, moral_score, ethical_score FROM factions`).all() as Array<{
        id: number; campaign_id: number; name: string; moral_score: number | null; ethical_score: number | null;
    }>;
    let realigned = 0;
    db.transaction(() => {
        for (const faction of factions) {
            const scores = computeFactionAlignment(faction.campaign_id, faction.id);
            if (scores.moralScore === (faction.moral_score ?? 0) && scores.ethicalScore === (faction.ethical_score ?? 0)) continue;
            factionRepository.recomputeAlignments(faction.campaign_id, [faction.id]);
            realigned++;
        }
    })();
    if (realigned > 0) console.log(`[DB] Faction alignment: ${realigned} factions realigned to their events and members.`);
}
