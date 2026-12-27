import { monitorEventLoopDelay, performance, type EventLoopUtilization } from 'perf_hooks';

/**
 * How loaded the one thread that receives voice actually is.
 *
 * Every voice packet is decrypted and Opus-decoded inside this thread before it
 * reaches ffmpeg, so this — not host CPU — is the resource that runs out first
 * when several tables record at once. And when it runs out nobody sees a bad
 * graph: somebody's audio has a hole in it.
 *
 * Two numbers, both from `perf_hooks`, because they answer different questions:
 *
 *  - the **delay histogram** is sampled by libuv itself at `RESOLUTION_MS` and
 *    keeps every sample of the window, so a 400 ms block is in `max` whether or
 *    not anyone was looking. The measure it replaces kept a single 1s sample and
 *    could only report the last one, which is to say the lucky one;
 *  - the **utilization** is the fraction of wall time the loop spent working
 *    between two readings, 0 idle to 1 saturated. It is the only figure here
 *    that extrapolates: five encoders at 0.08 say what twenty will cost.
 */

/** How often libuv samples the delay. 10ms is the usual cost/precision trade. */
const RESOLUTION_MS = 10;

export interface EventLoopReading {
    /** Median delay over the window, in milliseconds. */
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
    /** 0 = the loop was idle, 1 = it never stopped working. */
    utilization: number;
}

export interface EventLoopMeter {
    /** The window since the previous read; reading resets it. */
    read(): EventLoopReading;
    /** Stops sampling. Only the probe needs this; the app measures for its life. */
    stop(): void;
}

const toMs = (nanoseconds: number): number =>
    Number.isFinite(nanoseconds) ? Number((nanoseconds / 1e6).toFixed(2)) : 0;

/**
 * A meter of its own.
 *
 * The saturation probe walks several steps and each one has to be measured
 * separately, so the histogram cannot be a single global. The app uses the
 * singleton below, which is one of these.
 */
export function createEventLoopMeter(): EventLoopMeter {
    let histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    histogram.enable();
    let previous: EventLoopUtilization = performance.eventLoopUtilization();

    return {
        read(): EventLoopReading {
            const current = performance.eventLoopUtilization();
            const delta = performance.eventLoopUtilization(current, previous);
            previous = current;

            // An empty window is a window in which nothing was measured, not one
            // in which nothing happened: report zeros rather than NaN.
            const empty = histogram.count === 0;
            const reading: EventLoopReading = {
                p50Ms: empty ? 0 : toMs(histogram.percentile(50)),
                p99Ms: empty ? 0 : toMs(histogram.percentile(99)),
                maxMs: empty ? 0 : toMs(histogram.max),
                utilization: Number((delta.utilization || 0).toFixed(3)),
            };

            // A new histogram for the next window instead of `reset()`, which
            // was measured losing exactly the sample that matters: a 200ms block
            // straddling a reset comes back as 11ms — the resolution floor —
            // while the same block on a histogram that was never reset comes
            // back as 203ms. A window that silently drops the one stall it was
            // opened to catch is worse than no window at all.
            histogram.disable();
            histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
            histogram.enable();

            return reading;
        },
        stop(): void {
            histogram.disable();
        },
    };
}

/**
 * The process's own meter, read on a timer rather than on demand.
 *
 * Reading resets the window, so two callers reading directly would each erase
 * the other's — `/health` and the capacity sampler would report windows that
 * depend on who asked last. A single timer owns the reads; everybody else looks
 * at the last completed window.
 */
const WINDOW_MS = 5000;
const appMeter = createEventLoopMeter();
let lastReading: EventLoopReading = { p50Ms: 0, p99Ms: 0, maxMs: 0, utilization: 0 };

const windowTimer = setInterval(() => { lastReading = appMeter.read(); }, WINDOW_MS);
windowTimer.unref?.();

/** The last completed window of this process. At most `WINDOW_MS` old. */
export function readEventLoop(): EventLoopReading {
    return lastReading;
}
