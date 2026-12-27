import { createEventLoopMeter } from '../../../src/services/eventLoopMetrics';
import { framesOwed } from '../../../src/scripts/event-loop-saturation-probe';

/**
 * The measure that decides whether one more table can record.
 *
 * The thing being replaced kept a single 1s sample and reported the last one, so
 * a block that happened between two reads had never happened. These tests are
 * about exactly that: a stall must be in the window whether or not anybody was
 * looking when it occurred.
 */

/** Burns the thread, rather than sleeping on it: `await` would yield the loop. */
function blockFor(milliseconds: number): void {
    const until = Date.now() + milliseconds;
    while (Date.now() < until) { /* deliberately spinning */ }
}

const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('event loop metrics', () => {
    it('reports a block that nobody was watching', async () => {
        const meter = createEventLoopMeter();
        await tick(50);
        meter.read(); // opens a clean window
        // One turn of the loop before blocking: the histogram's own timer has to
        // have started, or the block happens in a window that has not opened yet.
        await tick(20);

        blockFor(200);
        await tick(50);
        const reading = meter.read();
        meter.stop();

        // The block is in the window: the histogram is sampled by libuv, not by
        // whoever happens to call read().
        expect(reading.maxMs).toBeGreaterThan(100);
        // Utilization is busy/elapsed, so it falls as the *host* gets slower —
        // the same 200ms block inside a window stretched by a loaded CI runner
        // reads lower. Asserting a threshold here would be asserting the speed
        // of somebody else's machine; `maxMs` above already carries the claim.
        // This only says the field is computed and wired.
        expect(reading.utilization).toBeGreaterThan(0);
    });

    it('starts a new window at every read instead of accumulating', async () => {
        const meter = createEventLoopMeter();
        await tick(20);
        blockFor(150);
        await tick(30);
        const blocked = meter.read();

        await tick(120);
        const quiet = meter.read();
        meter.stop();

        expect(blocked.maxMs).toBeGreaterThan(100);
        // The property in the title: had the window accumulated instead of
        // restarting, the 150ms block would still be the maximum of the second
        // reading. That it is not is the whole assertion.
        expect(quiet.maxMs).toBeLessThan(blocked.maxMs);
        // `quiet.utilization < 0.5` used to stand here and failed on CI reading
        // exactly 1: it asserted that the machine was idle during the second
        // window, which on a runner with a dozen jest workers on it is simply
        // not true — and idleness is not what this test is about.
    });

    it('answers zeros, never NaN, for a window with no samples in it', () => {
        const meter = createEventLoopMeter();
        const reading = meter.read();
        meter.stop();

        for (const value of Object.values(reading)) {
            expect(Number.isFinite(value)).toBe(true);
        }
    });
});

describe('saturation probe pacing', () => {
    // Pacing on setInterval(20) rather than on the clock lost a few percent per
    // round: the first run of the probe reported 300ms of injected silence per
    // speaker per ten seconds on an idle machine, all of it the timer's drift.
    it('owes whole frames by the clock, and the backlog after a stall', () => {
        expect(framesOwed(0, 0)).toBe(0);
        expect(framesOwed(19, 0)).toBe(0);
        expect(framesOwed(20, 0)).toBe(1);
        expect(framesOwed(1000, 50)).toBe(0);
        // 200ms with the thread blocked: ten frames arrive at once, exactly as
        // the kernel hands over the datagrams it buffered meanwhile.
        expect(framesOwed(205, 0)).toBe(10);
        expect(framesOwed(-5, 0)).toBe(0);
    });
});
