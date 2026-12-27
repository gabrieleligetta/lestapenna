import { db } from '../client';
import {
    EntityNameConflictError, clearDirty, countEntities, findByName, getById, getByShortId, listEntities, ListOptions, markDirty, NO_LIMIT,
} from './shared';
import { AtlasEntryFull } from '../types';
import { withShortIdRetry } from '../utils/idGenerator';

/** What an atlas write carries, besides the pair of names a new place is created under. */
export interface AtlasFields {
    description: string;
    sessionId?: string;
    isManual?: boolean;
}

const atlasText = (description: unknown) => (typeof description === 'object' ? JSON.stringify(description) : String(description ?? ''));

/** What a move of the party carries, besides where it goes. */
export interface PartyMove {
    sessionId?: string | null;
    reason?: string;
    timestamp?: number;
    isManual?: boolean;
    /** Move the party without a row in the travel log. */
    skipHistory?: boolean;
}

/** The atlas, by id: a name only enters through `findAtlasEntryByName` and `createAtlasEntry`. */
export const locationRepository = {
    /**
     * The party is at this place: the campaign's current position and, unless `skipHistory`, a
     * row of the travel log. Everything is read from the atlas row, so no copy can differ from it.
     * The boundary from a pair of names is `arriveAt` (`services/atlasEntries.ts`).
     */
    movePartyTo: (locationId: number, move: PartyMove = {}): void => db.transaction(() => {
        const place = getById<AtlasEntryFull>('locations', locationId);
        if (!place) throw new Error(`Place ${locationId} does not exist`);
        const campaignId = place.campaign_id;
        const { sessionId, reason, timestamp, isManual = false, skipHistory = false } = move;

        // When it is identical AND from the same session, do nothing (avoids spamming the history)
        // BUT when the session is different (e.g. a new journey recorded in S3 at the arrival point of S2), store it.
        const here = db.prepare('SELECT current_location_id FROM campaigns WHERE id = ?').pluck().get(campaignId);
        const lastHistory = db.prepare('SELECT session_id FROM location_history WHERE campaign_id = ? ORDER BY timestamp DESC LIMIT 1').get(campaignId) as { session_id: string } | undefined;
        if (here === place.id && lastHistory?.session_id === sessionId) return;

        const { macro_location: macro, micro_location: micro } = place;
        db.prepare('UPDATE campaigns SET current_macro_location = ?, current_micro_location = ?, current_location_id = ? WHERE id = ?')
            .run(macro, micro, place.id, campaignId);

        // skipHistory = true is used by listen.ts to record only the session's
        // starting position, which will then be inserted correctly by the AI
        // via travel_sequence at the end of the session.
        if (skipHistory) {
            console.log(`[DB] 🗺️ Luogo aggiornato (no history): [${macro}] - (${micro})`);
            return;
        }

        const effectiveTimestamp = timestamp || Date.now();
        const sessionDateString = new Date(effectiveTimestamp).toISOString().split('T')[0];
        const historyStmt = db.prepare(`
            INSERT INTO location_history (campaign_id, location, macro_location, micro_location, location_id, session_id, reason, timestamp, session_date, is_manual, short_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        // The DB unique index on (campaign_id, lower(short_id)) guarantees
        // uniqueness; retry recovers the rare insert race.
        withShortIdRetry('location_history', sid =>
            historyStmt.run(campaignId, `${macro} | ${micro}`, macro, micro, place.id, sessionId || null, reason || null, effectiveTimestamp, sessionDateString, isManual ? 1 : 0, sid)
        );

        console.log(`[DB] 🗺️ Luogo aggiornato: [${macro}] - (${micro})`);
    }).immediate(),

    /**
     * Half a place, or none: a position the atlas has no row for, so it is the campaign's state
     * and never a journey. The one place a position is still spelled by name.
     */
    setPartialPartyPosition: (campaignId: number, macro: string | null, micro: string | null): void => {
        db.prepare('UPDATE campaigns SET current_macro_location = ?, current_micro_location = ?, current_location_id = NULL WHERE id = ?')
            .run(macro, micro, campaignId);
        console.log(`[DB] 🗺️ Luogo parziale: [${macro}] - (${micro})`);
    },

    /** A new atlas place. Refuses a pair of names already in use: the caller resolves first. */
    createAtlasEntry: (campaignId: number, macro: string, micro: string, fields: AtlasFields): AtlasEntryFull => {
        const description = atlasText(fields.description);
        const id = db.transaction(() => {
            if (findByName('locations', campaignId, [macro, micro])) throw new EntityNameConflictError('locations', `${macro} - ${micro}`);
            let rowId = 0;
            withShortIdRetry('location_atlas', (shortId) => {
                rowId = Number(db.prepare(`
                    INSERT INTO location_atlas (campaign_id, macro_location, micro_location, description, last_updated,
                        first_session_id, last_updated_session_id, rag_sync_needed, is_manual, short_id, manual_description)
                    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, 1, ?, ?, ?)
                `).run(campaignId, macro, micro, description, fields.sessionId || null, fields.sessionId || null,
                    fields.isManual ? 1 : 0, shortId, fields.isManual ? description : null).lastInsertRowid);
            });
            return rowId;
        }).immediate();
        const created = getById<AtlasEntryFull>('locations', id)!;
        console.log(`[Atlas] 📖 Nuova voce: ${macro} - ${micro} [#${created.short_id}]`);
        return created;
    },

    /** What a session or a person wrote about an existing place. The description is replaced. */
    updateAtlasDescription: (id: number, fields: AtlasFields): void => {
        const description = atlasText(fields.description);
        if (!description.trim()) console.warn(`[Atlas] ⚠️ Attenzione: aggiornamento della voce #${id} con descrizione vuota.`);
        db.prepare(`
            UPDATE location_atlas SET
                description = $description,
                last_updated = CURRENT_TIMESTAMP,
                -- Only a session may move this column. The RAG bio sync rewrites the row
                -- with no session of its own, and overwriting it there blanked the
                -- provenance of every entry shortly after it was set.
                last_updated_session_id = COALESCE($sessionId, last_updated_session_id),
                rag_sync_needed = 1,
                is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                manual_description = CASE WHEN $isManual = 1 THEN $description ELSE manual_description END
            WHERE id = $id
        `).run({ id, description, sessionId: fields.sessionId || null, isManual: fields.isManual ? 1 : 0 });
    },

    listAtlasEntries: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0, opts: ListOptions = {}): any[] =>
        listEntities(
            'location_atlas',
            'id, short_id, macro_location, micro_location, description, last_updated',
            campaignId,
            'last_updated DESC',
            { limit, offset, ...opts },
        ),

    countAtlasEntries: (campaignId: number, opts: ListOptions = {}): number =>
        countEntities('location_atlas', campaignId, opts),

    listAllAtlasEntries: (campaignId: number): any[] => {
        return db.prepare(`
            SELECT id, short_id, macro_location, micro_location, description, last_updated
            FROM location_atlas
            WHERE campaign_id = ?
            ORDER BY last_updated DESC
        `).all(campaignId);
    },

    /** The place and its history. Visits in the travel log keep their names and lose the key. */
    deleteAtlasEntry: (id: number): boolean => db.transaction(() => {
        const entry = getById<AtlasEntryFull>('locations', id);
        if (!entry) return false;
        db.prepare('DELETE FROM atlas_history WHERE location_id = ?').run(id);
        db.prepare('DELETE FROM location_atlas WHERE id = ?').run(id);
        console.log(`[Atlas] 🗑️ Eliminata voce: ${entry.macro_location} - ${entry.micro_location}`);
        return true;
    })(),

    getAtlasEntry: (id: number): AtlasEntryFull | null => getById<AtlasEntryFull>('locations', id),

    /** Exact, case-insensitive, on the pair. For what a model wrote or a person typed — never as a key. */
    findAtlasEntryByName: (campaignId: number, macro: string, micro: string): AtlasEntryFull | null =>
        findByName<AtlasEntryFull>('locations', campaignId, [macro, micro]),

    getAtlasEntryByShortId: (campaignId: number, shortId: string): AtlasEntryFull | null =>
        getByShortId<AtlasEntryFull>('location_atlas', campaignId, shortId),

    /**
     * New names for the place, carried by its history and its travel log through their keys.
     * A pair another place already has is refused, never merged: see `EntityNameConflictError`.
     */
    renameAtlasEntry: (id: number, macro: string, micro: string): boolean => db.transaction(() => {
        const entry = getById<AtlasEntryFull>('locations', id);
        if (!entry || !macro.trim() || !micro.trim()) return false;
        if (entry.macro_location === macro && entry.micro_location === micro) return false;
        const other = findByName<AtlasEntryFull>('locations', entry.campaign_id, [macro, micro]);
        if (other && other.id !== id) throw new EntityNameConflictError('locations', `${macro} - ${micro}`);

        db.prepare(`
            UPDATE location_atlas SET macro_location = ?, micro_location = ?, last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1
            WHERE id = ?
        `).run(macro, micro, id);
        db.prepare('UPDATE atlas_history SET macro_location = ?, micro_location = ? WHERE location_id = ?').run(macro, micro, id);
        db.prepare(`
            UPDATE location_history SET macro_location = ?, micro_location = ?, location = ? || ' | ' || ? WHERE location_id = ?
        `).run(macro, micro, macro, micro, id);
        console.log(`[Atlas] 🔄 Rinominato: ${entry.macro_location} - ${entry.micro_location} -> ${macro} - ${micro}`);
        return true;
    }).immediate(),

    /** Folds `sourceId` into `targetId`: history, travel log and fragments follow by key; the source goes. */
    mergeAtlasEntries: (sourceId: number, targetId: number, mergedDescription: string): boolean => db.transaction(() => {
        const source = getById<AtlasEntryFull>('locations', sourceId);
        const target = getById<AtlasEntryFull>('locations', targetId);
        if (!source || !target || sourceId === targetId) return false;
        const { macro_location: macro, micro_location: micro } = target;

        db.prepare(`
            UPDATE location_atlas SET description = ?, last_updated = CURRENT_TIMESTAMP, rag_sync_needed = 1 WHERE id = ?
        `).run(mergedDescription, targetId);
        db.prepare(`
            UPDATE location_history SET location_id = ?, macro_location = ?, micro_location = ?, location = ? || ' | ' || ?
            WHERE location_id = ?
        `).run(targetId, macro, micro, macro, micro, sourceId);
        db.prepare(`UPDATE atlas_history SET location_id = ?, macro_location = ?, micro_location = ? WHERE location_id = ?`)
            .run(targetId, macro, micro, sourceId);
        db.prepare(`UPDATE knowledge_fragments SET location_id = ?, macro_location = ?, micro_location = ? WHERE location_id = ?`)
            .run(targetId, macro, micro, sourceId);
        db.prepare('DELETE FROM location_atlas WHERE id = ?').run(sourceId);
        console.log(`[Atlas] 🔀 Merged: ${source.macro_location} - ${source.micro_location} -> ${macro} - ${micro}`);
        return true;
    }).immediate(),

    getLocationHistoryWithIds: (campaignId: number, limit: number = NO_LIMIT): any[] => {
        return db.prepare(`
            SELECT h.id, h.short_id, h.macro_location, h.micro_location, h.timestamp, h.session_date, h.session_id, s.session_number
            FROM location_history h
            LEFT JOIN sessions s ON h.session_id = s.session_id
            WHERE h.campaign_id = ?
            ORDER BY h.timestamp DESC
            LIMIT ?
        `).all(campaignId, limit);
    },

    /**
     * The visits to one place, newest first.
     *
     * location_history (who went where, when) and atlas_history (what happened
     * there, narratively) are separate concepts and must not be merged.
     */
    getLocationTravelLog: (locationId: number): any[] =>
        db.prepare(`
            SELECT h.id, h.short_id, h.macro_location, h.micro_location, h.timestamp, h.session_date,
                   h.session_id, h.reason, s.session_number
            FROM location_history h
            LEFT JOIN sessions s ON h.session_id = s.session_id
            WHERE h.location_id = ?
            ORDER BY h.timestamp DESC
        `).all(locationId),

    getDirtyAtlasEntries: (campaignId: number): AtlasEntryFull[] => {
        return db.prepare(`
            SELECT * FROM location_atlas
            WHERE campaign_id = ? AND rag_sync_needed = 1
        `).all(campaignId) as AtlasEntryFull[];
    },

    clearAtlasDirtyFlag: (id: number): void => clearDirty('locations', id),

    markAtlasDirty: (id: number): void => markDirty('locations', id),

    getSessionTravelLog: (sessionId: string): { macro_location: string; micro_location: string; timestamp: number }[] => {
        return db.prepare(`
            SELECT macro_location, micro_location, timestamp
            FROM location_history
            WHERE session_id = ?
            ORDER BY timestamp ASC
        `).all(sessionId) as { macro_location: string; micro_location: string; timestamp: number }[];
    },

    addAtlasEvent: (locationId: number, sessionId: string | null, description: string, type: string, isManual: boolean = false, timestamp?: number) => {
        db.prepare(`
            INSERT INTO atlas_history (campaign_id, location_id, macro_location, micro_location, session_id, description, event_type, timestamp, is_manual)
            SELECT campaign_id, id, macro_location, micro_location, ?, ?, ?, ?, ? FROM location_atlas WHERE id = ?
        `).run(sessionId || null, description, type, timestamp || Date.now(), isManual ? 1 : 0, locationId);
    },

    // `id`, `timestamp` and `is_manual` were missing from this SELECT while every
    // other *_history getter returns them: the web had no stable key for a
    // location event and rendered every date as "—".
    getAtlasHistory: (locationId: number): { id: number, description: string, event_type: string, session_id: string, timestamp: number, is_manual: number }[] =>
        db.prepare(`
            SELECT id, description, event_type, session_id, timestamp, is_manual
            FROM atlas_history WHERE location_id = ? ORDER BY timestamp ASC
        `).all(locationId) as { id: number, description: string, event_type: string, session_id: string, timestamp: number, is_manual: number }[],

    countAtlasHistory: (locationId: number): number =>
        (db.prepare('SELECT COUNT(*) AS count FROM atlas_history WHERE location_id = ?').get(locationId) as { count: number }).count,

    clearSessionLocationHistory: (sessionId: string): void => {
        db.prepare('DELETE FROM location_history WHERE session_id = ?').run(sessionId);
    },

    /**
     * Where this session went, in order, as the places pass wrote it.
     *
     * The distinct places matter more than the rows: an evening that leaves a room and comes
     * back has three entries and two places, and «did this session happen in one place» is a
     * question about places.
     */
    sessionPlaceTimeline: (sessionId: string): Array<{ macro: string | null; micro: string | null; timestamp: number | null }> =>
        db.prepare(`
            SELECT macro_location AS macro, micro_location AS micro, timestamp
            FROM location_history WHERE session_id = ? ORDER BY timestamp ASC, id ASC
        `).all(sessionId) as Array<{ macro: string | null; micro: string | null; timestamp: number | null }>,
};
