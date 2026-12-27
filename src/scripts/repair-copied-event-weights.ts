/**
 * One-shot: give back to each PC/NPC event the moral/ethical weights the Analyst gave it.
 *
 *   npm run db:repair-event-weights                 # dry run: prints what it would change
 *   npm run db:repair-event-weights -- --apply      # snapshot, then writes
 *   node --run db:repair-event-weights:prod -- --apply # inside the production container
 *
 * **Why.** Until the Validator's answer was matched by ref, it was matched by name: every event of a
 * PC or NPC in one session took the weights of that name's first event. A TRAUMA scored 0 was
 * stored as +2, a -5/+2 act behind a 0/0 first event as 0/0.
 *
 * **What it touches.** A group is the non-manual rows of one owner in one session. It is repaired
 * only when every Analyst entry for that name pairs with a row of the same event type, in order —
 * rows nobody claims, like the dossier's BACKGROUND, are left out — and the pairs carry the bug's
 * signature: at least two, all stored with the Analyst's first entry's weights, while the Analyst's
 * entries differ. A group that does not pair (the Validator skipped or split an event) is printed
 * and left alone. The owners' scores are then recomputed the way an
 * event edited from the web is (`recomputeAlignmentForHistory`), and so are their factions.
 */

import fs from 'fs';
import path from 'path';
import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { recomputeAlignmentForHistory, recomputeFactionsOfMember } from '../db/repositories/shared';
import { clampEventWeight } from '../utils/alignmentUtils';

const APPLY = process.argv.includes('--apply');

const FAMILIES = [
    { table: 'character_history', owner: 'character_id', name: 'character_name', analyst: 'character_growth', member: 'pc' },
    { table: 'npc_history', owner: 'entity_id', name: 'npc_name', analyst: 'npc_events', member: 'npc' },
] as const;

interface Row { id: number; owner: number | null; name: string; type: string; m: number; e: number }
interface Fix { table: string; id: number; m: number; e: number }

function main(): void {
    initDatabase();
    const sessions = db.prepare(`SELECT session_id, session_number, campaign_id, analyst_data FROM sessions
        WHERE campaign_id IS NOT NULL AND analyst_data IS NOT NULL AND length(analyst_data) > 2`)
        .all() as Array<{ session_id: string; session_number: number | null; campaign_id: number; analyst_data: string }>;

    const fixes: Fix[] = [];
    const owners: Array<{ campaignId: number; family: typeof FAMILIES[number]; owner: number }> = [];

    for (const session of sessions) {
        let analyst: Record<string, any>;
        try {
            analyst = JSON.parse(session.analyst_data);
        } catch {
            continue;
        }
        for (const family of FAMILIES) {
            const rows = db.prepare(`SELECT id, ${family.owner} AS owner, ${family.name} AS name,
                    event_type AS type, moral_weight AS m, ethical_weight AS e
                FROM ${family.table} WHERE session_id = ? AND is_manual = 0 ORDER BY id`)
                .all(session.session_id) as Row[];
            const groups = new Map<number, Row[]>();
            for (const row of rows) {
                if (row.owner == null) continue;
                groups.set(row.owner, [...(groups.get(row.owner) ?? []), row]);
            }
            const entries = (Array.isArray(analyst[family.analyst]) ? analyst[family.analyst] : []) as any[];

            for (const [owner, group] of groups) {
                if (group.length < 2) continue;
                const name = group[0].name.trim().toLowerCase();
                const theirs = entries
                    .filter((entry) => String(entry?.name ?? '').trim().toLowerCase() === name)
                    .map((entry) => ({
                        type: String(entry.type ?? ''),
                        m: clampEventWeight(entry.moral_impact),
                        e: clampEventWeight(entry.ethical_impact),
                    }));
                if (theirs.length < 2) continue;
                const first = theirs[0];
                if (!theirs.some((w) => w.m !== first.m || w.e !== first.e)) continue;

                const used = new Set<number>();
                const paired = theirs.map((w) => {
                    const row = group.find((r) => !used.has(r.id) && r.type === w.type);
                    if (row) used.add(row.id);
                    return row;
                });
                const where = `campaign ${session.campaign_id} session ${session.session_number ?? session.session_id} ${family.member} «${group[0].name}»`;
                const analystSays = theirs.map((w) => `${w.type} ${w.m}/${w.e}`).join(', ');
                if (paired.some((row) => !row)) {
                    const stored = group.map((row) => `${row.type} ${row.m}/${row.e}`).join(', ');
                    if (group.every((row) => row.m === first.m && row.e === first.e)) {
                        console.log(`[repair] SKIPPED ${where}: rows [${stored}] do not pair with the Analyst's [${analystSays}]`);
                    }
                    continue;
                }
                const rowsOf = paired as Row[];
                if (!rowsOf.every((row) => row.m === first.m && row.e === first.e)) continue;

                const stored = rowsOf.map((row) => `${row.type} ${row.m}/${row.e}`).join(', ');
                console.log(`[repair] ${where}: [${stored}] -> [${analystSays}]`);
                rowsOf.forEach((row, i) => fixes.push({ table: family.table, id: row.id, m: theirs[i].m, e: theirs[i].e }));
                owners.push({ campaignId: session.campaign_id, family, owner });
            }
        }
    }

    console.log(`[repair] ${fixes.length} rows in ${owners.length} groups ${APPLY ? 'to write' : 'would change (dry run)'}.`);
    if (!APPLY || fixes.length === 0) return;

    const backups = path.join(path.dirname(db.name), 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const snapshot = path.join(backups, `pre-repair-event-weights-${Date.now()}.db`);
    db.backup(snapshot).then(() => {
        console.log(`[repair] Snapshot ${snapshot}`);
        db.transaction(() => {
            for (const fix of fixes) {
                db.prepare(`UPDATE ${fix.table} SET moral_weight = ?, ethical_weight = ? WHERE id = ?`).run(fix.m, fix.e, fix.id);
            }
            for (const { campaignId, family, owner } of owners) {
                const scores = recomputeAlignmentForHistory(campaignId, family.table, owner);
                recomputeFactionsOfMember(campaignId, family.member, owner);
                console.log(`[repair] ${family.member} ${owner}: now ${scores?.moralLabel} ${scores?.ethicalLabel} (M ${scores?.moralScore}, E ${scores?.ethicalScore})`);
            }
        }).immediate();
        console.log('[repair] Done.');
    }).catch((error) => {
        console.error(error);
        process.exit(1);
    });
}

main();
