/**
 * What has to follow an entity when it is renamed.
 *
 * Deleting an entity already drags everything that names it along (`entityDeletion.ts`).
 * Renaming one did not: the repositories move the row and its history, and everything the
 * RAG holds keeps the old name — the card the Bard answers from, and the place columns on
 * the memory fragments.
 *
 * Measured in production. «Pestum | Livelli di Superficie» was renamed to «Pestum | Sala
 * Degenze con cratere»: the atlas moved, and six fragments plus the official card stayed
 * behind, pointing at a place that no longer exists. Nothing reported it, because nothing
 * was looking.
 *
 * The rebuild costs no model call. A rename changes the name, not the words, so the card is
 * written again from the description already stored.
 */

import { db, knowledgeRepository } from '../db';
import { reembedFragments } from './ragVectors';
import { ENTITY_GRAPH, columnExists, type FamilySpec, type GraphFamily } from './entityGraph';
import { ENTITY_DELETE_SPECS, type CrudEntityType, type CrudRow } from './entityDeletion';
import { logger } from '../utils/logger';

const log = logger('Rename');

export interface EntityRenameReport {
    /** Stale official cards removed, keyed on the name the entity no longer has. */
    cards_removed: number;
    /** Memory fragments whose place columns were moved to the new name. */
    fragments_repointed: number;
    /** `[ENTITIES: …]` mentions rewritten, where the name sat frozen beside the short id. */
    mentions_renamed: number;
    /**
     * Vectors recomputed for those rewritten fragments.
     *
     * Below `mentions_renamed` means the words moved and their embeddings did not: the
     * lexical half of the search still finds them, because a trigger keeps FTS in step with
     * `content`, and only the semantic half quietly answers from words that are gone. That
     * is why it is counted apart from the rewriting rather than assumed to follow it.
     */
    vectors_recomputed: number;
    /** Rows in other tables that wrote this entity's name down and now write the new one. */
    holders_repointed: number;
    /** True when the entity's own card was written again under the new name. */
    card_rebuilt: boolean;
}

const empty = (): EntityRenameReport => ({
    cards_removed: 0,
    fragments_repointed: 0,
    mentions_renamed: 0,
    vectors_recomputed: 0,
    holders_repointed: 0,
    card_rebuilt: false,
});

/**
 * The name frozen next to the short id, brought up to date.
 *
 * Ingestion stamps every chunk with `[ENTITIES: Vierre [#tncte], …]` so that searching for a
 * name finds the scene. The id is stable and the name is not, so a rename leaves the memory
 * reading «Vier [#tncte]» — right id, wrong person to anybody reading it, including the Bard
 * when it quotes the line back.
 *
 * The id is what makes this safe: the token replaced is the whole `Name [#id]` pair, so a
 * name that happens to be a prefix of another cannot be caught by it, and prose that merely
 * mentions the old name is left exactly as the table said it.
 *
 * The ids differ only in a merge, where the loser's mentions become the survivor's.
 */
function renameFrozenMentions(
    campaignId: number,
    from: string,
    to: string,
    fromShortId: string,
    toShortId: string,
): number[] {
    if (!fromShortId || !toShortId || !from || from === to) return [];
    const was = `${from} [#${fromShortId}]`;
    const now = `${to} [#${toShortId}]`;

    // The ids first: after the replace there is no way left to find which rows moved, and
    // the ones that moved are exactly the ones whose vector no longer describes them.
    const touched = (db.prepare(
        'SELECT id FROM knowledge_fragments WHERE campaign_id = ? AND instr(content, ?) > 0',
    ).all(campaignId, was) as Array<{ id: number }>).map(row => row.id);
    if (touched.length === 0) return [];

    db.prepare(`
        UPDATE knowledge_fragments SET content = replace(content, ?, ?)
        WHERE campaign_id = ? AND instr(content, ?) > 0
    `).run(was, now, campaignId, was);
    return touched;
}

/** Whether `table.column` is declared as a foreign key to `parent`. */
const referencesTable = (table: string, column: string, parent: string): boolean =>
    (db.prepare(`SELECT "from", "table" FROM pragma_foreign_key_list('${table}')`).all() as Array<{ from: string; table: string }>)
        .some(key => key.from === column && key.table === parent);

/**
 * The column tying a row to its campaign. `campaigns` is the campaign, so its own key serves.
 * Anything else cannot be narrowed, and an unnarrowed rename would reach across tables.
 */
const scopeColumn = (table: string): string | null =>
    table === 'campaigns' ? 'id' : (columnExists(table, 'campaign_id') ? 'campaign_id' : null);

/**
 * Every other row that wrote this entity's name down, brought onto the new one.
 *
 * `entityGraph.ts` declares them, and its own docstring promises two consumers walking that
 * declaration: the rename that repairs and the coherence check that verifies. Only the second
 * ever did. Each repository repointed its own primary history by hand instead, so the three
 * that never got round to it renamed the entity and left the journal behind — inventory and
 * bestiary recoverably, since those rows carry an `entity_id`, and player characters not at
 * all: `character_history` has no reference column, the alignment is aggregated by name, and
 * the biography looks its raw material up by name. A renamed player character therefore lost
 * its past, its two alignment bars and its bio in one go, silently.
 *
 * What is deliberately NOT moved is carried by the declaration itself:
 *   - `frozen` — a recording froze the place and the character the table had declared while
 *     it was running. That is the point of it; rewriting it would falsify a minute book.
 *   - `transient` — written, consumed and deleted in one flush. A stale name heals by itself.
 *   - `json`, and `knowledge_fragments` at large — handled by the caller instead, element by
 *     element and pair by pair, because a text replace inside a JSON array once turned a
 *     neighbouring «Viero» into «Vierreo».
 *   - a holder shaped differently from the entity's own name that does not declare how it
 *     spells it (`spell`): comparing it column by column would compare different things.
 *   - a holder with no way back to a campaign and no foreign key to the entity, because a
 *     rename by name that cannot be narrowed would reach into another campaign. With the key
 *     (`campaign_media_subject` since migration 1004) the id is narrow enough by itself.
 *
 * Where the reference beside the name is a declared foreign key to the entity, the row is
 * found by it — that is what the key is for, and it reaches the rows whose name had already
 * drifted, like the NPCs last seen at a place renamed before the key existed. Rows with no
 * reference yet are still found by the OLD name, and receive the reference. Elsewhere only
 * the old name finds a row: a row whose name drifted for some earlier reason, with nothing
 * to prove what it meant, is a decision for a human, and `db:coherence` lists those.
 */
function repointHolders(
    campaignId: number,
    graph: FamilySpec,
    before: CrudRow,
    after: CrudRow,
): { moved: number; touched: Record<string, number>; skipped: Record<string, string> } {
    const touched: Record<string, number> = {};
    const skipped: Record<string, string> = {};
    const from = graph.nameColumns.map(column => String(before[column] ?? ''));
    const to = graph.nameColumns.map(column => String(after[column] ?? ''));
    if (from.some(value => !value) || to.some(value => !value)) {
        return { moved: 0, touched, skipped: { '*': 'the name is empty on one side' } };
    }

    let moved = 0;
    db.transaction(() => {
        for (const holder of graph.holders) {
            // Every reason to leave a holder alone is recorded rather than silently taken:
            // «nothing moved» and «nothing was looked at» read the same in a log that only
            // counts, and telling them apart is the whole difference between a working
            // cascade and one that has quietly stopped covering a table.
            const at = `${holder.table}.${holder.columns.join('+')}`;
            if (holder.frozen) { skipped[at] = 'frozen: a minute book of what was declared then'; continue; }
            if (holder.transient) { skipped[at] = 'transient: consumed and deleted, heals by itself'; continue; }
            if (holder.json || holder.table === 'knowledge_fragments') {
                skipped[at] = 'handled by the memory pass, element by element';
                continue;
            }
            const fromValues = holder.spell ? holder.spell(before) : from;
            const toValues = holder.spell ? holder.spell(after) : to;
            if (holder.columns.length !== fromValues.length) {
                skipped[at] = 'shaped differently from the entity name; not comparable';
                continue;
            }
            if (!holder.columns.every(column => columnExists(holder.table, column))) {
                skipped[at] = 'column not present in this database';
                continue;
            }
            // An id is campaign-specific by itself; a name is not, and must be narrowed.
            const scope = scopeColumn(holder.table);
            const byId = holder.ref !== undefined && after.id != null
                && referencesTable(holder.table, holder.ref, graph.table);
            if (!scope && !byId) { skipped[at] = 'no route back to a campaign; refusing an unscoped write'; continue; }

            const byName = holder.columns.map(column => `lower(${column}) = lower(?)`).join(' AND ');
            const sets = holder.columns.map(column => `${column} = ?`);
            const params: unknown[] = [...toValues];
            const conditions: string[] = [];
            if (byId) {
                sets.push(`${holder.ref} = ?`);
                params.push(after.id, before.id ?? after.id, after.id);
                if (scope) {
                    params.push(...fromValues);
                    conditions.push(`(${holder.ref} IN (?, ?) OR (${holder.ref} IS NULL AND ${byName}))`);
                } else {
                    conditions.push(`${holder.ref} IN (?, ?)`);
                }
                // Only rows that change: a repository may already have moved its own history.
                conditions.push(`(${[...holder.columns, holder.ref].map(column => `${column} IS NOT ?`).join(' OR ')})`);
                params.push(...toValues, after.id);
            } else {
                params.push(...fromValues);
                conditions.push(byName);
            }
            if (scope) {
                conditions.push(`${scope} = ?`);
                params.push(campaignId);
            }
            if (holder.where && columnExists(holder.table, holder.where.column)) {
                conditions.push(`${holder.where.column} = ?`);
                params.push(holder.where.value);
            }

            const changes = db.prepare(`
                UPDATE ${holder.table}
                SET ${sets.join(', ')}
                WHERE ${conditions.join(' AND ')}
            `).run(...params).changes;
            if (changes > 0) touched[at] = changes;
            moved += changes;
        }
    })();
    return { moved, touched, skipped };
}

/** The place an atlas row names, as the RAG columns spell it. */
const place = (row: CrudRow) => ({
    macro: String(row.macro_location ?? ''),
    micro: String(row.micro_location ?? ''),
});

/**
 * Moves the RAG onto the entity's new name.
 *
 * The stale card goes first and is keyed on the **old** row, because that is the only key
 * that still finds it. What replaces it is built from what is stored, so a rename never
 * spends and never waits for a provider.
 */
export async function renameEntityCascade(
    campaignId: number,
    entityType: GraphFamily,
    before: CrudRow,
    after: CrudRow,
): Promise<EntityRenameReport> {
    const graph = ENTITY_GRAPH[entityType];
    const label = (row: CrudRow) => graph.nameColumns.map(column => String(row[column] ?? '')).join(' | ');
    if (label(before) === label(after)) return empty();

    const report = empty();

    /*
     * The stale card first: by its ref, or by the **old** row's header for a card written
     * before cards carried one. Characters are not a CRUD family and have no delete spec, so their
     * card is simply written again below — it is addressed by name, which is exactly the
     * reason it had to be rewritten in the first place.
     */
    const spec = ENTITY_DELETE_SPECS[entityType as CrudEntityType];
    if (spec) {
        report.cards_removed = knowledgeRepository.deleteEntityCards(campaignId, spec.fragmentQuery(before));
    }

    // The database side, before the memory: everything that holds the name in a column of
    // its own, moved in one transaction — and a line naming each table it reached, because
    // «two rows moved» does not say which two tables were even looked at.
    const holders = repointHolders(campaignId, graph, before, after);
    report.holders_repointed = holders.moved;
    log.debug(`${label(before)}: holders`, { touched: holders.touched, skipped: holders.skipped });

    if (entityType === 'locations') {
        const from = place(before);
        const to = place(after);
        report.fragments_repointed = db.prepare(`
            UPDATE knowledge_fragments SET macro_location = ?, micro_location = ?
            WHERE campaign_id = ?
              AND (location_id = ? OR (location_id IS NULL AND macro_location = ? AND micro_location = ?))
        `).run(to.macro, to.micro, campaignId, after.id, from.macro, from.micro).changes;
    }

    /*
     * `associated_npcs` is the other place a name is written rather than referenced, and it
     * is not only NPCs that live in it: a faction, a monster and a player character are all
     * ingested with their own name in that list, and a PC's card is found by nothing else.
     */
    if (graph.holders.some(holder => holder.json)
        || entityType === 'characters' || entityType === 'factions' || entityType === 'bestiary') {
        report.fragments_repointed += knowledgeRepository.renameAssociatedNpc(
            campaignId, label(before), label(after),
        );
    }

    const rewritten = renameFrozenMentions(
        campaignId, label(before), label(after),
        String(before.short_id || after.short_id || ''), String(after.short_id ?? ''),
    );
    report.mentions_renamed = rewritten.length;
    report.vectors_recomputed = await reembedFragments(campaignId, rewritten);

    // Written again from what is stored: a rename changes the name, not the words, so no
    // model is asked anything and nothing waits for a provider.
    try {
        report.card_rebuilt = graph.rebuildCard ? await graph.rebuildCard(campaignId, after) : false;
    } catch (error) {
        // The row and its references have already moved. Leave its dirty flag for the sweep
        // and report the saved rename as a success instead of inviting a duplicate retry.
        log.warn(`${label(after)}: card not rebuilt after rename`, { campaignId, family: entityType, reason: String(error) });
    }

    /*
     * Say what was done, because until now nothing did.
     *
     * A single rename moves history rows, rewrites lists inside JSON arrays, rewrites stamped
     * mentions inside the prose, buys an embedding for each of those fragments and writes the
     * card again — and every caller of this function reads `card_rebuilt` and discards the
     * rest, so all of that left one line in the log, from the ingest, about the card. This
     * whole family of defects — a place renamed and its card left behind, a paladin spelled
     * three ways, a player character's journal stranded — survived as long as it did because
     * the work was invisible whether it happened or not.
     */
    log.info(`${label(before)} → ${label(after)}`, {
        campaignId, family: entityType, ...report, tables: Object.keys(holders.touched).join(', ') || 'none',
    });
    if (report.mentions_renamed > report.vectors_recomputed) {
        // The words moved and their vectors did not. Nothing else reports this: FTS is kept
        // in step by a trigger, so the fragment is still found by name and only the semantic
        // half answers from text that is gone. `npm run rag:reindex` is the way back.
        log.warn(
            `${report.mentions_renamed - report.vectors_recomputed} fragments now hold words their vector does not describe`,
            { campaignId, family: entityType, name: label(after) },
        );
    }

    return report;
}
