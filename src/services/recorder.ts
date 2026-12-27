import {
    joinVoiceChannel,
    EndBehaviorType,
    getVoiceConnection,
    VoiceConnection,
    VoiceConnectionStatus,
    AudioReceiveStream
} from '@discordjs/voice';
import { GuildMember, VoiceBasedChannel } from 'discord.js';
import * as fs from 'fs';
import * as prism from 'prism-media';
import * as path from 'path';
import { Transform } from 'stream';
import {
    addRecording,
    beginRecording,
    getCampaignById,
    getCampaignLocationById,
    getSessionCampaignId,
} from '../db';
import { archiveRecordingKey } from './backup';
import { enqueueArchiveUpload } from './archiveUploadOutbox';
import { assertLocalSpoolCapacity, localSpoolCapacity } from './localSpool';
import { resourcePolicy } from './resourcePolicy';
import { OBJECT_STORAGE_RESOURCE, resourceProtection } from './resourceProtection';
import { monitor } from '../monitor';
import { askForConsent, clearRecording } from './recordingNotice';
import { onRecordingRefused, recordingAnswer } from './recordingConsent';
import { getDiscordClient } from '../discordClient';
import { appendSegmentDiagnostic } from './audioDiagnostics';
import { config } from '../config';
import { logger } from '../utils/logger';
import { launchSessionProcessing } from './sessionProcessing';
import { SilenceInjector } from './silenceInjector';
import { captureMode, createFlacSink, createOggSink, segmentExtension, type SegmentSink } from './segmentSink';
import { endSessionActivity, reportActivity } from './sessionActivity';

const log = logger('Recorder');

// Structure to track the stream's full state
interface ActiveStream {
    /** Where the segment is being written — FLAC through ffmpeg, or Ogg directly. */
    sink: SegmentSink;
    /** Absent in opus mode, where nothing is decoded during the capture. */
    decoder?: prism.opus.Decoder;
    silenceInjector: SilenceInjector;
    opusStream: AudioReceiveStream;
    currentPath: string;
    sessionId: string;
    /** Resolves when the segment is closed and its row and upload are written. */
    filed: Promise<void>;
}

// Updated map: UserId -> Stream data
const activeStreams = new Map<string, ActiveStream>();
const connectionErrors = new Map<string, number>();
const pausedGuilds = new Set<string>();
const guildToSession = new Map<string, string>();
const spoolWatchdogs = new Map<string, NodeJS.Timeout>();

function stopSpoolWatchdog(guildId: string): void {
    const timer = spoolWatchdogs.get(guildId);
    if (timer) clearInterval(timer);
    spoolWatchdogs.delete(guildId);
}

function startSpoolWatchdog(guildId: string): void {
    stopSpoolWatchdog(guildId);
    const timer = setInterval(() => {
        if (localSpoolCapacity().safe) return;
        stopSpoolWatchdog(guildId);
        resourceProtection.openIncident(guildId, OBJECT_STORAGE_RESOURCE, 'LOCAL_SPOOL_LOW',
            'The local spool reserve is exhausted. The segments already captured are kept.');
        void disconnect(guildId, { processSession: true }).catch(error =>
            log.error('Arresto per spazio locale insufficiente', { guildId }, error as Error));
    }, resourcePolicy.checkIntervalMs);
    timer.unref?.();
    spoolWatchdogs.set(guildId, timer);
}

/** The session a guild is recording right now, for the code that has to report on it. */
export function activeRecordingSession(guildId: string): string | undefined {
    return guildToSession.get(guildId);
}

// 🆕 Per-session audio coverage: who we expect to hear (members present + whoever speaks)
// vs who actually produced audio. At the end of the session we warn about members with 0 audio
// (e.g. a capture drop for a user already speaking when the bot started).
const expectedSpeakers = new Map<string, Set<string>>();   // guildId -> userIds
const capturedSpeakers = new Map<string, Set<string>>();    // guildId -> userIds that actually produced audio

function markExpectedSpeaker(guildId: string, userId: string) {
    if (!expectedSpeakers.has(guildId)) expectedSpeakers.set(guildId, new Set());
    expectedSpeakers.get(guildId)!.add(userId);
}

function markCapturedSpeaker(guildId: string, userId: string) {
    if (!capturedSpeakers.has(guildId)) capturedSpeakers.set(guildId, new Set());
    capturedSpeakers.get(guildId)!.add(userId);
}

// 🆕 RECEPTION WATCHDOG — mitigates discordjs/discord.js#2992: the receiver can stop
// capturing audio after ~5 min with no errors (UDP/SSRC stall). The only known remedy: recreate
// the connection. We track the last audio chunk per guild; if no audio arrives for a threshold
// while the connection is Ready and members are present, we recreate the connection.
const guildToChannel = new Map<string, VoiceBasedChannel>();
const lastAudioAt = new Map<string, number>();             // guildId -> performance.now() of the last chunk: a gap is elapsed time, not a date
const guildWatchdogs = new Map<string, NodeJS.Timeout>();  // guildId -> interval
const restartingGuilds = new Set<string>();
/**
 * How many times the watchdog has recreated a guild's receiver in this session.
 *
 * Recreating is our only mitigation for #2992 and it usually works, so it keeps
 * retrying. But a guild on its fourth restart is not being mitigated, it is
 * failing — and until now that failure was visible only in the logs, while the
 * table sat there recording nothing. Cleared with the session in `disconnect`.
 */
const receiverRestarts = new Map<string, number>();
const MAX_SILENT_RESTARTS = 3;

const WATCHDOG_ENABLED = process.env.RECEIVER_WATCHDOG_ENABLED !== 'false';
const WATCHDOG_CHECK_MS = parseInt(process.env.RECEIVER_WATCHDOG_CHECK_MS || '30000', 10);
const WATCHDOG_STALL_MS = parseInt(process.env.RECEIVER_WATCHDOG_STALL_MS || '240000', 10);

// 🆕 FORCED SEGMENT ROTATION (continuous background noise): EndBehaviorType.AfterSilence
// never fires if a user's microphone never produces real silence (background
// noise, an always-"open" mic). Without this limit the stream stays open indefinitely
// and gets badly cut by the first external interruption (reconnect, watchdog #2992), losing
// the whole segment. Applied uniformly to ALL users: for those who pause normally
// the natural close on silence fires well before this timeout, so it is a no-op.
const MAX_SEGMENT_DURATION_MS = parseInt(process.env.RECORDING_MAX_SEGMENT_MS || '', 10) || 3 * 60 * 1000;

function markAudioActivity(guildId: string) {
    // Monotonic: the watchdog subtracts this to decide whether reception stalled,
    // and an NTP step must not be able to look like four minutes of silence.
    lastAudioAt.set(guildId, performance.now());
}

// 🆕 Rotation diagnostics: the last chunk of the segment closed by the rotation timer,
// to measure the real hole up to the first chunk of the next segment.
const pendingRotationCut = new Map<string, number>(); // streamKey -> performance.now(), NOT epoch: it is subtracted from another monotonic mark

// ✅ NUOVO: Tracking file in elaborazione
const pendingFileProcessing = new Map<string, Set<string>>(); // guildId -> Set<fileName>
const fileProcessingResolvers = new Map<string, (() => void)[]>(); // guildId -> resolver callbacks

// Per-guild stopping state to prevent race conditions between concurrent disconnects
const stoppingGuilds = new Set<string>();

// Reentrancy guard: concurrent callers await the same flush rather than treating
// "already running" as "already finished".
const activeDisconnects = new Map<string, Promise<boolean>>();

export function pauseRecording(guildId: string) {
    pausedGuilds.add(guildId);
    log.info('Registrazione in PAUSA', { guildId });

    // We forcibly close the active streams to avoid recording during the pause.
    // We destroy the whole pipeline (opusStream/decoder/silenceInjector), not just ffmpeg —
    // the same pattern already used by disconnect() and by the forced rotation timer, otherwise
    // the decoder/opusStream of a paused stream stay alive and keep buffering.
    let closedCount = 0;
    for (const [key, stream] of Array.from(activeStreams)) {
        if (key.startsWith(`${guildId}-`)) {
            try { stream.opusStream.unpipe(); } catch (e) { }
            try { stream.opusStream.destroy(); } catch (e) { }
            try { stream.decoder?.destroy(); } catch (e) { }
            try { stream.silenceInjector.destroy(); } catch (e) { }
            try { stream.sink.end(); } catch (e) { }
            activeStreams.delete(key);
            pendingRotationCut.delete(key); // the gap is no longer measurable after a pause
            closedCount++;
        }
    }
    if (closedCount > 0) {
        const sessionId = guildToSession.get(guildId);
        if (sessionId) monitor.logActiveFfmpegEncoders(sessionId, 0);
        console.log(`[Recorder] ⏸️ ${closedCount} stream audio chiusi per la pausa (Guild ${guildId}).`);
    }
}

export function resumeRecording(guildId: string) {
    assertLocalSpoolCapacity();
    pausedGuilds.delete(guildId);
    markAudioActivity(guildId); // reset the watchdog baseline: avoids a spurious restart after the pause
    log.info('Registrazione RIPRESA', { guildId });
}

export function isRecordingPaused(guildId: string): boolean {
    return pausedGuilds.has(guildId);
}

export async function connectToChannel(channel: VoiceBasedChannel, sessionId: string) {
    assertLocalSpoolCapacity();
    if (!channel.guild) return;

    const guildId = channel.guild.id;

    // Reset the pause state on connect
    pausedGuilds.delete(guildId);

    // 🆕 TRACCIA MAPPA GUILD->SESSION
    guildToSession.set(guildId, sessionId);

    guildToChannel.set(guildId, channel);

    const connection = joinChannel(channel, guildId);
    console.log(`🎙️  Connesso al canale: ${channel.name} (Sessione: ${sessionId}, Guild: ${guildId})`);

    attachReceiver(connection, channel, sessionId, guildId);
    startReceiverWatchdog(guildId);
    startSpoolWatchdog(guildId);
}

function joinChannel(channel: VoiceBasedChannel, guildId: string): VoiceConnection {
    return joinVoiceChannel({
        channelId: channel.id,
        guildId,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false
    });
}

/**
 * Counts the DAVE key transitions Discord invalidates, and only counts them.
 *
 * DAVE is Discord's end-to-end voice encryption; it renegotiates a group key
 * whenever somebody joins or leaves, and each renegotiation is a transition. When
 * transitions keep getting invalidated the bot still receives valid packets and can
 * no longer decrypt them, so every speaker sounds silent — and **nothing else here
 * can tell**: the connection is Ready, packets arrive, the watchdog is fed, the
 * silence injector has nothing to compensate, and the file is a healthy FLAC of the
 * right length holding nothing. It is the one failure that survives every check we
 * have.
 *
 * Reached through `state.networking.state.dave`, which is where the receiver itself
 * gets it (`@discordjs/voice/dist/index.js:2123`) — undeclared in the public types,
 * hence the cast and the optional chaining. If a future version moves it, this goes
 * quiet rather than throwing, which for an observation-only counter is the right
 * failure. Re-attached on every Ready because a resume rebuilds the networking
 * state, and with it the session; the `Set` keeps a resumed connection from being
 * counted twice.
 */
const daveWatched = new WeakSet<object>();

function watchDaveTransitions(connection: VoiceConnection, sessionId: string, guildId: string): void {
    const attach = () => {
        try {
            const dave = (connection.state as any)?.networking?.state?.dave;
            if (!dave || typeof dave.on !== 'function' || daveWatched.has(dave)) return;
            daveWatched.add(dave);

            let invalidations = 0;
            dave.on('invalidateTransition', () => {
                invalidations++;
                reportActivity(guildId, sessionId, 'dave_transition_invalidated', invalidations);
                log.warn(
                    `Transizione DAVE invalidata (${invalidations}) — se si ripete, l'audio arriva ma non è decifrabile`,
                    { guildId, sessionId },
                );
            });
        } catch (error) {
            log.warn(`Impossibile osservare le transizioni DAVE: ${(error as Error).message}`, { guildId });
        }
    };

    connection.on(VoiceConnectionStatus.Ready, attach);
    attach();
}

/**
 * Attaches the reception handlers to a connection: `speaking start` (subsequent turns /
 * late joiners) + PROACTIVE subscription on Ready (captures whoever is already speaking at startup).
 * Extracted so it can be reused by the watchdog too when it recreates the connection (#2992).
 */
function attachReceiver(connection: VoiceConnection, channel: VoiceBasedChannel, sessionId: string, guildId: string) {
    connection.receiver.speaking.on('start', (userId: string) => {
        if (stoppingGuilds.has(guildId)) return; // 🛑 Block new streams during disconnect
        if (pausedGuilds.has(guildId)) return;    // --- CHECK PAUSA ---

        // --- FILTRO BOT ---
        const user = channel.client.users.cache.get(userId);
        if (user?.bot) return;

        createListeningStream(connection.receiver, userId, sessionId, guildId);
    });

    watchDaveTransitions(connection, sessionId, guildId);

    // 🆕 PROACTIVE SUBSCRIPTION on the connection's Ready.
    // `speaking.on('start')` fires ONLY on the silence→speech transition: a user who is
    // ALREADY speaking when the bot joins never generates the event and would be lost for the whole
    // session (the "Kanuii" bug: recurring 0 files across many sessions). By attaching to all
    // the non-bot members present straight away, continuous speech is captured; `speaking start` stays
    // as the trigger for subsequent turns and for whoever joins later. The streams of silent members
    // end via AfterSilence and get cleaned up (see the cleanup in ffmpeg 'close').
    connection.on(VoiceConnectionStatus.Ready, () => {
        if (stoppingGuilds.has(guildId) || pausedGuilds.has(guildId)) return;
        try {
            const present = channel.members?.filter((m: any) => !m.user?.bot);
            let count = 0;
            for (const member of present?.values() ?? []) {
                createListeningStream(connection.receiver, member.id, sessionId, guildId);
                count++;
            }
            if (count > 0) {
                console.log(`[Recorder] 🎯 Sottoscrizione proattiva (Ready): ${count} membri non-bot nel canale`);
            }
        } catch (e) {
            console.warn(`[Recorder] ⚠️ Sottoscrizione proattiva fallita:`, e);
        }
    });
}

// ─── WATCHDOG RICEZIONE (#2992) ──────────────────────────────────────────────

function startReceiverWatchdog(guildId: string) {
    if (!WATCHDOG_ENABLED) return;
    stopReceiverWatchdog(guildId);
    markAudioActivity(guildId); // baseline
    const interval = setInterval(() => {
        try { checkReceiverStall(guildId); } catch (e) { console.warn('[Recorder] ⚠️ Watchdog error:', e); }
    }, WATCHDOG_CHECK_MS);
    interval.unref?.();
    guildWatchdogs.set(guildId, interval);
}

function stopReceiverWatchdog(guildId: string) {
    const t = guildWatchdogs.get(guildId);
    if (t) { clearInterval(t); guildWatchdogs.delete(guildId); }
    lastAudioAt.delete(guildId);
}

function checkReceiverStall(guildId: string) {
    if (stoppingGuilds.has(guildId) || pausedGuilds.has(guildId) || restartingGuilds.has(guildId)) return;
    if (!guildToSession.has(guildId)) return;

    const connection = getVoiceConnection(guildId);
    if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) return;

    const channel = guildToChannel.get(guildId);
    // Only who agreed to be heard: a table where nobody has yet is quiet, not stalled.
    const humans = channel?.members
        ?.filter((m: any) => !m.user?.bot && recordingAnswer(guildId, m.id) === 'accepted').size ?? 0;
    if (humans === 0) return; // nobody to hear: legitimate silence, not a stall

    const gap = performance.now() - (lastAudioAt.get(guildId) ?? performance.now());
    if (gap >= WATCHDOG_STALL_MS) {
        console.warn(`[Recorder] 🩺 Watchdog: nessun audio da ${Math.round(gap / 1000)}s con ${humans} membri presenti — sospetto stallo ricezione (#2992). Ricreo la connessione...`);
        restartReceiver(guildId).catch(e => console.error('[Recorder] ❌ restartReceiver fallito:', e));
    }
}

/**
 * Recreates the voice connection (a new UDP socket) while keeping the session active. It saves the
 * audio already captured by closing the current ffmpeg processes, destroys the old connection and re-attaches
 * the receivers: Ready re-subscribes the members present. Mitigates the silent stall #2992.
 */
async function restartReceiver(guildId: string) {
    if (restartingGuilds.has(guildId)) return;
    const channel = guildToChannel.get(guildId);
    const sessionId = guildToSession.get(guildId);
    if (!channel || !sessionId) return;

    restartingGuilds.add(guildId);
    try {
        // 1. Flush+close the active streams (saving the audio already captured) and release the keys,
        //    so the new subscription on Ready is not blocked by the activeStreams guard.
        for (const [key, stream] of Array.from(activeStreams)) {
            if (key.startsWith(`${guildId}-`)) {
                try { stream.sink.end(); } catch {}
                activeStreams.delete(key);
            }
        }
        // 2. Distruggi la vecchia connessione → nuovo socket UDP al re-join.
        try { getVoiceConnection(guildId)?.destroy(); } catch {}

        // 3. Re-join and re-attach the handlers. Ready re-subscribes the members present.
        const connection = joinChannel(channel, guildId);
        attachReceiver(connection, channel, sessionId, guildId);
        markAudioActivity(guildId); // reset baseline per non ri-triggerare subito
        const restarts = (receiverRestarts.get(guildId) ?? 0) + 1;
        receiverRestarts.set(guildId, restarts);
        console.log(`[Recorder] 🔄 Ricezione ricreata per Guild ${guildId} (watchdog #2992, tentativo ${restarts}).`);
        if (restarts >= MAX_SILENT_RESTARTS) {
            reportActivity(guildId, sessionId, 'reconnect_failed');
        }
    } finally {
        restartingGuilds.delete(guildId);
    }
}

/**
 * 🆕 Immediately re-subscribes a member who (re)joins the bot's channel during an
 * active session. Needed for the LEAVE/REJOIN case: on rejoin Discord assigns a NEW
 * SSRC and the `speaking.on('start')` event often does not fire (or fires late) if the user
 * is already speaking, causing audio loss. Attaching straight away recovers their stream
 * as soon as the packets arrive. A no-op when the guild is not recording or is paused/stopped.
 */
export function resubscribeMemberOnRejoin(guildId: string, userId: string) {
    const sessionId = guildToSession.get(guildId);
    if (!sessionId) return; // no active session on this guild
    if (stoppingGuilds.has(guildId) || pausedGuilds.has(guildId)) return;

    const connection = getVoiceConnection(guildId);
    if (!connection) return;

    createListeningStream(connection.receiver, userId, sessionId, guildId);
    console.log(`[Recorder] 🔁 Ri-sottoscrizione su (re)join: utente ${userId} (Guild: ${guildId})`);
}

/** Somebody has just agreed: if they are in the channel being recorded, start with them. */
export function hearNowIfPresent(guildId: string, member: GuildMember): void {
    const channelId = guildToChannel.get(guildId)?.id;
    if (channelId && member.voice?.channelId === channelId) resubscribeMemberOnRejoin(guildId, member.id);
}

/** Stops hearing one person. Resolves when the fragment being written is closed and on file. */
async function stopListeningTo(guildId: string, userId: string): Promise<void> {
    expectedSpeakers.get(guildId)?.delete(userId);
    const streamKey = `${guildId}-${userId}`;
    const stream = activeStreams.get(streamKey);
    if (!stream) return;

    log.info(`Utente ${userId}: consenso ritirato, smetto di registrarlo`, { guildId });
    try { stream.opusStream.unpipe(); } catch { }
    try { stream.opusStream.destroy(); } catch { }
    try { stream.decoder?.destroy(); } catch { }
    try { stream.silenceInjector.destroy(); } catch { }
    try { stream.sink.end(); } catch { }
    activeStreams.delete(streamKey);
    pendingRotationCut.delete(streamKey);

    const force = setTimeout(() => stream.sink.destroy(), 10_000);
    try { await stream.filed; } finally { clearTimeout(force); }
}

onRecordingRefused(stopListeningTo);

function createListeningStream(receiver: any, userId: string, sessionId: string, guildId: string) {
    const streamKey = `${guildId}-${userId}`;
    const lastError = connectionErrors.get(streamKey) || 0;
    if (Date.now() - lastError < 1000) return;

    if (activeStreams.has(streamKey)) return;

    // The one gate every capture goes through — a first word, somebody already talking, a late
    // arrival, a rejoin, the next segment of a rotation. No «yes», no subscription.
    if (recordingAnswer(guildId, userId) !== 'accepted') {
        void askForConsent(guildId, userId);
        return;
    }
    markExpectedSpeaker(guildId, userId);

    const opusStream = receiver.subscribe(userId, {
        end: {
            behavior: EndBehaviorType.AfterSilence,
            duration: 10000,
        },
    });

    // In opus mode nothing is decoded during the capture: the packets go to disk as
    // they arrived, and the decode moves to the worker along with everything else.
    const isOpusCapture = captureMode() === 'opus';
    const decoder = isOpusCapture
        ? null
        : new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const silenceInjector = new SilenceInjector(isOpusCapture ? 'opus' : 'pcm');

    // `timestampCapture` sits after the decoder in pcm mode and directly on the
    // packets in opus mode, so in opus mode it — and the heartbeat inside it —
    // sees the audio a decode earlier. Both are the arrival of real audio, which
    // is what both consumers of this moment mean.
    const timestampCaptureOptions = isOpusCapture
        ? { readableObjectMode: true, writableObjectMode: true }
        : {};

    // Capture the timestamp of the FIRST PCM chunk
    // Two clocks, on purpose, and mixing them up is a bug that hides for months.
    //
    // `firstChunkTimestamp` is an ABSOLUTE instant: it goes into `recordings.timestamp`
    // and is the only thing the mixer has to line this segment up against another
    // speaker's (`sessionMixer.ts`). It has to be the wall clock, because it is
    // compared across processes and across restarts.
    //
    // `firstChunkAt` is the same moment on the MONOTONIC clock, and it exists because
    // the rotation gap is an elapsed time between two events in this process. Measuring
    // it with `Date.now()` would let an NTP step land inside the subtraction and report
    // a hole that never happened — or hide one that did. See the note in
    // `silenceInjector.ts`, which keeps the same separation for the same reason.
    let firstChunkTimestamp: number | null = null;
    let firstChunkAt: number | null = null;
    let isFirstChunk = true;
    let rotationGapMs: number | null = null; // 🆕 buco misurato rispetto al segmento ruotato precedente

    const timestampCapture = new Transform({
        ...timestampCaptureOptions,
        transform(chunk, enc, cb) {
            if (isFirstChunk) {
                firstChunkTimestamp = Date.now();
                firstChunkAt = performance.now();
                isFirstChunk = false;
                console.log(`[VoiceRec] 🎯 Primo chunk audio da ${userId} @ ${firstChunkTimestamp}`);

                // Persist before accepting the rest of the stream. If the
                // process dies before Ogg/FLAC closes, startup recovery still
                // knows which session owns the partial file and never treats it
                // as disposable orphan data.
                beginRecording(sessionId, filename, filepath, userId, firstChunkTimestamp);

                // 🆕 If this segment comes from a forced rotation, measure the real hole
                // between the last chunk of the previous segment and this first chunk.
                const cutTime = pendingRotationCut.get(streamKey);
                if (cutTime !== undefined) {
                    pendingRotationCut.delete(streamKey);
                    rotationGapMs = Math.round(firstChunkAt - cutTime);
                    console.log(`[VoiceRec] 🔁 ${filename}: gap di rotazione ${rotationGapMs}ms (fine segmento precedente → primo chunk nuovo)`);
                }
            }
            markAudioActivity(guildId); // 🆕 heartbeat for the receive watchdog (#2992)
            cb(null, chunk);
        }
    });

    const getNewFile = () => {
        // The extension is what every downstream reader keys on — the presign branch
        // in scriba, the janitor's session dating, the deletion predicate in backup.
        // It follows the capture mode rather than being written twice.
        const filename = `${userId}-${Date.now()}.${segmentExtension()}`;
        const filepath = path.join(config.paths.recordingsDir, filename);

        // Make sure the recordings directory exists
        const recordingsDir = path.dirname(filepath);
        if (!fs.existsSync(recordingsDir)) {
            fs.mkdirSync(recordingsDir, { recursive: true });
        }

        // Note: we no longer create the WriteStream here, ffmpeg does
        return { filepath, filename };
    };

    const { filepath, filename } = getNewFile();

    const sink = isOpusCapture ? createOggSink(filepath) : createFlacSink(filepath);

    // PIPELINE ERROR HANDLING (crash prevention)
    const handleError = (err: Error, source: string) => {
        if (err.message === 'Premature close') return;

        log.warn(`Errore Audio (${source}) per utente ${userId}: ${err.message}`, { guildId });

        // If the error is critical, we close OUR pipeline to avoid loops or corrupt
        // files. The key in the map must be removed only if it still points at this stream:
        // after a forced rotation it already belongs to the next segment.
        try { opusStream.destroy(); } catch { }
        try { decoder?.destroy(); } catch { }
        try { sink.end(); } catch { }
        if (activeStreams.get(streamKey)?.sink.id === sink.id) {
            activeStreams.delete(streamKey);
        }
        connectionErrors.set(streamKey, Date.now());
    };

    decoder?.on('error', (e) => handleError(e, 'Decoder'));
    sink.onError((e) => handleError(e, sink.kind === 'ogg' ? 'OggWriter' : 'FFmpeg'));
    opusStream.on('error', (e: Error) => handleError(e, 'OpusStream'));
    timestampCapture.on('error', (e: Error) => handleError(e, 'TimestampCapture'));
    silenceInjector.on('error', (e: Error) => handleError(e, 'SilenceInjector'));

    // pcm:  Opus → Decoder → TimestampCapture → SilenceInjector → ffmpeg(FLAC)
    // opus: Opus → TimestampCapture → SilenceInjector → OggOpusWriter
    //
    // In opus mode the decoder is simply not in the chain — the packets travel to
    // disk as they arrived. Everything else keeps its place, including the two
    // stages that make the file honest about time.
    const head = decoder ? opusStream.pipe(decoder) : opusStream;
    head.pipe(timestampCapture).pipe(silenceInjector).pipe(sink.input);

    let markFiled: () => void = () => undefined;
    const filed = new Promise<void>(resolve => { markFiled = resolve; });
    activeStreams.set(streamKey, { sink, decoder: decoder ?? undefined, silenceInjector, opusStream, currentPath: filepath, sessionId, filed });
    monitor.logActiveFfmpegEncoders(
        sessionId,
        Array.from(activeStreams.keys()).filter(key => key.startsWith(`${guildId}-`)).length,
    );

    log.info(`Registrazione iniziata per utente ${userId}: ${filename}`, { guildId, sessionId });

    // 🆕 Forced rotation when the stream never closes naturally (see
    // MAX_SEGMENT_DURATION_MS above). Checking the sink's identity makes the timer a
    // no-op when the stream has already been closed/rotated normally — it used to
    // compare the ffmpeg process, which one of the two capture modes does not have.
    let rotatedByTimer = false;
    const rotationTimer = setTimeout(() => {
        const current = activeStreams.get(streamKey);
        if (!current || current.sink.id !== sink.id) return;
        console.log(`[VoiceRec] ⏱️ ${filename}: nessuna pausa rilevata dopo ${MAX_SEGMENT_DURATION_MS / 1000}s — rotazione forzata del segmento (mic senza silenzio reale?).`);
        rotatedByTimer = true;
        // 🆕 Diagnostics: store the cut point so the gap on the next segment can be measured
        // Monotonic, like the mark the next segment will subtract it from: `lastChunkTime`
        // comes from the injector's own `performance.now()` clock.
        pendingRotationCut.set(streamKey, silenceInjector.getDiagnostics().lastChunkTime ?? performance.now());
        try { opusStream.unpipe(); } catch { }
        // 🆕 Reopen the next segment on the opus stream's 'close' instead of waiting for
        // ffmpeg's 'close' (FLAC flush + filters): the audio hole at each rotation drops
        // from hundreds of ms to ~one frame. Waiting for 'close' is necessary rather than reopening
        // synchronously: the receiver removes the subscription from its map inside a
        // 'close' listener registered before ours — before that point subscribe()
        // would return the stream that was just destroyed. We release the key now; the close
        // handler of the old sink uses the identity check and does not touch the new stream.
        activeStreams.delete(streamKey);
        opusStream.once('close', () => {
            if (!stoppingGuilds.has(guildId) && !pausedGuilds.has(guildId)) {
                createListeningStream(receiver, userId, sessionId, guildId);
            }
        });
        try { opusStream.destroy(); } catch { }
        try { decoder?.destroy(); } catch { }
        try { silenceInjector.destroy(); } catch { }
        try { sink.end(); } catch { }
    }, MAX_SEGMENT_DURATION_MS);
    rotationTimer.unref?.();

    // ✅ TRACKING: Registra file in elaborazione
    sink.onClose(async (code) => {
        try {
            if (code === 0 && firstChunkTimestamp) {
                // 🆕 Per-segment synchronization diagnostics: one log line + one persisted
                // JSONL line (which ends up in the JSON attached to the recap mail). driftMs has to
                // stay within the SilenceInjector's tolerance (~100ms).
                const diag = silenceInjector.getDiagnostics();
                console.log(
                    `[VoiceRec] ✅ ${filename}: audio=${(diag.audioMs / 1000).toFixed(1)}s wall=${(diag.wallMs / 1000).toFixed(1)}s ` +
                    `drift=${diag.driftMs}ms silenzio=+${diag.injectedMs}ms (${diag.injectionEvents} iniezioni)` +
                    (rotationGapMs !== null ? ` gapRotazione=${rotationGapMs}ms` : '')
                );
                appendSegmentDiagnostic(sessionId, {
                    file: filename,
                    userId,
                    segmentStartTs: firstChunkTimestamp,
                    audioMs: diag.audioMs,
                    wallMs: diag.wallMs,
                    driftMs: diag.driftMs,
                    injectedMs: diag.injectedMs,
                    injectionEvents: diag.injectionEvents,
                    rotationGapMs,
                    endedByForcedRotation: rotatedByTimer
                });

                markCapturedSpeaker(guildId, userId);

                // Marca come pending per tracking
                if (!pendingFileProcessing.has(guildId)) {
                    pendingFileProcessing.set(guildId, new Set());
                }
                pendingFileProcessing.get(guildId)!.add(filename);

                // USE THE REAL TIMESTAMP (first chunk)
                await onFileClosed(userId, filepath, filename, firstChunkTimestamp, sessionId, guildId);

            } else if (!firstChunkTimestamp) {
                log.warn(`${filename}: Nessun chunk audio ricevuto, file vuoto`, { guildId });
                // Pulizia file vuoto se creato
                if (fs.existsSync(filepath)) {
                    try { fs.unlinkSync(filepath); } catch { }
                }
            } else {
                /*
                 * FFmpeg ended badly, and the audio is still on the disk.
                 *
                 * This branch used to be one `log.warn` and nothing else: no row in
                 * `recordings`, nothing queued, no incident — the fragment simply never
                 * existed for the rest of the system. Session 20 of a production campaign
                 * lost 78 of its 822 fragments here, spread over all five players and the
                 * whole evening, and the session still reached DONE and published, because
                 * the orchestrator waits for the rows that exist.
                 *
                 * So it is registered like any other. A file cut short is not the same as a
                 * file that was never recorded: whisper either reads it or the hallucination
                 * filters mark it SKIPPED with a reason, and either way the table can see
                 * that those minutes were heard.
                 */
                log.error(
                    `FFmpeg exited with code ${code} for ${filename}: registering it anyway, the audio is on disk.`,
                    { guildId },
                );
                await onFileClosed(userId, filepath, filename, firstChunkTimestamp, sessionId, guildId);
            }
        } catch (error) {
            log.error(`Errore in onFileClosed per ${filename}`, { guildId }, error as Error);
        } finally {
            clearTimeout(rotationTimer);

            // 🆕 Clean up the active stream in EVERY case (even an empty file / no audio).
            // Without this, a proactively subscribed but silent member would stay
            // stuck in activeStreams and the guard would prevent re-attaching them when they speak.
            // Identity check: after a forced rotation the key already belongs to the
            // next segment (reopened by the rotation timer) and must not be touched.
            if (activeStreams.get(streamKey)?.sink.id === sink.id) {
                activeStreams.delete(streamKey);
            }
            monitor.logActiveFfmpegEncoders(
                sessionId,
                Array.from(activeStreams.keys()).filter(key => key.startsWith(`${guildId}-`)).length,
            );

            markFiled();

            // 🆕 ALWAYS remove from pending, even on error
            const pending = pendingFileProcessing.get(guildId);
            if (pending) {
                pending.delete(filename);
                if (pending.size === 0) {
                    // 🔥 EVENT TRIGGER: unblocks disconnect()
                    const resolvers = fileProcessingResolvers.get(guildId) || [];
                    resolvers.forEach(resolve => resolve());
                    fileProcessingResolvers.delete(guildId);
                }
            }
        }
    });

    opusStream.on('end', async () => {
        // The pipe should carry the end through on its own; closing the sink here
        // is the belt to that braces.
        sink.end();

        // 🆕 Safety net: if the sink does not finish within 30s after the end of the
        // stream, tear it down — a zombie ffmpeg blocks the next disconnect, and an
        // Ogg writer that never closes blocks it just as well.
        const STALE_TIMEOUT_MS = 30_000;
        setTimeout(() => {
            if (!sink.finished) {
                log.warn(`Segmento ${filename} non chiuso — forzo la chiusura dopo ${STALE_TIMEOUT_MS / 1000}s`, { guildId });
                sink.destroy();
                if (activeStreams.has(streamKey)) {
                    activeStreams.delete(streamKey);
                    monitor.logActiveFfmpegEncoders(
                        sessionId,
                        Array.from(activeStreams.keys()).filter(key => key.startsWith(`${guildId}-`)).length,
                    );
                }
            }
        }, STALE_TIMEOUT_MS).unref(); // unref() so Node's process exit is not blocked
    });
}

async function onFileClosed(userId: string, filePath: string, fileName: string, timestamp: number, sessionId: string, guildId: string) {
    /**
     * 0. WHERE AND WHEN THIS CHUNK WAS RECORDED — asked of the session's own
     *    campaign, not of whichever one the guild happens to have active.
     *
     *    They are the same campaign in the ordinary case, and they stop being
     *    the same the moment somebody runs `/selectcampaign` while the recording
     *    is running: from there on every chunk was stamped with another
     *    campaign's place and year, silently, in rows nobody re-reads.
     */
    const campaignId = getSessionCampaignId(sessionId);
    const loc = campaignId ? getCampaignLocationById(campaignId) : null;
    const macro = loc?.macro || null;
    const micro = loc?.micro || null;

    const campaign = campaignId ? getCampaignById(campaignId) : undefined;
    const year = campaign?.current_year ?? null;

    // 1. SAVE TO DB (status: PENDING)
    addRecording(sessionId, fileName, filePath, userId, timestamp, macro, micro, year);

    // 2. DURABLE ARCHIVE HAND-OFF. SQLite is committed before Redis is asked,
    // so a queue outage leaves owed work rather than an unmentioned local file.
    let fileSizeMB = 0;
    try {
        const stats = fs.statSync(filePath);
        fileSizeMB = stats.size / (1024 * 1024);
    } catch (e) {
        // Zero is what the monitor then records for this fragment, which is
        // indistinguishable from a file that really is empty — and a recording
        // we cannot stat is a recording that may not be there at all.
        log.warn(`Cannot stat ${fileName}, logging 0 MB for it: ${(e as Error).message}`, { guildId, sessionId });
    }

    try {
        await enqueueArchiveUpload({
            guildId,
            sessionId,
            recordingFilename: fileName,
            objectKey: archiveRecordingKey(fileName, sessionId, guildId),
            localPath: filePath,
        });
    } catch (err) {
        log.error(`Archive hand-off failed for ${fileName}`, { guildId }, err as Error);
        monitor.logFileUpload(fileSizeMB, 0, false, sessionId);
        // A log line is not a way of telling anybody. On 2026-09-01 a table
        // recorded a whole session the day before it connected a bucket: every
        // fragment raised here, every one was written to the log, and the
        // session came out looking finished with its audio on a disk that
        // `scriba.ts` empties. The recording deliberately continues — stopping
        // it would lose the evening, and the bytes are still here — but from
        // now on the table is told, and the fragment can be archived later.
        resourceProtection.openIncident(
            guildId,
            OBJECT_STORAGE_RESOURCE,
            'ARCHIVE_HANDOFF_FAILED',
            `Il frammento è sul disco del bot ma non è entrato nella coda durevole di archiviazione.`,
        );
    }
    if (resourceProtection.blocks(guildId, OBJECT_STORAGE_RESOURCE)) {
        const capacity = localSpoolCapacity();
        if (!capacity.safe) {
            resourceProtection.openIncident(
                guildId,
                OBJECT_STORAGE_RESOURCE,
                'LOCAL_SPOOL_LOW',
                `Spazio locale sotto la soglia di sicurezza (${capacity.freeBytes}/${capacity.minimumBytes} byte).`,
            );
            // The file already closed is retained. Stop accepting more audio
            // before the safety reserve is consumed.
            void disconnect(guildId, { processSession: true }).catch(error =>
                log.error('Arresto registrazione per riserva disco fallito', { guildId }, error as Error));
        }
    }

    // 3. DO NOT ENQUEUE TRANSCRIPTION NOW.
    // The files have to stay local and will be processed (mix + whisper) when the session closes.

    log.info(`File ${fileName} saved and handed to the archive queue.`, { guildId, sessionId });
}

export interface DisconnectOptions {
    /** Defaults to true for backwards compatibility. Paid session flows pass false and gate explicitly. */
    processSession?: boolean;
}

export function disconnect(guildId: string, options: DisconnectOptions = {}): Promise<boolean> {
    const running = activeDisconnects.get(guildId);
    if (running) {
        log.warn('disconnect() already running; awaiting the same flush.', { guildId });
        return running;
    }
    const operation = performDisconnect(guildId, options).finally(() => {
        if (activeDisconnects.get(guildId) === operation) activeDisconnects.delete(guildId);
    });
    activeDisconnects.set(guildId, operation);
    return operation;
}

async function performDisconnect(guildId: string, options: DisconnectOptions): Promise<boolean> {
    stopSpoolWatchdog(guildId);

    const connection = getVoiceConnection(guildId);
    if (!connection) {
        return false;
    }

    log.info('Disconnessione avviata. Chiusura streams...', { guildId });
    stoppingGuilds.add(guildId); // Per-guild block
    try {

    // A. Collect all the close promises of the active streams
    const closePromises: Promise<void>[] = [];
    const pendingSinks: SegmentSink[] = [];

    for (const [key, stream] of Array.from(activeStreams)) {
        if (key.startsWith(`${guildId}-`)) {
            // 🆕 Destroy the upstream pipeline BEFORE closing the sink
            // This prevents opusStream/silenceInjector/decoder from carrying on writing to it
            try { stream.opusStream.unpipe(); } catch {}
            try { stream.opusStream.destroy(); } catch {}
            try { stream.silenceInjector.destroy(); } catch {}
            try { stream.decoder?.destroy(); } catch {}

            // We create a Promise that resolves ONLY when the file is really complete
            const p = new Promise<void>((resolve) => {
                if (stream.sink.finished) {
                    resolve(); // Already closed
                } else {
                    stream.sink.onClose((code) => {
                        // 🆕 Explicit log: a non-zero close on $termina means this user's
                        // last segment may be truncated/invalid — useful to know right
                        // away instead of finding out only at mix time.
                        if (code !== 0) {
                            console.warn(`[Recorder] ⚠️ segmento ${key} chiuso con codice ${code} a fine sessione (possibile troncamento).`);
                        }
                        resolve();
                    });
                    stream.sink.onError(() => resolve()); // Resolve on error too, so nothing blocks
                    // Clean close (not destroy): it gives the sink the chance to do its
                    // final flush — ffmpeg finalising the FLAC container, or the Ogg
                    // writer emitting its end-of-stream page — instead of producing a
                    // truncated last segment. The timeout below (60s) stays as a backstop.
                    try { stream.sink.end(); } catch {}
                }
            });
            closePromises.push(p);
            pendingSinks.push(stream.sink);
            activeStreams.delete(key);
        }
    }

    // B. Wait for ALL the segments to finish (max 60s, then force)
    if (closePromises.length > 0) {
        log.info(`Attesa chiusura di ${closePromises.length} stream audio...`, { guildId });
        const FFMPEG_TIMEOUT_MS = config.sessionLifecycle.segmentCloseTimeoutMs;
        const timeout = setTimeout(() => {
            log.warn(`Timeout chiusura segmenti dopo ${FFMPEG_TIMEOUT_MS / 1000}s — forzo`, { guildId });
            for (const sink of pendingSinks) {
                if (!sink.finished) sink.destroy();
            }
        }, FFMPEG_TIMEOUT_MS);
        try {
            await Promise.all(closePromises);
        } finally {
            clearTimeout(timeout);
        }
    }

    // C. Wait for the "onFileClosed" logic (DB + Backup) to finish (max 5min)
    const pendingFiles = pendingFileProcessing.get(guildId);
    if (pendingFiles && pendingFiles.size > 0) {
        log.info(`Attesa elaborazione finale di ${pendingFiles.size} file...`, { guildId });

        const BACKUP_TIMEOUT_MS = config.sessionLifecycle.fileFinalizeTimeoutMs;
        await Promise.race([
            new Promise<void>((resolve) => {
                if (!fileProcessingResolvers.has(guildId)) {
                    fileProcessingResolvers.set(guildId, []);
                }
                fileProcessingResolvers.get(guildId)!.push(resolve);
            }),
            new Promise<void>((resolve) => setTimeout(() => {
                log.warn(`Timeout elaborazione file dopo ${BACKUP_TIMEOUT_MS / 1000}s — proseguo comunque`, { guildId });
                resolve();
            }, BACKUP_TIMEOUT_MS)),
        ]);

        log.info('Tutti i file sono stati processati.', { guildId });
    }

    const sessionId = guildToSession.get(guildId);
    if (sessionId) {
        monitor.logRecordingEnded(sessionId);
        // Lets the next session speak again about the same problems, and keeps the
        // dedupe set from being one more map that only ever grows.
        endSessionActivity(sessionId);
    }
    guildToSession.delete(guildId);
    receiverRestarts.delete(guildId);
    pendingFileProcessing.delete(guildId);
    fileProcessingResolvers.delete(guildId);

    // 🆕 connectionErrors is never cleaned up otherwise: the entries for this guild
    // (key `${guildId}-${userId}`) would accumulate for the whole life of the process.
    for (const key of Array.from(connectionErrors.keys())) {
        if (key.startsWith(`${guildId}-`)) {
            connectionErrors.delete(key);
        }
    }
    for (const key of Array.from(pendingRotationCut.keys())) {
        if (key.startsWith(`${guildId}-`)) {
            pendingRotationCut.delete(key);
        }
    }

    // 🆕 Audio coverage check: warns when an expected member produced no audio at all.
    // It flags possible capture drops (e.g. a user already speaking when the bot started).
    try {
        const expected = expectedSpeakers.get(guildId);
        const captured = capturedSpeakers.get(guildId) || new Set<string>();
        if (expected && expected.size > 0) {
            const missing = Array.from(expected).filter(uid => !captured.has(uid));
            if (missing.length > 0) {
                console.warn(`[Recorder] ⚠️ COPERTURA AUDIO: nessun audio catturato per ${missing.length} membro/i atteso/i in sessione (userId: ${missing.join(', ')}). Possibile drop di cattura — controllare connessione/ingresso del giocatore.`);
            }
        }
    } catch (e) {
        console.warn('[Recorder] ⚠️ Controllo copertura audio fallito:', e);
    }
    expectedSpeakers.delete(guildId);
    capturedSpeakers.delete(guildId);

    // 🆕 Stop the reception watchdog and release the reference to the channel.
    stopReceiverWatchdog(guildId);
    guildToChannel.delete(guildId);

    // D. LEAVE THE CHANNEL IMMEDIATELY — the bot disappears from the voice channel before the mixer
    try {
        connection.destroy();
    } catch (e) {
        log.warn('VoiceConnection already destroyed.', { guildId });
    }
    // The `[REC]` indicator is removed HERE and not in the $stop command: sessions
    // also end on their own — auto-leave from an empty channel, the technical
    // duration cap — and a bot that stays marked «recording» when it is no longer
    // recording is worse than one that never marks itself at all.
    const guild = getDiscordClient()?.guilds.cache.get(guildId);
    if (guild) await clearRecording(guild);

    log.info('Disconnesso in sicurezza.', { guildId });

    // E. FINAL PHASE: Audio Mix + Whisper Queue — run in the BACKGROUND (fire-and-forget)
    // disconnect() returns right after E.D.; waitForCompletionAndSummarize() can start
    // immediately because the SECURED files are already considered "pending" by the poller.
    if (sessionId && options.processSession !== false) {
        launchSessionProcessing(sessionId, guildId);
    }

    return true;
    } finally {
        // A failure during final file handling must not leave this guild unable
        // to emit audio forever. Also make the voice leave best-effort here:
        // the normal path already destroyed it, and discord.js tolerates the
        // guarded second attempt.
        stoppingGuilds.delete(guildId);
        try { connection.destroy(); } catch {}
    }
}
