import { spawn, ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as prism from 'prism-media';
import { OpusEncoder } from '@discordjs/opus';
import { RECORDING_AUDIO_FILTER, SilenceInjector } from '../services/silenceInjector';
import { createEventLoopMeter } from '../services/eventLoopMetrics';

/**
 * How many speakers this machine can decode before somebody loses audio.
 *
 * The recording limit is a number of guilds, but the cost is a number of
 * speakers: every voice packet is decrypted and Opus-decoded inside the
 * gateway's single thread before it reaches ffmpeg, so four tables of five are
 * twenty decoders in one event loop. Host CPU says that is cheap — a table
 * measured 0.2–0.34 cores — and host CPU is not the resource that runs out.
 *
 * This walks that number up on the real hardware and watches the thread, in
 * order to answer «can we serve one more table» before a table pays for the
 * answer. It rebuilds the per-speaker chain of `recorder.ts` exactly:
 *
 *     decrypt (as @discordjs/voice does) → prism.opus.Decoder → SilenceInjector → ffmpeg FLAC
 *
 * and feeds it a real Opus frame every 20ms, which is what Discord sends while
 * somebody is talking. Everybody talks at once for the whole step: a real table
 * is quieter than this, deliberately, because the number that decides a limit is
 * the worst case and not the average.
 *
 * **The signal to read first is the injected silence.** `SilenceInjector` writes
 * silence when the audio written falls more than 100ms behind the clock. Here
 * the packets arrive on a perfect cadence with no network in between, so any
 * millisecond it injects is the event loop having failed to keep up — a hole in
 * somebody's recording, reproduced on purpose and counted.
 *
 * One speaker here is one that never stops transmitting. A real table sends
 * packets only while somebody talks — a subscription ends after ten seconds of
 * silence — so a table of five is worth two or three of these, not five.
 *
 * Deliberately not modelled: discord.js's websocket, the API, SQLite. The probe
 * is a fresh process beside the real gateway, so its numbers are a floor for the
 * cost of the audio path, not the whole of the gateway's work.
 *
 * Usage (from the repo root, or `node dist/scripts/…` inside the image):
 *   npm run infra:probe-event-loop
 *   PROBE_STEPS=5,10,20 PROBE_STEP_SECONDS=60 npm run infra:probe-event-loop
 */

const FRAME_MS = 20;
const SAMPLE_RATE = 48000;
const CHANNELS = 2;
/** 20ms @ 48kHz stereo, 16-bit: what one Opus frame decodes to. */
const FRAME_BYTES = (SAMPLE_RATE / 1000) * FRAME_MS * CHANNELS * 2;

/**
 * Thresholds a step has to clear. The first two are the ones in INFRASTRUCTURE.md.
 *
 * Note on the delay histogram: libuv can only report its sampling timer as late
 * when the loop wakes up, so on a loop with nothing but 20ms timers the p50 sits
 * around the 10ms resolution even when nothing is wrong. The floor is harmless
 * here — the thresholds are an order of magnitude above it — and `max` and the
 * utilization are unaffected.
 */
const MAX_LOOP_P99_MS = 100;
const MAX_LOOP_MAX_MS = 500;
const MAX_LOOP_UTILIZATION = 0.7;
/** On a perfect cadence this can only be the loop, so the budget is zero. */
const MAX_INJECTED_MS = 0;
/** The recorder's own tolerance: past it a track is audibly out of place. */
const MAX_DRIFT_MS = 100;

interface StepResult {
    speakers: number;
    packetsPerSecond: number;
    loopP50Ms: number;
    loopP99Ms: number;
    loopMaxMs: number;
    utilization: number;
    /** How late each 20ms tick actually fired, which is the same failure seen from outside. */
    tickLateP99Ms: number;
    injectedMs: number;
    injectionEvents: number;
    driftP95Ms: number;
    maxDriftMs: number;
    rssMB: number;
    systemCpuPercent: number;
    failures: string[];
}

/**
 * How many frames are owed by now, given what has already been written.
 *
 * Its own function because it is the part that was wrong first: pacing on
 * `setInterval(20)` instead of on the clock lost a few percent per round and
 * made an idle machine look like it was dropping audio. Exported for the test
 * that pins it.
 */
export function framesOwed(elapsedMs: number, delivered: number): number {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
    return Math.max(0, Math.floor(elapsedMs / FRAME_MS) - delivered);
}

function intFromEnv(name: string, fallback: number): number {
    const parsed = Number.parseInt(process.env[name] || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function percentile(values: number[], fraction: number): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
    return sorted[Math.max(0, index)];
}

function readCpuTicks(): { total: number; idle: number } {
    return os.cpus().reduce((accumulator, cpu) => {
        const times = cpu.times;
        return {
            total: accumulator.total + times.user + times.nice + times.sys + times.idle + times.irq,
            idle: accumulator.idle + times.idle,
        };
    }, { total: 0, idle: 0 });
}

/**
 * One Opus packet, wrapped the way a voice packet arrives.
 *
 * Encrypted once and decrypted many times on purpose: the probe measures what
 * decryption costs the thread, and reusing a key/nonce pair to *encrypt* more
 * than once — which this never does — is the part that would be a mistake.
 */
function makePacket(): { deliver: () => Buffer } {
    const encoder = new OpusEncoder(SAMPLE_RATE, CHANNELS);

    // Speech-like rather than silence: Opus spends almost nothing on a silent
    // frame, and a probe that measured that would be measuring the wrong thing.
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let sample = 0; sample < FRAME_BYTES / 4; sample++) {
        const t = sample / SAMPLE_RATE;
        const value = Math.round(
            8000 * Math.sin(2 * Math.PI * 220 * t)
            + 3000 * Math.sin(2 * Math.PI * 1310 * t)
            + 900 * (Math.random() - 0.5),
        );
        pcm.writeInt16LE(value, sample * 4);
        pcm.writeInt16LE(value, sample * 4 + 2);
    }
    const opus = encoder.encode(pcm);

    const mode = (process.env.PROBE_CRYPTO || 'gcm').toLowerCase();
    if (mode === 'none') return { deliver: () => opus };

    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const header = Buffer.alloc(12);
    header.writeUInt8(0x80, 0);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(header);
    const encrypted = Buffer.concat([cipher.update(opus), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // The same call @discordjs/voice makes per packet for `aead_aes256_gcm_rtpsize`.
    return {
        deliver: () => {
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
            decipher.setAAD(header);
            decipher.setAuthTag(authTag);
            return Buffer.concat([decipher.update(encrypted), decipher.final()]);
        },
    };
}

interface Speaker {
    decoder: prism.opus.Decoder;
    injector: SilenceInjector;
    ffmpeg: ChildProcess;
    stop: () => void;
}

/**
 * One speaker, delivering on an absolute schedule rather than every 20ms.
 *
 * `setInterval(20)` is not a 20ms cadence: each round is 20ms *plus* the work,
 * so it loses a few percent and the stream falls behind the clock for a reason
 * that has nothing to do with load — the first run of this probe injected 300ms
 * of silence per speaker per ten seconds on an idle machine, all of it the
 * timer's own drift.
 *
 * Delivering whatever is due by wall clock, backlog included, removes that and
 * is also what really happens: the kernel buffers datagrams while the thread is
 * busy and hands them over in a burst afterwards. What survives is the signal —
 * a stall long enough to put the stream more than the tolerance behind is the
 * one thing that still makes `SilenceInjector` write silence.
 */
function startSpeaker(index: number, directory: string, deliver: () => Buffer, lateness: number[], speakerCount: number): Speaker {
    const decoder = new prism.opus.Decoder({
        rate: SAMPLE_RATE,
        channels: CHANNELS,
        frameSize: (SAMPLE_RATE / 1000) * FRAME_MS,
    });
    const injector = new SilenceInjector();
    // The recorder's own chain — which since 2026-09-05 has none.
    //
    // This default was `on`, and flipping it is not a preference: a probe's only
    // job is to be the recorder. Leaving it out used to measure the wrong machine
    // (2.4% of the host for five continuous speakers where production measured
    // 5.6% for one table, because `afftdn` is an FFT denoiser running per
    // stream); now the filters have moved to the worker, and leaving them IN
    // would measure the wrong machine in the other direction — the capture no
    // longer pays for them.
    //
    // `PROBE_FILTERS=on` puts them back, which is how the two ramps of
    // `docs/INFRASTRUCTURE.md` stay comparable: the difference between the two
    // runs is the measure of what the chain costs.
    const filters = (process.env.PROBE_FILTERS || 'off').toLowerCase() === 'on'
        ? ['-filter:a', RECORDING_AUDIO_FILTER]
        : [];
    const ffmpeg = spawn('ffmpeg', [
        '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', String(CHANNELS),
        '-i', 'pipe:0',
        ...filters,
        '-c:a', 'flac', '-compression_level', '5', '-ar', String(SAMPLE_RATE), '-ac', '1',
        '-f', 'flac', path.join(directory, `speaker-${index}.flac`), '-y',
    ], { stdio: ['pipe', 'ignore', 'ignore'] });

    decoder.on('error', () => { /* a probe never takes the process down */ });
    injector.on('error', () => { /* idem */ });
    ffmpeg.stdin?.on('error', () => { /* idem */ });
    decoder.pipe(injector).pipe(ffmpeg.stdin!);

    // Staggered: real packets do not arrive from every speaker on the same
    // millisecond, and a probe that fired them together would measure a
    // thundering herd rather than a table.
    const stagger = Math.round((index * FRAME_MS) / Math.max(1, speakerCount));
    let timer: NodeJS.Timeout | undefined;
    let startedAt = 0;
    let delivered = 0;

    const start = setTimeout(() => {
        startedAt = Date.now();
        timer = setInterval(() => {
            // Only whole frames that are already due: delivering one ahead would
            // leave the stream permanently 20ms in surplus and quietly widen the
            // injector's tolerance.
            const owed = framesOwed(Date.now() - startedAt, delivered);
            lateness.push(owed > 1 ? (owed - 1) * FRAME_MS : 0);
            for (let frame = 0; frame < owed; frame++) {
                decoder.write(deliver());
                delivered++;
            }
        }, FRAME_MS);
    }, stagger);

    return {
        decoder,
        injector,
        ffmpeg,
        stop: () => {
            clearTimeout(start);
            if (timer) clearInterval(timer);
        },
    };
}

async function stopSpeaker(speaker: Speaker): Promise<void> {
    speaker.stop();
    await new Promise<void>(resolve => {
        speaker.ffmpeg.once('close', () => resolve());
        speaker.decoder.end();
        setTimeout(() => {
            try { speaker.ffmpeg.kill('SIGKILL'); } catch { /* already gone */ }
            resolve();
        }, 5000).unref?.();
    });
}

async function runStep(speakerCount: number, seconds: number, directory: string): Promise<StepResult> {
    const stepDirectory = path.join(directory, `step-${speakerCount}`);
    fs.mkdirSync(stepDirectory, { recursive: true });

    const { deliver } = makePacket();
    const lateness: number[] = [];
    const speakers: Speaker[] = [];

    const meter = createEventLoopMeter();
    const cpuBefore = readCpuTicks();
    // Discards the window in which the speakers were being built.
    for (let index = 0; index < speakerCount; index++) {
        speakers.push(startSpeaker(index, stepDirectory, deliver, lateness, speakerCount));
    }
    meter.read();
    lateness.length = 0;

    await new Promise<void>(resolve => setTimeout(resolve, seconds * 1000));

    const loop = meter.read();
    const cpuAfter = readCpuTicks();
    meter.stop();

    const diagnostics = speakers.map(speaker => speaker.injector.getDiagnostics());
    await Promise.all(speakers.map(stopSpeaker));
    fs.rmSync(stepDirectory, { recursive: true, force: true });

    const totalTicks = cpuAfter.total - cpuBefore.total;
    const idleTicks = cpuAfter.idle - cpuBefore.idle;
    const drifts = diagnostics.map(diagnostic => diagnostic.driftMs);

    const result: StepResult = {
        speakers: speakerCount,
        packetsPerSecond: speakerCount * (1000 / FRAME_MS),
        loopP50Ms: loop.p50Ms,
        loopP99Ms: loop.p99Ms,
        loopMaxMs: loop.maxMs,
        utilization: loop.utilization,
        tickLateP99Ms: Math.round(percentile(lateness, 0.99)),
        injectedMs: diagnostics.reduce((sum, diagnostic) => sum + diagnostic.injectedMs, 0),
        injectionEvents: diagnostics.reduce((sum, diagnostic) => sum + diagnostic.injectionEvents, 0),
        driftP95Ms: Math.round(percentile(drifts, 0.95)),
        maxDriftMs: drifts.length > 0 ? Math.max(...drifts) : 0,
        rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
        systemCpuPercent: totalTicks > 0
            ? Number((((totalTicks - idleTicks) / totalTicks) * 100).toFixed(1))
            : 0,
        failures: [],
    };

    if (result.loopP99Ms > MAX_LOOP_P99_MS) result.failures.push(`loop_p99=${result.loopP99Ms}ms`);
    if (result.loopMaxMs > MAX_LOOP_MAX_MS) result.failures.push(`loop_max=${result.loopMaxMs}ms`);
    if (result.utilization > MAX_LOOP_UTILIZATION) result.failures.push(`utilization=${result.utilization}`);
    if (result.injectedMs > MAX_INJECTED_MS) result.failures.push(`injected=${result.injectedMs}ms`);
    if (result.driftP95Ms > MAX_DRIFT_MS) result.failures.push(`drift_p95=${result.driftP95Ms}ms`);

    return result;
}

async function main(): Promise<void> {
    const steps = (process.env.PROBE_STEPS || '5,10,15,20,25,30')
        .split(',')
        .map(value => Number.parseInt(value.trim(), 10))
        .filter(value => Number.isFinite(value) && value > 0);
    const seconds = intFromEnv('PROBE_STEP_SECONDS', 90);
    const directory = fs.mkdtempSync(path.join(process.env.PROBE_DIR || os.tmpdir(), 'lestapenna-loop-probe-'));

    console.log(`Event loop saturation probe — ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 1024 / 1024)} MB RAM, ${process.arch}`);
    console.log(`Steps: ${steps.join(', ')} speakers · ${seconds}s each · crypto=${process.env.PROBE_CRYPTO || 'gcm'} · filters=${process.env.PROBE_FILTERS || 'off'}`);
    console.log('Everybody talks for the whole step: a real table is quieter than this.\n');
    console.log('speakers  pkt/s   ELU  loop p50/p99/max ms  tick p99  injected  drift p95  RSS MB  host CPU');

    const results: StepResult[] = [];
    for (const speakerCount of steps) {
        const result = await runStep(speakerCount, seconds, directory);
        results.push(result);
        console.log(
            `${String(result.speakers).padStart(8)}  ${String(result.packetsPerSecond).padStart(5)}  `
            + `${result.utilization.toFixed(2).padStart(4)}  `
            + `${`${result.loopP50Ms}/${result.loopP99Ms}/${result.loopMaxMs}`.padStart(19)}  `
            + `${String(result.tickLateP99Ms).padStart(8)}  `
            + `${String(result.injectedMs).padStart(8)}  ${String(result.driftP95Ms).padStart(9)}  `
            + `${String(result.rssMB).padStart(6)}  ${String(result.systemCpuPercent).padStart(8)}`
            + (result.failures.length > 0 ? `   ✗ ${result.failures.join(' ')}` : '   ✓'),
        );
    }

    fs.rmSync(directory, { recursive: true, force: true });

    const firstFailure = results.find(result => result.failures.length > 0);
    console.log('');
    console.log(JSON.stringify({ probe: 'event-loop-saturation', cpus: os.cpus().length, arch: process.arch, seconds, results }));
    console.log('');
    if (!firstFailure) {
        const last = results[results.length - 1];
        console.log(`OK: ${last.speakers} speakers (${Math.floor(last.speakers / 5)} tables of five) stay inside every threshold.`);
        return;
    }
    const lastGood = results[results.indexOf(firstFailure) - 1];
    console.log(`Knee at ${firstFailure.speakers} speakers: ${firstFailure.failures.join(', ')}.`);
    console.log(lastGood
        ? `Highest step that held: ${lastGood.speakers} speakers (${Math.floor(lastGood.speakers / 5)} tables of five).`
        : 'No step held: something else on this machine is eating the thread.');
    process.exitCode = 1;
}

// Imported by its test for `framesOwed`; only the command line runs the ramp.
if (require.main === module) {
    main().catch(error => {
        console.error('Probe failed:', error);
        process.exitCode = 1;
    });
}
