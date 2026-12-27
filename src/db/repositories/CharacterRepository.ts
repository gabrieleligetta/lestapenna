import { db } from '../client';
import { UserProfile, CharacterHistoryEntry, AffiliationRole, CharacterRow, CharacterStatus } from '../types';

/** The columns of a sheet somebody can write. Named, because it builds SQL. */
export type CharacterField =
    'character_name' | 'race' | 'class' | 'description' | 'foundation_description' | 'email';
import { findByName, generatedEventExists, getById, getByShortId, historyOf, markDirty, nameCopy, recomputeAlignmentForHistory, recomputeFactionsOfMember } from './shared';
import { withShortIdRetry } from '../utils/idGenerator';
import { factionRepository } from './FactionRepository';

export const characterRepository = {
    addCharacterEvent: (characterId: number, sessionId: string, description: string, type: string, isManual: boolean = false, timestamp?: number, moral_weight: number = 0, ethical_weight: number = 0, factionId?: number) => {
        db.transaction(() => {
            const character = getById<CharacterRow>('characters', characterId);
            if (!character) throw new Error(`Character ${characterId} does not exist`);
            const campaignId = character.campaign_id;

            // 1. Insert History Entry — unless this exact generated event is already
            // there from an earlier run of the same session. The score below is
            // recomputed either way, so an interrupted run still converges.
            if (isManual || !generatedEventExists('characters', characterId, sessionId, description)) {
                db.prepare(`
                    INSERT INTO character_history (campaign_id, character_id, character_name, session_id, description, event_type, timestamp, is_manual, moral_weight, ethical_weight, faction_id)
                    VALUES (?, ?, ${nameCopy('characters')}, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(campaignId, characterId, characterId, sessionId || null, description, type, timestamp || Date.now(), isManual ? 1 : 0, moral_weight, ethical_weight, factionId || null);
            }

            // 2. Update Character Score: shared aggregation formula
            // (repositories/shared.ts), identical to NPCs/Factions.
            recomputeAlignmentForHistory(campaignId, 'character_history', characterId);

            // Party alignment is driven by faction_history events only (via addFactionEvent).
            // Character events affect only the character's own score.

            // 3. The (non-party) factions this character leads or belongs to read its events too.
            recomputeFactionsOfMember(campaignId, 'pc', characterId);

            // 4. An act aimed at a faction the character does not belong to: logged there as context.
            if (factionId) {
                const isMember = db.prepare('SELECT 1 FROM faction_affiliations WHERE faction_id = ? AND entity_type = ? AND entity_id = ? AND is_active = 1')
                    .get(factionId, 'pc', characterId);
                if (!isMember) {
                    // Log Interaction in Faction History (Reputation/Story context)
                    // Do NOT update Faction Alignment (Target doesn't change alignment because of PC action)
                    factionRepository.addFactionEvent(
                        factionId,
                        sessionId,
                        `[INTERAZIONE PG] ${character.character_name}: ${description}`,
                        'GENERIC', // Or REPUTATION_CHANGE if we had value
                        false,
                        0, // No Hard Reputation Change calculated yet
                        0, // No Moral Weight on Faction
                        0  // No Ethical Weight on Faction
                    );
                }
            }
        })();
    },

    /** By the character's key: a fallen character keeps their past, their successor starts their own. */
    getCharacterHistory: (characterId: number): CharacterHistoryEntry[] => historyOf<CharacterHistoryEntry>('characters', characterId),

    getNewCharacterHistory: (
        characterId: number,
        lastSyncedId: number
    ): { events: { id: number, description: string, event_type: string, session_id: string }[], maxId: number } => {
        const events = db.prepare(`
            SELECT id, description, event_type, session_id
            FROM character_history
            WHERE character_id = ? AND id > ?
            ORDER BY id ASC
        `).all(characterId, lastSyncedId) as { id: number, description: string, event_type: string, session_id: string }[];

        const maxId = events.length > 0 ? events[events.length - 1].id : lastSyncedId;

        return { events, maxId };
    },

    /**
     * The character that name belongs to, whatever became of them — the one being played when a
     * successor took the name. For what a model wrote or a person typed — never as a key.
     */
    findCharacterByName: (campaignId: number, characterName: string): CharacterRow | null =>
        findByName<CharacterRow>('characters', campaignId, [characterName]),

    /** One character, by the row id the pictures and the factions address it with. */
    getCharacterById: (id: number, campaignId: number): CharacterRow | null => {
        return db.prepare('SELECT * FROM characters WHERE id = ? AND campaign_id = ?')
            .get(id, campaignId) as CharacterRow | undefined ?? null;
    },

    /** One character, by the public id — the URL, `#xxxxx`, the dossier. */
    getCharacterByShortId: (campaignId: number, shortId: string): CharacterRow | null =>
        getByShortId<CharacterRow>('characters', campaignId, shortId),

    /** The whole row of the character this player is playing now. */
    getActiveCharacter: (userId: string, campaignId: number): CharacterRow | null =>
        db.prepare("SELECT * FROM characters WHERE user_id = ? AND campaign_id = ? AND status = 'ACTIVE'")
            .get(userId, campaignId) as CharacterRow | undefined ?? null,

    /**
     * Every character this player has had at this table, the one they play now
     * first.
     *
     * This is the whole point of the change: a player whose character died keeps
     * reading the sheet, the portrait and the history of the one they lost.
     */
    listUserCharacters: (userId: string, campaignId: number): CharacterRow[] => {
        return db.prepare(`
            SELECT * FROM characters
             WHERE user_id = ? AND campaign_id = ?
             ORDER BY (status = 'ACTIVE') DESC, retired_at DESC, id DESC
        `).all(userId, campaignId) as CharacterRow[];
    },

    /** Ends the current character. Creating another is a separate, explicit act. */
    succeedCharacter: (
        userId: string,
        campaignId: number,
        previousStatus: 'DEAD' | 'RETIRED',
    ): number => db.transaction((): number => {
        const current = characterRepository.getActiveCharacter(userId, campaignId);
        if (!current) return 0;
        db.prepare('UPDATE characters SET status = ?, retired_at = ? WHERE id = ?')
            .run(previousStatus, Date.now(), current.id);
        return current.id;
    }).immediate(),

    /** A new sheet is current only when the player does not already have one. */
    createCharacter: (userId: string, campaignId: number, characterName: string): number => db.transaction((): number => {
        const status: CharacterStatus = characterRepository.getActiveCharacter(userId, campaignId)
            ? 'INACTIVE'
            : 'ACTIVE';
        const insert = db.prepare(`
            INSERT INTO characters (user_id, campaign_id, short_id, character_name, status, is_manual, rag_sync_needed)
            VALUES (?, ?, ?, ?, ?, 1, 1)
        `);
        let id = 0;
        withShortIdRetry('characters', (shortId) => {
            id = Number(insert.run(userId, campaignId, shortId, characterName, status).lastInsertRowid);
        });
        return id;
    }).immediate(),

    /**
     * Corrects a status somebody set wrong.
     *
     * Bringing a character back to ACTIVE retires whoever holds that seat now,
     * in the same transaction: the index would refuse the second active row, and
     * failing there would say «UNIQUE constraint» to somebody who asked a
     * perfectly sensible question.
     */
    setCharacterStatus: (
        id: number,
        campaignId: number,
        status: CharacterStatus,
    ): boolean => {
        return db.transaction(() => {
            const row = db.prepare('SELECT user_id, status FROM characters WHERE id = ? AND campaign_id = ?')
                .get(id, campaignId) as { user_id: string; status: string } | undefined;
            if (!row || row.status === status) return false;

            if (status === 'ACTIVE') {
                db.prepare(`
                    UPDATE characters SET status = 'INACTIVE', retired_at = NULL
                     WHERE user_id = ? AND campaign_id = ? AND status = 'ACTIVE'
                `).run(row.user_id, campaignId);
            }
            db.prepare('UPDATE characters SET status = ?, retired_at = ? WHERE id = ?')
                .run(status, status === 'DEAD' || status === 'RETIRED' ? Date.now() : null, id);
            return true;
        })();
    },

    /** The sheet this player is playing now. Their past ones are `listUserCharacters`. */
    getUserProfile: (userId: string, campaignId: number): UserProfile & { foundation_description: string | null } => {
        const row = db.prepare("SELECT id, short_id, character_name, race, class, description, foundation_description, alignment_moral, alignment_ethical, moral_score, ethical_score, email FROM characters WHERE user_id = ? AND campaign_id = ? AND status = 'ACTIVE'").get(userId, campaignId) as any | undefined;
        return row || { character_name: null, race: null, class: null, description: null, foundation_description: null, email: null };
    },

    getUserName: (userId: string, campaignId: number): string | null => {
        const profile = characterRepository.getUserProfile(userId, campaignId);
        return profile.character_name;
    },

    // Alignment columns are selected here too (additive: callers that ignore them are
    // unaffected) so the roster can show alignment without an N+1 of getUserProfile.
    // `email` stays out on purpose — it is per-owner PII, see the API's character detail.
    /**
     * `includeRetired` is not a convenience: it separates two different
     * questions that used to have one answer.
     *
     * «Who is at this table» wants the active characters — the roster, the
     * readiness gate, the count `$listen` checks. «Is this name a player
     * character» wants all of them: reprocess an old session with a retired
     * character filtered out and the reconciler stops recognising them, then
     * creates an NPC with their name. Silent, and permanent once written.
     */
    getCampaignCharacters: (
        campaignId: number,
        options: { includeRetired?: boolean } = {},
    ): (UserProfile & { user_id: string, id: number, short_id: string | null, foundation_description: string | null, status: CharacterStatus })[] => {
        const scope = options.includeRetired ? '' : " AND status = 'ACTIVE'";
        return db.prepare(`SELECT id, short_id, user_id, character_name, race, class, description, foundation_description, alignment_moral, alignment_ethical, moral_score, ethical_score, status FROM characters WHERE campaign_id = ?${scope}`).all(campaignId) as any[];
    },

    /**
     * The party roster: every character in the campaign, plus the role its
     * faction affiliation gives it, if any.
     *
     * Built from characters LEFT JOIN affiliations, not from the affiliations
     * alone: ensurePartyMembership never affiliates the DM, so an
     * affiliation-driven roster silently drops them.
     *
     * `email` stays out — it is per-owner PII, see the API's character detail.
     */
    getPartyRoster: (campaignId: number): Array<UserProfile & {
        user_id: string;
        id: number;
        short_id: string | null;
        role: AffiliationRole | null;
    }> => {
        return db.prepare(`
            SELECT c.id, c.short_id, c.user_id, c.character_name, c.race, c.class, c.description,
                   c.alignment_moral, c.alignment_ethical, c.moral_score, c.ethical_score,
                   fa.role as role
            FROM characters c
            LEFT JOIN factions f ON f.campaign_id = c.campaign_id AND f.is_party = 1
            LEFT JOIN faction_affiliations fa
                   ON fa.faction_id = f.id AND fa.entity_type = 'pc'
                  AND fa.entity_id = c.id AND fa.is_active = 1
            LEFT JOIN campaign_members cm ON cm.campaign_id = c.campaign_id AND cm.user_id = c.user_id
            WHERE c.campaign_id = ? AND c.status = 'ACTIVE' AND COALESCE(cm.role, 'PLAYER') <> 'MASTER'
            ORDER BY c.character_name
        `).all(campaignId) as any[];
    },

    /** The id faction_affiliations, the pictures and the URL address this character by. */
    getCharacterRowId: (userId: string, campaignId: number): number | null => {
        const row = db.prepare("SELECT id FROM characters WHERE user_id = ? AND campaign_id = ? AND status = 'ACTIVE'")
            .get(userId, campaignId) as { id: number } | undefined;
        return row ? row.id : null;
    },

    /**
     * The id of the character this player is playing, creating an empty one if
     * they have never sat down.
     *
     * Sitting down at the table and filling in a sheet are the same gesture, and
     * this is where that is true: everything that writes to a sheet needs a row
     * to write to, and only this decides which one.
     */
    ensureActiveCharacter: (userId: string, campaignId: number): number => db.transaction((): number => {
        const existing = db.prepare(
            "SELECT id FROM characters WHERE user_id = ? AND campaign_id = ? AND status = 'ACTIVE'",
        ).get(userId, campaignId) as { id: number } | undefined;
        if (existing) return existing.id;

        const insert = db.prepare(
            "INSERT INTO characters (user_id, campaign_id, short_id, status) VALUES (?, ?, ?, 'ACTIVE')",
        );
        let id = 0;
        withShortIdRetry('characters', (shortId) => {
            id = Number(insert.run(userId, campaignId, shortId).lastInsertRowid);
        });
        return id;
    }).immediate(),

    /**
     * One field of one character, addressed by the character.
     *
     * `value` may be null so an address can be taken off the recap list: every
     * other field here is prose, and clearing prose is what an empty string is
     * for, but «send the recap nowhere» has to be sayable.
     */
    updateCharacterField: (id: number, field: CharacterField, value: string | null, isManual: boolean = true): void => {
        // An email change needs no RAG sync
        const needsRagSync = field !== 'email';

        let sql = `UPDATE characters SET ${field} = ?`;
        if (needsRagSync) sql += `, rag_sync_needed = 1`;
        if (isManual) sql += `, is_manual = 1`;
        if (field === 'description' && isManual) sql += `, manual_description = ?`;
        sql += ' WHERE id = ?';

        const params: (string | number | null)[] = [value];
        if (field === 'description' && isManual) params.push(value);
        params.push(id);

        db.prepare(sql).run(...params);
    },

    /** The same write, addressed by the player: their active sheet, created if absent. */
    updateUserCharacter: (userId: string, campaignId: number, field: CharacterField, value: string | null, isManual: boolean = true): void => {
        const id = characterRepository.ensureActiveCharacter(userId, campaignId);
        characterRepository.updateCharacterField(id, field, value, isManual);
    },

    markCharacterDirty: (id: number): void => markDirty('characters', id),

    getDirtyCharacters: (campaignId: number): any[] => {
        return db.prepare(`
SELECT * FROM characters 
            WHERE campaign_id = ? AND rag_sync_needed = 1
    `).all(campaignId);
    },

};
