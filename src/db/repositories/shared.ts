/**
 * Helpers shared between the repositories (functions, not a base class: the 17
 * repos have subtly different shapes and inheritance would force a uniformity
 * that does not exist).
 */

import { db } from '../client';
import { likePattern } from '../utils';
import { ENTITY_FAMILIES, type EntityFamily, type FamilyName } from '../entityFamilies';
import {
    getMoralAlignment,
    getEthicalAlignment,
    computeAggregatedAlignmentScore,
    computeGroupAlignmentScore
} from '../../utils/alignmentUtils';

/**
 * Lookup by short-id (5 chars, leading # tolerated) on any entity table.
 * It used to be re-implemented identically in 8 repositories.
 * `table` must be a static table name, never user input.
 */
export function getByShortId<T>(
    table: string,
    campaignId: number,
    shortId: string,
    opts: { orderBy?: string } = {}
): T | null {
    const cleanId = shortId.trim().replace(/^#/, '').toLowerCase();
    const orderClause = opts.orderBy ? ` ORDER BY ${opts.orderBy}` : '';
    return db.prepare(
        `SELECT * FROM ${table} WHERE campaign_id = ? AND lower(short_id) = ?${orderClause} LIMIT 1`
    ).get(campaignId, cleanId) as T | null;
}

/**
 * The default of every list read. A forgotten limit must mean «all of it», not the first page:
 * these reads feed models and matchers, and a truncated list fails silently — a duplicate that
 * is not seen, a name that is not recognised. Pagination always says its page size.
 */
export const NO_LIMIT = -1;

/**
 * A rename onto a name another entity already has. Renaming is not merging: two records with
 * one name are two records until a person merges them, through the merge flow and its preview.
 */
export class EntityNameConflictError extends Error {
    constructor(readonly family: FamilyName, readonly name: string) {
        super(`${family}: «${name}» already exists`);
    }
}

/** The row with this id in the family's table. */
export function getById<T>(family: FamilyName, id: number): T | null {
    return (db.prepare(`SELECT * FROM ${ENTITY_FAMILIES[family].table} WHERE id = ?`).get(id) as T | undefined) ?? null;
}

/**
 * The row a name designates: the one place a repository matches on a name.
 *
 * A lookup for the boundaries — what a model wrote, what a person typed — never a key. Callers
 * turn the answer into an id and carry the id from there. Exact and case-insensitive; where the
 * name is not unique the family's `nameOrder` decides, else the oldest row answers.
 */
export function findByName<T>(family: FamilyName, campaignId: number, names: readonly string[]): T | null {
    const { table, nameColumns, nameOrder } = ENTITY_FAMILIES[family] as EntityFamily;
    if (names.length !== nameColumns.length || names.some((name) => !name?.trim())) return null;
    const match = nameColumns.map((column) => `lower(${column}) = lower(?)`).join(' AND ');
    return (db.prepare(`SELECT * FROM ${table} WHERE campaign_id = ? AND ${match} ORDER BY ${nameOrder ?? 'id'} LIMIT 1`)
        .get(campaignId, ...names.map((name) => name.trim())) as T | undefined) ?? null;
}

/** Marks the entity as owing its RAG card a rewrite; the hourly sweep reads the flag. */
export function markDirty(family: FamilyName, id: number): void {
    db.prepare(`UPDATE ${ENTITY_FAMILIES[family].table} SET rag_sync_needed = 1 WHERE id = ?`).run(id);
}

/** Lowers the flag once the card is written. Never on a failed write: the flag is the debt. */
export function clearDirty(family: FamilyName, id: number): void {
    db.prepare(`UPDATE ${ENTITY_FAMILIES[family].table} SET rag_sync_needed = 0 WHERE id = ?`).run(id);
}

/** The entity's history, by its key. `orderBy` is a static fragment. */
export function historyOf<T>(family: FamilyName, id: number, orderBy = 'timestamp ASC'): T[] {
    const { table, key } = ENTITY_FAMILIES[family].history;
    return db.prepare(`SELECT * FROM ${table} WHERE ${key} = ? ORDER BY ${orderBy}`).all(id) as T[];
}

/**
 * SQL that reads one of the entity's name columns from its row, for the copy a history row
 * carries: written from the row at insert time, it cannot be spelled differently from it.
 * Binds the entity id once.
 */
export function nameCopy(family: FamilyName, index = 0): string {
    const { table, nameColumns } = ENTITY_FAMILIES[family];
    return `(SELECT ${nameColumns[index]} FROM ${table} WHERE id = ?)`;
}

/**
 * Whether this generated event is already in the entity's history.
 *
 * A replayed finalization (crash resume, $reprocess, $racconta) re-emits the same AI events.
 * The history tables are append-only and the alignment scores are recomputed *from* them, so a
 * duplicate row silently doubles a score. Manual rows are never deduplicated: a human repeating
 * themselves means it.
 */
export function generatedEventExists(
    family: FamilyName,
    id: number,
    sessionId: string | null | undefined,
    description: string,
): boolean {
    if (!sessionId) return false;
    const { table, key } = ENTITY_FAMILIES[family].history;
    return db.prepare(
        `SELECT 1 FROM ${table} WHERE ${key} = ? AND session_id = ? AND description = ? AND is_manual = 0 LIMIT 1`,
    ).get(id, sessionId, description) !== undefined;
}

/**
 * Sort/search/paginate options for the campaign list getters.
 *
 * Every string here is a literal from the call site — a whitelist in
 * api/common/sorting.ts picks which one, but the user's own text only ever
 * arrives as `search.term`, which is bound as a parameter.
 */
export interface ListOptions {
    limit?: number;
    offset?: number;
    /** Literal ORDER BY fragment, e.g. `name ASC`. */
    orderBy?: string;
    search?: { term: string; fields: string[] };
    /** Literal column name plus a bound value, e.g. quests by status. */
    filter?: { column: string; value: string };
}

function buildWhere(opts: ListOptions): { clause: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (opts.search?.term) {
        const pattern = likePattern(opts.search.term);
        const ors = opts.search.fields.map((field) => `${field} LIKE ? ESCAPE '\\'`);
        clauses.push(`(${ors.join(' OR ')})`);
        for (const _ of opts.search.fields) params.push(pattern);
    }
    if (opts.filter) {
        clauses.push(`${opts.filter.column} = ?`);
        params.push(opts.filter.value);
    }

    return { clause: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}

/**
 * The shared body of every campaign list getter.
 *
 * `table`, `columns`, `defaultOrderBy` and the option fragments are static
 * source literals; only search terms and filter values are bound. `groupBy`
 * exists for the bestiary, which collapses duplicate rows by name.
 */
export function listEntities<T>(
    table: string,
    columns: string,
    campaignId: number,
    defaultOrderBy: string,
    opts: ListOptions = {},
    groupBy?: string,
): T[] {
    const { clause, params } = buildWhere(opts);
    const group = groupBy ? ` GROUP BY ${groupBy}` : '';
    return db.prepare(`
        SELECT ${columns} FROM ${table}
        WHERE campaign_id = ?${clause}${group}
        ORDER BY ${opts.orderBy || defaultOrderBy}
        LIMIT ? OFFSET ?
    `).all(campaignId, ...params, opts.limit ?? NO_LIMIT, opts.offset ?? 0) as T[];
}

/**
 * The matching count. Must apply the same filters as listEntities, or a
 * searched list reports the unfiltered total and the pagination footer lies.
 */
export function countEntities(table: string, campaignId: number, opts: ListOptions = {}, groupBy?: string): number {
    const { clause, params } = buildWhere(opts);
    const sql = groupBy
        ? `SELECT COUNT(*) as count FROM (SELECT 1 FROM ${table} WHERE campaign_id = ?${clause} GROUP BY ${groupBy})`
        : `SELECT COUNT(*) as count FROM ${table} WHERE campaign_id = ?${clause}`;
    const row = db.prepare(sql).get(campaignId, ...params) as { count: number };
    return row.count;
}

export interface AlignmentScores {
    moralScore: number;
    ethicalScore: number;
    moralLabel: string;
    ethicalLabel: string;
}

/**
 * Recomputes the alignment scores by aggregating the event weights in the
 * entity's history table. Shared formula (alignmentUtils), identical for NPCs,
 * characters and factions — the query+aggregation block used to be duplicated
 * across the three repositories. `historyTable`/`nameColumn` are static.
 */
export function computeAlignmentFromHistory(family: 'npcs' | 'characters', id: number): AlignmentScores {
    // Factions have their own sources: computeFactionAlignment.
    const { table, key } = ENTITY_FAMILIES[family].history;
    const weights = db.prepare(`
        SELECT moral_weight, ethical_weight FROM ${table}
        WHERE ${key} = ? AND (moral_weight != 0 OR ethical_weight != 0)
    `).all(id) as { moral_weight: number; ethical_weight: number }[];
    return scoresFromWeights(weights);
}

/**
 * Description of the rows the old `updateFactionAlignmentScore` inserted into
 * `faction_history` as a copy of a member's weighted event. Kept on existing
 * databases (nothing is deleted) but never counted.
 */
export const LEGACY_MEMBER_CONTRIBUTION = 'Contributo membro';

function scoresFromWeights(
    weights: { moral_weight: number; ethical_weight: number }[],
    aggregate: (weights: number[]) => number = computeAggregatedAlignmentScore,
): AlignmentScores {
    const moralScore = aggregate(weights.map(w => w.moral_weight));
    const ethicalScore = aggregate(weights.map(w => w.ethical_weight));

    return {
        moralScore,
        ethicalScore,
        moralLabel: getMoralAlignment(moralScore),
        ethicalLabel: getEthicalAlignment(ethicalScore)
    };
}

/** A member's weighted action on behalf of their faction, read from the member's own history. */
export interface FactionMemberContribution {
    id: number;
    source_type: 'npc' | 'pc';
    source_short_id: string | null;
    source_name: string;
    session_id: string | null;
    event_type: string;
    description: string;
    timestamp: number;
    is_manual: number;
    moral_weight: number;
    ethical_weight: number;
}

/**
 * The roles whose conduct *is* the faction's. An ally, an enemy or a prisoner
 * is affiliated with it without acting as it.
 */
export const ALIGNMENT_MEMBER_ROLES = ['LEADER', 'MEMBER'] as const;
const MEMBER_ROLES_SQL = ALIGNMENT_MEMBER_ROLES.map(role => `'${role}'`).join(', ');

/**
 * Every weighted event of a faction's *current active* leaders and members.
 * What its people do is what the faction is, so it moves its alignment — read
 * live, never copied: adding a member brings their past actions in, removing
 * them takes them out.
 *
 * Not only the events tagged with the faction (`faction_id`): the extraction
 * uses that tag for the faction an act was *aimed at*, and a faction created
 * after its members' events could never have been tagged at all.
 *
 * The party faction gets none: a PC's growth is the PC's, and party alignment
 * comes only from its own «Allineamento Party» events.
 */
export function getFactionMemberContributions(campaignId: number, factionId: number): FactionMemberContribution[] {
    const faction = db.prepare(`SELECT is_party FROM factions WHERE id = ? AND campaign_id = ?`)
        .get(factionId, campaignId) as { is_party: number } | undefined;
    if (!faction || faction.is_party) return [];

    return db.prepare(`
        SELECT h.id, 'npc' AS source_type, n.short_id AS source_short_id, n.name AS source_name,
               h.session_id, h.event_type, h.description, h.timestamp, h.is_manual,
               h.moral_weight, h.ethical_weight
        FROM npc_history h
        JOIN npc_dossier n ON n.id = h.entity_id
        JOIN faction_affiliations a ON a.faction_id = $factionId
             AND a.entity_type = 'npc' AND a.entity_id = n.id AND a.is_active = 1 AND a.role IN (${MEMBER_ROLES_SQL})
        WHERE h.campaign_id = $campaignId
          AND (h.moral_weight != 0 OR h.ethical_weight != 0)
        UNION ALL
        SELECT h.id, 'pc', c.short_id, c.character_name,
               h.session_id, h.event_type, h.description, h.timestamp, h.is_manual,
               h.moral_weight, h.ethical_weight
        FROM character_history h
        JOIN characters c ON c.id = h.character_id
        JOIN faction_affiliations a ON a.faction_id = $factionId
             AND a.entity_type = 'pc' AND a.entity_id = c.id AND a.is_active = 1 AND a.role IN (${MEMBER_ROLES_SQL})
        WHERE h.campaign_id = $campaignId
          AND (h.moral_weight != 0 OR h.ethical_weight != 0)
        ORDER BY timestamp ASC
    `).all({ campaignId, factionId }) as FactionMemberContribution[];
}

/** The three history tables that carry moral_weight/ethical_weight. */
export type AlignmentHistoryTable = 'npc_history' | 'character_history' | 'faction_history';

export function isAlignmentHistoryTable(table: string): table is AlignmentHistoryTable {
    return table === 'npc_history' || table === 'character_history' || table === 'faction_history';
}

/**
 * A faction's alignment: its own weighted events plus its members' actions on
 * its behalf, averaged as a group (computeGroupAlignmentScore) and not summed
 * like a person: a faction does not grow more extreme by having more members.
 */
export function computeFactionAlignment(campaignId: number, factionId: number): AlignmentScores {
    const own = db.prepare(`
        SELECT moral_weight, ethical_weight FROM faction_history
        WHERE entity_id = ?
          AND (moral_weight != 0 OR ethical_weight != 0)
          AND description != '${LEGACY_MEMBER_CONTRIBUTION}'
    `).all(factionId) as { moral_weight: number; ethical_weight: number }[];
    return scoresFromWeights([...own, ...getFactionMemberContributions(campaignId, factionId)], computeGroupAlignmentScore);
}

/**
 * Recomputes every faction a set of member events or affiliations may have
 * moved. Cheap: a campaign has a few dozen factions at most.
 */
export function recomputeFactionAlignments(campaignId: number, factionIds?: Iterable<number | null | undefined>): void {
    const ids = factionIds
        ? [...new Set([...factionIds].filter((id): id is number => id != null))]
        : (db.prepare(`SELECT id FROM factions WHERE campaign_id = ?`).all(campaignId) as { id: number }[]).map(r => r.id);
    for (const id of ids) recomputeAlignmentForHistory(campaignId, 'faction_history', id);
}

/** The factions whose alignment reads this NPC's or character's events. */
export function recomputeFactionsOfMember(campaignId: number, entityType: 'npc' | 'pc', entityId: number | null | undefined): void {
    if (entityId == null) return;
    const ids = (db.prepare(`
        SELECT faction_id FROM faction_affiliations
        WHERE entity_type = ? AND entity_id = ? AND is_active = 1 AND role IN (${MEMBER_ROLES_SQL})
    `).all(entityType, entityId) as { faction_id: number }[]).map(row => row.faction_id);
    if (ids.length > 0) recomputeFactionAlignments(campaignId, ids);
}

/**
 * Writes the aggregated alignment back onto the parent entity after its history
 * has changed.
 *
 * `addNpcEvent`/`addCharacterEvent`/`addFactionEvent` already do it inline at
 * insert time: without this helper, editing or deleting an event from the web
 * CRUD would change the weight but leave the entity with the old score, and the
 * alignment bar would contradict the very event list that produces it.
 *
 * `ownerId` is the history row's own key, never anything the user typed.
 */
export function recomputeAlignmentForHistory(
    campaignId: number,
    historyTable: AlignmentHistoryTable,
    ownerId: number,
): AlignmentScores | null {
    if (historyTable === 'character_history' || historyTable === 'npc_history') {
        const family = historyTable === 'npc_history' ? 'npcs' : 'characters';
        const scores = computeAlignmentFromHistory(family, ownerId);
        db.prepare(`
            UPDATE ${ENTITY_FAMILIES[family].table}
            SET moral_score = ?, ethical_score = ?,
                alignment_moral = ?, alignment_ethical = ?,
                ${family === 'npcs' ? 'last_updated = CURRENT_TIMESTAMP,' : ''} rag_sync_needed = 1
            WHERE id = ?
        `).run(scores.moralScore, scores.ethicalScore, scores.moralLabel, scores.ethicalLabel, ownerId);
        return scores;
    }

    const faction = db.prepare('SELECT id, is_party FROM factions WHERE id = ?')
        .get(ownerId) as { id: number; is_party: number } | undefined;
    if (!faction) return null;

    const scores = computeFactionAlignment(campaignId, faction.id);
    db.prepare(`
        UPDATE factions
        SET moral_score = ?, ethical_score = ?,
            alignment_moral = ?, alignment_ethical = ?,
            last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1
        WHERE id = ?
    `).run(scores.moralScore, scores.ethicalScore, scores.moralLabel, scores.ethicalLabel, faction.id);

    // The party faction is the group alignment shown on the campaign.
    if (faction.is_party) {
        db.prepare(`
            UPDATE campaigns
            SET party_moral_score = ?, party_ethical_score = ?,
                party_alignment_moral = ?, party_alignment_ethical = ?
            WHERE id = ?
        `).run(scores.moralScore, scores.ethicalScore, scores.moralLabel, scores.ethicalLabel, campaignId);
    }
    return scores;
}
