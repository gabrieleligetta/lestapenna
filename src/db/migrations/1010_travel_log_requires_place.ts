/**
 * 1010 — the travel log names places that exist.
 *
 * 1009 exempted `location_history`, on the argument that the table may declare a place the atlas
 * does not hold yet. That was backwards: a journey to nowhere is what the id-first code is meant
 * to rule out, so `updateLocation` now gives a newly declared place its atlas entry first, and
 * this makes it a rule of the database. Production held 97 rows, all of them keyed, so the
 * backfill below is for a table that has any left, under the rule 1003 uses: an exact,
 * case-insensitive match that must be unique.
 *
 * `inventory_history` stays exempt: an item spent without being declared has no row to point at,
 * and spending it must not invent one.
 */
import type { Migration } from './runner';
import { tableExists } from './helpers';

export const travelLogRequiresPlace: Migration = {
    version: 1010,
    name: 'travel_log_requires_place',
    up(db) {
        if (!tableExists(db, 'location_history') || !tableExists(db, 'location_atlas')) return;
        db.exec(`UPDATE location_history SET location_id = (
                SELECT CASE WHEN COUNT(*) = 1 THEN MIN(a.id) END FROM location_atlas a
                WHERE a.campaign_id = location_history.campaign_id
                  AND lower(a.macro_location) = lower(location_history.macro_location)
                  AND lower(a.micro_location) = lower(location_history.micro_location))
            WHERE location_id IS NULL`);
        db.exec(`CREATE TRIGGER IF NOT EXISTS trg_location_history_requires_key BEFORE INSERT ON location_history
            WHEN NEW.location_id IS NULL
            BEGIN SELECT RAISE(ABORT, 'location_history: a history row needs its location_id'); END`);
    },
};
