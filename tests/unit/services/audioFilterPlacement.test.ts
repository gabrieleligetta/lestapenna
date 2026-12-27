/**
 * Where the recording filter chain runs, now that the capture does not.
 *
 * `highpass,afftdn,loudnorm` used to run live, one ffmpeg per speaker, inside the
 * recording. The ramp of 2026-09-04 measured the price: 30 continuous speakers
 * are 54,5% of the machine with the chain and 9% without — it is 83% of what a
 * speaker costs, and it is what held `MAX_CONCURRENT_RECORDING_GUILDS` at five.
 *
 * It moved to the worker, per segment, exactly where it used to be applied — and
 * that is the kind of claim that rots quietly: an unfiltered mix hisses, and a
 * filter silently dropped from the transcription path costs quality nobody would
 * trace back to here.
 *
 * (Measured, since the obvious answer is wrong: `highpass,afftdn` is bit-identical
 * across the move, `loudnorm` is not — single-pass, it follows the framing of its
 * input, and decoded FLAC is not framed like raw PCM. Same target, ~3 dB apart on
 * a short probe.)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const spawnCalls: string[][] = [];
jest.mock('child_process', () => {
    const { EventEmitter } = require('events');
    const fsMock = require('fs');
    return {
        spawn: jest.fn().mockImplementation((_cmd: string, args: string[]) => {
            spawnCalls.push(args);
            const proc: any = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.kill = jest.fn();
            const outputPath = args[args.length - 2];
            setImmediate(() => {
                try { fsMock.writeFileSync(outputPath, Buffer.alloc(16)); } catch { }
                proc.emit('close', 0);
            });
            return proc;
        }),
    };
});

// getSessionGuildId undefined by default: no guildId to resolve means the
// remote-mix attempt (sessionMixer.ts) is skipped before it can call
// anything, so this file keeps exercising the plain local ffmpeg path.
jest.mock('../../../src/db', () => ({ getSessionRecordings: jest.fn(), getSessionGuildId: jest.fn() }));
jest.mock('../../../src/db/client', () => ({
    db: { prepare: jest.fn(() => ({ run: jest.fn() })) },
}));
jest.mock('../../../src/services/backup', () => ({
    downloadFromOracle: jest.fn().mockResolvedValue(false),
    uploadToOracle: jest.fn().mockResolvedValue('ok'),
    deleteFromOracle: jest.fn(),
    getPresignedUrl: jest.fn(),
}));

import {
    RECORDING_AUDIO_FILTER,
    RECORDING_DENOISE_FILTER,
    RECORDING_LOUDNESS_FILTER,
} from '../../../src/services/silenceInjector';

import { mixSessionAudio } from '../../../src/services/sessionMixer';
import { getSessionRecordings } from '../../../src/db';
import { createFlacSink, createOggSink } from '../../../src/services/segmentSink';
import { cleanForTranscription, transcriptionAudioPath } from '../../../src/services/audioConvert';

const RECORDINGS_DIR = path.join(__dirname, '../../../src/recordings');

describe('the deferred filter chain', () => {
    it('composes to exactly what the capture used to apply', () => {
        // The whole claim that moving it changes nothing rests on this string.
        expect(RECORDING_AUDIO_FILTER).toBe('highpass=f=80,afftdn=nf=-25:tn=1,loudnorm');
        expect(RECORDING_AUDIO_FILTER).toBe(`${RECORDING_DENOISE_FILTER},${RECORDING_LOUDNESS_FILTER}`);
    });

    it('hands Whisper compact voice Opus instead of expanding Discord Opus to FLAC', async () => {
        spawnCalls.length = 0;

        await cleanForTranscription('/tmp/source.ogg', '/tmp/source.ogg.clean.ogg');

        expect(spawnCalls).toHaveLength(1);
        const args = spawnCalls[0];
        expect(args[args.indexOf('-af') + 1]).toBe(RECORDING_AUDIO_FILTER);
        expect(args.join(' ')).toContain('-ar 16000 -ac 1');
        expect(args.join(' ')).toContain('-c:a libopus -b:a 32k -vbr on -application voip');
        expect(args).not.toContain('flac');
        expect(args[args.length - 2]).toBe('/tmp/source.ogg.clean.ogg');
        expect(transcriptionAudioPath('/tmp/source.ogg')).toBe('/tmp/source.ogg.clean.ogg');
        expect(transcriptionAudioPath('/tmp/source.ogg', 'replay')).toBe('/tmp/source.ogg.replay.ogg');
    });
});

describe('the mix, which is one of the two consumers', () => {
    const sessionId = 'test-session-filters';
    const files = [`a-${sessionId}.flac`, `b-${sessionId}.flac`];

    beforeAll(() => {
        if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
        for (const f of files) fs.writeFileSync(path.join(RECORDINGS_DIR, f), Buffer.alloc(2048, 1));
    });
    afterAll(() => {
        for (const f of files) { try { fs.unlinkSync(path.join(RECORDINGS_DIR, f)); } catch { } }
    });
    beforeEach(() => { spawnCalls.length = 0; });

    it('denoises per segment, levels once per player, and does not normalise the sum on top', async () => {
        (getSessionRecordings as jest.Mock).mockReturnValue([
            { filename: files[0], timestamp: 1000, user_id: 'player-a' },
            { filename: files[1], timestamp: 3500, user_id: 'player-b' },
        ]);

        await mixSessionAudio(sessionId, true);

        const graphs = spawnCalls
            .filter(args => args.includes('-filter_complex'))
            .map(args => args[args.indexOf('-filter_complex') + 1]);

        // Level 1: one player per batch, each segment denoised on its own and
        // placed relative to the batch. No loudnorm per segment any more: 32 of
        // them in one graph were 3.1 GB and OOM-killed the mix (2026-09-30).
        const stemGraphs = graphs.filter(g => g.includes(RECORDING_DENOISE_FILTER));
        expect(stemGraphs).toHaveLength(2);
        for (const g of stemGraphs) {
            expect(g).toContain(`[0]${RECORDING_DENOISE_FILTER},aresample=48000,aformat=channel_layouts=mono,adelay=0[s0]`);
            expect(g).not.toContain('loudnorm');
        }

        // Level 2: each player leveled once, and put back at its absolute place.
        const speakerGraphs = graphs.filter(g => g.includes('dynaudnorm'));
        expect(speakerGraphs).toHaveLength(2);
        expect(speakerGraphs.some(g => g.startsWith('[0]adelay=0[d0]'))).toBe(true);
        expect(speakerGraphs.some(g => g.startsWith('[0]adelay=2500[d0]'))).toBe(true);

        // Level 3: the sum is NOT normalised again on top.
        const masterCall = spawnCalls.find(args => args.includes('-codec:a'))!;
        expect(masterCall).toBeDefined();
        expect(masterCall).not.toContain('-af');
        expect(masterCall.join(' ')).not.toMatch(/dynaudnorm|loudnorm/);
    });
});

describe('the capture, which is neither', () => {
    // Asserted on what the sinks DO, not on the text of the file they live in. The
    // first version of this test read `recorder.ts` as a string and broke the moment
    // the spawn moved into `segmentSink.ts` — while the behaviour it cared about had
    // not changed at all.
    beforeEach(() => { spawnCalls.length = 0; });

    it('encodes without a filter chain, in the mode that still encodes', () => {
        createFlacSink('/tmp/does-not-matter.flac');

        expect(spawnCalls).toHaveLength(1);
        const args = spawnCalls[0];
        expect(args).not.toContain('-filter:a');
        expect(args).not.toContain('-af');
        expect(args.join(' ')).toContain('-c:a flac');
    });

    it('spawns nothing at all in the mode that does not encode', () => {
        // The reason the change is worth making: no decode and no `spawn`. Thirty
        // encoders born together injected 4.640 ms of silence into the probe, and
        // that is the cold start a restart with live sessions produces.
        const sink = createOggSink(path.join(os.tmpdir(), `sink-${Date.now()}.ogg`));
        try {
            expect(spawnCalls).toHaveLength(0);
        } finally {
            sink.destroy();
        }
    });
});
