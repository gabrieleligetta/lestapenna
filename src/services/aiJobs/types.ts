import type { AiJobErrorKind, AiJobRow } from '../../db/repositories/AiJobRepository';

/**
 * How long a result waits for somebody to accept it.
 *
 * Seven days, where the in-memory draft it replaces gave ten minutes. That
 * number was sized for a megabyte held in RAM; this one is sized for what the
 * thing actually is — a picture the table has already paid for, sitting in a
 * bucket. Throwing it away because somebody went to dinner was the bug.
 */
export const AI_JOB_REVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** What a handler produced. Failure is thrown, not returned. */
export type AiJobOutcome =
    /** Done and written; nothing to decide. */
    | { status: 'succeeded'; summary?: unknown }
    /** There is an artifact, and a person has to accept or refuse it. */
    | {
        status: 'awaiting_review';
        originalKey: string;
        displayKey: string;
        summary?: unknown;
        ttlMs?: number;
    };

/**
 * A failure the user can be told something useful about.
 *
 * Handlers throw this when they already know what went wrong — a refused
 * prompt, a missing model — so the runner does not have to re-derive it from an
 * exception it has never seen.
 */
export class AiJobFailure extends Error {
    constructor(readonly errorKind: AiJobErrorKind, message: string) {
        super(message);
        this.name = 'AiJobFailure';
    }
}

/**
 * One kind of paid work.
 *
 * `run` is called **outside** the HTTP request that asked for it, inside the
 * campaign's AI scope. It gets the row and nothing else: whatever it needs was
 * written to `params_json` when the request was still around.
 */
export interface AiJobHandler {
    run(job: AiJobRow): Promise<AiJobOutcome>;

    /**
     * True when re-running this job costs nothing that was already paid.
     *
     * Opt-in, and narrow: the runner parks a job whose provider was unreachable
     * instead of failing it — a 5xx, an overload, a dead socket — and picks it
     * up again with a growing backoff. It refuses to do so for any row that
     * carries a `usage_run_id`, whatever this flag says, so the guarantee does
     * not depend on a handler being honest about itself.
     *
     * A kind that spends in stages must either leave this off or earn
     * `rerunsWithoutRepaying` below, which is a claim that the earlier stages are
     * skipped rather than repeated. Both image kinds earn it the same way: the
     * appearance analysis they may buy first asks the database whether the dossier
     * it would write already exists.
     */
    readonly retryOnTransient?: boolean;

    /**
     * True when a second run buys nothing the first one already bought.
     *
     * `retryOnTransient` alone is only enough for work that pays once: if the
     * provider was unreachable, nothing was charged, and the row carries no
     * `usage_run_id` to prove otherwise. A job that spends in stages is
     * different — a scene buys an appearance analysis, then the reading of the
     * records, then the picture — and the register can only say «something was
     * paid», never «this stage was paid». Such a job may be retried **only** if
     * it can pick up where it stopped, and this flag is where a handler says so.
     *
     * It is a claim about the handler's own code, and it has to be earned: the
     * scene earns it because `analyseMissingCast` asks the database whether a
     * dossier exists rather than trusting the request, and because the brief it
     * has already paid for is written back into the job. A handler that sets
     * this without doing that work is asking to pay twice.
     */
    readonly rerunsWithoutRepaying?: boolean;
}
