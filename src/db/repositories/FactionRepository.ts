import { db } from '../client';
import {
    EntityNameConflictError, clearDirty, findByName, generatedEventExists, getById, getByShortId, getFactionMemberContributions,
    historyOf, markDirty, nameCopy, recomputeAlignmentForHistory, recomputeFactionAlignments,
} from './shared';
import {
    FactionEntry,
    FactionAffiliation,
    FactionHistoryEntry,
    ReputationLevel,
    FactionType,
    AffiliationRole,
    AffiliationEntityType,
    REPUTATION_SPECTRUM
} from '../types';
import { generateShortId, withShortIdRetry } from '../utils/idGenerator';
import { recordAliases } from '../utils/aliases';
import { getMoralAlignment, getEthicalAlignment, ROLE_PRIORITY, getReputationLabel, getReputationScoreForLabel, alignmentWeightForLabel, getStoredAlignmentLabel } from '../../utils/alignmentUtils';
import { getCampaignLocale, t } from '../../i18n';
import { knowledgeRepository } from './KnowledgeRepository';
import { officialFactionHeader } from '../../bard/rag/cardHeaders';

export type AffiliationChange = 'created' | 'reactivated' | 'role_changed' | 'unchanged' | 'protected' | 'failed';

export interface FactionMergeReport {
    historyRepointed: number;
    affiliationsRepointed: number;
    artifactsRepointed: number;
    ragFragmentsDeleted: number;
    ragRefsRewritten: number;
    shortIdRegenerated: boolean;
    manualPropagated: boolean;
}

function recomputeAlignmentOfFaction(factionId: number): void {
    const row = db.prepare(`SELECT campaign_id FROM factions WHERE id = ?`).get(factionId) as { campaign_id: number } | undefined;
    if (row) recomputeFactionAlignments(row.campaign_id, [factionId]);
}

function recomputeFactionAlignment(faction: FactionEntry): void {
    // Shared aggregation + write-back (repositories/shared.ts): identical to
    // NPCs/PCs, and reused by the single-event edit/delete via the API too.
    recomputeAlignmentForHistory(faction.campaign_id, 'faction_history', faction.id);
}

/** The faction with this id, or an error: every caller below holds an id it has resolved. */
function requireFaction(id: number): FactionEntry {
    const faction = getById<FactionEntry>('factions', id);
    if (!faction) throw new Error(`Faction ${id} does not exist`);
    return faction;
}

export const factionRepository = {
    // =============================================
    // FACTION CRUD
    // =============================================

    createFaction: (
        campaignId: number,
        name: string,
        options?: {
            description?: string;
            type?: FactionType;
            isParty?: boolean;
            sessionId?: string;
            isManual?: boolean;
        }
    ): FactionEntry | null => db.transaction((): FactionEntry | null => {
        const type = options?.type || 'GENERIC';
        const isParty = options?.isParty ? 1 : 0;
        const isManual = options?.isManual ? 1 : 0;

        // `rag_sync_needed` is spelled out rather than left to the column default, which is
        // 0: a faction that has just been created has no card at all, so it is waiting for
        // one by definition. Left implicit, a creation whose card could not be written was
        // invisible to the sweep for good. `alignment_seeded` likewise: on a database that
        // got the column by ALTER its default is 0, which would re-seed a new faction at boot.
        const insert = db.prepare(`
            INSERT INTO factions (campaign_id, name, description, type, is_party, first_session_id, is_manual, short_id, manual_description, rag_sync_needed, alignment_seeded)
            VALUES ($campaignId, $name, $description, $type, $isParty, $sessionId, $isManual, $shortId, $manualDescription, 1, 1)
        `);
        const baseParams = {
            campaignId,
            name,
            description: options?.description || null,
            type,
            isParty,
            isPerson: isParty,
            sessionId: options?.sessionId || null,
            isManual,
            manualDescription: isManual ? (options?.description || null) : null
        };

        try {
            // withShortIdRetry recovers a short_id race; a name collision
            // exhausts the retries and rethrows, handled below as "already
            // exists" (factions has a UNIQUE(campaign_id, name) too).
            const shortId = withShortIdRetry('factions', sid => insert.run({ ...baseParams, shortId: sid }));
            console.log(`[Faction] ⚔️ Creata fazione: ${name} [#${shortId}]${isParty ? ' (PARTY)' : ''}`);
            return factionRepository.findFactionByName(campaignId, name);
        } catch (e: any) {
            if (e.message?.includes('UNIQUE constraint')) {
                console.log(`[Faction] ⚠️ Fazione "${name}" già esistente.`);
                return factionRepository.findFactionByName(campaignId, name);
            }
            throw e;
        }
    }).immediate(),

    updateFaction: (
        id: number,
        fields: Partial<Omit<FactionEntry, 'id' | 'campaign_id' | 'short_id'>>,
        isManual: boolean = true
    ): boolean => {
        const sets: string[] = [];
        const params: any = { id };

        if (fields.description !== undefined) {
            sets.push('description = $description');
            params.description = fields.description;
            if (isManual) {
                sets.push('manual_description = $description');
            }
        }
        if (fields.type !== undefined) { sets.push('type = $type'); params.type = fields.type; }
        if (fields.status !== undefined) { sets.push('status = $status'); params.status = fields.status; }
        if (fields.leader_npc_id !== undefined) { sets.push('leader_npc_id = $leaderNpcId'); params.leaderNpcId = fields.leader_npc_id; }
        if (fields.headquarters_location_id !== undefined) { sets.push('headquarters_location_id = $hqLocId'); params.hqLocId = fields.headquarters_location_id; }
        if (fields.alignment_moral !== undefined) { sets.push('alignment_moral = $alignmentMoral'); params.alignmentMoral = fields.alignment_moral; }
        if (fields.alignment_ethical !== undefined) { sets.push('alignment_ethical = $alignmentEthical'); params.alignmentEthical = fields.alignment_ethical; }

        if (sets.length === 0) return false;

        sets.push('last_updated = CURRENT_TIMESTAMP');
        sets.push('rag_sync_needed = 1');
        if (isManual) sets.push('is_manual = 1');

        const res = db.prepare(`
            UPDATE factions SET ${sets.join(', ')} WHERE id = $id
        `).run(params);

        return res.changes > 0;
    },

    getFactionById: (id: number): FactionEntry | null => getById<FactionEntry>('factions', id),

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findFactionByName: (campaignId: number, name: string): FactionEntry | null =>
        findByName<FactionEntry>('factions', campaignId, [name]),

    getFactionByShortId: (campaignId: number, shortId: string): FactionEntry | null =>
        getByShortId<FactionEntry>('factions', campaignId, shortId),

    listFactions: (campaignId: number, includeParty: boolean = true): FactionEntry[] => {
        if (includeParty) {
            return db.prepare(`
                SELECT * FROM factions 
                WHERE campaign_id = ? 
                ORDER BY is_party DESC, last_updated DESC
            `).all(campaignId) as FactionEntry[];
        }
        return db.prepare(`
            SELECT * FROM factions 
            WHERE campaign_id = ? AND is_party = 0
            ORDER BY last_updated DESC
        `).all(campaignId) as FactionEntry[];
    },

    deleteFaction: (id: number): boolean => {
        const faction = getById<FactionEntry>('factions', id);
        if (!faction) return false;
        if (faction.is_party) {
            console.warn(`[Faction] ⚠️ Non è possibile eliminare la fazione Party.`);
            return false;
        }
        return db.prepare('DELETE FROM factions WHERE id = ?').run(id).changes > 0;
    },

    /**
     * A new name for the faction, carried by its history through its key. A name another
     * faction already has is refused, never merged: see `EntityNameConflictError`.
     */
    renameFaction: (id: number, newName: string): boolean => {
        const name = newName.trim();
        return db.transaction(() => {
            const faction = getById<FactionEntry>('factions', id);
            if (!faction || !name) return false;
            if (faction.name === name) return true;
            const other = findByName<FactionEntry>('factions', faction.campaign_id, [name]);
            if (other && other.id !== id) throw new EntityNameConflictError('factions', name);
            db.prepare('UPDATE factions SET name = ?, last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1 WHERE id = ?').run(name, id);
            db.prepare('UPDATE faction_history SET faction_name = ? WHERE entity_id = ?').run(name, id);
            return true;
        }).immediate();
    },

    // =============================================
    // PARTY FACTION
    // =============================================

    getPartyFaction: (campaignId: number): FactionEntry | null => {
        return db.prepare(`
            SELECT * FROM factions 
            WHERE campaign_id = ? AND is_party = 1
        `).get(campaignId) as FactionEntry | null;
    },

    createPartyFaction: (campaignId: number, name: string = 'Heros Party'): FactionEntry | null => db.transaction((): FactionEntry | null => {
        // Check if party faction already exists
        const existing = factionRepository.getPartyFaction(campaignId);
        if (existing) {
            console.log(`[Faction] ⚠️ Party faction già esistente: ${existing.name}`);
            return existing;
        }

        const party = factionRepository.createFaction(campaignId, name, {
            type: 'PARTY',
            isParty: true,
            description: 'Il gruppo di avventurieri protagonista della campagna.'
        });

        // Auto-affiliate all existing PCs (excluding DM)
        if (party) {
            const characters = db.prepare(`
                SELECT c.rowid, c.user_id, c.character_name, c.class
                FROM characters c
                LEFT JOIN campaign_members cm
                  ON cm.campaign_id = c.campaign_id AND cm.user_id = c.user_id
                WHERE c.campaign_id = ? AND c.status = 'ACTIVE'
                  AND COALESCE(cm.role, 'PLAYER') <> 'MASTER'
            `).all(campaignId) as Array<{ rowid: number; user_id: string; character_name: string; class: string }>;

            for (const char of characters) {
                factionRepository.addAffiliation(party.id, 'pc', char.rowid, { role: 'MEMBER' });
                console.log(`[Faction] 🤝 Auto-affiliato PC: ${char.character_name} -> ${name}`);
            }
        }

        return party;
    }).immediate(),

    renamePartyFaction: (campaignId: number, newName: string): boolean => {
        const party = factionRepository.getPartyFaction(campaignId);
        if (!party) return false;

        return factionRepository.renameFaction(party.id, newName);
    },

    /**
     * Ensures all PCs (excluding DM) are affiliated to the party faction.
     * Called on each command to keep party membership in sync.
     */
    ensurePartyMembership: (campaignId: number, partyId: number): void => db.transaction((): void => {
        // Get all PCs not yet in the party (excluding DM)
        const unaffiliatedPCs = db.prepare(`
            SELECT c.rowid, c.character_name 
            FROM characters c
            LEFT JOIN faction_affiliations fa 
                ON fa.entity_type = 'pc' AND fa.entity_id = c.rowid AND fa.faction_id = ?
            LEFT JOIN campaign_members cm
                ON cm.campaign_id = c.campaign_id AND cm.user_id = c.user_id
            WHERE c.campaign_id = ? 
              AND c.status = 'ACTIVE'
              AND COALESCE(cm.role, 'PLAYER') <> 'MASTER'
              AND fa.id IS NULL
        `).all(partyId, campaignId) as Array<{ rowid: number; character_name: string }>;

        for (const pc of unaffiliatedPCs) {
            factionRepository.addAffiliation(partyId, 'pc', pc.rowid, { role: 'MEMBER' });
            console.log(`[Faction] 🤝 Sync PC al party: ${pc.character_name}`);
        }
    }).immediate(),

    // =============================================
    // REPUTATION
    // =============================================

    setFactionReputation: (campaignId: number, factionId: number, reputation: ReputationLevel): void => {
        const score = getReputationScoreForLabel(reputation);
        db.prepare(`
            INSERT INTO faction_reputation (campaign_id, faction_id, reputation, reputation_score)
            VALUES ($campaignId, $factionId, $reputation, $score)
            ON CONFLICT(campaign_id, faction_id)
            DO UPDATE SET reputation = $reputation, reputation_score = $score, last_updated = CURRENT_TIMESTAMP
        `).run({ campaignId, factionId, reputation, score });

        console.log(`[Faction] 📊 Reputazione impostata: Faction #${factionId} -> ${reputation} (score: ${score})`);
    },

    getFactionReputation: (campaignId: number, factionId: number): ReputationLevel => {
        const row = db.prepare(`
            SELECT reputation FROM faction_reputation 
            WHERE campaign_id = ? AND faction_id = ?
        `).get(campaignId, factionId) as { reputation: ReputationLevel } | undefined;

        return row?.reputation || 'NEUTRAL';
    },

    adjustReputation: (campaignId: number, factionId: number, direction: 'UP' | 'DOWN'): ReputationLevel => db.transaction((): ReputationLevel => {
        const current = factionRepository.getFactionReputation(campaignId, factionId);
        const currentIndex = REPUTATION_SPECTRUM.indexOf(current);

        let newIndex = currentIndex;
        if (direction === 'UP' && currentIndex < REPUTATION_SPECTRUM.length - 1) {
            newIndex = currentIndex + 1;
        } else if (direction === 'DOWN' && currentIndex > 0) {
            newIndex = currentIndex - 1;
        }

        const newReputation = REPUTATION_SPECTRUM[newIndex];
        factionRepository.setFactionReputation(campaignId, factionId, newReputation);

        return newReputation;
    }).immediate(),

    // =============================================
    // AFFILIATIONS
    // =============================================

    /**
     * Creates or updates a membership and says what changed, so the caller
     * logs a MEMBER_JOIN only when there is something to log (ingestion used to
     * log one per session for a member who had been there all along).
     *
     * A row a person set (`is_manual`) is left alone by anything that is not a
     * person: `protected`.
     */
    addAffiliation: (
        factionId: number,
        entityType: AffiliationEntityType,
        entityId: number,
        options?: {
            role?: AffiliationRole;
            sessionId?: string;
            /** `undefined` keeps the current notes; an empty string clears them. */
            notes?: string;
            isManual?: boolean;
        }
    ): AffiliationChange => db.transaction((): AffiliationChange => {
        const existing = db.prepare(`
            SELECT role, is_active, is_manual FROM faction_affiliations
            WHERE faction_id = ? AND entity_type = ? AND entity_id = ?
        `).get(factionId, entityType, entityId) as { role: string | null; is_active: number; is_manual: number } | undefined;
        if (existing?.is_manual && !options?.isManual) return 'protected';

        const role = options?.role ?? existing?.role ?? 'MEMBER';
        try {
            db.prepare(`
                INSERT INTO faction_affiliations (faction_id, entity_type, entity_id, role, joined_session_id, notes, is_manual)
                VALUES ($factionId, $entityType, $entityId, $role, $sessionId, $notes, $isManual)
                ON CONFLICT(faction_id, entity_type, entity_id)
                DO UPDATE SET role = $role, is_active = 1,
                    notes = CASE WHEN $keepNotes THEN notes ELSE $notes END,
                    is_manual = MAX(is_manual, $isManual)
            `).run({
                factionId,
                entityType,
                entityId,
                role,
                sessionId: options?.sessionId || null,
                notes: options?.notes || null,
                keepNotes: options?.notes === undefined ? 1 : 0,
                isManual: options?.isManual ? 1 : 0,
            });
        } catch (e) {
            console.error('[Faction] ❌ Failed to add affiliation:', e);
            return 'failed';
        }

        const change: AffiliationChange = !existing ? 'created'
            : !existing.is_active ? 'reactivated'
            : existing.role !== role ? 'role_changed'
            : 'unchanged';
        // A new member brings their past actions with them, and a role decides
        // whether they count (an ally's conduct is not the faction's).
        if (change !== 'unchanged') recomputeAlignmentOfFaction(factionId);
        return change;
    }).immediate(),

    /**
     * Ends a membership (soft delete). Returns whether an active membership
     * ended; a row a person set is not ended by anything but a person.
     */
    removeAffiliation: (
        factionId: number,
        entityType: AffiliationEntityType,
        entityId: number,
        options?: { isManual?: boolean },
    ): boolean => {
        const res = db.prepare(`
            UPDATE faction_affiliations
            SET is_active = 0, is_manual = MAX(is_manual, $isManual)
            WHERE faction_id = $factionId AND entity_type = $entityType AND entity_id = $entityId
              AND is_active = 1 AND ($isManual = 1 OR is_manual = 0)
        `).run({ factionId, entityType, entityId, isManual: options?.isManual ? 1 : 0 });

        // A member who leaves takes their actions with them.
        if (res.changes > 0) recomputeAlignmentOfFaction(factionId);
        return res.changes > 0;
    },

    /** Recomputes the given factions of a campaign, or all of them. */
    recomputeAlignments: (campaignId: number, factionIds?: Iterable<number | null | undefined>): void =>
        recomputeFactionAlignments(campaignId, factionIds),

    /** A faction's members' weighted actions on its behalf, as its alignment reads them. */
    getMemberContributions: (campaignId: number, factionId: number) =>
        getFactionMemberContributions(campaignId, factionId),

    // `faction_short_id` is additive — existing callers read faction_name only —
    // and is what lets a client link an affiliation back to the faction's page.
    getEntityFactions: (entityType: AffiliationEntityType, entityId: number, activeOnly: boolean = true): Array<FactionAffiliation & { faction_short_id: string | null }> => {
        const query = activeOnly
            ? `SELECT fa.*, f.name as faction_name, f.short_id as faction_short_id
               FROM faction_affiliations fa
               JOIN factions f ON fa.faction_id = f.id
               WHERE fa.entity_type = ? AND fa.entity_id = ? AND fa.is_active = 1`
            : `SELECT fa.*, f.name as faction_name, f.short_id as faction_short_id
               FROM faction_affiliations fa
               JOIN factions f ON fa.faction_id = f.id
               WHERE fa.entity_type = ? AND fa.entity_id = ?`;

        return db.prepare(query).all(entityType, entityId) as Array<FactionAffiliation & { faction_short_id: string | null }>;
    },

    getFactionMembers: (factionId: number, entityType?: AffiliationEntityType, activeOnly: boolean = true): any[] => {
        let query = `
            SELECT fa.*, 
                   CASE 
                     WHEN fa.entity_type = 'npc' THEN n.name 
                     WHEN fa.entity_type = 'location' THEN a.macro_location || ' | ' || a.micro_location
                     ELSE 'ID:' || fa.entity_id
                   END as entity_name
            FROM faction_affiliations fa
            LEFT JOIN npc_dossier n ON fa.entity_type = 'npc' AND fa.entity_id = n.id
            LEFT JOIN location_atlas a ON fa.entity_type = 'location' AND fa.entity_id = a.id
            WHERE fa.faction_id = ?
        `;
        const params: any[] = [factionId];

        if (entityType) {
            query += ` AND fa.entity_type = ?`;
            params.push(entityType);
        }

        if (activeOnly) {
            query += ` AND fa.is_active = 1`;
        }

        return db.prepare(query).all(...params) as any[];
    },

    /**
     * Faction members with the target's display name and short_id resolved.
     *
     * Kept apart from getFactionMembers, which is used by the bot's `$faction`
     * embed and renders a PC as the literal 'ID:7' — its CASE has no branch for
     * 'pc'. The short_id column is what lets the web link a member to its own
     * page — for a player character too, since they gained one; `user_id` stays
     * beside it because the page still wants to say whose character this is.
     *
     * The 'pc' join goes through characters.id, which is how
     * faction_affiliations addresses characters (see the schema note in
     * un rowid implicito non è una foreign key dichiarata).
     */
    listFactionMembersDetailed: (
        factionId: number,
        activeOnly: boolean = true,
    ): Array<{
        entity_type: AffiliationEntityType;
        entity_id: number;
        role: AffiliationRole;
        is_active: number;
        is_manual: number;
        notes: string | null;
        joined_session_id: string | null;
        name: string | null;
        short_id: string | null;
        user_id: string | null;
    }> => {
        const query = `
            SELECT fa.entity_type, fa.entity_id, fa.role, fa.is_active, fa.is_manual, fa.notes, fa.joined_session_id,
                   CASE
                     WHEN fa.entity_type = 'npc' THEN n.name
                     WHEN fa.entity_type = 'location' THEN a.macro_location || ' | ' || a.micro_location
                     WHEN fa.entity_type = 'pc' THEN c.character_name
                   END as name,
                   CASE
                     WHEN fa.entity_type = 'npc' THEN n.short_id
                     WHEN fa.entity_type = 'location' THEN a.short_id
                     WHEN fa.entity_type = 'pc' THEN c.short_id
                   END as short_id,
                   c.user_id as user_id
            FROM faction_affiliations fa
            LEFT JOIN npc_dossier n ON fa.entity_type = 'npc' AND fa.entity_id = n.id
            LEFT JOIN location_atlas a ON fa.entity_type = 'location' AND fa.entity_id = a.id
            LEFT JOIN characters c ON fa.entity_type = 'pc' AND fa.entity_id = c.id
            WHERE fa.faction_id = ?${activeOnly ? ' AND fa.is_active = 1' : ''}
            ORDER BY fa.entity_type, name
        `;
        return db.prepare(query).all(factionId) as any[];
    },

    /**
     * Every faction with the party's standing toward it.
     *
     * The party faction itself is excluded — you have no standing with
     * yourself — as a decision this endpoint owns.
     */
    listFactionsWithReputation: (campaignId: number): Array<FactionEntry & { reputation: ReputationLevel }> => {
        return db.prepare(`
            SELECT f.*, COALESCE(fr.reputation, 'NEUTRAL') as reputation
            FROM factions f
            LEFT JOIN faction_reputation fr ON f.id = fr.faction_id AND fr.campaign_id = f.campaign_id
            WHERE f.campaign_id = ?
            ORDER BY f.is_party DESC, f.name
        `).all(campaignId) as Array<FactionEntry & { reputation: ReputationLevel }>;
    },

    countFactionMembers: (factionId: number): { npcs: number; locations: number; pcs: number } => {
        const counts = db.prepare(`
            SELECT entity_type, COUNT(*) as count 
            FROM faction_affiliations 
            WHERE faction_id = ? AND is_active = 1
            GROUP BY entity_type
        `).all(factionId) as Array<{ entity_type: string; count: number }>;

        const result = { npcs: 0, locations: 0, pcs: 0 };
        for (const row of counts) {
            if (row.entity_type === 'npc') result.npcs = row.count;
            else if (row.entity_type === 'location') result.locations = row.count;
            else if (row.entity_type === 'pc') result.pcs = row.count;
        }
        return result;
    },

    // =============================================
    // HISTORY
    // =============================================

    addFactionEvent: (
        factionId: number,
        sessionId: string | null,
        description: string,
        eventType: FactionHistoryEntry['event_type'],
        isManual: boolean = false,
        reputationChange: number = 0,
        moralWeight: number = 0,
        ethicalWeight: number = 0,
        timestamp?: number
    ): void => {
        db.transaction(() => {
            const faction = requireFaction(factionId);
            const campaignId = faction.campaign_id;
            // Reputation below is *accumulated*, not recomputed, so replaying a
            // session (crash resume, $reprocess) must not reach it twice. The
            // insert and the accumulation share this transaction, so returning
            // here is enough — there is no half-applied state to repair.
            if (!isManual && generatedEventExists('factions', factionId, sessionId, description)) return;

            db.prepare(`
                INSERT INTO faction_history (campaign_id, entity_id, faction_name, session_id, event_type, description, timestamp,
                    is_manual, reputation_change_value, moral_weight, ethical_weight)
                VALUES (?, ?, ${nameCopy('factions')}, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(campaignId, factionId, factionId, sessionId || null, eventType, description, timestamp || Date.now(),
                isManual ? 1 : 0, reputationChange, moralWeight, ethicalWeight);

            // Reputation accumulates, and its label follows the score.
            if (reputationChange !== 0 && !faction.is_party) {
                db.prepare(`
                    INSERT INTO faction_reputation (campaign_id, faction_id, reputation, reputation_score)
                    VALUES ($campaignId, $factionId, 'NEUTRAL', MIN(50, MAX(-50, $change)))
                    ON CONFLICT(campaign_id, faction_id)
                    DO UPDATE SET
                        reputation_score = MIN(50, MAX(-50, COALESCE(reputation_score, 0) + $change)),
                        last_updated = CURRENT_TIMESTAMP
                `).run({ campaignId, factionId, change: reputationChange });
                const row = db.prepare(`
                    SELECT reputation_score FROM faction_reputation WHERE campaign_id = ? AND faction_id = ?
                `).get(campaignId, factionId) as { reputation_score: number } | undefined;
                const newScore = row?.reputation_score ?? 0;
                const newLabel = getReputationLabel(newScore);
                db.prepare('UPDATE faction_reputation SET reputation = ? WHERE campaign_id = ? AND faction_id = ?')
                    .run(newLabel, campaignId, factionId);
                console.log(`[Faction] 📊 Reputation Score: ${faction.name} = ${newScore} → ${newLabel}`);
            }

            // Alignment: average of the non-zero weights only * 10. Neutral events do NOT
            // enter the denominator: they are the bulk of the history, and counting them
            // would make every faction converge on NEUTRAL as it gets mentioned (see
            // computeAggregatedAlignmentScore and alignment_average.test.ts).
            recomputeFactionAlignment(faction);
        })();
    },

    /**
     * Records the alignment a faction was first described with as its first
     * weighted event (`INITIAL_ALIGNMENT`). The label becomes a starting point
     * that later events dilute — visible and editable in the timeline — instead
     * of a column the next recompute silently overwrote. Neutral on both axes
     * weighs nothing, so nothing is written.
     */
    seedInitialAlignment: (
        factionId: number,
        moralLabel: string | null | undefined,
        ethicalLabel: string | null | undefined,
        sessionId: string | null,
    ): boolean => {
        const moral = alignmentWeightForLabel(moralLabel);
        const ethical = alignmentWeightForLabel(ethicalLabel);
        if (moral === 0 && ethical === 0) return false;
        const locale = getCampaignLocale(requireFaction(factionId).campaign_id);
        const alignment = getStoredAlignmentLabel(locale, getMoralAlignment(moral * 10), getEthicalAlignment(ethical * 10));
        factionRepository.addFactionEvent(
            factionId, sessionId,
            t(locale, 'ingest.factionInitialAlignment', { alignment }),
            'INITIAL_ALIGNMENT', false, 0, moral, ethical,
        );
        return true;
    },

    /**
     * Clears generated REPUTATION_CHANGE events for a given (campaign, faction, session)
     * and reverses their effects on the reputation score. Provides idempotency
     * so re-processing a session doesn't double-count reputation changes.
     */
    clearSessionFactionEvents: (factionId: number, sessionId: string): void => {
        db.transaction(() => {
            const faction = requireFaction(factionId);
            const campaignId = faction.campaign_id;
            const row = db.prepare(`
                SELECT COALESCE(SUM(reputation_change_value), 0) as total_rep, COUNT(*) as cnt
                FROM faction_history
                WHERE entity_id = ? AND session_id = ? AND event_type = 'REPUTATION_CHANGE' AND COALESCE(is_manual, 0) = 0
            `).get(factionId, sessionId) as { total_rep: number; cnt: number } | undefined;
            if (!row || row.cnt === 0) return;

            // Reverse the reputation score, and re-derive its label.
            if (row.total_rep !== 0 && !faction.is_party) {
                db.prepare(`
                    UPDATE faction_reputation
                    SET reputation_score = MIN(50, MAX(-50, COALESCE(reputation_score, 0) - $reversal)),
                        last_updated = CURRENT_TIMESTAMP
                    WHERE campaign_id = $campaignId AND faction_id = $factionId
                `).run({ campaignId, factionId, reversal: row.total_rep });
                const updated = db.prepare(`
                    SELECT reputation_score FROM faction_reputation WHERE campaign_id = ? AND faction_id = ?
                `).get(campaignId, factionId) as { reputation_score: number } | undefined;
                db.prepare('UPDATE faction_reputation SET reputation = ? WHERE campaign_id = ? AND faction_id = ?')
                    .run(getReputationLabel(updated?.reputation_score ?? 0), campaignId, factionId);
            }

            db.prepare(`
                DELETE FROM faction_history
                WHERE entity_id = ? AND session_id = ? AND event_type = 'REPUTATION_CHANGE' AND COALESCE(is_manual, 0) = 0
            `).run(factionId, sessionId);

            // With avg-based scores, deleting rows can change the denominator even when the
            // deleted weights sum to zero.
            recomputeFactionAlignment(faction);
            console.log(`[Faction] 🔄 Cleared session ${sessionId} REPUTATION_CHANGE events for ${faction.name} (reversed rep: ${row.total_rep})`);
        })();
    },

    /** A reviewed historical correction owns this session's reputation entry. */
    hasManualSessionReputationChange: (factionId: number, sessionId: string): boolean =>
        Boolean(db.prepare(`SELECT 1 FROM faction_history
            WHERE entity_id = ? AND session_id = ? AND event_type = 'REPUTATION_CHANGE' AND is_manual = 1 LIMIT 1`)
            .get(factionId, sessionId)),

    getFactionHistory: (factionId: number): FactionHistoryEntry[] => historyOf<FactionHistoryEntry>('factions', factionId),

    // =============================================
    // MERGE
    // =============================================
    mergeFactionsById: (
        campaignId: number,
        sourceId: number,
        targetId: number,
        mergedDescription?: string
    ): FactionMergeReport | null => {
        const source = factionRepository.getFactionById(sourceId);
        const target = factionRepository.getFactionById(targetId);

        if (!source || !target || source.campaign_id !== campaignId || target.campaign_id !== campaignId) {
            return null;
        }
        if (source.id === target.id || source.is_party === 1 || target.is_party === 1) return null;

        const report: FactionMergeReport = {
            historyRepointed: 0,
            affiliationsRepointed: 0,
            artifactsRepointed: 0,
            ragFragmentsDeleted: 0,
            ragRefsRewritten: 0,
            shortIdRegenerated: Boolean(
                source.short_id && target.short_id && source.short_id === target.short_id,
            ),
            manualPropagated: target.is_manual !== 1 && source.is_manual === 1,
        };

        db.transaction(() => {
            // 1. The survivor keeps its own fields; an explicit description wins,
            // otherwise a description from the loser only fills the gap.
            const description = mergedDescription?.trim()
                || target.description
                || source.description
                || null;
            const manualDescription = (target as any).manual_description
                || (source as any).manual_description
                || (report.manualPropagated ? source.description : null);
            db.prepare(`
                UPDATE factions
                SET description = ?,
                    rag_sync_needed = 1,
                    last_updated = CURRENT_TIMESTAMP,
                    is_manual = CASE WHEN ? THEN 1 ELSE is_manual END,
                    manual_description = CASE WHEN ? THEN COALESCE(?, manual_description) ELSE manual_description END
                WHERE id = ?
            `).run(
                description,
                report.manualPropagated ? 1 : 0,
                report.manualPropagated ? 1 : 0,
                manualDescription,
                target.id,
            );

            if (report.shortIdRegenerated) {
                db.prepare('UPDATE factions SET short_id = ? WHERE id = ?')
                    .run(generateShortId('factions'), target.id);
            }

            // 2. Move History (name copy + key → target)
            const history = db.prepare('UPDATE faction_history SET faction_name = ?, entity_id = ? WHERE entity_id = ?')
                .run(target.name, target.id, source.id);
            report.historyRepointed = history.changes;

            // 3. Move Affiliations (uses faction_id)
            // Handle unique constraint manually to avoid losing metadata if possible
            const sourceAffiliations = db.prepare('SELECT * FROM faction_affiliations WHERE faction_id = ?').all(source.id) as FactionAffiliation[];

            for (const aff of sourceAffiliations) {
                const conflict = db.prepare(`
                    SELECT id, role, notes, is_active, joined_session_id
                    FROM faction_affiliations 
                    WHERE faction_id = ? AND entity_type = ? AND entity_id = ?
                `).get(target.id, aff.entity_type, aff.entity_id) as FactionAffiliation | undefined;

                if (conflict) {
                    // Conflict: Combine notes, keep role with highest priority
                    const newNotes = [
                        conflict.notes,
                        aff.notes ? `[Fusa da ${source.name}] ${aff.notes}` : null,
                    ].filter(Boolean).join('\n') || null;
                    const sourcePriority = ROLE_PRIORITY[aff.role] ?? 0;
                    const targetPriority = ROLE_PRIORITY[conflict.role] ?? 0;
                    const bestRole = sourcePriority > targetPriority ? aff.role : conflict.role;
                    db.prepare(`
                        UPDATE faction_affiliations
                        SET notes = ?,
                            is_active = MAX(is_active, ?),
                            role = ?,
                            joined_session_id = COALESCE(joined_session_id, ?)
                        WHERE id = ?
                    `).run(newNotes, aff.is_active, bestRole, aff.joined_session_id, conflict.id);

                    // Delete source affiliation
                    db.prepare('DELETE FROM faction_affiliations WHERE id = ?').run(aff.id);
                } else {
                    // No conflict: just reassign
                    db.prepare('UPDATE faction_affiliations SET faction_id = ? WHERE id = ?').run(target.id, aff.id);
                }
                report.affiliationsRepointed++;
            }

            // 4. Move Artifacts
            const artifacts = db.prepare(`
                UPDATE artifacts 
                SET faction_id = ? 
                WHERE campaign_id = ? AND faction_id = ?
            `).run(target.id, campaignId, source.id);
            report.artifactsRepointed = artifacts.changes;

            // 5. If the survivor is neutral, keep the loser's explicit reputation
            // if any; otherwise the survivor stays authoritative.
            const sourceRep = factionRepository.getFactionReputation(campaignId, source.id);
            const targetRep = factionRepository.getFactionReputation(campaignId, target.id);
            if (targetRep === 'NEUTRAL' && sourceRep !== 'NEUTRAL') {
                factionRepository.setFactionReputation(campaignId, target.id, sourceRep);
            }

            // 6. Memory: merge the cards into a single chronological fragment and
            // repoint both the legacy JSON name and the typed faction:<id> refs.
            report.ragFragmentsDeleted = knowledgeRepository.mergeEntityRagSnapshots(
                campaignId,
                'FACTION_UPDATE',
                officialFactionHeader(source.name),
                officialFactionHeader(target.name),
            );
            report.ragRefsRewritten += knowledgeRepository.rewriteFactionRagAssociatedRefs(
                campaignId,
                source.name,
                target.name,
            );
            report.ragRefsRewritten += knowledgeRepository.rewriteTypedEntityRagRefs(
                campaignId,
                'faction',
                source.id,
                target.id,
            );

            // 7. The survivor keeps the absorbed name as an alias — the one thing
            //    this merge used to throw away — and then the source goes.
            recordAliases(
                campaignId,
                'factions',
                { id: target.id, name: target.name },
                { id: source.id, name: source.name, aliases: (source as any).aliases },
            );

            // 8. Delete source faction (reputation residua in CASCADE).
            db.prepare('DELETE FROM factions WHERE id = ?').run(source.id);

            // A unified history = the alignment recomputed on the survivor.
            recomputeFactionAlignment(target);
        })();

        try {
            const { invalidateEntityVectors } = require('../../bard/reconciliation/semantic');
            invalidateEntityVectors(campaignId);
        } catch (error) {
            console.warn('[Faction] ⚠️ invalidateEntityVectors non disponibile (skip):', (error as Error).message);
        }

        console.log(`[Faction] 🔀 Merged: ${source.name} -> ${target.name}`);
        return report;
    },

    // =============================================
    // RAG SYNC
    // =============================================

    markFactionDirty: (id: number): void => markDirty('factions', id),

    getDirtyFactions: (campaignId: number): FactionEntry[] => {
        return db.prepare('SELECT * FROM factions WHERE campaign_id = ? AND rag_sync_needed = 1').all(campaignId) as FactionEntry[];
    },

    clearFactionDirtyFlag: (id: number): void => clearDirty('factions', id),

    // =============================================
    // COMPUTED ALIGNMENT (On-Demand)
    // =============================================

    // =============================================
    // SEARCH
    // =============================================

    /** Factions whose name contains the query, or is contained in it: a search, not an identity. */
    searchFactions: (campaignId: number, query: string): FactionEntry[] => {
        // Normalize the query by stripping leading common articles (optional, but it helps)
        // For now we use a bidirectional SQL approach
        return db.prepare(`
            SELECT * FROM factions
            WHERE campaign_id = $campaignId 
            AND (
                lower(name) LIKE '%' || lower($query) || '%' -- Name contains Query (es. "Culto del Drago" trova "Culto")
                OR (
                   length(name) > 3 
                   AND lower($query) LIKE '%' || lower(name) || '%' -- Query contains Name (es. "il Culto" trova "Culto")
                )
            )
            LIMIT 5
        `).all({ campaignId, query }) as FactionEntry[];
    }
};
