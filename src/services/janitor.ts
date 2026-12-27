import * as cron from 'node-cron';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import type { ObjectInfo, ObjectStore } from './objectStore';
import { operatorObjectStore } from './storageAdapters/s3';
import {
    cloudObjectExists,
    archiveRecordingKey,
    deleteRawSessionFiles,
    deleteStaleTranscriptionTempFiles,
    getBucketName,
    transcriptKey,
    copyToHallucinationDataset,
} from './backup';
import { guildsWithStorage, resolveTenantStorage, storageSettingsFor, tenantStorageUsage } from './tenantStorage';
import { isRawSegmentKey } from './segmentSink';
import { mixSessionAudio } from './sessionMixer';
import { enqueueArchiveUpload, sessionArchiveUploadsComplete } from './archiveUploadOutbox';
import { db, getSessionGuildId, hasNonTerminalRecordings } from '../db';
import { recordingRepository } from '../db/repositories/RecordingRepository';
import { logger } from '../utils/logger';

const log = logger('Janitor');

// Configurazione
const JANITOR_SCHEDULE = '0 4 * * *'; // Every day at 04:00
const RETENTION_HOURS = config.audioPipeline.localMasterRetentionHours;
// No default *name*: one written here is the maintainer's bucket, and a
// self-hoster's janitor would try to write its own backups over it. It does fall
// back to the instance's system bucket, which is the operator's own by
// definition — reports already live there and a snapshot is the same kind of
// thing. Empty means «DB backup not configured», and the job simply skips.
// Read on use, not at module load: `config` is imported further down this file
// and is not initialised yet up here.
const dbBackupBucket = () => process.env.OCI_DB_BACKUP_BUCKET || config.oci.bucketName || '';
const DB_BACKUP_RETENTION_DAYS = 7;
const DEBUG_PROMPTS_RETENTION_DAYS = 14; // transcripts/<sessione>/debug_prompts/
/**
 * How long the raw per-speaker audio survives.
 *
 * It used to survive until the bucket passed 8 GB, and only then — which meant a
 * small instance kept everyone's voice recordings forever, while the privacy
 * policy told people the audio was «deleted once the session archive exists».
 * Discord's Developer Terms §5(b) require deletion once retention «is no longer
 * necessary for your Application's stated functionality»: the recap is the
 * functionality, and once the mixed master exists the raw stems are no longer
 * needed for it.
 *
 * Zero disables the age-based pass and leaves only the storage-pressure one —
 * for a self-hoster who deliberately wants to keep their own stems.
 *
 * After BYOB this is the **default**: the bucket belongs to the table, so the
 * number does too, and a guild that set its own is answered from
 * `storage.janitor.rawAudioRetentionDays`.
 */
const RAW_AUDIO_RETENTION_DAYS = config.audioPipeline.rawRetentionDays;

/**
 * Fractions of the declared quota where the pressure pass starts and stops.
 *
 * Derived rather than configured: they are the ratio 8 GB and 7 GB already had
 * against Oracle's 10 GB free tier, which is what these thresholds were. A
 * table declares one number — how much its plan includes — and these two follow
 * from it, because three knobs for one decision is two too many.
 */
const PRESSURE_TRIGGER = 0.8;
const PRESSURE_TARGET = 0.7;

import { Client } from 'discord.js';
import { scheduleGuildInventory } from './storageInventory';
import { retryPendingErasures } from './dataErasure';

let _discordClient: Client | null = null;

export function startJanitor(client?: Client) {
    if (client) _discordClient = client;
    log.info(`Servizio di pulizia programmato: ${JANITOR_SCHEDULE}`);

    // Run immediately at startup (in the background, it does not block the boot)
    setTimeout(() => {
        runJanitorCycle().catch(err => log.error('Errore ciclo startup', err as Error));
        runDbBackup().catch(err => log.error('Errore backup DB startup', err as Error));
    }, 30_000); // 30s of delay to let the boot finish

    cron.schedule(JANITOR_SCHEDULE, async () => {
        log.info('Inizio ciclo di pulizia giornaliero...');
        await runJanitorCycle();
        await runDbBackup();
        log.info('Ciclo terminato. Prossima esecuzione domani.');
    });
}

/**
 * Send a backup alert to the developer via Discord DM.
 */
async function sendBackupAlert(message: string, isError: boolean) {
    if (!_discordClient) return;
    // With no developer configured there is nobody to send it to: that is the
    // normal case for anyone self-hosting, not an error to log on every round.
    if (!config.discord.developerId) return;
    try {
        const devUser = await _discordClient.users.fetch(config.discord.developerId);
        const prefix = isError ? '🚨 **BACKUP ALERT**' : '✅ **Backup OK**';
        await devUser.send(`${prefix}\n${message}`);
    } catch (err) {
        log.warn('Impossibile inviare alert backup via Discord');
    }
}

/**
 * 🆕 Cleanup of the LOCAL artifacts (they used to grow without limit):
 * - mixed_sessions/: master MP3s already uploaded to Oracle (retention RETENTION_HOURS)
 * - temp_mix/: orphan stems left by a crash halfway through a mix (same retention)
 * - transcripts/<id>/debug_prompts/: dumps of AI prompts/responses (retention 14 days)
 */
async function cleanupLocalArtifacts() {
    const now = Date.now();

    const deleteOldFiles = async (
        dir: string, maxAgeMs: number, label: string,
        canRemove?: (file: string) => Promise<boolean>,
    ) => {
        if (!fs.existsSync(dir)) return;
        let deleted = 0;
        try {
            for (const file of fs.readdirSync(dir)) {
                if (file.startsWith('.')) continue;
                const filePath = path.join(dir, file);
                try {
                    const stats = fs.statSync(filePath);
                    if (!stats.isFile() || now - stats.mtimeMs < maxAgeMs) continue;
                    if (canRemove && !await canRemove(file)) continue;
                    fs.unlinkSync(filePath);
                    deleted++;
                } catch { /* file vanished in the meantime: fine */ }
            }
        } catch (e) {
            console.warn(`[Janitor] ⚠️ Pulizia ${label} fallita:`, e);
        }
        if (deleted > 0) {
            console.log(`[Janitor] 🧹 Rimossi ${deleted} file da ${label}.`);
        }
    };

    await deleteOldFiles(config.paths.mixedSessionsDir, RETENTION_HOURS * 3600_000, 'mixed_sessions', async file => {
        const sessionId = /^session_(.+)_master\.(?:ogg|mp3)$/.exec(file)?.[1];
        if (!sessionId || hasNonTerminalRecordings(sessionId)) return false;
        // A local master may be the only surviving copy while storage is down.
        return cloudObjectExists(file, sessionId, getSessionGuildId(sessionId));
    });
    await deleteOldFiles(config.paths.tempMixDir, RETENTION_HOURS * 3600_000, 'temp_mix');

    // debug_prompts: nested directories transcripts/<session>/debug_prompts/
    const transcriptsDir = config.paths.transcriptsDir;
    if (fs.existsSync(transcriptsDir)) {
        const maxAgeMs = DEBUG_PROMPTS_RETENTION_DAYS * 24 * 3600_000;
        try {
            for (const session of fs.readdirSync(transcriptsDir)) {
                const debugDir = path.join(transcriptsDir, session, 'debug_prompts');
                await deleteOldFiles(debugDir, maxAgeMs, `debug_prompts/${session}`);
                // Remove the dir when emptied (rmdir fails when not empty: fine)
                try { fs.rmdirSync(debugDir); } catch { }
            }
        } catch (e) {
            console.warn('[Janitor] ⚠️ Pulizia debug_prompts fallita:', e);
        }
    }
}

export interface IndexedSession {
    id: string;
    /** The oldest FLAC of the session: when the recording actually happened. */
    date: Date;
    hasMaster: boolean;
    hasFlac: boolean;
}

function localRawSources(sessionId: string): string[] {
    return recordingRepository.getSessionRecordings(sessionId)
        .map(recording => recording.filepath)
        .filter(file => Boolean(file) && fs.existsSync(file));
}

function removeLocalRawSources(files: string[]): number {
    const spool = path.resolve(config.paths.recordingsDir) + path.sep;
    let removed = 0;
    for (const file of files) {
        const resolved = path.resolve(file);
        if (!resolved.startsWith(spool)) continue;
        try { fs.unlinkSync(resolved); removed++; } catch { /* already absent or busy */ }
    }
    return removed;
}

/**
 * Indexes the sessions that have raw audio in the bucket, oldest first.
 *
 * The key layout is not uniform and never was: raw stems are written under
 * `recordings/{guildId}/{sessionId}/{file}` when the guild can be resolved and
 * under `recordings/{sessionId}/{file}` when it cannot, while the mixed master
 * always lands on the flat `recordings/{sessionId}/` path.
 *
 * This used to read `parts[1]` as the session id regardless, which on the
 * tenant layout is the **guild** id — so every guild appeared as a single
 * enormous «session» whose master status was whatever the first match happened
 * to be. Getting it wrong in the direction of deletion is the dangerous
 * direction, so the segment count decides which layout a key belongs to.
 */
async function indexSessions(
    store: ObjectStore,
    prefix: string,
): Promise<IndexedSession[]> {
    const sessionMap = new Map<string, { date: Date; hasMaster: boolean; hasFlac: boolean }>();
    let continuationToken: string | undefined = undefined;

    do {
        const response = await store.list(prefix, continuationToken);

        for (const obj of response.objects) {
            const parts = obj.key.split('/');
            // recordings/{sessionId}/{file}            → 3 segments
            // recordings/{guildId}/{sessionId}/{file}  → 4 segments
            const sessionId = parts.length >= 4 ? parts[2] : parts.length === 3 ? parts[1] : null;
            if (!sessionId) continue;

            if (!sessionMap.has(sessionId)) {
                sessionMap.set(sessionId, { date: obj.lastModified || new Date(), hasMaster: false, hasFlac: false });
            }
            const entry = sessionMap.get(sessionId)!;

            if (obj.key.endsWith('_master.mp3') || obj.key.endsWith('_master.ogg')) {
                entry.hasMaster = true;
            } else if (isRawSegmentKey(obj.key)) {
                // A session's age comes from its raw segments and nothing else, so an
                // extension missing here does not make retention lenient — it makes it
                // stop: `entry.date` stays at the `new Date()` default and nothing is
                // ever old enough to expire.
                entry.hasFlac = true;
                if (obj.lastModified && obj.lastModified < entry.date) entry.date = obj.lastModified;
            }
        }
        continuationToken = response.continuationToken;
    } while (continuationToken);

    return Array.from(sessionMap.entries())
        .filter(([, data]) => data.hasFlac)
        .map(([id, data]) => ({ id, ...data }))
        .sort((a, b) => a.date.getTime() - b.date.getTime());
}

/**
 * Deletes raw stems older than {@link RAW_AUDIO_RETENTION_DAYS}.
 *
 * A session without its mixed master is mixed first: the recap is the reason the
 * audio was collected, and deleting the stems before producing it would destroy
 * the thing the table consented to. If the mix fails, the stems stay — a failed
 * retention pass is recoverable, an unrecoverable deletion is not.
 *
 * Same protection for a session still mid-pipeline: `date` here is when the
 * audio was *recorded*, not when it finished processing, and the two can be
 * arbitrarily far apart — a session stuck retrying a flaky provider for
 * weeks is exactly the case retention-by-age would otherwise delete out from
 * under it. Checked against the DB, not the bucket: the bucket has no idea
 * which stems still need transcribing.
 */
/**
 * Fragments the hallucination dataset still needs, nobody having judged them yet:
 * the lines raised to be listened to, and the ones a rule discarded after the engine
 * wrote words (17-10-2026). Retention is about raw voice nobody will read again;
 * these are kept, audio and engine words, as a labelled-to-be dataset. A judged
 * fragment is already in `hallucination_label` with its own copy.
 */
const DATASET_PENDING = `(hallucination_reason IN ('uncertain_density', 'random_sample', 'short_fragment', 'skipped_sample', 'words_disputed')
        OR (status = 'SKIPPED' AND raw_transcription_text IS NOT NULL))
    AND filename NOT IN (SELECT filename FROM hallucination_label)`;

/**
 * Copies the audio of the fragments the dataset still needs out of the session's
 * raw prefix before retention deletes it. False when a copy failed: the caller
 * then keeps the stems for a later cycle rather than lose them.
 */
export async function keepDatasetAudio(sessionId: string): Promise<boolean> {
    const pending = db.prepare(`SELECT filename FROM recordings WHERE session_id = ? AND ${DATASET_PENDING}`)
        .all(sessionId) as Array<{ filename: string }>;
    let ok = true;
    for (const { filename } of pending) ok = (await copyToHallucinationDataset(filename, sessionId)) && ok;
    if (pending.length > 0) console.log(`[Janitor] 🧪 ${sessionId}: ${pending.length} frammenti copiati nel dataset allucinazioni.`);
    return ok;
}

export async function pruneExpiredRawAudio(
    sessions: IndexedSession[],
    retentionDays: number = RAW_AUDIO_RETENTION_DAYS,
    guildId?: string,
): Promise<void> {
    if (retentionDays <= 0) return;

    const cutoff = Date.now() - retentionDays * 24 * 3600_000;
    const expired = sessions.filter(s => s.date.getTime() < cutoff);
    if (expired.length === 0) return;

    console.log(`[Janitor] ⏳ ${expired.length} sessioni oltre i ${retentionDays} giorni di conservazione dell'audio grezzo.`);

    for (const session of expired) {
        if (hasNonTerminalRecordings(session.id)) {
            console.log(`[Janitor] ⏸️ Sessione ${session.id} ha ancora file non trascritti: conservo i FLAC nonostante l'età.`);
            continue;
        }
        if (!session.hasMaster) {
            // Mixing is expensive, and without a guild there is no bucket to put
            // the master in: checking first keeps a stray session from paying for
            // an FFmpeg pass on every cycle for a master nobody can store.
            if (!guildId) {
                console.warn(`[Janitor] ⚠️ Session ${session.id} has no guild: keeping its raw audio.`);
                continue;
            }
            try {
                const masterPath = await mixSessionAudio(session.id, true, { deferArchive: true });
                await enqueueArchiveUpload({
                    guildId,
                    sessionId: session.id,
                    objectKey: archiveRecordingKey(path.basename(masterPath), session.id, guildId),
                    localPath: masterPath,
                });
            } catch (mixErr: any) {
                console.warn(`[Janitor] ⚠️ Mix fallito per ${session.id}: ${mixErr.message}. Conservo i FLAC.`);
            }
            // The master has only just entered the durable upload queue. A later
            // cycle will see it remotely and may then consider retention.
            continue;
        }
        const localSources = localRawSources(session.id);
        if (localSources.length > 0 && !sessionArchiveUploadsComplete(session.id)) {
            console.log(`[Janitor] ⏸️ Session ${session.id}: not every upload is verified, keeping every copy.`);
            continue;
        }
        if (!(await keepDatasetAudio(session.id))) {
            console.warn(`[Janitor] ⚠️ ${session.id}: copia nel dataset non riuscita, conservo i grezzi.`);
            continue;
        }
        const deleted = await deleteRawSessionFiles(session.id, guildId);
        if (deleted > 0) {
            console.log(`[Janitor] 🗑️ Sessione ${session.id}: rimossi ${deleted} grezzi scaduti.`);
        }
        removeLocalRawSources(localSources);
    }
}

/**
 * The raw transcript's home is the bucket, and it was being kept in both.
 *
 * Every finished session already uploads `transcript_raw.txt` — the whole
 * session, chronological, per speaker — to `transcripts/<guild>/<session>/`
 * (`reporter/archives.ts`). Meanwhile `recordings.raw_transcription_text` kept
 * the same words a row at a time: on the production database 6,2 MB, the 11% of
 * the file, growing by two thirds of a megabyte per session forever.
 *
 * So this does not delete anything. It makes sure the copy in the bucket exists
 * — building it first if some past finalization failed to upload it — and only
 * then clears the column. Three refusals guard it, in the order that matters:
 *
 *  - a session with recordings still in flight keeps everything, because `date`
 *    here is when people spoke and not when the pipeline finished with them;
 *  - a bucket that cannot be asked, or that answers «not there» after the
 *    upload attempt, keeps everything. Never clear on a failed lookup: a
 *    storage that is merely unreachable would otherwise cost a table its words;
 *  - the table's own rules decide when, through `rawAudioRetentionDays` and the
 *    `enabled` switch. The raw text is the same kind of thing as the raw audio —
 *    the unprocessed version — so it follows the decision the table already made
 *    about that, instead of asking them a second question. Zero days means «as
 *    soon as it is archived».
 */
export async function archiveRawTranscripts(
    guildId: string,
    retentionDays: number = RAW_AUDIO_RETENTION_DAYS,
): Promise<number> {
    if (retentionDays < 0) return 0;

    const cutoff = Date.now() - retentionDays * 24 * 3600_000;
    // Asked of the database, not of the bucket listing: the sessions whose raw
    // text matters most are the old ones, and those are exactly the ones whose
    // FLACs the retention pass has already taken away.
    const sessions = db.prepare(`
        SELECT r.session_id AS sessionId,
               s.campaign_id AS campaignId,
               MAX(r.timestamp) AS lastSpokenAt,
               SUM(LENGTH(r.raw_transcription_text)) AS bytes
          FROM recordings r
          JOIN sessions s ON s.session_id = r.session_id
         WHERE s.guild_id = ? AND r.raw_transcription_text IS NOT NULL
         GROUP BY r.session_id, s.campaign_id
        HAVING lastSpokenAt < ?
    `).all(guildId, cutoff) as Array<{
        sessionId: string; campaignId: number; lastSpokenAt: number; bytes: number;
    }>;

    if (sessions.length === 0) return 0;

    let cleared = 0;
    let freedBytes = 0;
    for (const session of sessions) {
        if (hasNonTerminalRecordings(session.sessionId)) {
            console.log(`[Janitor] ⏸️ ${session.sessionId}: file ancora in lavorazione, conservo il grezzo nel DB.`);
            continue;
        }

        const key = transcriptKey(session.sessionId, 'transcript_raw.txt');
        try {
            let archived = await cloudObjectExists(key, session.sessionId, guildId);
            if (!archived) {
                // A finalization that failed its upload, or a session older than
                // the archive itself: build it now from the very rows that are
                // about to be cleared, then look again.
                console.log(`[Janitor] 📦 ${session.sessionId}: grezzo non archiviato, lo carico prima di svuotarlo.`);
                const { archiveSessionTranscripts } = await import('../reporter/archives');
                await archiveSessionTranscripts(session.sessionId, session.campaignId);
                archived = await cloudObjectExists(key, session.sessionId, guildId);
            }
            if (!archived) {
                console.warn(`[Janitor] ⚠️ ${session.sessionId}: nessuna copia su ${key}, non svuoto niente.`);
                continue;
            }
        } catch (err: any) {
            // Anything that goes wrong here means the same thing — we could not
            // prove the copy exists — but naming which is what makes the log
            // useful: a session with no transcripts at all (the archive builder
            // refuses those) is a different story from a bucket that is down.
            console.warn(
                `[Janitor] ⚠️ ${session.sessionId}: copia non verificabile (${err.message}), conservo il grezzo nel DB.`,
            );
            continue;
        }

        // Except the engine words the hallucination dataset still needs (DATASET_PENDING).
        db.prepare(`UPDATE recordings SET raw_transcription_text = NULL WHERE session_id = ? AND NOT (${DATASET_PENDING})`)
            .run(session.sessionId);
        cleared++;
        freedBytes += session.bytes || 0;
    }

    if (cleared > 0) {
        console.log(
            `[Janitor] 🧹 ${guildId}: grezzo di ${cleared} sessioni ora solo su bucket `
            + `(${(freedBytes / 1048576).toFixed(2)} MB fuori dal database).`,
        );
    }
    return cleared;
}

export async function runJanitorCycle() {
    console.log(`[Janitor] 🧹 Inizio ciclo di pulizia intelligente...`);

    // Local cleanup: always, regardless of the state of any remote storage.
    await cleanupLocalArtifacts();

    // Before the per-table cycles and outside their switch: a deletion somebody asked for is
    // not retention, and it is owed even by a table that turned the cleanup off or left.
    try {
        await retryPendingErasures();
    } catch (err) {
        console.error('[Janitor] ❌ Cancellazioni in sospeso:', err);
    }

    const guilds = guildsWithStorage();
    if (guilds.length === 0) {
        console.log('[Janitor] Nessun tavolo ha ancora uno storage proprio.');
    }

    // Not an early return when the list is empty: the operator's own bucket
    // still holds everything recorded before the tables brought theirs, and
    // that is exactly the instance where no table has one yet.
    //
    // One table's failure must not cost the others their cycle: a sleeping
    // MinIO or a revoked key is that table's problem, not everybody's.
    for (const guildId of guilds) {
        try {
            scheduleGuildInventory(guildId, 'janitor');
            await runGuildJanitorCycle(guildId);
        } catch (err) {
            console.error(`[Janitor] ❌ Errore sul tavolo ${guildId}:`, err);
        }
    }

    try {
        await runLegacyBucketCycle();
    } catch (err) {
        console.error('[Janitor] ❌ Errore sul bucket legacy dell\'operatore:', err);
    }
}

/**
 * The operator's own bucket, which still holds everything recorded before the
 * tables brought their own.
 *
 * Without this the cycle would visit only the guilds that configured storage,
 * and the audio on the operator's bucket would sit there forever — which is
 * precisely the defect described at the top of this file, reintroduced by the
 * move to per-table buckets rather than fixed by it. The privacy notice says
 * those recordings remain readable *until their retention expires*; this is
 * what makes that sentence true.
 *
 * Each table's own policy still governs its own sessions, including the choice
 * to switch deletion off: the bucket is the operator's, the audio is not.
 */
async function runLegacyBucketCycle(): Promise<void> {
    const bucket = getBucketName();
    if (!bucket) return;

    const sessions = await indexSessions(operatorObjectStore(bucket), 'recordings/');
    if (sessions.length === 0) return;

    console.log(`[Janitor] 🏚️ Bucket legacy ${bucket}: ${sessions.length} sessioni da prima del passaggio.`);

    // Grouped by table, because the retention that applies to a session is the
    // one its own table chose — not the instance default, and not another
    // table's.
    const byGuild = new Map<string, IndexedSession[]>();
    for (const session of sessions) {
        const guildId = getSessionGuildId(session.id) ?? '';
        const group = byGuild.get(guildId);
        if (group) group.push(session);
        else byGuild.set(guildId, [session]);
    }

    for (const [guildId, group] of byGuild) {
        // A session whose guild is gone from the database has nobody left to
        // decide for it, so the instance default applies.
        const janitor = guildId ? storageSettingsFor(guildId)?.janitor : undefined;
        if (janitor && !janitor.enabled) {
            console.log(`[Janitor] ⏭️ ${guildId}: pulizia disattivata, non tocco le sue ${group.length} sessioni legacy.`);
            continue;
        }
        await pruneExpiredRawAudio(
            group,
            janitor?.rawAudioRetentionDays ?? RAW_AUDIO_RETENTION_DAYS,
            guildId || undefined,
        );
    }
}

/**
 * One table's bucket, under that table's own rules.
 *
 * Two things happen here and only one of them is governed by the table's
 * switch. Sweeping `transcription_temp/` is not retention — those are uploads
 * *we* left behind when a process died mid-job, and leaving raw voice audio
 * lying around because somebody turned off a cleanup preference would be worse
 * for them, not better. Deleting the recordings they chose to keep is
 * retention, and that is theirs to decide.
 */
export async function runGuildJanitorCycle(guildId: string): Promise<void> {
    const { objectStore, bucket } = resolveTenantStorage(guildId);

    // 0. Orphaned temporary uploads. Always, whatever the switch says.
    const staleTempDeleted = await deleteStaleTranscriptionTempFiles(RETENTION_HOURS, guildId);
    if (staleTempDeleted > 0) {
        console.log(`[Janitor] 🧹 ${guildId}: rimossi ${staleTempDeleted} upload orfani da transcription_temp/.`);
    }

    const janitor = storageSettingsFor(guildId)?.janitor;
    if (!janitor?.enabled) {
        // Their bucket, their call. Said out loud rather than passed over in
        // silence, because a cycle that logs nothing looks like a broken one.
        console.log(`[Janitor] ⏭️ ${guildId}: pulizia automatica disattivata dal tavolo. Non rimuovo nulla.`);
        return;
    }

    console.log(`[Janitor] 🔍 ${guildId}: indicizzazione sessioni su ${bucket}...`);
    // Scoped to this table's own prefix. A bucket may be shared between two of
    // the same person's servers, and listing `recordings/` flat would hand one
    // table's retention days and one table's quota authority over the other
    // table's stems — a cross-tenant deletion, which is the direction that must
    // never be got wrong.
    const sessions = await indexSessions(objectStore, `recordings/${guildId}/`);
    console.log(`[Janitor] 📋 ${guildId}: ${sessions.length} sessioni con FLAC (${sessions.filter(s => !s.hasMaster).length} senza mix).`);

    // 1. Retention pass, BEFORE any space check.
    //
    // Order matters and it is the whole point of it: the threshold check below
    // returns early on any bucket under its trigger, so an age-based pass
    // placed after it would never run on precisely the quiet tables where raw
    // voice would otherwise accumulate forever.
    await pruneExpiredRawAudio(
        sessions,
        janitor.rawAudioRetentionDays ?? RAW_AUDIO_RETENTION_DAYS,
        guildId,
    );

    // 1b. The same age applied to the raw text in the database, which is the
    // same artifact stored twice: it lives in the bucket as `transcript_raw.txt`
    // and the column is only cleared once that file is verified to be there.
    await archiveRawTranscripts(guildId, janitor.rawAudioRetentionDays ?? RAW_AUDIO_RETENTION_DAYS);

    // 2. Pressure pass, against the free space this table said its plan has.
    // No quota declared means nothing to aim below, so there is nothing to do.
    if (!janitor.quotaGb || janitor.quotaGb <= 0) return;

    const usage = await tenantStorageUsage(guildId);
    if (usage.error) {
        // Never read as «the bucket is empty»: that mistake deletes nothing
        // today and everything the day the numbers look different.
        console.error(`[Janitor] ❌ ${guildId}: conteggio storage fallito (${usage.error}) — salto la pulizia per spazio.`);
        return;
    }

    const quotaBytes = janitor.quotaGb * 1024 ** 3;
    const triggerBytes = quotaBytes * PRESSURE_TRIGGER;
    const targetBytes = quotaBytes * PRESSURE_TARGET;
    const asGb = (bytes: number) => (bytes / 1024 ** 3).toFixed(2);

    console.log(`[Janitor] 📊 ${guildId}: ${asGb(usage.bytes)} GB / ${janitor.quotaGb} GB dichiarati.`);

    if (usage.bytes < triggerBytes) {
        console.log(`[Janitor] 🟢 ${guildId}: sotto la soglia di ${asGb(triggerBytes)} GB. Nessuna pulizia per spazio.`);
        return;
    }

    console.log(`[Janitor] ⚠️ ${guildId}: spazio critico, pulisco fino a ${asGb(targetBytes)} GB.`);
    let currentBytes = usage.bytes;
    let cleaned = 0;

    for (const session of sessions) {
        if (currentBytes <= targetBytes) {
            console.log(`[Janitor] 🏁 ${guildId}: obiettivo raggiunto (${asGb(currentBytes)} GB).`);
            break;
        }

        // Storage pressure is never a reason to destroy audio a session still
        // needs to finish transcribing — same guard as the age-based pass
        // above, for the same reason.
        if (hasNonTerminalRecordings(session.id)) {
            console.log(`[Janitor] ⏸️ ${guildId}: sessione ${session.id} ha ancora file non trascritti: salto.`);
            continue;
        }

        if (!session.hasMaster) {
            try {
                const masterPath = await mixSessionAudio(session.id, true, { deferArchive: true });
                const masterName = path.basename(masterPath);
                await enqueueArchiveUpload({
                    guildId,
                    sessionId: session.id,
                    objectKey: archiveRecordingKey(masterName, session.id, guildId),
                    localPath: masterPath,
                });
            } catch (mixErr: any) {
                console.warn(`[Janitor] ⚠️ Mix fallito per ${session.id}: ${mixErr.message}. Salto pulizia FLAC.`);
            }
            continue; // Upload must be verified by a later cycle before pruning.
        }
        const localSources = localRawSources(session.id);
        if (localSources.length > 0 && !sessionArchiveUploadsComplete(session.id)) {
            console.log(`[Janitor] ⏸️ ${guildId}: ${session.id} has unverified uploads, skipping.`);
            continue;
        }

        if (!(await keepDatasetAudio(session.id))) continue;
        const deletedCount = await deleteRawSessionFiles(session.id, guildId);
        if (deletedCount === 0) continue;

        removeLocalRawSources(localSources);

        cleaned++;
        if (cleaned % 3 === 0) {
            const updated = await tenantStorageUsage(guildId);
            if (!updated.error) currentBytes = updated.bytes;
        }
    }

    console.log(`[Janitor] ✅ ${guildId}: ciclo terminato, ${cleaned} sessioni pulite.`);
}

/**
 * Atomic DB backup: uses SQLite .backup() to create a snapshot,
 * uploads to OCI bucket, then cleans up old backups (retention: 7 days).
 */
async function runDbBackup() {
    const backupBucket = dbBackupBucket();
    if (!backupBucket) {
        log.info('Nessun bucket di sistema configurato: backup del DB saltato.');
        return;
    }

    const backupDir = path.join(__dirname, '..', '..', 'data');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const backupFileName = `dnd_bot_backup_${timestamp}.db`;
    const backupPath = path.join(backupDir, backupFileName);
    const remoteKey = `snapshots/${backupFileName}`;

    try {
        // 1. Atomic SQLite backup
        log.info('Avvio backup atomico DB...');
        await db.backup(backupPath);

        const localSize = fs.statSync(backupPath).size;
        if (localSize === 0) {
            throw new Error('Backup locale vuoto (0 bytes)');
        }
        log.info(`Backup locale creato: ${backupFileName} (${(localSize / 1024 / 1024).toFixed(1)} MB)`);

        // 2. Upload to OCI
        const store = operatorObjectStore(backupBucket);
        await store.putFile(remoteKey, backupPath, 'application/x-sqlite3');

        // 3. Verify upload: check remote file exists and size matches
        const head = await store.head(remoteKey);

        const remoteSize = head?.size ?? 0;
        if (remoteSize === 0) {
            throw new Error(`Backup remoto vuoto: ${remoteKey}`);
        }
        if (remoteSize !== localSize) {
            throw new Error(`Size mismatch: locale=${localSize} remoto=${remoteSize} per ${remoteKey}`);
        }

        log.info(`Backup verificato su OCI: ${remoteKey} (${(remoteSize / 1024 / 1024).toFixed(1)} MB)`);

        // 4. Cleanup local backup file
        fs.unlinkSync(backupPath);

        // 5. Prune old remote backups (> 7 days)
        await pruneOldBackups(store);

        // 6. Success alert (only log, no DM spam for success)
        log.info('Backup DB completato con successo.');

    } catch (err) {
        log.error('Errore durante backup DB', err as Error);
        await sendBackupAlert(
            `Backup DB fallito: ${(err as Error).message}\n` +
            `File: \`${backupFileName}\`\n` +
            `Timestamp: ${new Date().toISOString()}`,
            true
        );
        // Cleanup local file on error
        try { if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath); } catch {}
    }
}

/**
 * The database snapshots: the operator's own housekeeping on the operator's own
 * bucket, and letting them pile up is itself the risk. One is written at every
 * process start as well as daily, so an afternoon of deploys leaves ten of
 * them; a week without pruning once measured 2.5 GB of snapshots for an 18 MB
 * database.
 *
 * The floor is the part that matters more than the cutoff. Snapshots are a
 * recovery path — a session's raw transcript was rebuilt from one of these the
 * day this was written — so a wrong clock or a burst of restarts must never be
 * able to leave zero of them. The newest few survive whatever the date says.
 */
const KEEP_AT_LEAST_BACKUPS = 5;

export async function pruneOldBackups(store: ObjectStore): Promise<number> {
    const cutoff = Date.now() - DB_BACKUP_RETENTION_DAYS * 24 * 3600_000;

    const snapshots: ObjectInfo[] = [];
    let continuationToken: string | undefined;
    do {
        const response = await store.list('snapshots/', continuationToken);
        snapshots.push(...(response.objects ?? []));
        continuationToken = response.continuationToken;
    } while (continuationToken);

    snapshots.sort((a, b) => (b.lastModified?.getTime() ?? 0) - (a.lastModified?.getTime() ?? 0));

    let deletedCount = 0;
    for (const snapshot of snapshots.slice(KEEP_AT_LEAST_BACKUPS)) {
        // No timestamp means no evidence that it is old. Left alone.
        if (!snapshot.lastModified || snapshot.lastModified.getTime() >= cutoff) continue;
        await store.remove(snapshot.key);
        deletedCount++;
    }

    if (deletedCount > 0) {
        log.info(`Rimossi ${deletedCount} backup più vecchi di ${DB_BACKUP_RETENTION_DAYS} giorni.`);
    }
    return deletedCount;
}
