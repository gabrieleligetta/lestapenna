import { db } from '../client';
import {
    AlignmentHistoryTable,
    isAlignmentHistoryTable,
    recomputeAlignmentForHistory,
    recomputeFactionAlignments,
} from './shared';
import { getReputationLabel } from '../../utils/alignmentUtils';

/** The key to the entity in the weighted history tables. */
const ALIGNMENT_KEY_COLUMN: Record<AlignmentHistoryTable, string> = {
    npc_history: 'entity_id',
    character_history: 'character_id',
    faction_history: 'entity_id',
};

/**
 * Campaign + key of the entity the event belongs to, read from the row
 * itself: needed to re-aggregate the alignment after an edit or a deletion.
 * `tableName` is always a literal from the caller, never user input.
 */
function eventOwner(
    tableName: AlignmentHistoryTable,
    eventId: number,
): EventOwner | undefined {
    const reputation = tableName === 'faction_history' ? 'COALESCE(reputation_change_value, 0)' : '0';
    return db.prepare(
        `SELECT campaign_id, ${ALIGNMENT_KEY_COLUMN[tableName]} AS owner_id, ${reputation} AS reputation_change_value
         FROM ${tableName} WHERE id = ?`
    ).get(eventId) as EventOwner | undefined;
}

interface EventOwner {
    campaign_id: number;
    /** The history row's own key to its entity. */
    owner_id: number | null;
    reputation_change_value: number;
}

export interface EventWeights {
    moral_weight?: number;
    ethical_weight?: number;
    reputation_change_value?: number;
}

function applyFactionReputationDelta(
    owner: { campaign_id: number; owner_id: number | null },
    delta: number,
): void {
    if (delta === 0) return;
    const faction = db.prepare('SELECT id FROM factions WHERE id = ? AND is_party = 0')
        .get(owner.owner_id) as { id: number } | undefined;
    if (!faction) return;
    db.prepare(`
        INSERT INTO faction_reputation (campaign_id, faction_id, reputation, reputation_score)
        VALUES (@campaignId, @factionId, @label, MIN(50, MAX(-50, @delta)))
        ON CONFLICT(campaign_id, faction_id) DO UPDATE SET
            reputation_score = MIN(50, MAX(-50, COALESCE(reputation_score, 0) + @delta)),
            last_updated = CURRENT_TIMESTAMP
    `).run({ campaignId: owner.campaign_id, factionId: faction.id, label: getReputationLabel(delta), delta });
    const score = db.prepare(`SELECT reputation_score FROM faction_reputation
        WHERE campaign_id = ? AND faction_id = ?`).get(owner.campaign_id, faction.id) as { reputation_score: number };
    db.prepare(`UPDATE faction_reputation SET reputation = ? WHERE campaign_id = ? AND faction_id = ?`)
        .run(getReputationLabel(score.reputation_score), owner.campaign_id, faction.id);
}

export const eventRepository = {
    /**
     * Updates a generic event in any history table.
     *
     * `weights` is only honoured on npc/character/faction history — the three
     * tables that carry moral_weight/ethical_weight. Changing one of them
     * re-aggregates the parent entity's alignment in the same transaction, so
     * the score can never disagree with the events it is derived from.
     */
    updateEvent: (
        tableName: string,
        eventId: number,
        description: string,
        sessionId?: string,
        type?: string,
        timestamp?: number,
        weights?: EventWeights,
    ): boolean => {
        const sets: string[] = ['description = @description', 'is_manual = 1'];
        const params: any = { description, id: eventId };

        if (sessionId !== undefined) {
            sets.push('session_id = @sessionId');
            params.sessionId = sessionId;
        }

        if (type !== undefined) {
            sets.push('event_type = @type');
            params.type = type;
        }

        if (timestamp !== undefined) {
            sets.push('timestamp = @timestamp');
            params.timestamp = timestamp;
        }

        const weighted = isAlignmentHistoryTable(tableName);
        if (weighted && weights?.moral_weight !== undefined) {
            sets.push('moral_weight = @moralWeight');
            params.moralWeight = weights.moral_weight;
        }
        if (weighted && weights?.ethical_weight !== undefined) {
            sets.push('ethical_weight = @ethicalWeight');
            params.ethicalWeight = weights.ethical_weight;
        }
        if (tableName === 'faction_history' && weights?.reputation_change_value !== undefined) {
            sets.push('reputation_change_value = @reputationChange');
            params.reputationChange = weights.reputation_change_value;
        }

        if (tableName === 'world_history') {
            sets.push('rag_sync_needed = 1');
        }
        // World history is handled directly by EventRepository (it sets rag_sync_needed on the row)

        // Character history sync is complex, often manual or strictly session based.

        let changed = false;
        db.transaction(() => {
            const owner = weighted ? eventOwner(tableName as AlignmentHistoryTable, eventId) : undefined;

            const res = db.prepare(`
                UPDATE ${tableName}
                SET ${sets.join(', ')}
                WHERE id = @id
            `).run(params);
            changed = res.changes > 0;

            if (changed && owner?.owner_id != null) {
                if (tableName === 'faction_history' && weights?.reputation_change_value !== undefined) {
                    applyFactionReputationDelta(owner, weights.reputation_change_value - owner.reputation_change_value);
                }
                recomputeAlignmentForHistory(
                    owner.campaign_id,
                    tableName as AlignmentHistoryTable,
                    owner.owner_id,
                );
                // A member's event moves the factions they belong to: which ones is
                // cheaper to recompute than to work out (a few dozen per campaign).
                if (tableName !== 'faction_history') recomputeFactionAlignments(owner.campaign_id);
            }
        })();

        return changed;
    },

    /**
     * Deletes a generic event. On a weighted history table the parent entity's
     * alignment is re-aggregated afterwards, since the deleted row was one of
     * the weights the score is summed from.
     */
    deleteEvent: (tableName: string, eventId: number): boolean => {
        const weighted = isAlignmentHistoryTable(tableName);
        let changed = false;

        db.transaction(() => {
            const owner = weighted ? eventOwner(tableName as AlignmentHistoryTable, eventId) : undefined;

            const res = db.prepare(`DELETE FROM ${tableName} WHERE id = ?`).run(eventId);
            changed = res.changes > 0;

            if (changed && owner?.owner_id != null) {
                if (tableName === 'faction_history') {
                    applyFactionReputationDelta(owner, -owner.reputation_change_value);
                }
                recomputeAlignmentForHistory(
                    owner.campaign_id,
                    tableName as AlignmentHistoryTable,
                    owner.owner_id,
                );
                // A member's event moves the factions they belong to: which ones is
                // cheaper to recompute than to work out (a few dozen per campaign).
                if (tableName !== 'faction_history') recomputeFactionAlignments(owner.campaign_id);
            }
        })();

        return changed;
    },

};
