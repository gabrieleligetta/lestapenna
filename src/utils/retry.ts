/**
 * Retry with exponential backoff. Extracted from bard/helpers.ts (it was generic, with no
 * bard-specific dependencies) to be reusable outside the AI layer too, e.g. for the network
 * calls to Oracle Object Storage in services/backup.ts.
 */
export async function withRetry<T>(fn: () => Promise<T>, retries = 3, delay = 1000, label?: string): Promise<T> {
    try {
        return await fn();
    } catch (err: any) {
        if (retries <= 0) throw err;

        // 🆕 optional label: without it, in the middle of several concurrent operations
        // (e.g. parallel uploads to Oracle) these logs were indistinguishable — you could
        // not tell WHICH operation was failing/retrying.
        const context = label ? ` [${label}]` : '';
        if (err.status === 429) {
            const jitter = Math.random() * 1000;
            console.warn(`[Retry]${context} 🛑 Rate Limit. Attesa forzata di ${(delay * 2 + jitter) / 1000}s...`);
            await new Promise(resolve => setTimeout(resolve, delay * 2 + jitter));
        } else {
            console.warn(`[Retry]${context} ⚠️ ${err.message || err}. Tentativi rimasti: ${retries}. Riprovo tra ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }

        return withRetry(fn, retries - 1, delay * 2, label);
    }
}

/**
 * Exponential backoff with jitter, for the two BullMQ paths that park a job
 * instead of burning an attempt (`services/finalizationRetry.ts`,
 * `workers/transcriptionRetry.ts`).
 *
 * Only the numbers differ between them — defaults, env var names, how long a
 * job may sit parked — so only the numbers stay over there. The parsing and the
 * curve live here, once.
 */
export interface BackoffConfig {
    baseDelayMs: number;
    maxDelayMs: number;
    jitterRatio: number;
}

/** A positive integer read from the environment; anything else means "use the default". */
export function positiveIntegerEnv(value: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** A 0..1 ratio read from the environment; anything else means "use the default". */
export function ratioEnv(value: string | undefined, fallback: number): number {
    const parsed = Number.parseFloat(value ?? '');
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : fallback;
}

/** The cap never drops below the base: a misconfigured pair would otherwise invert the curve. */
export function readBackoffConfig(
    env: { base?: string; max?: string; jitter?: string },
    defaults: BackoffConfig,
): BackoffConfig {
    const baseDelayMs = positiveIntegerEnv(env.base, defaults.baseDelayMs);
    return {
        baseDelayMs,
        maxDelayMs: Math.max(baseDelayMs, positiveIntegerEnv(env.max, defaults.maxDelayMs)),
        jitterRatio: ratioEnv(env.jitter, defaults.jitterRatio),
    };
}

export function backoffDelayMs(
    retryCount: number,
    config: BackoffConfig,
    random: () => number = Math.random,
    retryAfterMs?: number,
): number {
    // A provider that said when its window reopens has answered the question
    // this function otherwise guesses at. Still capped: the cap is about how
    // long a job may sit parked, which is our decision, not the provider's.
    if (retryAfterMs !== undefined && retryAfterMs >= 0) {
        return Math.max(1_000, Math.min(config.maxDelayMs, Math.round(retryAfterMs) + 500));
    }
    const exponent = Math.max(0, Math.min(30, Math.trunc(retryCount) - 1));
    const capped = Math.min(config.maxDelayMs, config.baseDelayMs * (2 ** exponent));
    const jitter = capped * config.jitterRatio * Math.min(1, Math.max(0, random()));
    return Math.max(1_000, Math.round(capped - jitter));
}
