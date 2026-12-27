/**
 * 1011 — a recording remembers which sheet was speaking, not only what it was called.
 *
 * `character_name_snapshot` froze the speaker's name, and two readers turned it back into a sheet by
 * name: the session book's participants (a SQL join on `lower(trim(name))`, which the id-first guard
 * did not see) and the Analyst's cast. A sheet renamed afterwards stops matching, and the speaker
 * falls through to whatever the player plays *now* — another character, when the first one died.
 * The id written beside the name at recording time cannot drift. The name stays: it is the minute
 * book of what the table declared.
 *
 * Backfill under 1003's rule: an exact, case-insensitive match that must be unique in the session's
 * campaign. The narrator («Dungeon Master») matches no sheet and stays NULL, as it should.
 */
import type { Migration } from './runner';
import { addColumn, tableExists } from './helpers';

export const recordingCharacterId: Migration = {
    version: 1011,
    name: 'recording_character_id',
    up(db) {
        if (!tableExists(db, 'recordings') || !tableExists(db, 'characters')) return;
        addColumn(db, 'recordings', 'character_id', 'INTEGER REFERENCES characters(id) ON DELETE SET NULL');
        db.exec('CREATE INDEX IF NOT EXISTS idx_recordings_character ON recordings (character_id)');
        if (!tableExists(db, 'sessions')) return;
        db.exec(`UPDATE recordings SET character_id = (
                SELECT CASE WHEN COUNT(*) = 1 THEN MIN(c.id) END
                FROM characters c JOIN sessions s ON s.campaign_id = c.campaign_id
                WHERE s.session_id = recordings.session_id
                  AND lower(trim(c.character_name)) = lower(trim(recordings.character_name_snapshot)))
            WHERE character_id IS NULL AND character_name_snapshot IS NOT NULL`);
    },
};
