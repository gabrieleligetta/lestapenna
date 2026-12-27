/**
 * One-shot: the rows written before the code went id-first, brought in line with it.
 *
 *   npm run db:align-legacy            # dry run: what would change, row by row
 *   npm run db:align-legacy -- --apply
 *
 * Two kinds of row. What the data itself proves: a score recomputed from its own history, a
 * copy of a name read from the row its key points at, a key whose exact name matches exactly one
 * row, a card whose entity is gone. And what the DM decided, one row at a time, because a name
 * that merely resembles another is not proof on this data (`repair-dangling-names.ts`): each of
 * those says what the row must still say (`was`), and is refused if it says anything else.
 * Gran Visir, Gloxina and Firnen stay unkeyed: the DM left them.
 *
 * `rag_sync_needed` is left alone on purpose: raising it would buy a biography from a model for
 * a number that is not on the card. Running it twice changes nothing the second time.
 */
import fs from 'fs';
import path from 'path';
import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { ENTITY_FAMILIES, type EntityFamily } from '../db/entityFamilies';
import { knowledgeRepository } from '../db/repositories/KnowledgeRepository';
import { locationRepository } from '../db/repositories/LocationRepository';
import { clearDirty, computeAlignmentFromHistory, findByName } from '../db/repositories/shared';

export interface AlignmentStep {
    what: string;
    apply(): void;
}

const all = <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[];

/** Scores and labels as the history says today: older ones follow a retired formula. */
function staleScores(): AlignmentStep[] {
    return (['npcs', 'characters'] as const).flatMap((family) => {
        const { table, nameColumns: [name] } = ENTITY_FAMILIES[family];
        return all<Record<string, any>>(`SELECT * FROM ${table}`).flatMap((row) => {
            const now = computeAlignmentFromHistory(family, row.id);
            const stored = [row.moral_score, row.ethical_score, row.alignment_moral, row.alignment_ethical];
            const computed = [now.moralScore, now.ethicalScore, now.moralLabel, now.ethicalLabel];
            if (stored.every((value, index) => value === computed[index])) return [];
            return [{
                what: `${table} #${row.id} «${row[name]}»: ${JSON.stringify(stored)} → ${JSON.stringify(computed)}`,
                apply: () => db.prepare(`UPDATE ${table} SET moral_score = ?, ethical_score = ?, alignment_moral = ?, alignment_ethical = ? WHERE id = ?`)
                    .run(...computed, row.id),
            }];
        });
    });
}

/** A place copied beside its key that no longer reads like the row the key points at. */
function staleLastSeenCopies(): AlignmentStep[] {
    return all<{ id: number; name: string; was: string; now: string }>(`
        SELECT n.id, n.name, n.last_seen_location was, a.macro_location || ' - ' || a.micro_location now
        FROM npc_dossier n JOIN location_atlas a ON a.id = n.last_seen_location_id
        WHERE n.last_seen_location IS NOT (a.macro_location || ' - ' || a.micro_location)
    `).map((row) => ({
        what: `npc_dossier #${row.id} «${row.name}»: last_seen_location «${row.was}» → «${row.now}»`,
        apply: () => db.prepare('UPDATE npc_dossier SET last_seen_location = ? WHERE id = ?').run(row.now, row.id),
    }));
}

/** A suggestion that was applied, with no key to the quest whose exact title it carries. */
function unkeyedSuggestions(): AlignmentStep[] {
    return all<{ id: number; title: string; quest: number }>(`
        SELECT s.id, s.proposed_title title, MIN(q.id) quest
        FROM quest_lifecycle_suggestions s
        JOIN quests q ON q.campaign_id = s.campaign_id AND lower(q.title) = lower(s.proposed_title)
        WHERE s.quest_id IS NULL
        GROUP BY s.id HAVING COUNT(*) = 1
    `).map((row) => ({
        what: `quest_lifecycle_suggestions #${row.id} «${row.title}»: quest_id → ${row.quest}`,
        apply: () => db.prepare('UPDATE quest_lifecycle_suggestions SET quest_id = ? WHERE id = ?').run(row.quest, row.id),
    }));
}

/** An official card whose reference leads nowhere, and whose entity no row answers to. */
function orphanCards(): AlignmentStep[] {
    return (Object.values(ENTITY_FAMILIES) as EntityFamily[]).flatMap(({ table, ref }) =>
        all<{ id: number; campaign_id: number; ref: string; head: string }>(`
            SELECT f.id, f.campaign_id, e.ref, substr(f.content, 1, 70) head
            FROM knowledge_fragments f JOIN knowledge_fragment_entity e ON e.fragment_id = f.id
            WHERE f.card_kind IS NOT NULL AND e.ref LIKE ?
              AND CAST(substr(e.ref, ?) AS INTEGER) NOT IN (SELECT id FROM ${table})
        `, `${ref}:%`, ref.length + 2).map((card) => ({
            what: `knowledge_fragments #${card.id} (${card.ref}, gone): ${card.head.split('\n')[0]}`,
            apply: () => { knowledgeRepository.deleteFragment(card.campaign_id, card.id); },
        })));
}

const CAMPAIGN = 2;
const LOCANDA = { macro: 'Caelum', micro: 'Locanda di Bartolomeo' };
const LANCIA = { macro: 'Caelum', micro: 'Locanda - La Lancia di Tyr' };
const RIFUGIO = { macro: 'Famine', micro: 'Rifugio della Chiesa' };
const BASTIGLIA = { macro: 'Bellum', micro: 'Bastiglia' };

/** Where the DM says each of these NPCs was last seen. */
const LAST_SEEN: ReadonlyArray<{ id: number; was: string; place: { macro: string; micro: string } }> = [
    { id: 279, was: 'Caelum - Locanda di Bartolomeo', place: LOCANDA },
    { id: 286, was: 'Caelum - Locanda di Bartolomeo', place: LOCANDA },
    { id: 288, was: 'Caelum - Locanda di Bartolomeo', place: LOCANDA },
    { id: 447, was: 'Caelum - Locanda di Bartolomeo', place: LOCANDA },
    { id: 448, was: 'Caelum - Locanda di Bartolomeo', place: LOCANDA },
    { id: 287, was: 'Caelum - La Lancia di Tyr', place: LANCIA },
    { id: 362, was: 'Famine - Rifugio', place: RIFUGIO },
    { id: 363, was: 'Famine - Rifugio / Cattedrale', place: RIFUGIO },
    { id: 368, was: 'Famine - Rifugio / Cattedrale', place: RIFUGIO },
];

/** The two Kings are held by a «Sala del Trono» the atlas never had: they are in the Bastiglia. */
const OWNED_BY_PLACE = [{ id: 52, was: 'Sala del Trono' }, { id: 53, was: 'Sala del Trono' }];

const placeNamed = ({ macro, micro }: { macro: string; micro: string }) =>
    findByName<{ id: number }>('locations', CAMPAIGN, [macro, micro]);

/** The DM's decisions, each one only while its row still says what it said when decided. */
function decisions(): AlignmentStep[] {
    const steps: AlignmentStep[] = [];
    const unmoved = LAST_SEEN.filter(({ id, was }) =>
        db.prepare('SELECT last_seen_location FROM npc_dossier WHERE id = ? AND campaign_id = ? AND last_seen_location_id IS NULL').pluck().get(id, CAMPAIGN) === was);

    if (unmoved.some(({ place }) => place === LOCANDA) && !placeNamed(LOCANDA)) {
        steps.push({
            what: `location_atlas: nuovo luogo «${LOCANDA.macro} - ${LOCANDA.micro}»`,
            // No card and no biography owed: it has no description to write one from.
            apply: () => { clearDirty('locations', locationRepository.createAtlasEntry(CAMPAIGN, LOCANDA.macro, LOCANDA.micro, { description: '' }).id); },
        });
    }
    for (const { id, was, place } of unmoved) {
        if (place !== LOCANDA && !placeNamed(place)) throw new Error(`«${place.macro} - ${place.micro}» is not in the atlas`);
        const label = `${place.macro} - ${place.micro}`;
        steps.push({
            what: `npc_dossier #${id}: last_seen_location «${was}» → «${label}»`,
            apply: () => db.prepare('UPDATE npc_dossier SET last_seen_location = ?, last_seen_location_id = ? WHERE id = ?')
                .run(label, placeNamed(place)!.id, id),
        });
    }
    for (const { id, was } of OWNED_BY_PLACE) {
        const owner = db.prepare(`SELECT owner_name FROM artifacts WHERE id = ? AND campaign_id = ? AND owner_type = 'LOCATION'`).pluck().get(id, CAMPAIGN);
        if (owner !== was) continue;
        steps.push({
            what: `artifacts #${id}: owner_name «${was}» → «${BASTIGLIA.micro}»`,
            apply: () => db.prepare('UPDATE artifacts SET owner_name = ?, owner_location_id = ? WHERE id = ?')
                .run(BASTIGLIA.micro, placeNamed(BASTIGLIA)!.id, id),
        });
    }
    return steps;
}

export function planAlignment(): AlignmentStep[] {
    return [...staleScores(), ...staleLastSeenCopies(), ...unkeyedSuggestions(), ...orphanCards(), ...decisions()];
}

export function applyAlignment(steps: AlignmentStep[]): void {
    db.transaction(() => steps.forEach((step) => step.apply())).immediate();
}

async function main(): Promise<void> {
    initDatabase();
    const steps = planAlignment();
    steps.forEach((step) => console.log(step.what));
    console.log(`${steps.length} righe da allineare.`);
    if (!process.argv.includes('--apply')) {
        console.log('Dry run: nessuna scrittura. Con --apply si scrive davvero.');
        return;
    }
    if (steps.length === 0) return;
    const backups = path.join(path.dirname(db.name), 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const snapshot = path.join(backups, `pre-align-legacy-${Date.now()}.db`);
    await db.backup(snapshot);
    console.log(`Snapshot: ${snapshot}`);
    applyAlignment(steps);
    console.log(`Allineate. Restano: ${planAlignment().length}.`);
}

if (require.main === module) {
    main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
}
