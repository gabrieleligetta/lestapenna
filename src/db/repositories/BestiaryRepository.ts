import { db } from '../client';
import { getByShortId, getById, findByName, historyOf, clearDirty, listEntities, countEntities, ListOptions, EntityNameConflictError, NO_LIMIT } from './shared';
import { BestiaryEntry, MonsterDetails } from '../types';
import { withShortIdRetry } from '../utils/idGenerator';
import { mergeJsonArrays } from '../utils';

export const bestiaryRepository = {
    /**
     * The boundary write by name: find-or-create in one immediate transaction — the bot and the
     * worker both write — keyed on the spelling already stored, so «goblin» lands on «Goblin».
     * Answers the id it wrote.
     */
    upsertMonster: (
        campaignId: number,
        name: string,
        status: string,
        sessionId?: string,
        details?: MonsterDetails,
        originalName?: string,
        isManual: boolean = false,
        timestamp?: number
    ): number => db.transaction((): number => {
        // Sanitize
        const safeDesc = details?.description ?
            ((typeof details.description === 'object') ? JSON.stringify(details.description) : String(details.description))
            : null;

        const safeAbilities = details?.abilities ? JSON.stringify(details.abilities) : null;
        const safeWeaknesses = details?.weaknesses ? JSON.stringify(details.weaknesses) : null;
        const safeResistances = details?.resistances ? JSON.stringify(details.resistances) : null;
        const safeNotes = details?.notes ? String(details.notes) : null;

        // Variants logic: when originalName differs from name, it is a variant.
        // We store it as a JSON array ["Variant Name"].
        let variantsJson = null;
        if (originalName && originalName.toLowerCase() !== name.toLowerCase()) {
            variantsJson = JSON.stringify([originalName]);
        }

        // The stored spelling, when there is one: the conflict target below is exact.
        const existing = findByName<BestiaryEntry>('bestiary', campaignId, [name]);
        if (existing) name = existing.name;

        const upsert = db.prepare(`
            INSERT INTO bestiary (
                campaign_id, name, status, session_id, last_seen,
                description, abilities, weaknesses, resistances, notes, variants, first_session_id, rag_sync_needed, is_manual, short_id, manual_description
            )
            VALUES (
                $campaignId, $name, $status, $sessionId, $timestamp,
                $desc, $abil, $weak, $res, $notes, $variants, $sessionId, 1, $isManual, $shortId, CASE WHEN $isManual = 1 THEN $desc ELSE NULL END
            )
            ON CONFLICT(campaign_id, name)
            DO UPDATE SET
                status = $status,
                session_id = $sessionId, -- Aggiorna all'ultima sessione
                last_seen = $timestamp,
                description = COALESCE($desc, description),
                abilities = COALESCE($abil, abilities),
                weaknesses = COALESCE($weak, weaknesses),
                resistances = COALESCE($res, resistances),
                notes = COALESCE($notes, notes),
                -- Merge variants: appende la nuova variante se non esiste
                variants = CASE
                    WHEN $variants IS NOT NULL THEN
                        (
                            SELECT json_group_array(DISTINCT value)
                            FROM (
                                SELECT value FROM json_each(COALESCE(variants, '[]'))
                                UNION
                                SELECT value FROM json_each($variants)
                            )
                        )
                    ELSE variants
                END,
                rag_sync_needed = 1,
                is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                manual_description = CASE WHEN $isManual = 1 THEN $desc ELSE manual_description END
            RETURNING id
        `);
        const baseParams = {
            campaignId,
            name,
            status,
            sessionId: sessionId || null,
            timestamp: timestamp || Date.now(),
            desc: safeDesc,
            abil: safeAbilities,
            weak: safeWeaknesses,
            res: safeResistances,
            notes: safeNotes,
            variants: variantsJson,
            isManual: isManual ? 1 : 0
        };
        // Keep the existing row's short_id on update; on insert, let the DB
        // unique index guarantee uniqueness and recover the rare race via retry.
        let shortId: string;
        let id = 0;
        const write = (sid: string) => { id = (upsert.get({ ...baseParams, shortId: sid }) as { id: number }).id; };
        if (existing?.short_id) {
            shortId = existing.short_id;
            write(shortId);
        } else {
            shortId = withShortIdRetry('bestiary', write);
        }

        const variantInfo = (originalName && originalName.toLowerCase() !== name.toLowerCase())
            ? ` (Var: ${originalName})`
            : '';
        console.log(`[Bestiary] 👹 Mostro tracciato/aggiornato: ${name}${variantInfo} [#${shortId}]`);
        return id;
    }).immediate(),

    listAllMonsters: (campaignId: number): BestiaryEntry[] => {
        return db.prepare(`
            SELECT * FROM bestiary 
            WHERE campaign_id = ? 
            ORDER BY name ASC
        `).all(campaignId) as BestiaryEntry[];
    },

    getMonster: (id: number): BestiaryEntry | null => getById<BestiaryEntry>('bestiary', id),

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findMonsterByName: (campaignId: number, name: string): BestiaryEntry | null =>
        findByName<BestiaryEntry>('bestiary', campaignId, [name]),

    getMonsterByShortId: (campaignId: number, shortId: string): BestiaryEntry | null =>
        getByShortId<BestiaryEntry>('bestiary', campaignId, shortId, { orderBy: 'last_seen DESC' }),

    /** Folds `sourceId` into `targetId`: the lists are unioned, history follows, the source goes. */
    mergeMonsters: (sourceId: number, targetId: number, mergedDescription?: string): boolean => {
        const source = getById<BestiaryEntry>('bestiary', sourceId);
        const target = getById<BestiaryEntry>('bestiary', targetId);
        if (!source || !target || source.id === target.id) return false;

        db.transaction(() => {
            db.prepare(`
                UPDATE bestiary
                SET abilities = ?, weaknesses = ?, resistances = ?, description = ?, notes = ?, rag_sync_needed = 1
                WHERE id = ?
            `).run(
                mergeJsonArrays(target.abilities, source.abilities),
                mergeJsonArrays(target.weaknesses, source.weaknesses),
                mergeJsonArrays(target.resistances, source.resistances),
                mergedDescription || target.description || source.description,
                [target.notes, source.notes].filter(Boolean).join('\n') || null,
                target.id,
            );
            db.prepare('UPDATE bestiary_history SET monster_name = ?, entity_id = ? WHERE entity_id = ?')
                .run(target.name, target.id, source.id);
            db.prepare('DELETE FROM bestiary WHERE id = ?').run(source.id);
        })();
        console.log(`[Bestiary] 🔀 Merged: ${source.name} -> ${target.name}`);
        return true;
    },

    // Returns the unique entries (by name), taking the most recent one.
    // The GROUP BY name must be passed to the count as well, otherwise the total counts
    // duplicate rows and pagination promises pages that do not exist.
    listMonsters: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0, opts: ListOptions = {}): BestiaryEntry[] =>
        listEntities<BestiaryEntry>(
            'bestiary',
            'id, short_id, name, status, MAX(last_seen) as last_seen, session_id',
            campaignId,
            'last_seen DESC',
            { limit, offset, ...opts },
            'name',
        ),

    // GROUP BY name, matching listMonsters: counting rows instead of distinct
    // names would promise pages of duplicates that the list never returns.
    countMonsters: (campaignId: number, opts: ListOptions = {}): number =>
        countEntities('bestiary', campaignId, opts, 'name'),

    getSessionMonsters: (sessionId: string): BestiaryEntry[] => {
        return db.prepare(`
            SELECT * FROM bestiary WHERE session_id = ?
        `).all(sessionId) as BestiaryEntry[];
    },

    addBestiaryEvent: (monsterId: number, sessionId: string, description: string, type: string, isManual: boolean = false, timestamp?: number) => {
        db.prepare(`
            INSERT INTO bestiary_history (campaign_id, entity_id, monster_name, session_id, description, event_type, timestamp, is_manual)
            SELECT campaign_id, id, name, ?, ?, ?, ?, ? FROM bestiary WHERE id = ?
        `).run(sessionId || null, description, type, timestamp || Date.now(), isManual ? 1 : 0, monsterId);
    },

    getBestiaryHistory: (monsterId: number): any[] => historyOf('bestiary', monsterId),

    updateBestiaryDescription: (id: number, description: string) => {
        // "AND is_manual = 0" is the guarantee, not the convention: every caller of this helper is
        // the AI bio pipeline, and a row the DM wrote by hand must survive regeneration even when a
        // future call site forgets to check first. (A second, unguarded UPDATE used to follow and
        // overwrote it anyway.)
        db.prepare('UPDATE bestiary SET description = ?, rag_sync_needed = 1 WHERE id = ? AND is_manual = 0')
            .run(description, id);
    },

    getDirtyBestiaryEntries: (campaignId: number): BestiaryEntry[] => {
        // Group by name to avoid duplicates
        return db.prepare('SELECT * FROM bestiary WHERE campaign_id = ? AND rag_sync_needed = 1 GROUP BY name').all(campaignId) as BestiaryEntry[];
    },

    clearBestiaryDirtyFlag: (id: number): void => clearDirty('bestiary', id),

    deleteMonster: (id: number): boolean => db.transaction(() => {
        db.prepare('DELETE FROM bestiary_history WHERE entity_id = ?').run(id);
        return db.prepare('DELETE FROM bestiary WHERE id = ?').run(id).changes > 0;
    })(),

    /** A rename refuses a name another monster has: two become one only through a merge. */
    updateBestiaryFields: (
        id: number,
        fields: Partial<{
            status: string;
            description: string;
            abilities: string[];
            weaknesses: string[];
            resistances: string[];
            notes: string;
            name: string;
        }>,
        isManual: boolean = false
    ): boolean => db.transaction((): boolean => {
        const monster = getById<BestiaryEntry>('bestiary', id);
        if (!monster) return false;
        if (fields.name !== undefined) {
            const other = findByName<BestiaryEntry>('bestiary', monster.campaign_id, [fields.name]);
            if (other && other.id !== id) throw new EntityNameConflictError('bestiary', fields.name);
        }

        const updates: string[] = [];
        const params: any = { id: monster.id };

        if (fields.status !== undefined) {
            updates.push('status = $status');
            params.status = fields.status;
        }
        if (fields.description !== undefined) {
            updates.push('description = $description');
            params.description = fields.description;
        }
        if (fields.abilities !== undefined) {
            updates.push('abilities = $abilities');
            params.abilities = JSON.stringify(fields.abilities);
        }
        if (fields.weaknesses !== undefined) {
            updates.push('weaknesses = $weaknesses');
            params.weaknesses = JSON.stringify(fields.weaknesses);
        }
        if (fields.resistances !== undefined) {
            updates.push('resistances = $resistances');
            params.resistances = JSON.stringify(fields.resistances);
        }
        if (fields.notes !== undefined) {
            updates.push('notes = $notes');
            params.notes = fields.notes;
        }
        if (fields.name !== undefined) {
            updates.push('name = $newName');
            params.newName = fields.name;
        }

        if (updates.length === 0) return false;

        updates.push('rag_sync_needed = 1');
        updates.push('last_seen = $timestamp');
        params.timestamp = Date.now();
        if (isManual) updates.push('is_manual = 1');

        if (fields.description && isManual) {
            updates.push('manual_description = $description');
        }

        db.prepare(`UPDATE bestiary SET ${updates.join(', ')} WHERE id = $id`).run(params);
        return true;
    }).immediate()
};
