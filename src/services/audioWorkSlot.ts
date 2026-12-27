import { getActiveRecordingCount } from '../state/sessionState';
import { appendWorkSlotDiagnostic } from './audioDiagnostics';

/**
 * How many ffmpeg passes the worker allows itself at once — one while anyone is
 * recording, more when the machine is free.
 *
 * The filter chain used to run inside the capture, and moving it here moved its
 * cost too: at 200 sessions a week it is ~91 core-hours of filtering plus the
 * 40-60 the mixing already takes, against the 168 a single core has. One core is
 * no longer enough on average, and audio work clusters on weekend evenings.
 *
 * So the container's cap rises and this decides when the extra cores may be
 * used. It is not the same guarantee as the cgroup: `cpus` bounds what the
 * worker can take, `nice`/`cpu_shares` decide who wins a contended core, and
 * neither makes the worker step back when a table starts recording while it is
 * already busy. That is this.
 *
 * Reading the count is one Redis `HLEN` on a key the gateway maintains
 * (`acquireRecordingCapacity`), so the worker learns it without asking anyone.
 * **A failure to read counts as «someone is recording»**: the cost of being
 * wrong is not symmetric — a queue that drains slowly catches up, a hole in
 * somebody's session does not.
 */
const IDLE_PARALLELISM = Math.max(
    1,
    Number.parseInt(process.env.AUDIO_IDLE_PARALLELISM || '3', 10) || 3,
);

let inFlight = 0;
const waiting: Array<() => void> = [];

async function activeRecordingsNow(): Promise<number> {
    try {
        return await getActiveRecordingCount();
    } catch {
        // Unknown counts as busy — and as 1, so the trace shows why the limit was 1.
        return 1;
    }
}

async function currentLimit(): Promise<number> {
    return (await activeRecordingsNow()) > 0 ? 1 : IDLE_PARALLELISM;
}

/**
 * Runs `work` in one of the worker's audio slots.
 *
 * ponytail: a woken waiter that finds the limit has shrunk goes back to the end
 * of the queue, so a long queue could in principle keep starving one caller.
 * With three slots and jobs measured in seconds it has no room to happen; if the
 * queue ever gets deep enough to matter, the fix is to keep the waiter's place.
 */
export async function withAudioSlot<T>(
    work: () => Promise<T>,
    context?: { sessionId: string; kind: 'clean' | 'mix'; file?: string },
): Promise<T> {
    const requestedAt = Date.now();
    let activeRecordings = 0;
    let limit = 1;

    for (;;) {
        activeRecordings = await activeRecordingsNow();
        limit = activeRecordings > 0 ? 1 : IDLE_PARALLELISM;
        if (inFlight < limit) break;
        await new Promise<void>(resolve => waiting.push(resolve));
    }

    const waitedMs = Date.now() - requestedAt;
    const inFlightAtStart = inFlight;
    inFlight++;
    const startedAt = Date.now();
    let ok = false;
    try {
        const result = await work();
        ok = true;
        return result;
    } finally {
        inFlight--;
        waiting.shift()?.();
        if (context) {
            // Never let the trace break the work it is describing.
            try {
                appendWorkSlotDiagnostic(context.sessionId, {
                    requestedAt,
                    kind: context.kind,
                    file: context.file ?? null,
                    waitedMs,
                    ranMs: Date.now() - startedAt,
                    limit,
                    activeRecordings,
                    inFlight: inFlightAtStart,
                    ok,
                });
            } catch { /* diagnostics are never the reason a session fails */ }
        }
    }
}

/** What the slot allows right now — for `/health` and for the tests. */
export async function audioSlotState(): Promise<{ inFlight: number; limit: number }> {
    return { inFlight, limit: await currentLimit() };
}
