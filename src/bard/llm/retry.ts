/**
 * Shared classification of retryable network/API errors.
 * It used to be duplicated byte-for-byte in geminiNativeGenerate.ts and
 * anthropicNativeGenerate.ts: this is the single source of truth.
 */

import { classifyProviderError } from '../ai/providerErrors';

/**
 * Exhausted credit or an invalid credential: retrying is wasted time.
 *
 * The provider is not known here — the function is shared by every path — but
 * the classification works on codes and messages, not on the provider, so a
 * placeholder is fine for the sole purpose of deciding whether to retry.
 */
function isCreditOrAuthFailure(error: unknown): boolean {
    const { kind } = classifyProviderError('openai', error);
    return kind === 'QUOTA_EXHAUSTED' || kind === 'AUTH_FAILED';
}

export const RETRYABLE_NETWORK_CODES: ReadonlySet<string> = new Set([
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND'
]);

/**
 * True for transient errors worth retrying: 429/5xx, network/socket faults
 * (undici's fetch has no numeric HTTP status: e.g. `TypeError: fetch failed`
 * with cause `UND_ERR_SOCKET` / "other side closed").
 *
 * ⚠️ A 429 is not automatically transient: OpenAI uses it **also** for an
 * exhausted quota (`insufficient_quota`), which will never heal on its own.
 * Retrying it only burns the user's time before failing anyway, so the
 * per-provider classification takes precedence.
 */
export function isRetryableNetworkError(error: any): boolean {
    if (isCreditOrAuthFailure(error)) return false;
    // A daily Gemini cap needs the durable queue, not two more calls in this
    // process against the same closed project quota.
    if (classifyProviderError('gemini', error).quotaWindow === 'day') return false;

    const status = error?.status || error?.code;
    if (status === 429 || (typeof status === 'number' && status >= 500)) return true;

    const causeCode = error?.cause?.code || (typeof error?.code === 'string' ? error.code : undefined);
    if (typeof causeCode === 'string' && RETRYABLE_NETWORK_CODES.has(causeCode)) return true;

    const msg = `${error?.message || ''} ${error?.cause?.message || ''}`.toLowerCase();
    return msg.includes('fetch failed') || msg.includes('other side closed') ||
        msg.includes('terminated') || msg.includes('socket hang up') || msg.includes('network');
}

/**
 * How many times a transient provider error is retried inside a single call.
 *
 * Two by default, and that is deliberate: the retry that really survives an outage does not live
 * here but in the BullMQ layer, where a parked job comes back for hours and across restarts (see
 * `docs/DURABLE-CLOUD-SESSION-RETRIES.md`). Inside one call, more attempts only delay the moment
 * the job gets parked.
 *
 * A script that calls the pipeline directly has no such layer. There, two attempts and a
 * three-second backoff meet a provider that is simply overloaded and exhaust themselves, and the
 * call then fails — which is now the whole story, because the model fallback that used to catch
 * it has been removed (see `bard/geminiNativeGenerate.ts`). `AI_TRANSIENT_RETRIES` is how such a
 * caller waits an outage out instead of recording a failure that belonged to the provider.
 */
export function transientRetryBudget(): number {
    const declared = parseInt(process.env.AI_TRANSIENT_RETRIES || '', 10);
    return Number.isFinite(declared) && declared > 0 ? declared : 2;
}

/**
 * How long to wait before the next attempt.
 *
 * The provider's own answer wins whenever it gave one: a rate limit knows when
 * its window reopens, and calling again at a time we made up is either early —
 * spending an attempt on a door still closed — or late for no reason. The
 * linear backoff stays for everything that says nothing, plus a small cushion
 * on top of the declared delay because the two clocks are not the same one.
 */
export function transientBackoffMs(attempt: number, error?: unknown): number {
    const declared = error === undefined ? undefined : classifyProviderError('openai', error).retryAfterMs;
    if (declared !== undefined) return Math.min(declared + 500, 60_000);
    return Math.min(attempt * 3000, 60_000);
}
