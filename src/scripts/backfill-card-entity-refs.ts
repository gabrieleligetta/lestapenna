/**
 * One-shot: give every official RAG card the typed reference that identifies it.
 *
 *   npm run rag:backfill-card-refs                  # dry run: says what it would fill
 *   npm run rag:backfill-card-refs -- --campaign 2  # one campaign
 *   npm run rag:backfill-card-refs -- --apply       # write
 *
 * Point it at a copy first: `DB_PATH=data/copy.db npm run rag:backfill-card-refs`.
 *
 * **Why.** A card used to be identified only by the prose of its first line, so
 * renaming the entity moved the card and renaming the *format* — the English
 * rewrite of 2026-09-07 — orphaned every card at once. `ingestEntitySnapshot`
 * now stamps `npc:12` on the cards it writes; this fills in the ones written
 * before it did. Until a card has one, `snapshotPredicate` still finds it by
 * header, so nothing breaks while this has not run — it just stays fragile.
 *
 * **It does not re-embed**, and that is the difference from
 * `rag:migrate-headers`: this touches metadata, never the indexed text, so the
 * stored vector still describes exactly the stored content. It costs nothing
 * and can be re-run at will.
 *
 * A card whose entity has been renamed since it was written will not resolve —
 * the header carries the old name and the table carries the new one. Those are
 * counted and named rather than passed over: they keep working by header, and
 * they are the ones a person may want to look at.
 */

import { resolveEntityId } from '../services/entityResolver';
import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { createEntityRef } from '../db/utils';
import type { EntityType } from '../db/types';

import { locationRepository } from '../db/repositories/LocationRepository';
import { questRepository } from '../db/repositories/QuestRepository';
import { artifactRepository } from '../db/repositories/ArtifactRepository';
import { bestiaryRepository } from '../db/repositories/BestiaryRepository';
import { factionRepository } from '../db/repositories/FactionRepository';
import { inventoryRepository } from '../db/repositories/InventoryRepository';
import { characterRepository } from '../db/repositories/CharacterRepository';

/**
 * The subject's name, from a header in either spelling.
 *
 * Deliberately wider than `OFFICIAL_HEADER_RE`: this pass should not depend on
 * `rag:migrate-headers` having run first. Making the reader tolerant is what
 * turns an ordering requirement into a preference — the same reason
 * `extractSnapshotVersions` accepts the Italian timeline heading.
 */
const ANY_CARD_HEADER = /\[\[(?:OFFICIAL|SCHEDA)[^\]:]*:\s*([^\]]+?)\s*\]\]/;

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

/**
 * One resolver per family of card, keyed by the `session_id` marker the family
 * writes. The subject's name comes out of the header; everything else is a
 * lookup the repositories already offer.
 */
const FAMILIES: Record<string, { type: EntityType; resolve: (campaignId: number, name: string) => number | null }> = {
    DOSSIER_UPDATE: {
        type: 'npc',
        // By alias as well as by name, because a rename is exactly what leaves a
        // card behind: the production copy of 2026-09-06 has a card headed
        // «Micia» for the NPC now called «Miccia», which carries `Micia` in its
        // aliases. An alias is recorded intent — somebody wrote it down — so
        // following it is not the same as guessing at a near-miss, which is why
        // nothing here fuzzy-matches.
        resolve: (campaignId, name) => resolveEntityId(campaignId, 'npcs', { names: [name] }),
    },
    ATLAS_UPDATE: {
        type: 'loc',
        /**
         * The atlas header is `<macro> - <micro>`, and either half may itself
         * contain " - ": «Caelum - Locanda - La Lancia di Tyr» is a macro of
         * «Caelum» and a micro of «Locanda - La Lancia di Tyr», and guessing the
         * last separator got it backwards. There is no rule to guess with, so
         * every split is tried and the atlas decides which one exists.
         */
        resolve: (campaignId, name) => {
            for (let at = name.indexOf(' - '); at >= 0; at = name.indexOf(' - ', at + 1)) {
                const place = locationRepository.findAtlasEntryByName(
                    campaignId, name.slice(0, at).trim(), name.slice(at + 3).trim(),
                );
                if (place?.id) return place.id;
            }
            return null;
        },
    },
    QUEST_UPDATE: {
        type: 'quest',
        resolve: (campaignId, name) => questRepository.findQuestByTitle(campaignId, name)?.id ?? null,
    },
    ARTIFACT_UPDATE: {
        type: 'artifact',
        resolve: (campaignId, name) => artifactRepository.findArtifactByName(campaignId, name)?.id ?? null,
    },
    BESTIARY_UPDATE: {
        type: 'monster',
        resolve: (campaignId, name) => bestiaryRepository.findMonsterByName(campaignId, name)?.id ?? null,
    },
    FACTION_UPDATE: {
        type: 'faction',
        resolve: (campaignId, name) => factionRepository.findFactionByName(campaignId, name)?.id ?? null,
    },
    INVENTORY_UPDATE: {
        type: 'item',
        resolve: (campaignId, name) => inventoryRepository.findInventoryItemByName(campaignId, name)?.id ?? null,
    },
    CHARACTER_UPDATE: {
        type: 'pc',
        resolve: (campaignId, name) => characterRepository.findCharacterByName(campaignId, name)?.id ?? null,
    },
};

interface Row {
    id: number;
    campaign_id: number;
    session_id: string;
    content: string;
    associated_entity_ids: string | null;
}

function alreadyHas(row: Row, ref: string): boolean {
    const list = `,${(row.associated_entity_ids ?? '').replace(/\s/g, '')},`;
    return list.includes(`,${ref},`);
}

function main(): void {
    initDatabase();

    const rows = db.prepare(`
        SELECT id, campaign_id, card_kind AS session_id, content, associated_entity_ids
        FROM knowledge_fragments
        WHERE card_kind IN (${Object.keys(FAMILIES).map(() => '?').join(', ')})
        ${CAMPAIGN ? 'AND campaign_id = ?' : ''}
        ORDER BY campaign_id, card_kind, id
    `).all(...Object.keys(FAMILIES), ...(CAMPAIGN ? [CAMPAIGN] : [])) as Row[];

    const writes: Array<{ id: number; refs: string }> = [];
    const unresolved: string[] = [];
    let already = 0;

    for (const row of rows) {
        const family = FAMILIES[row.session_id];
        const name = row.content.match(ANY_CARD_HEADER)?.[1]?.trim();
        if (!name) {
            unresolved.push(`${row.session_id} #${row.id}: no canonical header`);
            continue;
        }

        const id = family.resolve(row.campaign_id, name);
        if (!id) {
            unresolved.push(`${row.session_id} #${row.id}: "${name}" not found`);
            continue;
        }

        const ref = createEntityRef(family.type, id);
        if (alreadyHas(row, ref)) { already++; continue; }

        // Append rather than replace: a card may already carry other references,
        // and this pass is only entitled to add the one it can prove.
        const existing = (row.associated_entity_ids ?? '').split(',').map(s => s.trim()).filter(Boolean);
        writes.push({ id: row.id, refs: [...existing, ref].join(',') });
    }

    console.log(`${rows.length} cards, ${writes.length} to fill, ${already} already referenced, ${unresolved.length} unresolved.`);
    for (const line of unresolved) console.log(`  · ${line}`);

    if (!APPLY) {
        console.log('\nDry run. Re-run with --apply to write.');
        return;
    }

    const update = db.prepare('UPDATE knowledge_fragments SET associated_entity_ids = ? WHERE id = ?');
    db.transaction(() => {
        for (const write of writes) update.run(write.refs, write.id);
    })();
    console.log(`Filled ${writes.length} cards.`);
}

main();
