/**
 * One model, the one that was chosen.
 *
 * A transient failure used to slide the call onto `gemini-3-flash-preview` and then onto
 * `gemini-3.1-flash-lite`. That is gone, and this is the guard that keeps it gone, because the
 * failure it caused was invisible: on 2026-08-23 a burst of 503s moved a whole benchmark run onto
 * the weaker model, which could not write a working script — and the result read as a defect in
 * programmatic tool calling rather than an outage at the provider.
 *
 * With an explicit cache it is worse than misleading. A cache belongs to exactly one model, so a
 * failover discards it in silence: the run changes both the model and the caching at once, and can
 * no longer measure either.
 */

const mockGenerateContent: any = jest.fn();
jest.mock('@google/genai', () => ({
    GoogleGenAI: class {
        models = { generateContent: (...args: unknown[]) => mockGenerateContent(...args) };
    },
}));

import { generateGeminiNativeText } from '../../../src/bard/geminiNativeGenerate';
import { Secret } from '../../../src/services/secretVault';

const creds = {
    provider: 'gemini',
    apiKey: new Secret('test-native-credential'),
    source: 'tenant',
    secretKey: 'gemini.apiKey',
    scope: { guildId: 'g-no-fallback' },
} as any;

const CHOSEN = 'gemini-3.7-flash';

function call() {
    return generateGeminiNativeText({
        name: 'test',
        creds,
        model: CHOSEN,
        systemInstruction: 'sys',
        prompt: 'prompt',
    });
}

describe('gemini transient failures never change model', () => {
    beforeEach(() => {
        mockGenerateContent.mockReset();
        process.env.AI_TRANSIENT_RETRIES = '3';
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
        delete process.env.AI_TRANSIENT_RETRIES;
    });

    it('retries the chosen model and then throws, instead of trying a weaker one', async () => {
        mockGenerateContent.mockRejectedValue(Object.assign(new Error('overloaded'), { status: 503 }));

        // Caught at once: the rejection lands while the timers are being advanced, and an
        // unattached promise would surface as an unhandled rejection instead of a result.
        const pending = call().catch((error: any) => error);
        // The whole backoff ladder at once; the assertion is about which model was asked, not when.
        await jest.advanceTimersByTimeAsync(300_000);
        expect(await pending).toMatchObject({ status: 503 });

        expect(mockGenerateContent).toHaveBeenCalledTimes(3);
        const models = mockGenerateContent.mock.calls.map((c: any[]) => c[0].model);
        expect(models).toEqual([CHOSEN, CHOSEN, CHOSEN]);
    });

    it('does not retry an error that retrying cannot fix', async () => {
        mockGenerateContent.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));

        const pending = call().catch((error: any) => error);
        await jest.advanceTimersByTimeAsync(300_000);
        expect(await pending).toMatchObject({ status: 400 });

        expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    });

    it('asks the chosen model and nothing else when the call succeeds', async () => {
        mockGenerateContent.mockResolvedValue({ text: 'ok', usageMetadata: {} });

        const pending = call().catch((error: any) => error);
        await jest.advanceTimersByTimeAsync(1000);
        expect(await pending).toMatchObject({ content: 'ok' });

        expect(mockGenerateContent).toHaveBeenCalledTimes(1);
        expect(mockGenerateContent.mock.calls[0][0].model).toBe(CHOSEN);
    });
});
