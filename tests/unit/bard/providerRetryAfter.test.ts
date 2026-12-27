/**
 * When a provider says when to come back, that is the answer.
 *
 * Found on a real finalization run: Gemini's free tier allows five requests a
 * minute and refuses the sixth with «You exceeded your current quota, please
 * check your plan and billing details» — the wording of an empty account — while
 * attaching a `google.rpc.RetryInfo` that says the window reopens in six
 * seconds. Read as an exhausted quota it stopped the session and told the table
 * to go and buy credit it already had; and every layer above retried on a
 * schedule it had invented, which is either early against a closed door or late
 * for no reason.
 */

import { classifyProviderError, geminiDailyResetDelayMs, hasGeminiZeroQuota } from '../../../src/bard/ai/providerErrors';
import { transientBackoffMs } from '../../../src/bard/llm/retry';
import { finalizationRetryDelayMs } from '../../../src/services/finalizationRetry';

/** The payload as the Google SDK actually flattened it into Error.message. */
const FREE_TIER_PER_MINUTE = new Error(JSON.stringify({
    error: {
        code: 429,
        message: 'You exceeded your current quota, please check your plan and billing details.',
        status: 'RESOURCE_EXHAUSTED',
        details: [
            {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '5' }],
            },
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5.757986605s' },
        ],
    },
}));

/** The one that actually stopped the run: the free tier's *daily* cap. */
const FREE_TIER_PER_DAY = new Error(JSON.stringify({
    error: {
        code: 429,
        message: 'You exceeded your current quota, please check your plan and billing details.',
        status: 'RESOURCE_EXHAUSTED',
        details: [
            {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }],
            },
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '59s' },
        ],
    },
}));

const EXHAUSTED_ACCOUNT = new Error(JSON.stringify({
    error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.' },
}));

describe('what the provider says about coming back', () => {
    it('reads the reset delay out of a google.rpc.RetryInfo detail', () => {
        expect(classifyProviderError('gemini', FREE_TIER_PER_MINUTE).retryAfterMs).toBe(5758);
    });

    it('reads a Retry-After header in seconds', () => {
        const error = Object.assign(new Error('429 Too Many Requests'), {
            status: 429,
            headers: { get: (name: string) => (name === 'retry-after' ? '30' : undefined) },
        });

        expect(classifyProviderError('openai', error).retryAfterMs).toBe(30_000);
    });

    it('falls back to the sentence when the SDK flattened the payload', () => {
        const error = new Error('Rate limit reached. Please try again in 1.5s');
        expect(classifyProviderError('openai', error).retryAfterMs).toBe(1500);
    });

    it('says nothing when the provider said nothing', () => {
        expect(classifyProviderError('gemini', new Error('boom')).retryAfterMs).toBeUndefined();
    });

    it('treats a quota that reopens in seconds as a rate limit, not an empty account', () => {
        expect(classifyProviderError('gemini', FREE_TIER_PER_MINUTE)).toMatchObject({
            kind: 'RATE_LIMITED', retryable: true, actionableByUser: false,
        });
    });

    it('parks a daily cap until midnight Pacific, ignoring the misleading 59-second hint', () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-23T06:30:00Z'));
        try {
            expect(classifyProviderError('gemini', FREE_TIER_PER_DAY)).toMatchObject({
                kind: 'RATE_LIMITED', retryable: true, actionableByUser: false,
                quotaWindow: 'day', retryAfterMs: 30 * 60_000 + 5_000,
            });
        } finally {
            jest.useRealTimers();
        }
    });

    it('computes the Pacific reset across daylight saving changes', () => {
        expect(geminiDailyResetDelayMs(Date.parse('2026-03-08T09:30:00Z')))
            .toBe(21.5 * 3_600_000 + 5_000);
        expect(geminiDailyResetDelayMs(Date.parse('2026-11-01T08:30:00Z')))
            .toBe(23.5 * 3_600_000 + 5_000);
    });

    it('does not retry a free-tier feature whose quota limit is zero', () => {
        const zero = new Error(JSON.stringify({ error: { code: 429,
            message: 'Quota exceeded for quota metric: batch, limit: 0',
            details: [{ violations: [{ quotaId: 'BatchRequestsPerDay-FreeTier', quotaValue: '0' }] }],
        } }));
        expect(classifyProviderError('gemini', zero)).toMatchObject({
            kind: 'QUOTA_EXHAUSTED', retryable: false, actionableByUser: true,
        });
        expect(hasGeminiZeroQuota('{"quotaValue":"0.5"}')).toBe(false);
    });

    it('uses a minute window even when Google omits RetryInfo', () => {
        const minute = new Error(JSON.stringify({ error: { code: 429,
            message: 'Quota exceeded for quota metric: requests',
            details: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }],
        } }));
        expect(classifyProviderError('gemini', minute)).toMatchObject({
            kind: 'RATE_LIMITED', retryAfterMs: 60_000, actionableByUser: false,
        });
    });

    it('still calls an unexplained quota exhausted, so the table is told to look at its key', () => {
        expect(classifyProviderError('gemini', EXHAUSTED_ACCOUNT)).toMatchObject({
            kind: 'QUOTA_EXHAUSTED', retryable: false, actionableByUser: true,
        });
    });
});

describe('waiting the declared window instead of a made-up one', () => {
    it('uses the provider delay for the in-call retry, with a cushion', () => {
        expect(transientBackoffMs(1, FREE_TIER_PER_MINUTE)).toBe(6258);
    });

    it('keeps the linear backoff when nothing was declared', () => {
        expect(transientBackoffMs(2)).toBe(6000);
        expect(transientBackoffMs(2, new Error('fetch failed'))).toBe(6000);
    });

    it('uses the provider delay for the parked finalization job too', () => {
        const config = { baseDelayMs: 30_000, maxDelayMs: 900_000, jitterRatio: 0 };
        expect(finalizationRetryDelayMs(1, () => 0, config, 5758)).toBe(6258);
        // The cap stays ours: how long a session may sit parked is not the
        // provider's decision.
        expect(finalizationRetryDelayMs(1, () => 0, config, 3_600_000)).toBe(900_000);
        expect(finalizationRetryDelayMs(1, () => 0, config)).toBe(30_000);
        expect(finalizationRetryDelayMs(1, () => 0, config, 18 * 3_600_000, 'day'))
            .toBe(18 * 3_600_000);
    });
});
