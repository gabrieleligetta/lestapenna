/**
 * Puts on the archive the raw fragments that only ever reached the local disk.
 *
 * The disk is meant to be temporary — `workers/scriba.ts` deletes a segment as
 * soon as it has been transcribed — so a fragment that never reached the bucket
 * is a fragment with one copy and no owner watching it. That is not a
 * hypothetical: on 2026-09-01 a table recorded a session the day *before* it
 * connected a bucket, every per-fragment upload raised
 * `StorageNotConfiguredError`, `recorder.ts` caught it and wrote a log line, and
 * 581 files (913,8 MB) sat on a disk that nothing was going to keep.
 *
 * They are transcoded on the way, and that is not a saving at the expense of
 * quality. Discord sends Opus at about 64 kbps; `@discordjs/voice` decodes it to
 * PCM and the `pcm` sink re-compresses that to FLAC — 673 kbps measured on a
 * real fragment, ten times the size for material whose loss already happened
 * upstream. Encoding back to Opus keeps what the source actually carried.
 * (Recordings taken with `RECORDING_CAPTURE_MODE=opus` hold Discord's own
 * packets and are copied untouched: there is nothing to re-encode.)
 *
 * Three steps per fragment, in this order and never another:
 *
 *   1. transcode to Ogg/Opus into a temporary file, hashing the result;
 *   2. upload, read the object back and refuse unless its SHA-256 matches;
 *   3. only then repoint the database row and delete the local file.
 *
 * So an interruption always leaves the local copy where it is.
 *
 *   npm run storage:archive-fragments -- <guildId>            # says what it would do
 *   npm run storage:archive-fragments -- <guildId> --apply    # does it
 *   npm run storage:archive-fragments -- <guildId> --session <id> --apply
 *
 * `--recompress` additionally replaces fragments already archived in a decoded
 * format with their Opus equivalent, removing the larger object once the smaller
 * one is verified. Off by default: it is lossy, and an archived object is safe.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { db } from '../db/client';
import { runFfmpeg } from '../utils/ffmpeg';
import { withArchiveOperation } from '../services/archiveOperations';
import { objectDigest } from '../services/objectStoreTransfer';
import { uploadToArchive } from '../services/backup';
import { resolveTenantStorage } from '../services/tenantStorage';
import type { ObjectStore } from '../services/objectStore';

/** What Discord itself sends, so nothing is spent on quality already lost. */
const OPUS_BITRATE = process.env.FRAGMENT_ARCHIVE_BITRATE ?? '64k';

interface Fragment {
    filename: string;
    filepath: string;
    sessionId: string;
    size: number;
}

function sha256Of(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

/** The local fragments of this guild that no object on the archive covers. */
function localFragments(guildId: string, sessionId?: string): Fragment[] {
    const directory = config.paths.recordingsDir;
    if (!fs.existsSync(directory)) return [];
    const owned = db.prepare(`SELECT r.filename, r.filepath, r.session_id FROM recordings r
        JOIN sessions s ON s.session_id = r.session_id WHERE s.guild_id = ?`)
        .all(guildId) as { filename: string; filepath: string; session_id: string }[];
    const byName = new Map(owned.map(row => [row.filename, row]));

    const fragments: Fragment[] = [];
    for (const name of fs.readdirSync(directory)) {
        const row = byName.get(name);
        // A file with no row is somebody's leftover from a layout or a session
        // this database no longer knows: it is not ours to file under a guild.
        if (!row) continue;
        if (sessionId && row.session_id !== sessionId) continue;
        const filepath = path.join(directory, name);
        try {
            fragments.push({ ...row, sessionId: row.session_id, filepath, size: fs.statSync(filepath).size });
        } catch { /* vanished between the listing and the stat */ }
    }
    return fragments;
}

/** Ogg already holds Discord's packets; anything else is decoded PCM in disguise. */
export function needsTranscode(filename: string): boolean {
    return path.extname(filename).toLowerCase() !== '.ogg';
}

/** The name the object takes on the archive, and therefore the name the row must say. */
export function archivedName(filename: string): string {
    return needsTranscode(filename) ? `${path.parse(filename).name}.ogg` : filename;
}

async function transcode(source: string, destination: string): Promise<void> {
    await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', source,
        '-c:a', 'libopus', '-b:a', OPUS_BITRATE, '-ac', '1', '-application', 'voip',
        // Named, not guessed: the temporary file ends in `.archiving`, and
        // ffmpeg reads the container off the last extension — «Unable to find a
        // suitable output format» on every single fragment, first run.
        '-f', 'ogg',
        destination,
    ], { label: 'archive-fragment', timeoutMs: 5 * 60_000 });
}

/**
 * Whether the table's *current* archive already holds this fragment.
 *
 * Deliberately not `cloudObjectExists`: that asks every store a read may fall
 * back to, and an old profile that answers slowly — a bucket at its daily cap,
 * say — costs seconds per fragment while answering a question nobody asked.
 * Finding the object on a retired bucket would not mean the archive has it.
 */
async function onArchive(store: ObjectStore, guildId: string, sessionId: string, filename: string): Promise<boolean> {
    for (const key of [
        `recordings/${guildId}/${sessionId}/${filename}`,
        `recordings/${sessionId}/${filename}`,
    ]) {
        if (await store.has(key)) return true;
    }
    return false;
}

async function archiveOne(
    fragment: Fragment, guildId: string, store: ObjectStore, recompress: boolean,
): Promise<'archived' | 'already' | 'failed'> {
    // Already on the archive under the name it was recorded with. By default
    // that is the end of it: this script exists for fragments with a single
    // copy, and replacing a safely stored object with a lossier one is a
    // decision, not a tidy-up. `--recompress` is that decision, said out loud.
    const stored = await onArchive(store, guildId, fragment.sessionId, fragment.filename);
    if (stored && !(recompress && needsTranscode(fragment.filename))) return 'already';

    const name = archivedName(fragment.filename);
    const temporary = needsTranscode(fragment.filename)
        ? path.join(config.paths.recordingsDir, `${name}.archiving`)
        : fragment.filepath;
    try {
        if (temporary !== fragment.filepath) await transcode(fragment.filepath, temporary);
        const expected = await sha256Of(temporary);

        const uploaded = await uploadToArchive(temporary, name, fragment.sessionId);
        if (!uploaded) throw new Error('the archive refused the upload');

        const key = `recordings/${guildId}/${fragment.sessionId}/${name}`;
        if (await objectDigest(store, key) !== expected) {
            throw new Error(`what arrived is not what was sent: ${key}`);
        }

        // The row names the object, so when the object becomes an `.ogg` the row
        // has to say `.ogg` — the transcript page asks for the audio by this name.
        db.prepare('UPDATE recordings SET filename = ?, filepath = ? WHERE filename = ?')
            .run(name, path.join(config.paths.recordingsDir, name), fragment.filename);
        // The superseded object goes only now, with the smaller one verified on
        // the archive and the row already pointing at it — same order as every
        // other step here, so an interruption never leaves the row naming
        // something that is not there.
        if (stored) {
            await store.remove(`recordings/${guildId}/${fragment.sessionId}/${fragment.filename}`);
        }
        fs.unlinkSync(fragment.filepath);
        return 'archived';
    } catch (error) {
        console.error(`  ✗ ${fragment.filename}: ${(error as Error).message}`);
        return 'failed';
    } finally {
        if (temporary !== fragment.filepath) {
            try { fs.unlinkSync(temporary); } catch { /* never written, or already gone */ }
        }
    }
}

async function run(
    guildId: string, sessionId: string | undefined, apply: boolean, recompress: boolean,
): Promise<void> {
    const fragments = localFragments(guildId, sessionId);
    const total = fragments.reduce((sum, fragment) => sum + fragment.size, 0);
    console.log(`Frammenti locali di questa gilda: ${fragments.length}, ${(total / 1024 ** 2).toFixed(1)} MB`);
    if (fragments.length === 0) return;

    if (!apply) {
        const bySession = new Map<string, number>();
        for (const fragment of fragments) {
            bySession.set(fragment.sessionId, (bySession.get(fragment.sessionId) ?? 0) + 1);
        }
        for (const [session, count] of bySession) console.log(`  sessione ${session.slice(0, 8)}: ${count}`);
        console.log(`  esempio: ${fragments[0].filename} → ${archivedName(fragments[0].filename)}`);
        console.log('\nProva a vuoto: non è stato caricato né cancellato niente. Aggiungi --apply.');
        return;
    }

    const store = resolveTenantStorage(guildId).objectStore;
    const tally = { archived: 0, already: 0, failed: 0 };
    for (const fragment of fragments) {
        tally[await archiveOne(fragment, guildId, store, recompress)]++;
        const done = tally.archived + tally.already + tally.failed;
        if (done % 25 === 0) console.log(`  … ${done}/${fragments.length}`);
    }
    console.log(`Archiviati: ${tally.archived} · già presenti: ${tally.already} · rimasti in locale: ${tally.failed}`);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const guildId = args[0];
    if (!guildId || guildId.startsWith('--')) {
        console.error('Uso: npm run storage:archive-fragments -- <guildId> [--session <id>] [--recompress] [--apply]');
        process.exit(1);
    }
    const sessionIndex = args.indexOf('--session');
    await withArchiveOperation(guildId, () => run(
        guildId,
        sessionIndex === -1 ? undefined : args[sessionIndex + 1],
        args.includes('--apply'),
        args.includes('--recompress'),
    ));
}

// Only when invoked as a script: the naming rules above are imported by a test,
// and importing a module must not start archiving anybody's audio.
if (require.main === module) {
    main()
        .then(() => process.exit(0))
        .catch(error => {
            console.error(error);
            process.exit(1);
        });
}
