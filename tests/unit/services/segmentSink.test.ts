/**
 * The two ways a segment reaches disk, and the one property that separates them.
 *
 * `pcm` decodes Discord's packets to PCM and encodes FLAC while the session is
 * being recorded — so the first thing on disk is a derivative, and if that chain
 * is wrong the bytes Discord sent were never written anywhere. `opus` writes the
 * packets themselves, which makes every later failure a re-run instead of a lost
 * session.
 *
 * The switch between them exists to be removed. Until it is, both have to work.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OpusEncoder } from '@discordjs/opus';
import { createOggSink, captureMode, segmentExtension } from '../../../src/services/segmentSink';
import { SilenceInjector } from '../../../src/services/silenceInjector';
import { runFfmpeg } from '../../../src/utils/ffmpeg';

const encoder = new OpusEncoder(48000, 2);
function opusFrame(i: number): Buffer {
    const pcm = Buffer.alloc(960 * 2 * 2);
    for (let j = 0; j < pcm.length; j += 2) pcm.writeInt16LE(Math.round(8000 * Math.sin((j + i) / 30)), j);
    return encoder.encode(pcm);
}

describe('the capture mode switch', () => {
    const original = process.env.RECORDING_CAPTURE_MODE;
    afterEach(() => {
        if (original === undefined) delete process.env.RECORDING_CAPTURE_MODE;
        else process.env.RECORDING_CAPTURE_MODE = original;
    });

    it('defaults to packet-preserving Opus capture', () => {
        delete process.env.RECORDING_CAPTURE_MODE;
        expect(captureMode()).toBe('opus');
        expect(segmentExtension()).toBe('ogg');
    });

    it('keeps PCM as an explicit rollback while accepting Opus case-insensitively', () => {
        process.env.RECORDING_CAPTURE_MODE = 'pcm';
        expect(captureMode()).toBe('pcm');
        expect(segmentExtension()).toBe('flac');
        process.env.RECORDING_CAPTURE_MODE = 'OPUS';
        expect(captureMode()).toBe('opus');
        expect(segmentExtension()).toBe('ogg');
    });
});

describe('the opus sink, end to end', () => {
    const files: string[] = [];
    afterAll(() => files.forEach(f => { try { fs.unlinkSync(f); } catch { } }));

    it('writes what the recorder pipes into it, and ffmpeg reads it back', async () => {
        // The real chain of the opus mode, minus Discord: packets → injector →
        // sink → disk. Nothing decodes anything on the way.
        const file = path.join(os.tmpdir(), `segment-${Date.now()}.ogg`);
        files.push(file);

        const clock = jest.spyOn(performance, 'now');
        let mono = 0;
        clock.mockImplementation(() => mono);
        try {
            const injector = new SilenceInjector('opus');
            const sink = createOggSink(file);
            injector.pipe(sink.input);

            const closed = new Promise<number | null>(resolve => sink.onClose(resolve));
            for (let i = 0; i < 100; i++) { injector.write(opusFrame(i)); mono += 20; }
            injector.end();
            expect(await closed).toBe(0);
            expect(sink.finished).toBe(true);
        } finally {
            clock.mockRestore();
        }

        const probe = await runFfmpeg(['-hide_banner', '-i', file, '-f', 'null', '-'], { label: 'segment' });
        expect(probe).toMatch(/Audio: opus/);
        expect(probe).toMatch(/Duration: 00:00:02\.0/);
        expect(probe).not.toMatch(/Invalid data found/);
    });

    it('reports finished only once the file is really complete', async () => {
        // The recorder's disconnect barrier waits on exactly this: a sink that says
        // it is done before the last page is written produces a truncated segment on
        // every $termina.
        const file = path.join(os.tmpdir(), `segment-late-${Date.now()}.ogg`);
        files.push(file);

        const sink = createOggSink(file);
        sink.input.write(opusFrame(1));
        expect(sink.finished).toBe(false);

        await new Promise<void>(resolve => { sink.onClose(() => resolve()); sink.end(); });
        expect(sink.finished).toBe(true);

        // And the end-of-stream page is on disk, not still in a buffer somewhere.
        expect(fs.readFileSync(file).length).toBeGreaterThan(150);
    });
});
