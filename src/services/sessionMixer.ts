import * as fs from 'fs';
import * as path from 'path';
import { getSessionRecordings, getSessionGuildId } from '../db';
import { db } from '../db/client';
import { sessionRepository } from '../db/repositories/SessionRepository';
import { downloadFromOracle, uploadToOracle, getPresignedUrl } from './backup';
import { runFfmpeg } from '../utils/ffmpeg';
import { RECORDING_DENOISE_FILTER } from './silenceInjector';
import { MIN_USEFUL_SEGMENT_BYTES } from './segmentSink';
import { config } from '../config';
import { execFile } from 'child_process';
import { appendMixDiagnostic, resetMixDiagnostics } from './audioDiagnostics';
import { withAudioSlot } from './audioWorkSlot';
import { resolveRemoteMachine } from '../bard/ai/transcription';
import { ensureTableMachineAwake } from './wake/machine';
import { fetchWithoutDeadline } from '../bard/ai/localTransport';
import { acquireGpuLease, releaseGpuLease, runWithGpuLease } from '../bard/ai/gpuLease';

const RECORDINGS_DIR = config.paths.recordingsDir;
const OUTPUT_DIR = config.paths.mixedSessionsDir;
const TEMP_DIR = config.paths.tempMixDir;

// Configuration
const BATCH_SIZE = 32;
// Production keeps this at one: the worker is intentionally background work
// and must leave CPU headroom to the gateway's live per-speaker encoders.
const CONCURRENCY_LIMIT = Math.max(1, Number.parseInt(process.env.MIX_CONCURRENCY_LIMIT || '1', 10) || 1);

// Ensure directories exist
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

interface AudioFile {
    path: string;
    delay: number;
    speaker: string;
}

/** Fragments the bot could not attribute to a Discord user still form one "player". */
const UNKNOWN_SPEAKER = '~unknown';

/**
 * Levels one player against another, once per player's whole track — the job
 * `loudnorm` used to do once per fragment. Measured on the table PC against a real
 * 652-fragment session (2026-09-30): 32 `loudnorm` instances in one graph, each
 * resampling to 192 kHz internally, were 97% of a batch's memory (3.1 GB vs
 * 94 MB without) and the mix took 788 s on one core against 146 s now. One
 * `dynaudnorm` per player is what Craig ships (CraigChat/craig,
 * apps/kitchen/src/util/process.ts#encodeMix). Kept in step with
 * lesta-penna-ai-server/audio-mixer.ts.
 */
const MIX_SPEAKER_LEVEL_FILTER = process.env.MIX_SPEAKER_LEVEL_FILTER || 'dynaudnorm';

export function mixSessionAudio(
    sessionId: string,
    keepLocalFiles: boolean = false,
    options: { deferArchive?: boolean } = {},
): Promise<string> {
    return withAudioSlot(
        () => mixSessionAudioUnlocked(sessionId, keepLocalFiles, options),
        { sessionId, kind: 'mix' },
    );
}

async function mixSessionAudioUnlocked(
    sessionId: string,
    keepLocalFiles: boolean,
    options: { deferArchive?: boolean },
): Promise<string> {
    console.log(`[Mixer] 🧱 Starting 2-Level Tree Mix for session ${sessionId}...`);

    const recordings = getSessionRecordings(sessionId);
    if (!recordings.length) {
        throw new Error("No recordings found.");
    }

    // 1. Fetch & Download recordings, Validate files
    console.log(`[Mixer] 📥 Verifying/Downloading ${recordings.length} files...`);

    const validFiles: { path: string, timestamp: number, userId: string | null }[] = [];
    const timestamps: number[] = [];
    // 🆕 Track the files lost during the mix instead of discarding them silently — the loss
    // has to be visible (DB + Discord summary), not just a log that disappears in the
    // Docker log rotation. The mix carries on with the valid files anyway (no hard fail).
    const skippedFiles: { filename: string, reason: 'missing' | 'corrupt' | 'stem_failed' }[] = [];

    for (const rec of recordings) {
        const filePath = path.join(RECORDINGS_DIR, rec.filename);

        if (!fs.existsSync(filePath)) {
            const success = await downloadFromOracle(rec.filename, filePath, sessionId);
            if (!success) {
                skippedFiles.push({ filename: rec.filename, reason: 'missing' });
                continue;
            }
        }

        try {
            const stats = fs.statSync(filePath);
            if (stats.size < MIN_USEFUL_SEGMENT_BYTES) {
                console.warn(`[Mixer] ⚠️ Skipping small/corrupt file: ${rec.filename}`);
                skippedFiles.push({ filename: rec.filename, reason: 'corrupt' });
                continue;
            }
        } catch (e) {
            skippedFiles.push({ filename: rec.filename, reason: 'corrupt' });
            continue;
        }

        validFiles.push({
            path: filePath,
            timestamp: rec.timestamp,
            userId: rec.user_id ?? null
        });
        timestamps.push(rec.timestamp);
    }

    if (validFiles.length === 0) throw new Error("No valid files for mixing.");

    // A mix may lose a fragment; it may not replace a whole session with
    // whatever happens to be left on disk. The master is written under the
    // session's own key, so a stub built from a handful of survivors does not
    // sit beside the complete master already archived — it hides it, and takes
    // `master_starts_at` with it, moving every transcript offset. When the
    // fragments no copy exists of anywhere outnumber the usable ones, refusing
    // is the only answer that keeps the good master reachable. Callers already
    // treat a throw here as "no mix": retention keeps the raw sources.
    const unavailable = skippedFiles.filter(f => f.reason === 'missing').length;
    if (unavailable > validFiles.length) {
        throw new Error(
            `MASTER_MIX_INCOMPLETE: session ${sessionId} has ${unavailable} fragments with no copy left `
            + `against ${validFiles.length} usable ones — refusing to publish a master built from those.`,
        );
    }

    // 2. Calculate Global Session Start (min timestamp)
    const sessionStart = Math.min(...timestamps);

    const filesToProcess: AudioFile[] = validFiles.map(f => ({
        path: f.path,
        delay: Math.max(0, f.timestamp - sessionStart),
        speaker: f.userId ?? UNKNOWN_SPEAKER,
    })).sort((a, b) => a.delay - b.delay);

    console.log(`[Mixer] 📊 Input: ${filesToProcess.length} valid files. Session Start (Epoch): ${sessionStart}`);

    // The master's own zero, written down while it is known. A transcript line
    // carries the instant it was spoken, so this is what turns that instant into a
    // position inside the mix — and the mix is the only audio a line has left once
    // its fragment is gone, whether retention took it or something went wrong.
    sessionRepository.setMasterStartsAt(sessionId, sessionStart);

    // Try the table's own companion PC first, when this guild has one — it
    // frees the shared box's one core, and for a guild whose transcription
    // is already local the machine has to wake up a moment later anyway, so
    // this adds no new wake dependency. `tryRemoteMix` never throws: any
    // failure along the way returns `null` and the code below falls through
    // to the exact same local mix that ran before this existed.
    const finalMp3Path = path.join(OUTPUT_DIR, `session_${sessionId}_master.ogg`);
    const guildId = getSessionGuildId(sessionId);
    const remoteMaster = guildId
        ? await tryRemoteMix(sessionId, guildId, validFiles, sessionStart, finalMp3Path)
        : null;

    // 🆕 Per-track diagnostics: the positioning delay in the master + the file's real duration
    // (ffprobe). Cross-referenced with the recorder's data it ends up in the JSON attached to the
    // recap mail, to verify that every track is placed and as long as expected.
    try {
        resetMixDiagnostics(sessionId);
        for (const f of validFiles) {
            appendMixDiagnostic(sessionId, {
                file: path.basename(f.path),
                userId: f.userId,
                mixDelayMs: Math.max(0, f.timestamp - sessionStart),
                probedDurationMs: await probeDurationMs(f.path)
            });
        }
    } catch (e) {
        console.warn(`[Mixer] ⚠️ Diagnostica tracce fallita (proseguo col mix):`, e);
    }

    // Everything from here down builds the master locally — skipped entirely
    // when the companion PC already produced it above. `validStemPaths` stays
    // `[]` on the remote path, which makes the stem-cleanup loop below a
    // harmless no-op instead of needing its own guard.
    let validStemPaths: string[] = [];

    if (!remoteMaster) {
        // 3. One player per batch
        const batches = buildMixBatches(filesToProcess);

        console.log(`[Mixer] 🌳 Tree Level 1: Processing ${batches.length} batches (Stems)...`);

        // 4. Process batches (with concurrency limit)
        const stems: (MixStem | null)[] = new Array(batches.length).fill(null);
        // Single stems created by the per-file fallback (a partially corrupt batch)
        const extraStems: MixStem[] = [];
        const queue = batches.map((b, i) => ({ batch: b, index: i }));
        const activePromises: Promise<void>[] = [];

        while (queue.length > 0 || activePromises.length > 0) {
            while (queue.length > 0 && activePromises.length < CONCURRENCY_LIMIT) {
                const item = queue.shift()!;
                const stemPath = path.join(TEMP_DIR, `stem_${sessionId}_${item.index}.flac`);

                const p = createStem(item.batch, stemPath).then(stem => {
                    stems[item.index] = stem;
                }).catch(async err => {
                    console.error(`[Mixer] Error processing batch ${item.index}:`, err);
                    // 🆕 Do NOT rethrow: a failed batch must not abort the whole mix.
                    // PER-FILE FALLBACK: a single corrupt file used to mark all 32 files
                    // of the batch as lost — here we retry each file on its own, so
                    // only the real culprit is lost (and reported).
                    console.warn(`[Mixer] 🔬 Batch ${item.index}: retry per-file per isolare i file problematici...`);
                    for (let fi = 0; fi < item.batch.length; fi++) {
                        const f = item.batch[fi];
                        const singlePath = path.join(TEMP_DIR, `stem_${sessionId}_${item.index}_f${fi}.flac`);
                        try {
                            extraStems.push(await createStem([f], singlePath));
                        } catch {
                            skippedFiles.push({ filename: path.basename(f.path), reason: 'stem_failed' });
                        }
                    }
                });

                // Wrapper to remove itself from activePromises
                const wrappedP = p.finally(() => {
                    const idx = activePromises.indexOf(wrappedP);
                    if (idx > -1) activePromises.splice(idx, 1);
                });
                activePromises.push(wrappedP);
            }
            if (activePromises.length > 0) {
                await Promise.race(activePromises);
            }
        }

        // Validate all stems exist before merging (batch + fallback per-file)
        const validStems = stems
            .filter((s): s is MixStem => s !== null)
            .concat(extraStems)
            .filter(s => fs.existsSync(s.path));
        validStemPaths = validStems.map(s => s.path);
        const allStemPaths = stems.map(s => s?.path ?? null).concat(extraStems.map(s => s.path));
        if (validStems.length === 0) {
            // Cleanup any leftover stem files before throwing
            cleanupStems(allStemPaths);
            throw new Error("No stems were created successfully.");
        }
        if (validStems.length < stems.length) {
            console.warn(`[Mixer] ⚠️ ${stems.length - validStems.length} stems missing, proceeding with ${validStems.length}`);
        }
        if (skippedFiles.length > 0) {
            console.warn(`[Mixer] ⚠️ ${skippedFiles.length} file audio persi/saltati durante il mix (proseguo comunque):`, skippedFiles);
        }

        // 5. Level each player once, then merge the players to Master
        const speakers = groupBySpeaker(validStems);
        const speakerPaths = speakers.map((_, i) => path.join(TEMP_DIR, `speaker_${sessionId}_${i}.flac`));
        validStemPaths.push(...speakerPaths);
        console.log(`[Mixer] 🌳 Tree Level 2: Leveling ${speakers.length} speaker tracks, then merging to Master...`);
        try {
            for (let i = 0; i < speakers.length; i++) {
                await mergeSpeaker(speakers[i], speakerPaths[i]);
            }
            await mergeSpeakersToMaster(speakerPaths, finalMp3Path);
        } catch (err) {
            // Cleanup all stems on merge failure
            cleanupStems(allStemPaths.concat(speakerPaths));
            throw err;
        }
    }

    // 6. Upload & Cleanup
    const finalFileName = path.basename(finalMp3Path);

    // No hand-built key any more. This one used to be written flat, under
    // `recordings/{sessionId}/`, which made the master the one durable artifact
    // of a session that did not say whose it was — and on a bucket two tables
    // share, that is a prefix belonging to nobody in particular. Letting
    // `getPreferredKey` name it puts the guild in front like everything else.
    console.log(`[Mixer] ☁️ Master ready for session ${sessionId}`);
    // Thrown, not ignored. `uploadToOracle` answers `null` when a table has no
    // storage of its own, and the janitor mixes precisely in order to be
    // allowed to delete the stems afterwards: swallowing this meant a legacy
    // table that had not migrated yet lost its raw audio and got no master for
    // it. `pruneExpiredRawAudio` already keeps the stems when the mix throws.
    if (!options.deferArchive) {
        const stored = await uploadToOracle(finalMp3Path, finalFileName, sessionId);
        if (!stored) {
            throw new Error(
                `MASTER_UPLOAD_FAILED: il master della sessione ${sessionId} non è stato archiviato`,
            );
        }
    }

    // Cleanup stems
    console.log(`[Mixer] 🧹 Cleaning up temp files...`);
    for (const stem of validStemPaths) {
        if (fs.existsSync(stem)) fs.unlinkSync(stem);
    }

    // A mix is a derived artifact, not a durability boundary. Raw sources are
    // retained here in every mode; only the janitor may remove them after it
    // proves processing is terminal and every archive upload is complete.
    console.log(`[Mixer] 🛑 Keeping raw source files; retention owns deletion (keep=${keepLocalFiles}).`);

    // 🆕 Persist the audio loss (when there is one) instead of leaving it only in the Docker logs —
    // publisher/discord.ts reads it to warn in the final summary on Discord.
    if (skippedFiles.length > 0) {
        console.error(`[Mixer] ❌ Audio incompleto per sessione ${sessionId}: ${skippedFiles.length} file persi.`, skippedFiles);
        try {
            db.prepare('UPDATE sessions SET audio_mix_warning = ? WHERE session_id = ?')
                .run(JSON.stringify(skippedFiles), sessionId);
        } catch (e) {
            console.error(`[Mixer] ❌ Impossibile salvare audio_mix_warning per ${sessionId}:`, e);
        }
    }

    console.log(`[Mixer] ✅ Mix complete: ${finalMp3Path}`);
    return finalMp3Path;
}

/**
 * The guard against a hung ffmpeg, not a deadline for a slow one.
 *
 * Thirty minutes rather than ten since the worker was capped at one core
 * (`docker-compose.prod.yml`): the mix is single-threaded and now shares that
 * core with the uploads, so a long session's stem takes longer by design. A
 * timeout is a SIGKILL and a lost master — it must only ever fire on a process
 * that has stopped making progress, never on one that is merely throttled. The
 * BullMQ lock around it is renewed every 30s and does not care how long this
 * takes.
 */
const FFMPEG_MIX_TIMEOUT_MS = 1_800_000;

// Real duration of the audio file via ffprobe (ms). Null when the probe fails: the diagnostics
// must never block the mix.
function probeDurationMs(filePath: string): Promise<number | null> {
    return new Promise((resolve) => {
        execFile('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'csv=p=0',
            filePath
        ], { timeout: 15_000 }, (err, stdout) => {
            if (err) return resolve(null);
            const seconds = parseFloat(stdout.trim());
            resolve(Number.isFinite(seconds) ? Math.round(seconds * 1000) : null);
        });
    });
}

function cleanupStems(stemPaths: (string | null)[]) {
    for (const stem of stemPaths) {
        if (stem && fs.existsSync(stem)) {
            try { fs.unlinkSync(stem); } catch {}
        }
    }
}

/**
 * Attempts to produce the session's master on the table's own companion PC
 * instead of on the shared box's one core. Never throws: any failure along
 * the way — no machine configured, wake failed, a stem not archived yet,
 * the companion erroring or timing out — returns `null`, and the caller
 * falls through to the exact local mix that ran before this existed. The
 * one thing this function must never do is leave a session unprocessable.
 *
 * Trust boundary, matching the existing remote-transcription precedent
 * (`workers/scriba.ts`): the companion only ever receives presigned GET
 * URLs and a bearer token, never an S3 secret — it downloads, mixes, and
 * hands the bytes straight back in the HTTP response. Uploading the result
 * to the guild's bucket stays the bot's job, via the existing archive
 * outbox, unchanged.
 *
 * Takes the same machine-wide `/gpu/lease` every other job on that PC takes
 * (transcription, portraits, chat) — not because ffmpeg touches the card
 * (it doesn't: pure software encode, no `-hwaccel`), but because the lease
 * is this machine's general one-activity-at-a-time queue, and a mix must
 * not run alongside a portrait or an agentic pass and thrash the one PC.
 * Same holder (`sessionId`) the transcription step acquires moments later
 * in the pipeline — re-acquiring with the same holder renews rather than
 * deadlocks, so releasing here and re-acquiring there is harmless.
 */
async function tryRemoteMix(
    sessionId: string,
    guildId: string,
    validFiles: { path: string; timestamp: number; userId: string | null }[],
    sessionStart: number,
    outputPath: string,
): Promise<string | null> {
    try {
        // Deliberately independent of the transcription engine choice: a
        // guild can have a companion configured and still transcribe on the
        // cloud (resolveRemoteMachine reads the same settings without
        // asking what the engine happens to be) — the mix offload should
        // still be attempted for it.
        const machine = resolveRemoteMachine({ guildId, sessionId });
        if (!machine) return null;

        const awake = await ensureTableMachineAwake(machine, guildId);
        if (!awake.awake) return null; // offline/wake failed — resourceProtection incident already opened

        // Generous relative to the ffmpeg budget below: the link only needs
        // to outlive the download+mix on the companion, not the session.
        const linkTtl = Math.ceil(FFMPEG_MIX_TIMEOUT_MS / 1000) + 300;
        const stems = await Promise.all(validFiles.map(async f => {
            const url = await getPresignedUrl(path.basename(f.path), sessionId, linkTtl, guildId);
            return url ? { url, delayMs: Math.max(0, f.timestamp - sessionStart), userId: f.userId } : null;
        }));
        // All-or-nothing: one un-archived stem aborts the whole remote
        // attempt rather than mixing a partial session remotely — the local
        // path already tolerates partial loss correctly (per-batch/per-file
        // fallback below), so nothing is lost except this session's offload.
        if (stems.some(s => s === null)) {
            const missing = stems.filter(s => s === null).length;
            console.warn(`[Mixer] ⚠️ Remote mix skipped: ${missing}/${stems.length} stems have no signed URL yet`);
            return null;
        }

        // Queue behind whatever else is running on this one PC, same as
        // transcription/portraits/chat do — never fatal (degrades to "no
        // lease" on a machine that is off or too old to have the endpoint).
        await acquireGpuLease(guildId, sessionId);
        let response: Response;
        try {
            response = await runWithGpuLease(sessionId, () => fetchWithoutDeadline(`${machine.url}/mix`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...machine.authHeaders },
                body: JSON.stringify({ sessionId, stems }),
                signal: AbortSignal.timeout(FFMPEG_MIX_TIMEOUT_MS),
            }));
        } finally {
            // Freed here rather than held into the transcription step that
            // may follow: that step re-acquires under the same holder, which
            // is a renew, not a second lock — so releasing promptly is what
            // keeps a cloud-transcription guild (which never calls
            // acquireGpuLease again) from leaking this lease until its TTL.
            await releaseGpuLease(guildId, sessionId);
        }
        if (!response.ok) {
            console.warn(`[Mixer] ⚠️ Companion /mix ha risposto HTTP ${response.status}`);
            return null;
        }

        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length < MIN_USEFUL_SEGMENT_BYTES) return null;

        fs.writeFileSync(outputPath, bytes);
        console.log(`[Mixer] ✅ Master prodotto da remoto sul PC della gilda (${bytes.length} byte)`);
        return outputPath;
    } catch (err) {
        console.warn(`[Mixer] ⚠️ Mix remoto fallito, fallback sul mix locale:`, err);
        try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch { /* nothing to clean */ }
        return null;
    }
}

/** A mixed batch: one player's fragments, starting `offsetMs` into the session. */
interface MixStem {
    path: string;
    offsetMs: number;
    speaker: string;
}

/**
 * One player per batch, in time order. The level filter runs once per player
 * (see MIX_SPEAKER_LEVEL_FILTER), so a batch that mixed two players would be
 * leveled as one voice. A stem covers only its own window, so there is no
 * span cap. Mirrors lesta-penna-ai-server/audio-mixer.ts#buildBatches.
 */
export function buildMixBatches(files: AudioFile[]): AudioFile[][] {
    const sorted = [...files].sort((a, b) =>
        (a.speaker < b.speaker ? -1 : a.speaker > b.speaker ? 1 : 0) || a.delay - b.delay);
    const batches: AudioFile[][] = [];
    let current: AudioFile[] = [];
    for (const f of sorted) {
        if (current.length >= BATCH_SIZE || (current.length > 0 && current[0].speaker !== f.speaker)) {
            batches.push(current);
            current = [];
        }
        current.push(f);
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

/**
 * Level 1: one player's fragments, each denoised on its own — the level filter
 * downstream must never lift an open mic's hiss to speech level (see
 * silenceInjector.ts) — placed relative to the batch's first fragment. Mono,
 * because the master is; pinning the layout before `adelay` also keeps
 * FFmpeg 5.1 from rejecting the graph over an unspecified one.
 */
async function createStem(files: AudioFile[], outputPath: string): Promise<MixStem> {
    const offsetMs = Math.floor(Math.min(...files.map(f => f.delay)));
    const args: string[] = [];
    const filterParts: string[] = [];
    const outputTags: string[] = [];

    files.forEach((f, i) => {
        args.push('-i', f.path);
        const delayMs = Math.floor(f.delay) - offsetMs;
        filterParts.push(
            `[${i}]${RECORDING_DENOISE_FILTER},aresample=48000,aformat=channel_layouts=mono,adelay=${delayMs}[s${i}]`,
        );
        outputTags.push(`[s${i}]`);
    });

    const filterComplex = filterParts.join(';') + ';' +
        `${outputTags.join('')}amix=inputs=${files.length}:dropout_transition=0:normalize=0[out]`;

    await runFfmpeg([
        ...args,
        '-filter_complex_threads', '1',
        '-filter_complex', filterComplex,
        '-map', '[out]',
        '-ac', '1',
        '-ar', '48000',
        '-c:a', 'flac',
        '-threads', '1',
        outputPath,
        '-y'
    ], { label: 'Mixer stem', timeoutMs: FFMPEG_MIX_TIMEOUT_MS });
    return { path: outputPath, offsetMs, speaker: files[0].speaker };
}

/** Groups stems by player, keeping first-seen order. */
function groupBySpeaker(stems: MixStem[]): MixStem[][] {
    const groups = new Map<string, MixStem[]>();
    for (const s of stems) {
        const group = groups.get(s.speaker);
        if (group) group.push(s);
        else groups.set(s.speaker, [s]);
    }
    return [...groups.values()];
}

/**
 * Level 2: one player's stems put back at their place in the session and
 * leveled once, as one voice — the job `loudnorm` used to do per fragment.
 * Each stem's offset turns back into an absolute position here, so the track
 * starts at the session's zero like the master transcript lines point into.
 */
async function mergeSpeaker(stems: MixStem[], outputPath: string): Promise<void> {
    const args: string[] = [];
    const filterParts: string[] = [];
    const outputTags: string[] = [];

    stems.forEach((s, i) => {
        args.push('-i', s.path);
        filterParts.push(`[${i}]adelay=${s.offsetMs}[d${i}]`);
        outputTags.push(`[d${i}]`);
    });

    const filterComplex = filterParts.join(';') + ';' +
        `${outputTags.join('')}amix=inputs=${stems.length}:dropout_transition=0:normalize=0,${MIX_SPEAKER_LEVEL_FILTER}[out]`;

    await runFfmpeg([
        ...args,
        '-filter_complex_threads', '1',
        '-filter_complex', filterComplex,
        '-map', '[out]',
        '-ac', '1',
        '-ar', '48000',
        '-c:a', 'flac',
        '-threads', '1',
        outputPath,
        '-y'
    ], { label: 'Mixer speaker', timeoutMs: FFMPEG_MIX_TIMEOUT_MS });
}

/** Level 3: the players' tracks summed as they are — no normalisation on top of the sum. */
async function mergeSpeakersToMaster(speakerPaths: string[], outputPath: string): Promise<void> {
    if (speakerPaths.length === 0) {
        throw new Error("No stems to merge");
    }

    const args = speakerPaths.flatMap(p => ['-i', p]);
    const mix = speakerPaths.length === 1
        ? []
        : [
            '-filter_complex_threads', '1',
            '-filter_complex',
            `${speakerPaths.map((_, i) => `[${i}]`).join('')}amix=inputs=${speakerPaths.length}:dropout_transition=0:normalize=0[out]`,
            '-map', '[out]',
        ];

    await runFfmpeg([
        ...args,
        ...mix,
        '-codec:a', 'libopus',
        '-b:a', config.audioPipeline.masterOpusBitrate,
        '-vbr', 'on',
        '-application', 'audio',
        '-ac', '1',
        '-ar', '48000',
        '-threads', '1',
        outputPath,
        '-y'
    ], { label: 'Mixer master', timeoutMs: FFMPEG_MIX_TIMEOUT_MS });
}
