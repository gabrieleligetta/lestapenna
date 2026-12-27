/**
 * Clears the fragments that came back from the bin.
 *
 * Deleting a fragment removes its row and its archived audio and leaves the local
 * copy; the orphan scan at boot then finds a file with no row, attaches it to its
 * session as PENDING with no location, no character and no year, and offers it for
 * transcription again. `recording_tombstone` stops that happening from now on — this
 * clears the ones already standing.
 *
 * A ghost is recognised by all four at once, and anything short of all four is left
 * alone: PENDING, no words, no context, and no audio in the archive. A fragment still
 * waiting its turn in a live session has its context; one that was transcribed has its
 * words; one that was never archived has a row in the outbox saying so.
 *
 *   npm run fragments:purge-ghosts -- --session <id>            # says what it would do
 *   npm run fragments:purge-ghosts -- --session <id> --apply
 */

import * as fs from 'fs';
import { db, initDatabase } from '../db';
import { getPresignedUrl } from '../services/backup';

interface GhostRow {
    id: number;
    filename: string;
    filepath: string;
    session_id: string;
    timestamp: number;
}

async function main() {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--session');
    const sessionId = at >= 0 ? argv[at + 1] : undefined;
    const apply = argv.includes('--apply');

    if (!sessionId) {
        console.log('Usage: --session <id> [--apply]');
        process.exit(1);
    }

    initDatabase();

    const candidates = db.prepare(`
        SELECT id, filename, filepath, session_id, timestamp
        FROM recordings
        WHERE session_id = ?
          AND status = 'PENDING'
          AND COALESCE(transcription_text, '') = ''
          AND macro_location IS NULL
          AND character_name_snapshot IS NULL
        ORDER BY timestamp
    `).all(sessionId) as GhostRow[];

    console.log(`${candidates.length} candidati, ${apply ? 'APPLY' : 'prova a vuoto'}.`);

    const ghosts: GhostRow[] = [];
    for (const row of candidates) {
        // Audio still in the archive means this is not a ghost: it is a fragment
        // nobody has processed yet, and deleting it would throw away real words.
        const url = await getPresignedUrl(row.filename, sessionId, 30).catch(() => null);
        if (url) {
            console.log(`  tengo ${row.filename}: l'audio è ancora nell'archivio.`);
            continue;
        }
        ghosts.push(row);
    }

    console.log(`${ghosts.length} fantasmi (niente riga utile, niente audio archiviato).`);
    if (!apply) {
        for (const ghost of ghosts.slice(0, 5)) console.log(`  ${ghost.filename}`);
        if (ghosts.length > 5) console.log(`  … e altri ${ghosts.length - 5}`);
        console.log('\nNiente scritto: rilancia con --apply.');
        return;
    }

    const remember = db.prepare(`
        INSERT INTO recording_tombstone (filename, session_id, deleted_at, reason)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(filename) DO UPDATE SET deleted_at = excluded.deleted_at, reason = excluded.reason
    `);
    const forget = db.prepare('DELETE FROM recordings WHERE id = ?');

    let files = 0;
    db.transaction(() => {
        for (const ghost of ghosts) {
            remember.run(ghost.filename, ghost.session_id, Date.now(), 'ghost-purge: deleted from the suspect bin, recovered by the orphan scan');
            forget.run(ghost.id);
        }
    })();

    for (const ghost of ghosts) {
        try { fs.unlinkSync(ghost.filepath); files += 1; } catch { }
    }

    console.log(JSON.stringify({ tombstoned: ghosts.length, filesRemoved: files }));
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
