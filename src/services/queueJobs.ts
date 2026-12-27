import { logger } from '../utils/logger';

const log = logger('QueueJobs');

/**
 * Makes room for a job with a deterministic id, unless one is still in flight.
 *
 * Answers false when a live job already holds the id — the caller must not add
 * a duplicate — and removes a completed or failed one, which BullMQ would
 * otherwise hand back, inert, instead of running the new job.
 */
export async function replaceTerminalJob(queue: any, jobId: string, quiet = false): Promise<boolean> {
    if (typeof queue.getJob !== 'function') return true;
    const existing = await queue.getJob(jobId);
    if (!existing) return true;
    const state = await existing.getState();
    if (['waiting', 'delayed', 'active', 'waiting-children', 'prioritized'].includes(state)) {
        // Refusing here is right — a job already in flight must not be
        // duplicated — but doing it silently is not. The boot recovery
        // announces «re-queued» on the strength of this call, and when the
        // answer was no the session simply stopped, with the log claiming the
        // opposite. `active` is the case that bites: an orphan from a killed
        // worker looks identical to one being worked on, and stays that way
        // until its lock expires.
        if (!quiet) log.warn(`${jobId} is already ${state}: not replacing it. If the previous worker died, it resumes by itself once the lock expires.`);
        return false;
    }
    // BullMQ keeps completed jobs for diagnostics and failed jobs forever.
    // A boot recovery with the same deterministic ID would otherwise return
    // that inert job without ever running it again.
    await existing.remove();
    return true;
}
