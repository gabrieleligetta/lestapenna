/**
 * The first test this class has ever had, and it arrives with the bug it catches.
 *
 * `SilenceInjector` decides, live, whether a speaker's audio has fallen behind
 * real time and pads it so the segment stays in sync with everyone else's in the
 * mix. Its whole job is arithmetic on elapsed time — and it did that arithmetic
 * on `Date.now()`, which is not elapsed time. It is what the machine currently
 * believes the date to be, and NTP steps it. A session runs three hours: long
 * enough for a step to land inside it, and far enough from the symptom that
 * nobody would ever trace injected silence back to the clock.
 */

import { OPUS_SILENCE_FRAME, SilenceInjector } from '../../../src/services/silenceInjector';

/** 20ms of 48kHz stereo s16 — one frame, the unit everything here is counted in. */
const FRAME = Buffer.alloc(3840);

/** Drives the monotonic clock by hand, so a test measures logic and not scheduling. */
function fakeClock(startAt = 1000) {
    let mono = startAt;
    const spy = jest.spyOn(performance, 'now').mockImplementation(() => mono);
    return {
        advance: (ms: number) => { mono += ms; },
        restore: () => spy.mockRestore(),
    };
}

/**
 * Writes one frame and drains what comes out.
 *
 * The draining is not tidiness: a Transform stops calling `_transform` once its
 * readable side fills, so a test that only writes measures the high-water mark
 * instead of the injector.
 */
function feed(injector: SilenceInjector): number {
    injector.write(FRAME);
    return drain(injector);
}

function drain(injector: SilenceInjector): number {
    let total = 0;
    for (let chunk = injector.read(); chunk !== null; chunk = injector.read()) {
        total += chunk.length;
    }
    return total;
}

describe('SilenceInjector', () => {
    let clock: ReturnType<typeof fakeClock>;
    afterEach(() => clock?.restore());

    it('injects nothing while the audio keeps up with the clock', () => {
        clock = fakeClock();
        const injector = new SilenceInjector();

        for (let i = 0; i < 100; i++) {
            feed(injector);
            clock.advance(20);
        }

        expect(injector.getDiagnostics().injectedMs).toBe(0);
        expect(injector.getDiagnostics().injectionEvents).toBe(0);
    });

    it('pads a real hole, once the deficit passes the tolerance', () => {
        clock = fakeClock();
        const injector = new SilenceInjector();

        feed(injector);
        // A second of nothing: far past the 100ms tolerance.
        clock.advance(1000);
        const written = feed(injector);

        const diag = injector.getDiagnostics();
        expect(diag.injectionEvents).toBe(1);
        // Padded to whole frames, so a shade under the hole rather than over it.
        expect(diag.injectedMs).toBeGreaterThanOrEqual(940);
        expect(diag.injectedMs).toBeLessThanOrEqual(1000);
        // The padding really reached the stream, not just the counters.
        expect(written).toBeGreaterThan(FRAME.length * 40);
    });

    it('lets a burst repay the deficit instead of injecting twice', () => {
        // The reason the accounting is cumulative: chunks backed up behind a stall
        // arrive together, and that surplus has to cancel the hole it followed.
        clock = fakeClock();
        const injector = new SilenceInjector();

        feed(injector);
        clock.advance(1000);
        feed(injector);
        const afterHole = injector.getDiagnostics().injectionEvents;

        // Fifty frames arriving in the same instant: a full second of audio, no time passing.
        for (let i = 0; i < 50; i++) feed(injector);
        clock.advance(20);
        feed(injector);

        expect(injector.getDiagnostics().injectionEvents).toBe(afterHole);
    });

    it('is not fooled by the wall clock jumping forward', () => {
        // The regression this file exists for. NTP steps the date; it does not
        // change how much audio arrived, so nothing should be padded.
        clock = fakeClock();
        const injector = new SilenceInjector();
        const wallSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

        try {
            for (let i = 0; i < 10; i++) {
                feed(injector);
                clock.advance(20);
            }
            // An hour, in one step, mid-session.
            wallSpy.mockReturnValue(1_000_000 + 3_600_000);
            for (let i = 0; i < 10; i++) {
                feed(injector);
                clock.advance(20);
            }

            expect(injector.getDiagnostics().injectedMs).toBe(0);
        } finally {
            wallSpy.mockRestore();
        }
    });

    it('reports the segment in the terms the diagnostics and the probe read', () => {
        clock = fakeClock();
        const injector = new SilenceInjector();

        for (let i = 0; i < 50; i++) {
            feed(injector);
            clock.advance(20);
        }

        const diag = injector.getDiagnostics();
        expect(diag.audioMs).toBe(1000);      // 50 frames × 20ms
        expect(diag.wallMs).toBe(980);        // first→last chunk
        expect(diag.driftMs).toBe(-20);       // audio slightly ahead of the clock: no hole
        expect(diag.lastChunkTime).not.toBeNull();
    });
});

describe('SilenceInjector in opus mode', () => {
    let clock: ReturnType<typeof fakeClock>;
    afterEach(() => clock?.restore());

    /** One Opus packet. The bytes are irrelevant: a frame is 20ms however it compresses. */
    const PACKET = Buffer.alloc(180, 7);

    function feedPacket(injector: SilenceInjector): Buffer[] {
        injector.write(PACKET);
        const out: Buffer[] = [];
        for (let chunk = injector.read(); chunk !== null; chunk = injector.read()) out.push(chunk);
        return out;
    }

    it('counts the same milliseconds the PCM mode counts', () => {
        // The whole point of the second unit: every number keeps its meaning, so the
        // saturation probe, the segment diagnostics and the recap read one set of
        // numbers across both modes.
        clock = fakeClock();
        const injector = new SilenceInjector('opus');

        for (let i = 0; i < 50; i++) {
            feedPacket(injector);
            clock.advance(20);
        }

        const diag = injector.getDiagnostics();
        expect(diag.audioMs).toBe(1000);
        expect(diag.wallMs).toBe(980);
        expect(diag.driftMs).toBe(-20);
        expect(diag.injectedMs).toBe(0);
    });

    it('pads a hole with silence frames, not with a wall of zeroes', () => {
        clock = fakeClock();
        const injector = new SilenceInjector('opus');

        feedPacket(injector);
        clock.advance(1000);
        const emitted = feedPacket(injector);

        const diag = injector.getDiagnostics();
        expect(diag.injectionEvents).toBe(1);
        expect(diag.injectedMs).toBeGreaterThanOrEqual(940);

        // ~49 silence frames plus the real packet, and the padding is three bytes
        // each — against the 192.000 bytes a second of PCM silence would have cost.
        expect(emitted.length).toBeGreaterThan(45);
        const padding = emitted.filter(c => c.length === 3);
        expect(padding.length).toBe(diag.injectedMs / 20);
        expect(padding[0]).toEqual(OPUS_SILENCE_FRAME);
    });

    it('emits one packet per push, because the writer counts pushes', () => {
        // The Ogg writer turns each push into a page and advances the granule
        // position by one frame: a batched push would desynchronise the timeline.
        clock = fakeClock();
        const injector = new SilenceInjector('opus');

        feedPacket(injector);
        clock.advance(200);
        const emitted = feedPacket(injector);

        expect(emitted.every(chunk => chunk.length === 3 || chunk.length === PACKET.length)).toBe(true);
    });

    it('is not fooled by the wall clock here either', () => {
        clock = fakeClock();
        const injector = new SilenceInjector('opus');
        const wallSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

        try {
            for (let i = 0; i < 10; i++) { feedPacket(injector); clock.advance(20); }
            wallSpy.mockReturnValue(1_000_000 + 3_600_000);
            for (let i = 0; i < 10; i++) { feedPacket(injector); clock.advance(20); }

            expect(injector.getDiagnostics().injectedMs).toBe(0);
        } finally {
            wallSpy.mockRestore();
        }
    });
});
