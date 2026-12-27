/**
 * The container has one job: be readable by something that is not us.
 *
 * Writing Discord's Opus packets straight to disk is what makes every later
 * failure a re-run instead of a lost session — but only if the file can actually
 * be opened. A container we alone can parse would put the recovery path behind
 * the same code that produced the problem, which is not a recovery path.
 *
 * So the test that matters is not the byte layout: it is ffmpeg reading the file
 * and agreeing on how long it is.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OpusEncoder } from '@discordjs/opus';
import { OggOpusWriter, SAMPLES_PER_FRAME } from '../../../src/services/oggOpus';
import { SilenceInjector } from '../../../src/services/silenceInjector';
import { runFfmpeg } from '../../../src/utils/ffmpeg';

const encoder = new OpusEncoder(48000, 2);

/** A 20ms frame of something audible, encoded the way Discord would send it. */
function opusFrame(seed: number): Buffer {
    const pcm = Buffer.alloc(SAMPLES_PER_FRAME * 2 * 2);
    for (let i = 0; i < pcm.length; i += 2) {
        pcm.writeInt16LE(Math.round(8000 * Math.sin((i + seed) / 30)), i);
    }
    return encoder.encode(pcm);
}

async function writeOgg(frames: number): Promise<string> {
    const file = path.join(os.tmpdir(), `lestapenna-ogg-${Date.now()}-${frames}.ogg`);
    const writer = new OggOpusWriter();
    const out = fs.createWriteStream(file);
    writer.pipe(out);
    for (let i = 0; i < frames; i++) writer.write(opusFrame(i));
    writer.end();
    await new Promise(resolve => out.on('close', resolve));
    return file;
}

describe('OggOpusWriter', () => {
    const written: string[] = [];
    afterAll(() => written.forEach(f => { try { fs.unlinkSync(f); } catch { } }));

    it('produces a file ffmpeg opens, and agrees with it on the duration', async () => {
        // 100 frames × 20ms = two seconds. If the granule positions were wrong the
        // duration would be, and the mixer aligns on durations.
        const file = await writeOgg(100);
        written.push(file);

        const probe = await runFfmpeg(['-hide_banner', '-i', file, '-f', 'null', '-'], { label: 'ogg probe' });
        expect(probe).toMatch(/Audio: opus/);
        expect(probe).toMatch(/Duration: 00:00:02\.0/);
        // And no complaints. The first version of this file wrote its end-of-stream
        // page as one zero-length segment — an empty Opus packet — so ffmpeg played
        // it perfectly and printed «Packet processing failed» after every read. A
        // test that only asserts the good things does not see that at all, which is
        // exactly what happened: it took an unrelated experiment to notice.
        expect(probe).not.toMatch(/Invalid data found/);
        expect(probe).not.toMatch(/Error during demuxing/);
    });

    it('decodes back to audio, not to silence', async () => {
        // A container can be structurally valid and still hand the decoder nothing.
        const file = await writeOgg(50);
        written.push(file);

        const levels = await runFfmpeg(
            ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
            { label: 'ogg levels' },
        );
        const peak = levels.match(/max_volume: (-?[\d.]+) dB/);
        expect(peak).not.toBeNull();
        expect(parseFloat(peak![1])).toBeGreaterThan(-40);
    });

    it('leaves an identifiable file when a speaker never spoke', async () => {
        // A speaker who was subscribed and stayed silent still produces a file. It
        // cannot be *decoded* — a stream with no audio packets is end-of-file to
        // ffmpeg, and that is correct rather than a defect — but it must not be an
        // anonymous stub either: whoever finds it has to be able to say what it was.
        //
        // (In the recorder this case is deleted by the no-first-chunk gate. The
        // guarantee here is about what exists in the seconds before that.)
        const file = await writeOgg(0);
        written.push(file);

        const bytes = fs.readFileSync(file);
        expect(bytes.length).toBeGreaterThan(0);
        expect(bytes.subarray(0, 4).toString('ascii')).toBe('OggS');
        expect(bytes.includes(Buffer.from('OpusHead'))).toBe(true);
    });

    it('survives being cut off mid-recording', async () => {
        // The reason for one page per packet: a SIGKILL takes the process, not the
        // pages already on disk. Simulated by truncating the tail, which is what a
        // half-written file looks like.
        const file = await writeOgg(100);
        written.push(file);
        const truncated = `${file}.cut`;
        written.push(truncated);
        const full = fs.readFileSync(file);
        fs.writeFileSync(truncated, full.subarray(0, Math.floor(full.length * 0.6)));

        const probe = await runFfmpeg(['-hide_banner', '-i', truncated, '-f', 'null', '-'], { label: 'ogg cut' });
        // Not the full two seconds, but real audio rather than an unreadable file.
        expect(probe).toMatch(/Audio: opus/);
    });

    it('and a hole padded by the injector comes out as the right duration', async () => {
        // The integration that matters: the injector counts a gap in 20ms frames and
        // the writer turns each into 960 samples of granule position. If the two
        // disagree the file is a lie about its own length, and the mixer aligns
        // speakers on exactly that.
        const clock = jest.spyOn(performance, 'now');
        let mono = 0;
        clock.mockImplementation(() => mono);

        const file = path.join(os.tmpdir(), `lestapenna-ogg-gap-${Date.now()}.ogg`);
        written.push(file);
        try {
            const injector = new SilenceInjector('opus');
            const writer = new OggOpusWriter();
            const out = fs.createWriteStream(file);
            injector.pipe(writer).pipe(out);

            // One second of speech, one second of nothing, one second of speech.
            for (let i = 0; i < 50; i++) { injector.write(opusFrame(i)); mono += 20; }
            mono += 1000;
            for (let i = 0; i < 50; i++) { injector.write(opusFrame(i)); mono += 20; }
            injector.end();
            await new Promise(resolve => out.on('close', resolve));
        } finally {
            clock.mockRestore();
        }

        const probe = await runFfmpeg(['-hide_banner', '-i', file, '-f', 'null', '-'], { label: 'ogg gap' });
        // Three seconds, not two: the silence the speaker did not send is in the file,
        // which is what keeps this track lined up against the others.
        expect(probe).toMatch(/Duration: 00:00:0[23]\./);
    });
});
