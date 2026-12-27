/**
 * One-shot: recompute every stored alignment score with the current formula.
 *
 *   npm run db:recompute-alignment                 # dry run: prints the labels that would change
 *   npm run db:recompute-alignment -- --apply      # snapshot, then writes
 *   node --run db:recompute-alignment:prod -- --apply # inside the production container
 *
 * **Why.** The score is stored on the entity and recomputed only when one of its events changes, so
 * a change of formula (the average of the weights became their soft-capped sum on 2026-12-02,
 * `computeAggregatedAlignmentScore`) leaves every untouched entity on the old number. This writes
 * the new one, through `recomputeAlignmentForHistory` — the same path an event edited from the web
 * takes, party included — and only where the score differs: that function flags the entity for a
 * RAG card resync, which costs embeddings on the table's key. Reputation is not touched.
 */

import fs from 'fs';
import path from 'path';
import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import {
    AlignmentHistoryTable,
    computeAlignmentFromHistory,
    computeFactionAlignment,
    recomputeAlignmentForHistory,
} from '../db/repositories/shared';

const APPLY = process.argv.includes('--apply');

interface Stored { id: number; campaign_id: number; name: string; moral_score: number; ethical_score: number; alignment_moral: string | null; alignment_ethical: string | null }

const FAMILIES: Array<{ label: string; table: string; name: string; history: AlignmentHistoryTable }> = [
    { label: 'pc', table: 'characters', name: 'character_name', history: 'character_history' },
    { label: 'npc', table: 'npc_dossier', name: 'name', history: 'npc_history' },
    { label: 'faction', table: 'factions', name: 'name', history: 'faction_history' },
];

async function main(): Promise<void> {
    initDatabase();
    const changes: Array<{ campaignId: number; history: AlignmentHistoryTable; id: number }> = [];

    for (const family of FAMILIES) {
        const rows = db.prepare(`SELECT id, campaign_id, ${family.name} AS name, moral_score, ethical_score,
                alignment_moral, alignment_ethical FROM ${family.table} WHERE campaign_id IS NOT NULL`).all() as Stored[];
        for (const row of rows) {
            const next = family.history === 'faction_history'
                ? computeFactionAlignment(row.campaign_id, row.id)
                : computeAlignmentFromHistory(family.history === 'npc_history' ? 'npcs' : 'characters', row.id);
            if (next.moralScore === row.moral_score && next.ethicalScore === row.ethical_score
                && next.moralLabel === row.alignment_moral && next.ethicalLabel === row.alignment_ethical) continue;
            changes.push({ campaignId: row.campaign_id, history: family.history, id: row.id });
            const labelChanged = next.moralLabel !== row.alignment_moral || next.ethicalLabel !== row.alignment_ethical;
            console.log(`[recompute] ${labelChanged ? 'LABEL ' : '      '}campaign ${row.campaign_id} ${family.label} «${row.name}»: `
                + `${row.moral_score}/${row.ethical_score} ${row.alignment_moral} ${row.alignment_ethical} -> `
                + `${next.moralScore}/${next.ethicalScore} ${next.moralLabel} ${next.ethicalLabel}`);
        }
    }

    console.log(`[recompute] ${changes.length} entities ${APPLY ? 'to write' : 'would change (dry run)'}.`);
    if (!APPLY || changes.length === 0) return;

    const backups = path.join(path.dirname(db.name), 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const snapshot = path.join(backups, `pre-recompute-alignment-${Date.now()}.db`);
    await db.backup(snapshot);
    console.log(`[recompute] Snapshot ${snapshot}`);

    db.transaction(() => {
        for (const change of changes) recomputeAlignmentForHistory(change.campaignId, change.history, change.id);
    }).immediate();
    console.log('[recompute] Done.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
