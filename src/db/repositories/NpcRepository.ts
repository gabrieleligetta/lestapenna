import { db } from '../client';
import {
    EntityNameConflictError, clearDirty, computeAlignmentFromHistory, countEntities, findByName, generatedEventExists,
    getById, getByShortId, historyOf, listEntities, ListOptions, markDirty, nameCopy, recomputeFactionsOfMember, NO_LIMIT,
} from './shared';
import { NpcEntry } from '../types';
import { withShortIdRetry } from '../utils/idGenerator';
import { knowledgeRepository } from './KnowledgeRepository';
import { factionRepository } from './FactionRepository';

/** What a dossier write carries, besides the name a new one is created under. */
export interface NpcDossierFields {
    description: string;
    role?: string;
    status?: string;
    sessionId?: string;
    isManual?: boolean;
    moral?: string;
    ethical?: string;
}

const dossierText = (description: unknown) => (typeof description === 'object' ? JSON.stringify(description) : String(description ?? ''));

/**
 * The NPC dossier, by id.
 *
 * A name reaches this repository only to create a dossier or to look one up at a boundary
 * (`findNpcByName`); everything else takes the row id, resolved once by the caller
 * (`services/entityResolver.ts`).
 */
export const npcRepository = {
    getNpc: (id: number): NpcEntry | null => getById<NpcEntry>('npcs', id),

    getNpcByShortId: (campaignId: number, shortId: string): NpcEntry | null =>
        getByShortId<NpcEntry>('npc_dossier', campaignId, shortId),

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findNpcByName: (campaignId: number, name: string): NpcEntry | null =>
        findByName<NpcEntry>('npcs', campaignId, [name]),

    /** A new dossier. Refuses a name already in use: the caller resolves before creating. */
    createNpc: (campaignId: number, name: string, fields: NpcDossierFields): NpcEntry => {
        const description = dossierText(fields.description);
        const id = db.transaction(() => {
            if (findByName('npcs', campaignId, [name])) throw new EntityNameConflictError('npcs', name);
            let rowId = 0;
            withShortIdRetry('npc_dossier', (shortId) => {
                rowId = Number(db.prepare(`
                    INSERT INTO npc_dossier (campaign_id, name, description, role, status, last_updated, first_session_id,
                        last_updated_session_id, rag_sync_needed, is_manual, short_id, alignment_moral, alignment_ethical, manual_description)
                    VALUES (?, ?, ?, ?, COALESCE(?, 'ALIVE'), CURRENT_TIMESTAMP, ?, ?, 1, ?, ?, ?, ?, ?)
                `).run(campaignId, name, description, fields.role || null, fields.status || null, fields.sessionId || null,
                    fields.sessionId || null, fields.isManual ? 1 : 0, shortId, fields.moral || null, fields.ethical || null,
                    fields.isManual ? description : null).lastInsertRowid);
            });
            return rowId;
        }).immediate();
        const created = getById<NpcEntry>('npcs', id)!;
        console.log(`[NPC] 👤 Nuovo dossier: ${created.name} [#${created.short_id}]`);
        return created;
    },

    /** What a session or a person learned about an existing NPC. The description is replaced. */
    updateNpcDossier: (id: number, fields: NpcDossierFields): void => {
        const description = dossierText(fields.description);
        db.prepare(`
            UPDATE npc_dossier SET
                description = $description,
                role = COALESCE($role, role),
                status = COALESCE($status, status),
                last_updated = CURRENT_TIMESTAMP,
                -- Only a session may move this column. The RAG bio sync rewrites the row
                -- with no session of its own, and overwriting it there blanked the
                -- provenance of every entry shortly after it was set.
                last_updated_session_id = COALESCE($sessionId, last_updated_session_id),
                rag_sync_needed = 1,
                is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                manual_description = CASE WHEN $isManual = 1 THEN $description ELSE manual_description END,
                alignment_moral = COALESCE($moral, alignment_moral),
                alignment_ethical = COALESCE($ethical, alignment_ethical)
            WHERE id = $id
        `).run({
            id, description, role: fields.role || null, status: fields.status || null, sessionId: fields.sessionId || null,
            isManual: fields.isManual ? 1 : 0, moral: fields.moral || null, ethical: fields.ethical || null,
        });
    },

    updateNpcFields: (id: number, fields: Partial<NpcEntry>, isManual: boolean = true): boolean => {
        const sets: string[] = [];
        const params: Record<string, unknown> = { id };

        if (fields.description !== undefined) {
            sets.push('description = $description');
            params.description = fields.description;
            if (isManual) sets.push('manual_description = $description');
        }
        for (const column of ['role', 'status', 'aliases', 'alignment_moral', 'alignment_ethical', 'last_seen_location'] as const) {
            if (fields[column] !== undefined) { sets.push(`${column} = $${column}`); params[column] = fields[column]; }
        }
        if (sets.length === 0) return false;

        sets.push('last_updated = CURRENT_TIMESTAMP');
        // Every field above is on the dossier card. The web edit rewrites that card straight
        // away and lowers this again, so in the ordinary case the flag costs nothing; it is
        // there for the case where that rewrite cannot happen — no key, provider down — and
        // the hourly sweep is the only thing left that will come back for it.
        sets.push('rag_sync_needed = 1');
        if (isManual) sets.push('is_manual = 1');

        return db.prepare(`UPDATE npc_dossier SET ${sets.join(', ')} WHERE id = $id`).run(params).changes > 0;
    },

    // `opts` is additive: existing call sites pass limit/offset positionally and
    // keep the previous behaviour exactly.
    listNpcs: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0, opts: ListOptions = {}): NpcEntry[] =>
        listEntities<NpcEntry>('npc_dossier', '*', campaignId, 'last_updated DESC', { limit, offset, ...opts }),

    countNpcs: (campaignId: number, opts: ListOptions = {}): number =>
        countEntities('npc_dossier', campaignId, opts),

    /**
     * An event in the NPC's history, its alignment recomputed from that history, and the
     * factions it belongs to with it — one transaction.
     */
    addNpcEvent: (npcId: number, sessionId: string | null, description: string, type: string, isManual: boolean = false,
        timestamp?: number, moralWeight: number = 0, ethicalWeight: number = 0, factionId?: number) => {
        db.transaction(() => {
            const npc = getById<NpcEntry>('npcs', npcId);
            if (!npc) throw new Error(`NPC ${npcId} does not exist`);
            // A replayed session must not add the same generated event twice:
            // the scores below are recomputed from this table.
            if (isManual || !generatedEventExists('npcs', npcId, sessionId, description)) {
                db.prepare(`
                    INSERT INTO npc_history (campaign_id, entity_id, npc_name, session_id, description, event_type, timestamp,
                        is_manual, moral_weight, ethical_weight, faction_id)
                    VALUES (?, ?, ${nameCopy('npcs')}, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(npc.campaign_id, npcId, npcId, sessionId || null, description, type, timestamp || Date.now(),
                    isManual ? 1 : 0, moralWeight, ethicalWeight, factionId || null);
            }

            const scores = computeAlignmentFromHistory('npcs', npcId);
            db.prepare(`
                UPDATE npc_dossier
                SET moral_score = ?, ethical_score = ?, alignment_moral = ?, alignment_ethical = ?,
                    last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1
                WHERE id = ?
            `).run(scores.moralScore, scores.ethicalScore, scores.moralLabel, scores.ethicalLabel, npcId);

            // The factions this NPC leads or belongs to read its events too.
            recomputeFactionsOfMember(npc.campaign_id, 'npc', npcId);

            // An act aimed at a faction it does not belong to: logged there as context.
            if (factionId) {
                const member = db.prepare(`
                    SELECT 1 FROM faction_affiliations
                    WHERE faction_id = ? AND entity_type = 'npc' AND entity_id = ? AND is_active = 1
                `).get(factionId, npcId);
                if (!member) {
                    factionRepository.addFactionEvent(
                        factionId,
                        sessionId as string,
                        `[INTERAZIONE NPC] ${npc.name}: ${description}`,
                        'GENERIC',
                        false,
                        0,
                        0,
                        0,
                    );
                }
            }
        })();
    },

    getNpcHistory: (npcId: number): any[] => historyOf('npcs', npcId),

    getAllNpcs: (campaignId: number): NpcEntry[] =>
        db.prepare('SELECT * FROM npc_dossier WHERE campaign_id = ?').all(campaignId) as NpcEntry[],

    getDirtyNpcDossiers: (campaignId: number): NpcEntry[] =>
        db.prepare('SELECT * FROM npc_dossier WHERE campaign_id = ? AND rag_sync_needed = 1').all(campaignId) as NpcEntry[],

    markNpcDirty: (id: number): void => markDirty('npcs', id),

    clearNpcDirtyFlag: (id: number): void => clearDirty('npcs', id),

    /** `location` is the atlas spelling «Macro - Micro»; the key beside it follows by trigger. */
    updateNpcLastSeenLocation: (id: number, location: string): void => {
        const res = db.prepare(`
            UPDATE npc_dossier SET last_seen_location = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ?
        `).run(location, id);
        if (res.changes > 0) console.log(`[NPC] 📍 Aggiornata posizione per #${id}: ${location}`);
    },

    updateNpcAliases: (id: number, aliases: string[]): boolean =>
        db.prepare(`
            UPDATE npc_dossier SET aliases = ?, last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1 WHERE id = ?
        `).run(aliases.join(','), id).changes > 0,

    /**
     * A new name for the NPC, carried by its history and the name lists of its fragments.
     * A name another NPC already has is refused, never merged: see `EntityNameConflictError`.
     */
    renameNpc: (id: number, newName: string): boolean => {
        const name = newName.trim();
        return db.transaction(() => {
            const npc = getById<NpcEntry>('npcs', id);
            if (!npc || !name || npc.name === name) return false;
            const other = findByName<NpcEntry>('npcs', npc.campaign_id, [name]);
            if (other && other.id !== id) throw new EntityNameConflictError('npcs', name);

            db.prepare('UPDATE npc_dossier SET name = ?, rag_sync_needed = 1 WHERE id = ?').run(name, id);
            db.prepare('UPDATE npc_history SET npc_name = ? WHERE entity_id = ?').run(name, id);
            // Element by element, never as text: see `renameAssociatedNpc`.
            knowledgeRepository.renameAssociatedNpc(npc.campaign_id, npc.name, name);
            console.log(`[DB] NPC Renamed: "${npc.name}" -> "${name}"`);
            return true;
        }).immediate();
    },

    deleteNpc: (id: number): boolean =>
        db.prepare('DELETE FROM npc_dossier WHERE id = ?').run(id).changes > 0,

    deleteNpcHistory: (id: number): boolean =>
        db.prepare('DELETE FROM npc_history WHERE entity_id = ?').run(id).changes > 0,

    /** The NPCs a session met: by the keys its history and its fragments carry. */
    getSessionEncounteredNPCs: (sessionId: string): NpcEntry[] => {
        // By id only. `recordings.present_npcs` holds the names said that evening, and a name read
        // today follows whoever holds it now: session 25 listed La Regina as «La Spietata», a name
        // that later belonged to another NPC. Measured on production, it added nobody that the
        // history and the fragment links did not already give.
        const ids = new Set<number>((db.prepare(`
            SELECT entity_id AS id FROM npc_history WHERE session_id = ? AND entity_id IS NOT NULL
            UNION
            SELECT l.npc_id FROM knowledge_fragment_entity l
              JOIN knowledge_fragments f ON f.id = l.fragment_id
             WHERE f.session_id = ? AND l.npc_id IS NOT NULL
        `).all(sessionId, sessionId) as Array<{ id: number }>).map((row) => row.id));
        if (ids.size === 0) return [];
        return db.prepare(`SELECT * FROM npc_dossier WHERE id IN (${[...ids].map(() => '?').join(',')})`)
            .all(...ids) as NpcEntry[];
    },

    /**
     * Finds the NPCs named in `query` (one question, or several concatenated).
     * NB: the match is "query CONTAINS name/alias", not the other way round — a
     * short NPC name ("Helena") can never contain a whole question as a
     * substring, so the direction matters.
     */
    findNpcDossierByName: (campaignId: number, query: string): any[] => {
        const queryLower = query.toLowerCase();
        const allNpcs = db.prepare(`
            SELECT short_id, name, role, status, description, aliases
            FROM npc_dossier
            WHERE campaign_id = ?
        `).all(campaignId) as Array<{ short_id: string; name: string; role: string; status: string; description: string; aliases: string | null }>;

        const matches = allNpcs.filter(npc => {
            const nameLower = (npc.name || '').toLowerCase();
            if (nameLower && queryLower.includes(nameLower)) return true;
            if (npc.aliases) {
                const aliases = npc.aliases.split(',').map(a => a.trim().toLowerCase()).filter(Boolean);
                if (aliases.some(alias => queryLower.includes(alias))) return true;
            }
            return false;
        });

        return matches.slice(0, 5);
    },

};
