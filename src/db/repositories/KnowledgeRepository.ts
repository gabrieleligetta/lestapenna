import { db } from '../client';
import { KnowledgeFragment } from '../types';
import { escapeLike } from '../utils';
import { officialArtifactHeader } from '../../bard/rag/cardHeaders';
import { scopeColumns } from '../cardKinds';

// Version counter for the fragments: bumped on every mutation that goes through the
// repository. The vector cache in bard/rag uses it to invalidate itself without short TTLs.
// (Raw mutations outside the repository are covered by the cache's own safety TTL.)
let knowledgeVersion = 0;
export const getKnowledgeVersion = () => knowledgeVersion;
const bumpKnowledgeVersion = () => { knowledgeVersion++; };

// The card's own structure, read by the model inside an English prompt — the
// same rule as `bard/rag/cardHeaders.ts` and for the same reason.
const TIMELINE_HEADING = 'SNAPSHOT TIMELINE (oldest to newest)';
const CURRENT_STATE_HEADING = 'CURRENT STATE';
const SNAPSHOT_START = '--- SNAPSHOT @';
const SNAPSHOT_END = '--- END SNAPSHOT ---';

/**
 * The heading as it was written in Italian, still on disk.
 *
 * Reading accepts both spellings; writing only ever produces the English above
 * — and the `FINE`/`END` alternation in the marker regex does the same for the
 * snapshot terminator. That is deliberately different from how the card
 * *headers* were renamed this morning, which needed the data migrated before
 * the code could ship: here a card that has not been migrated yet still parses
 * into its versions, so the order of deploy and migration stops mattering. A
 * parser that tolerates the old spelling is cheaper than a window during which
 * the timeline of every card silently collapses into a single version.
 *
 * `STATO ATTUALE` needs no twin: it is written and never read back.
 */
const LEGACY_TIMELINE_HEADING = 'CRONOLOGIA SNAPSHOT (dal più vecchio al più recente)';
const RAG_HEADER_SQL = `RTRIM(
    CASE
        WHEN INSTR(content, char(10)) > 0
            THEN SUBSTR(content, 1, INSTR(content, char(10)) - 1)
        ELSE content
    END,
    char(13)
)`;

/** How fragments that talk about a given entity are recognized. */
export interface EntityFragmentQuery {
    /** `card_kind` of the dedicated card, e.g. 'DOSSIER_UPDATE'. */
    snapshotSessionId?: string;
    /** Substring of the canonical header inside `content`. */
    headerNeedle?: string;
    /** The atlas also indexes its cards by place: the key the triggers resolve from the columns. */
    locationId?: number;
    /** Riferimento tipizzato, es. `npc:12`. */
    entityRef?: string;
    /** The name inside the `associated_npcs` JSON. */
    associatedName?: string;
}

/** Readable projection of a fragment: without the embedding, which is a BLOB. */
export interface EntityFragmentRow {
    id: number;
    session_id: string | null;
    /** Set on an official card, which belongs to no session. */
    card_kind: string | null;
    content: string;
    created_at: number | null;
    start_timestamp: number | null;
    macro_location: string | null;
    micro_location: string | null;
    associated_npcs: string | null;
    associated_entity_ids: string | null;
}

interface RagSnapshotRow {
    id: number;
    content: string;
    created_at: number | null;
}

interface RagSnapshotVersion {
    timestamp: number;
    body: string;
}

function snapshotBody(content: string): string {
    const newline = content.indexOf('\n');
    return (newline >= 0 ? content.slice(newline + 1) : '').trim();
}

/**
 * Reads both the legacy cards (one row = one snapshot) and the consolidated
 * format. The timeline therefore stays incremental: a new sync adds a version
 * without nesting the already consolidated one inside the history.
 */
function extractSnapshotVersions(row: RagSnapshotRow): RagSnapshotVersion[] {
    const body = snapshotBody(row.content);
    // Whichever spelling this card was written with.
    const heading = [TIMELINE_HEADING, LEGACY_TIMELINE_HEADING]
        .map(candidate => ({ candidate, at: body.indexOf(`\n${candidate}`) }))
        .find(found => found.at >= 0);
    if (!heading) {
        return [{ timestamp: row.created_at || 0, body }];
    }

    const timeline = body.slice(heading.at + heading.candidate.length + 1);
    const marker = /--- SNAPSHOT @(\d+) ---\r?\n([\s\S]*?)\r?\n--- (?:END|FINE) SNAPSHOT ---/g;
    const versions: RagSnapshotVersion[] = [];
    let match: RegExpExecArray | null;
    while ((match = marker.exec(timeline)) !== null) {
        versions.push({
            timestamp: Number(match[1]) || 0,
            body: match[2].trim(),
        });
    }

    // Incomplete/unrecognized consolidated format: better to keep it as a
    // single version than to risk losing historical text.
    return versions.length > 0
        ? versions
        : [{ timestamp: row.created_at || 0, body }];
}

function buildSnapshotTimeline(
    officialHeader: string,
    rows: RagSnapshotRow[],
    additional?: { content: string; timestamp: number },
): string {
    const versions = rows
        .flatMap(extractSnapshotVersions);
    if (additional) {
        versions.push({
            timestamp: additional.timestamp,
            body: snapshotBody(additional.content),
        });
    }
    versions.sort((a, b) => a.timestamp - b.timestamp);

    const current = versions[versions.length - 1] ?? { timestamp: 0, body: '' };
    // ponytail: the whole timeline, however long it gets. Capping it was measured
    // against the 164 production cards and rejected: the 17 it would have touched
    // are artifacts, factions, characters and places, and the worst of them
    // («Corona di Spine») would have gone from eleven versions to one. The card is
    // one fragment with one vector, so growth does cost retrieval quality — the
    // fix, when it is wanted, is to chunk a card like any other text, not to make
    // it forget. Measurement: avg 1.074 char, max 8.968, 90% already under 1.500.
    const timeline = versions.map((version) => [
        `${SNAPSHOT_START}${version.timestamp} ---`,
        version.body,
        SNAPSHOT_END,
    ].join('\n')).join('\n\n');

    return [
        officialHeader,
        CURRENT_STATE_HEADING,
        current.body,
        '',
        TIMELINE_HEADING,
        timeline,
    ].join('\n').trim();
}

/**
 * How a card is recognized: by its typed reference, and by its header.
 *
 * Both, in OR, and that is the whole point. The reference (`npc:12`) is the
 * stable identity — it survives a rename, and it does not care what language
 * the header is written in. The header is the fallback for every card written
 * before references were put on cards at all, which on 2026-09-07 was all of
 * them.
 *
 * The reference comparison is token-based against the comma-wrapped list, the
 * same shape `listEntityFragments` uses: without the commas `npc:1` matches
 * `npc:12`.
 *
 * The gather and the delete MUST share this. They used to be two copies of the
 * header predicate, which was harmless only because they happened to agree; the
 * moment one of them learned about references and the other did not, a rebuilt
 * card would gather three versions and delete four rows.
 */
function snapshotPredicate(
    officialHeaders: string[],
    entityRef?: string | null,
): { sql: string; params: unknown[] } {
    const clauses = officialHeaders.map(() => `${RAG_HEADER_SQL} = ? COLLATE BINARY`);
    const params: unknown[] = [...officialHeaders];
    if (entityRef) {
        clauses.push('id IN (SELECT fragment_id FROM knowledge_fragment_entity WHERE ref = ?)');
        params.push(entityRef);
    }
    return { sql: `(${clauses.join(' OR ')})`, params };
}

function getEntityRagSnapshotRows(
    campaignId: number,
    sessionId: string,
    officialHeaders: string[],
    entityRef?: string | null,
): RagSnapshotRow[] {
    if (officialHeaders.length === 0 && !entityRef) return [];
    const match = snapshotPredicate(officialHeaders, entityRef);
    return db.prepare(`
        SELECT id, content, created_at
        FROM knowledge_fragments
        WHERE campaign_id = ?
          AND ? IN (session_id, card_kind)
          AND ${match.sql}
        ORDER BY COALESCE(created_at, 0) ASC, id ASC
    `).all(campaignId, sessionId, ...match.params) as RagSnapshotRow[];
}

function insertKnowledgeFragmentRow(
    campaignId: number,
    sessionId: string,
    content: string,
    embedding: number[],
    model: string,
    startTimestamp: number,
    macro: string | null,
    micro: string | null,
    npcs: string[],
    entityRefs: string[],
): void {
    const embeddingBlob = Buffer.from(Float32Array.from(embedding).buffer);
    const npcsJson = npcs.length > 0 ? JSON.stringify(npcs) : null;
    const entityRefsStr = entityRefs.length > 0 ? entityRefs.join(',') : null;
    // A card kind goes to its own column; the session column holds sessions only.
    const scope = scopeColumns(sessionId);

    db.prepare(`
        INSERT INTO knowledge_fragments (
            campaign_id, session_id, card_kind, content, embedding, embedding_model,
            vector_dimension, start_timestamp, created_at,
            macro_location, micro_location, associated_npcs, associated_entity_ids
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        campaignId, scope.session_id, scope.card_kind, content, embeddingBlob, model,
        embedding.length, startTimestamp, startTimestamp || Date.now(),
        macro, micro, npcsJson, entityRefsStr,
    );
}

export const knowledgeRepository = {
    /**
     * Append-only ingestion is replayed by $reprocess, $racconta and by a
     * finalization step resuming after a crash. Identical text for the same
     * session is the same event, not a second one.
     */
    hasKnowledgeFragment: (campaignId: number, sessionId: string, content: string): boolean =>
        db.prepare(`SELECT 1 FROM knowledge_fragments
            WHERE campaign_id = ? AND ? IN (session_id, card_kind) AND content = ? LIMIT 1`)
            .get(campaignId, sessionId, content) !== undefined,

    insertKnowledgeFragment: (
        campaignId: number,
        sessionId: string,
        content: string,
        embedding: number[],
        model: string,
        startTimestamp: number = 0,
        macro: string | null = null,
        micro: string | null = null,
        npcs: string[] = [],
        entityRefs: string[] = [] // 🆕 Entity Refs (es. ["npc:1", "npc:2", "pc:5"])
    ) => {
        // The BLOB is the only copy. The JSON twin next to it was the rollback
        // path while the vectors were being converted, and it cost 64 KB a row
        // against the BLOB's 12 — half the whole database — for a conversion
        // that finished. If a vector is ever lost, `npm run reindex_embeddings`
        // recomputes it from the content, which the JSON could not do either.
        insertKnowledgeFragmentRow(
            campaignId, sessionId, content, embedding, model, startTimestamp,
            macro, micro, npcs, entityRefs,
        );
        bumpKnowledgeVersion();
    },

    /**
     * Builds a self-contained authoritative card: current state on top and every
     * previous version in chronological order in the same fragment.
     * Must be called before embedding, so the vector represents the text that is
     * actually persisted.
     */
    prepareEntityRagSnapshotContent: (
        campaignId: number,
        sessionId: string,
        officialHeader: string,
        content: string,
        timestamp: number = Date.now(),
        entityRef?: string | null,
    ): string => buildSnapshotTimeline(
        officialHeader,
        getEntityRagSnapshotRows(campaignId, sessionId, [officialHeader], entityRef),
        { content, timestamp },
    ),

    /**
     * Atomically replaces the old rows with the already consolidated card.
     * The embedding is computed by the caller beforehand; delete+insert share one
     * transaction, so a failure never leaves the entity without a card.
     */
    replaceEntityRagSnapshot: (
        campaignId: number,
        sessionId: string,
        officialHeader: string,
        content: string,
        embedding: number[],
        model: string,
        startTimestamp: number = 0,
        macro: string | null = null,
        micro: string | null = null,
        npcs: string[] = [],
        entityRefs: string[] = [],
    ): number => {
        let replaced = 0;
        const match = snapshotPredicate([officialHeader], entityRefs[0]);
        db.transaction(() => {
            replaced = db.prepare(`
                DELETE FROM knowledge_fragments
                WHERE campaign_id = ?
                  AND ? IN (session_id, card_kind)
                  AND ${match.sql}
            `).run(campaignId, sessionId, ...match.params).changes;
            insertKnowledgeFragmentRow(
                campaignId, sessionId, content, embedding, model, startTimestamp,
                macro, micro, npcs, entityRefs,
            );
        })();
        bumpKnowledgeVersion();
        return replaced;
    },

    /**
     * Consolidates the existing rows in place: a single RAG result keeps both
     * current state and full timeline. Keeps the embedding and metadata of the most
     * recent row; the next dirty-sync will regenerate the vector over the merged text.
     */
    consolidateEntityRagSnapshots: (
        campaignId: number,
        sessionId: string,
        officialHeader: string,
    ): number => {
        const rows = getEntityRagSnapshotRows(
            campaignId,
            sessionId,
            [officialHeader],
        );
        if (rows.length <= 1) return 0;

        const keeper = rows[rows.length - 1];
        const content = buildSnapshotTimeline(officialHeader, rows);
        const remove = db.prepare('DELETE FROM knowledge_fragments WHERE id = ?');
        db.transaction(() => {
            db.prepare('UPDATE knowledge_fragments SET content = ? WHERE id = ?')
                .run(content, keeper.id);
            for (const row of rows.slice(0, -1)) remove.run(row.id);
        })();
        bumpKnowledgeVersion();
        return rows.length - 1;
    },

    /**
     * Merges the cards of two entities during an N→1 merge. The loser's headers
     * disappear, but their content stays in the survivor's timeline.
     */
    mergeEntityRagSnapshots: (
        campaignId: number,
        sessionId: string,
        sourceHeader: string,
        targetHeader: string,
    ): number => {
        const rows = getEntityRagSnapshotRows(
            campaignId,
            sessionId,
            sourceHeader === targetHeader
                ? [targetHeader]
                : [sourceHeader, targetHeader],
        );
        if (rows.length === 0) return 0;

        const keeper = rows[rows.length - 1];
        const content = buildSnapshotTimeline(targetHeader, rows);
        const remove = db.prepare('DELETE FROM knowledge_fragments WHERE id = ?');
        db.transaction(() => {
            db.prepare('UPDATE knowledge_fragments SET content = ? WHERE id = ?')
                .run(content, keeper.id);
            for (const row of rows) {
                if (row.id !== keeper.id) remove.run(row.id);
            }
        })();
        bumpKnowledgeVersion();
        return Math.max(0, rows.length - 1);
    },

    getKnowledgeVersion,

    /**
     * The memory fragments linked to a single entity.
     *
     * An entity can be referenced in four different ways, accumulated over
     * time: its dedicated card (`session_id = '<FAMILY>_UPDATE'` + canonical
     * header), a typed reference in `associated_entity_ids` (`npc:12`, looked
     * up through its links in `knowledge_fragment_entity`), and the name inside
     * the `associated_npcs` JSON. Looking for only one of them would show partial
     * memory to the very person who is cleaning it up.
     *
     * Reference comparisons are token-based — `,npc:12,` inside the
     * comma-wrapped list — otherwise `npc:1` would match `npc:12`.
     */
    /**
     * Moves a name inside the `associated_npcs` lists.
     *
     * That column holds names, not references, so a rename leaves every fragment that
     * mentions the NPC findable only under a name the campaign no longer uses. The array is
     * rebuilt element by element rather than string-replaced: «Pier» must not turn
     * «Pierluigi» into «Vierreluigi».
     */
    renameAssociatedNpc: (campaignId: number, from: string, to: string): number => {
        if (!from || !to || from === to) return 0;
        return db.prepare(`
            UPDATE knowledge_fragments
            SET associated_npcs = (
                SELECT json_group_array(CASE WHEN value = ? THEN ? ELSE value END)
                FROM json_each(knowledge_fragments.associated_npcs)
            )
            WHERE campaign_id = ?
              AND json_valid(associated_npcs)
              AND EXISTS (SELECT 1 FROM json_each(associated_npcs) WHERE value = ?)
        `).run(from, to, campaignId, from).changes;
    },

    listEntityFragments: (campaignId: number, query: EntityFragmentQuery): EntityFragmentRow[] => {
        const clauses: string[] = [];
        const params: unknown[] = [campaignId];

        if (query.headerNeedle) {
            // Without snapshotSessionId the match spans the whole corpus: the
            // timeline needs that, since its events land in the fragment of the
            // session where they were narrated, not in a dedicated card.
            if (query.snapshotSessionId) {
                clauses.push(`(? IN (session_id, card_kind) AND INSTR(content, ?) > 0)`);
                params.push(query.snapshotSessionId, query.headerNeedle);
            } else {
                clauses.push(`INSTR(content, ?) > 0`);
                params.push(query.headerNeedle);
            }
        }
        if (query.snapshotSessionId && query.locationId) {
            clauses.push(`(? IN (session_id, card_kind) AND location_id = ?)`);
            params.push(query.snapshotSessionId, query.locationId);
        }
        if (query.entityRef) {
            clauses.push('id IN (SELECT fragment_id FROM knowledge_fragment_entity WHERE ref = ?)');
            params.push(query.entityRef);
        }
        if (query.associatedName) {
            // json_each blows up on non-JSON text: the legacy rows stay
            // reachable through the other criteria anyway.
            clauses.push(`(json_valid(associated_npcs) AND EXISTS (
                SELECT 1 FROM json_each(associated_npcs) WHERE json_each.value = ?
            ))`);
            params.push(query.associatedName);
        }

        if (clauses.length === 0) return [];

        return db.prepare(`
            SELECT id, session_id, card_kind, content, created_at, start_timestamp,
                   macro_location, micro_location, associated_npcs, associated_entity_ids
            FROM knowledge_fragments
            WHERE campaign_id = ? AND (${clauses.join(' OR ')})
            ORDER BY COALESCE(created_at, start_timestamp, 0) DESC, id DESC
        `).all(...params) as EntityFragmentRow[];
    },

    /** Deletes a single fragment. Bound to the campaign: the id alone is global. */
    deleteFragment: (campaignId: number, fragmentId: number): boolean => {
        const result = db.prepare(
            'DELETE FROM knowledge_fragments WHERE campaign_id = ? AND id = ?',
        ).run(campaignId, fragmentId);
        if (result.changes > 0) bumpKnowledgeVersion();
        return result.changes > 0;
    },

    /**
     * Removes a typed reference (`npc:12`) from the fragments that remain.
     *
     * Needed after deleting an entity: a session's narrative fragment stays
     * valid — that scene happened regardless — but continuing to point at a
     * non-existent id would make the ref resolve to nothing in RAG search.
     */
    removeEntityRagRefs: (campaignId: number, entityRef: string): number => {
        const rows = db.prepare(`
            SELECT id, associated_entity_ids
            FROM knowledge_fragments
            WHERE campaign_id = ? AND id IN (SELECT fragment_id FROM knowledge_fragment_entity WHERE ref = ?)
        `).all(campaignId, entityRef) as Array<{ id: number; associated_entity_ids: string | null }>;

        let stripped = 0;
        const update = db.prepare(
            'UPDATE knowledge_fragments SET associated_entity_ids = ? WHERE id = ?',
        );
        db.transaction(() => {
            for (const row of rows) {
                const refs = (row.associated_entity_ids ?? '')
                    .split(',')
                    .map((value) => value.trim())
                    .filter(Boolean);
                if (!refs.includes(entityRef)) continue;
                const next = refs.filter((value) => value !== entityRef).join(',');
                update.run(next || null, row.id);
                stripped++;
            }
        })();
        if (stripped > 0) bumpKnowledgeVersion();
        return stripped;
    },

    getKnowledgeFragments: (campaignId: number, model: string): KnowledgeFragment[] => {
        // ORDER BY id: insertion order coincides with the order of the session's
        // chunks — search relies on it to expand to genuinely adjacent chunks.
        // The columns by name, not `*`: the row carries a 12 KB vector and the
        // caller wants all of them, so every column that is not needed is
        // multiplied by the size of the campaign on every cache miss.
        return db.prepare(`
            SELECT id, campaign_id, session_id, card_kind, content, embedding, embedding_model,
                   vector_dimension, start_timestamp, created_at,
                   macro_location, micro_location, associated_npcs, associated_entity_ids
              FROM knowledge_fragments
             WHERE campaign_id = ? AND embedding_model = ?
             ORDER BY id ASC
        `).all(campaignId, model) as KnowledgeFragment[];
    },

    /**
     * The fragments a question matches by word, best first, as ids only.
     *
     * BM25 over `knowledge_fts`, which is the half of the search the cosine
     * cannot do: it knows that a name appearing in three fragments out of four
     * hundred says more than one appearing in all of them, and it divides by the
     * length of the fragment. The caller fuses this ranking with the vector one
     * and already holds the campaign's fragments in memory, so no campaign
     * filter is applied here — intersecting two short lists is cheaper than a
     * subquery, and the ids that belong to another campaign simply find no home.
     *
     * The query is never handed to FTS5 as typed. A question is prose: an
     * apostrophe, a hyphen, a `*` or the word `AND` are all MATCH syntax, and
     * `«Dov'è finita la lama?»` would raise instead of searching. Every token is
     * quoted and the tokens are OR-ed, which is the only form that cannot mean
     * anything but «these words».
     */
    searchFragmentIdsByText: (query: string, limit: number): Array<{ id: number }> => {
        const tokens = query
            .split(/[^\p{L}\p{N}]+/u)
            .filter(token => token.length >= 2)
            .map(token => `"${token}"`);
        if (tokens.length === 0) return [];

        return db.prepare(`
            SELECT rowid AS id
              FROM knowledge_fts
             WHERE knowledge_fts MATCH ?
             ORDER BY rank
             LIMIT ?
        `).all(tokens.join(' OR '), limit) as Array<{ id: number }>;
    },

    /**
     * Everything a reindex towards `model` still has to convert.
     *
     * Asking «what is not on the new model» rather than «what is on the old
     * model» is what makes a half-finished pass recoverable: after a partial
     * success the campaign is already pinned to the new model, and the question
     * about the old model would find nothing left to do while the fragments
     * left behind are still there, invisible to search. It also covers the case
     * where several failed passes scattered them across different models.
     */
    getFragmentsNotOnModel: (campaignId: number, model: string): KnowledgeFragment[] => {
        return db.prepare(`
            SELECT * FROM knowledge_fragments
            WHERE campaign_id = ? AND embedding_model <> ?
            ORDER BY id ASC
        `).all(campaignId, model) as KnowledgeFragment[];
    },

    /**
     * Every chunk of ONE session, in order — to rebuild the full text (e.g.
     * "what happened in the last session?"), where top-K by semantic
     * similarity only takes the chunks most similar to the question and can
     * skip important parts (e.g. the start or the end of the session).
     */
    getFragmentsBySessionId: (sessionId: string): KnowledgeFragment[] => {
        return db.prepare(`
            SELECT * FROM knowledge_fragments
            WHERE session_id = ?
            ORDER BY id ASC
        `).all(sessionId) as KnowledgeFragment[];
    },

    deleteSessionKnowledge: (sessionId: string, model: string) => {
        db.prepare('DELETE FROM knowledge_fragments WHERE session_id = ? AND embedding_model = ?').run(sessionId, model);
        bumpKnowledgeVersion();
    },

    /**
     * Atomically replace session knowledge: delete old fragments, then insert new ones.
     * Prevents orphan/duplicate fragments on crash.
     */
    /**
     * Replaces a campaign's vectors when moving to another model.
     *
     * In a single transaction, and **only after** all the new vectors have been
     * computed: writing row by row during the recomputation would leave the
     * campaign with half its memory in one vector space and half in the other,
     * that is, with meaningless similarity scores.
     */
    applyReindexedVectors: (
        campaignId: number,
        newModel: string,
        dimension: number,
        vectors: Array<{ id: number; vector: number[] }>,
    ) => {
        const tx = db.transaction(() => {
            const update = db.prepare(`
                UPDATE knowledge_fragments
                SET embedding = ?, embedding_model = ?, vector_dimension = ?
                WHERE id = ? AND campaign_id = ?
            `);
            for (const { id, vector } of vectors) {
                update.run(
                    Buffer.from(Float32Array.from(vector).buffer),
                    newModel,
                    dimension,
                    id,
                    campaignId,
                );
            }
            // The fragments not recomputed stay where they were, on the model
            // old ones: invisible to search but not lost, and recoverable
            // with a second pass. Deleting them would throw away memory for
            // un errore di rete.
        });
        tx();
        bumpKnowledgeVersion();
    },

    replaceSessionKnowledge: (
        sessionId: string,
        model: string,
        fragments: Array<{
            campaignId: number;
            content: string;
            embedding: number[];
            startTimestamp: number;
            macro: string | null;
            micro: string | null;
            npcs: string[];
            entityRefs: string[];
        }>
    ) => {
        const tx = db.transaction(() => {
            db.prepare('DELETE FROM knowledge_fragments WHERE session_id = ? AND embedding_model = ?').run(sessionId, model);

            const insertStmt = db.prepare(`
                INSERT INTO knowledge_fragments (
                    campaign_id, session_id, content, embedding, embedding_model,
                    vector_dimension, start_timestamp, created_at,
                    macro_location, micro_location, associated_npcs, associated_entity_ids
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);

            for (const f of fragments) {
                const embeddingBlob = Buffer.from(Float32Array.from(f.embedding).buffer);
                const npcsJson = f.npcs.length > 0 ? JSON.stringify(f.npcs) : null;
                const entityRefsStr = f.entityRefs.length > 0 ? f.entityRefs.join(',') : null;

                insertStmt.run(
                    f.campaignId, sessionId, f.content, embeddingBlob, model,
                    f.embedding.length, f.startTimestamp, f.startTimestamp || Date.now(),
                    f.macro, f.micro, npcsJson, entityRefsStr
                );
            }
        });

        tx();
        bumpKnowledgeVersion();
    },

    /**
     * Commits a finalization outbox only after every vector has been computed.
     * Session fragments and authoritative cards move together, and deleting the
     * outbox is part of the same SQLite transaction. A retry can therefore
     * never observe "RAG_SYNCED" with only half the requested memory applied.
     */
    applyStagedRagSync: (
        pipelineSessionId: string,
        model: string,
        fragments: Array<{
            campaignId: number;
            targetSessionId: string;
            kind: 'session' | 'snapshot';
            replaceHeader?: string;
            content: string;
            embedding: number[];
            startTimestamp: number;
            macro: string | null;
            micro: string | null;
            npcs: string[];
            entityRefs: string[];
        }>,
    ): void => {
        const tx = db.transaction(() => {
            const sessionTargets = new Map<string, number>();
            for (const fragment of fragments) {
                if (fragment.kind === 'session') {
                    sessionTargets.set(fragment.targetSessionId, fragment.campaignId);
                }
            }
            for (const targetSessionId of sessionTargets.keys()) {
                db.prepare('DELETE FROM knowledge_fragments WHERE session_id = ? AND embedding_model = ?')
                    .run(targetSessionId, model);
            }

            for (const fragment of fragments) {
                if (fragment.kind === 'snapshot') {
                    if (!fragment.replaceHeader) throw new Error('RAG_SNAPSHOT_HEADER_MISSING');
                    const match = snapshotPredicate([fragment.replaceHeader], fragment.entityRefs[0]);
                    db.prepare(`
                        DELETE FROM knowledge_fragments
                         WHERE campaign_id = ? AND ? IN (session_id, card_kind) AND ${match.sql}
                    `).run(fragment.campaignId, fragment.targetSessionId, ...match.params);
                }
                insertKnowledgeFragmentRow(
                    fragment.campaignId,
                    fragment.targetSessionId,
                    fragment.content,
                    fragment.embedding,
                    model,
                    fragment.startTimestamp,
                    fragment.macro,
                    fragment.micro,
                    fragment.npcs,
                    fragment.entityRefs,
                );
            }
            db.prepare('DELETE FROM rag_sync_staging WHERE pipeline_session_id = ?')
                .run(pipelineSessionId);
        });
        tx();
        bumpKnowledgeVersion();
    },

    migrateKnowledgeFragments: (campaignId: number, oldName: string, newName: string) => {
        // Find fragments that mention oldName in `associated_npcs` (JSON)
        // Using LIKE is an approximation, so we filter in JS
        const rows = db.prepare(`
            SELECT id, associated_npcs FROM knowledge_fragments
            WHERE campaign_id = ? AND associated_npcs LIKE ? ESCAPE '\\'
        `).all(campaignId, `%${escapeLike(oldName)}%`) as { id: number, associated_npcs: string }[];

        db.transaction(() => {
            for (const row of rows) {
                try {
                    let npcs = JSON.parse(row.associated_npcs);
                    if (Array.isArray(npcs) && npcs.includes(oldName)) {
                        npcs = npcs.map((n: string) => n === oldName ? newName : n);
                        // Deduplicate (in case newName already existed)
                        npcs = Array.from(new Set(npcs));

                        db.prepare('UPDATE knowledge_fragments SET associated_npcs = ? WHERE id = ?')
                            .run(JSON.stringify(npcs), row.id);
                    }
                } catch (e) {
                    console.error(`[Knowledge] Failed to migrate fragment ${row.id}`, e);
                }
            }
        })();
    },

    migrateRagNpcReferences: (campaignId: number, oldNpcId: number, newNpcId: number): number => db.transaction((): number => {
        const oldRef = `npc:${oldNpcId}`;
        const newRef = `npc:${newNpcId}`; // Hardcoded logic for createEntityRef to avoid circular dependency loop if imported

        const fragments = db.prepare(`
            SELECT id, associated_entity_ids FROM knowledge_fragments
            WHERE campaign_id = ? AND id IN (SELECT fragment_id FROM knowledge_fragment_entity WHERE ref = ?)
        `).all(campaignId, oldRef) as { id: number; associated_entity_ids: string }[];

        const updateStmt = db.prepare('UPDATE knowledge_fragments SET associated_entity_ids = ? WHERE id = ?');
        for (const f of fragments) {
            const refs = f.associated_entity_ids
                .split(',')
                .map(ref => ref.trim() === oldRef ? newRef : ref.trim())
                .filter((v, i, a) => a.indexOf(v) === i); // Drop duplicates
            updateStmt.run(refs.join(','), f.id);
        }

        if (fragments.length > 0) bumpKnowledgeVersion();
        console.log(`[RAG] 🔄 Migrati ${fragments.length} frammenti da NPC #${oldNpcId} (${oldRef}) a #${newNpcId} (${newRef})`);
        return fragments.length;
    }).immediate(),

    // NOTE on deletes by name: the match on the canonical header "[[OFFICIAL ...: <name>]]"
    // is case-SENSITIVE via INSTR (SQLite LIKE is case-insensitive for ASCII, so a
    // LIKE '%: Corona di Spine]]%' would ALSO delete the survivor's "Corona di spine"
    // cards — a real bug on case-variant merges). INSTR treats %/_ as literals
    // (no escapeLike) and is case-sensitive. Anchoring to ": <name>]]" avoids hitting
    // cards that merely mention the name in the body (e.g. "Anello" inside the card of
    // "Anello del Re").
    /**
     * Deletes the entity's dedicated card — never a session fragment that merely mentions it.
     * By its typed reference; by the header, or the place, for a card written before cards
     * carried one. `query.snapshotSessionId` is the card kind and is required.
     */
    deleteEntityCards: (campaignId: number, query: EntityFragmentQuery): number => {
        if (!query.snapshotSessionId) throw new Error('deleteEntityCards needs the card kind');
        const result = db.prepare(`
            DELETE FROM knowledge_fragments
            WHERE campaign_id = ? AND ? IN (session_id, card_kind)
              AND (id IN (SELECT fragment_id FROM knowledge_fragment_entity WHERE ref = ?)
                   OR INSTR(content, ?) > 0
                   OR location_id = ?)
        `).run(campaignId, query.snapshotSessionId, query.entityRef ?? null, query.headerNeedle || null, query.locationId ?? null);
        if (result.changes > 0) bumpKnowledgeVersion();
        return result.changes;
    },

    /**
     * Repoints a typed entity-id reference (e.g. faction:12 → faction:13)
     * token by token, without the false 12/112 match.
     */
    rewriteTypedEntityRagRefs: (
        campaignId: number,
        entityType: string,
        oldId: number,
        newId: number,
    ): number => {
        const oldRef = `${entityType}:${oldId}`;
        const newRef = `${entityType}:${newId}`;
        const rows = db.prepare(`
            SELECT id, associated_entity_ids
            FROM knowledge_fragments
            WHERE campaign_id = ? AND INSTR(COALESCE(associated_entity_ids, ''), ?) > 0
        `).all(campaignId, oldRef) as Array<{ id: number; associated_entity_ids: string | null }>;

        let rewritten = 0;
        const update = db.prepare(
            'UPDATE knowledge_fragments SET associated_entity_ids = ? WHERE id = ?',
        );
        db.transaction(() => {
            for (const row of rows) {
                const refs = (row.associated_entity_ids ?? '')
                    .split(',')
                    .map((value) => value.trim())
                    .filter(Boolean);
                if (!refs.includes(oldRef)) continue;
                const next = Array.from(new Set(
                    refs.map((value) => value === oldRef ? newRef : value),
                )).join(',');
                update.run(next || null, row.id);
                rewritten++;
            }
        })();
        if (rewritten > 0) bumpKnowledgeVersion();
        return rewritten;
    },

    /**
     * FACTION_UPDATE cards store the canonical name in associated_npcs.
     * Parsing the JSON avoids partial substitutions between similar names.
     */
    rewriteFactionRagAssociatedRefs: (
        campaignId: number,
        oldName: string,
        newName: string,
    ): number => {
        const rows = db.prepare(`
            SELECT id, associated_npcs
            FROM knowledge_fragments
            WHERE campaign_id = ? AND INSTR(COALESCE(associated_npcs, ''), ?) > 0
        `).all(campaignId, oldName) as Array<{ id: number; associated_npcs: string | null }>;

        let rewritten = 0;
        const update = db.prepare(
            'UPDATE knowledge_fragments SET associated_npcs = ? WHERE id = ?',
        );
        db.transaction(() => {
            for (const row of rows) {
                try {
                    const names = JSON.parse(row.associated_npcs ?? '[]');
                    if (!Array.isArray(names) || !names.includes(oldName)) continue;
                    const next = Array.from(new Set(
                        names.map((value: unknown) => value === oldName ? newName : value),
                    ));
                    update.run(JSON.stringify(next), row.id);
                    rewritten++;
                } catch {
                    // Legacy non-JSON data: do not risk a partial substitution.
                }
            }
        })();
        if (rewritten > 0) bumpKnowledgeVersion();
        return rewritten;
    },

    /**
     * Rewrites the `See [[OFFICIAL ARTIFACT RECORD: <oldName>]]` references inside
     * INVENTORY_UPDATE fragments (inventory cards link the artifact by name).
     * Without this, a renamed/absorbed artifact leaves dangling references in the
     * inventory cards. Exact match on the full header string (REPLACE), with an
     * escaped LIKE shortlist to avoid scanning the whole table.
     * Returns the number of fragments actually modified.
     */
    rewriteArtifactRagNameRefs: (campaignId: number, oldName: string, newName: string): number => {
        const oldHeader = officialArtifactHeader(oldName);
        const newHeader = officialArtifactHeader(newName);
        // Shortlist via case-sensitive INSTR on the exact header (avoids loading
        // every fragment; REPLACE is case-sensitive anyway, but INSTR already filters
        // to refs of the exact name — no over-match on case variants).
        const rows = db.prepare(`
            SELECT id FROM knowledge_fragments
            WHERE campaign_id = ?
              AND card_kind = 'INVENTORY_UPDATE'
              AND INSTR(content, ?) > 0
        `).all(campaignId, oldHeader) as { id: number }[];

        let rewritten = 0;
        if (rows.length === 0) return 0;

        const updateStmt = db.prepare(`UPDATE knowledge_fragments SET content = REPLACE(content, ?, ?) WHERE id = ?`);
        db.transaction(() => {
            for (const row of rows) {
                const res = updateStmt.run(oldHeader, newHeader, row.id);
                if (res.changes > 0) rewritten++;
            }
        })();

        if (rewritten > 0) bumpKnowledgeVersion();
        console.log(`[RAG] 🔄 Riscritti ${rewritten} ref inventario artefatto "${oldName}" -> "${newName}"`);
        return rewritten;
    },

    /**
     * Rewrites the header of an entity's OFFICIAL card (old name → new)
     * inside the *_UPDATE fragments, in place (case-sensitive REPLACE over an INSTR
     * shortlist). Used by the survivor rename after a merge whose `final_name`
     * differs from the current name, and reused by the migration when needed.
     * Returns the number of fragments modified.
     */
    rewriteEntityRagHeader: (campaignId: number, fragmentType: string, oldHeader: string, newHeader: string): number => {
        const rows = db.prepare(`
            SELECT id FROM knowledge_fragments
            WHERE campaign_id = ?
              AND card_kind = ?
              AND INSTR(content, ?) > 0
        `).all(campaignId, fragmentType, oldHeader) as { id: number }[];

        if (rows.length === 0) return 0;
        let rewritten = 0;
        const updateStmt = db.prepare(`UPDATE knowledge_fragments SET content = REPLACE(content, ?, ?) WHERE id = ?`);
        db.transaction(() => {
            for (const row of rows) {
                const res = updateStmt.run(oldHeader, newHeader, row.id);
                if (res.changes > 0) rewritten++;
            }
        })();
        if (rewritten > 0) bumpKnowledgeVersion();
        return rewritten;
    },

    /**
     * Rewrites the associated_npcs column (NPC rename): case-sensitive REPLACE of the
     * old name → new one on the fragments that mention it. Used by the survivor rename
     * after an NPC merge with `final_name`. NOTE: REPLACE substitutes every occurrence;
     * if one name is a substring of another NPC in the same list, edge cases occur
     * (acceptable for renames of canonical names).
     */
    rewriteNpcRagAssociatedRefs: (campaignId: number, oldName: string, newName: string): number => {
        const res = db.prepare(`
            UPDATE knowledge_fragments
            SET associated_npcs = REPLACE(associated_npcs, ?, ?)
            WHERE campaign_id = ? AND INSTR(associated_npcs, ?) > 0
        `).run(oldName, newName, campaignId, oldName);
        if (res.changes > 0) bumpKnowledgeVersion();
        return res.changes;
    }
};
