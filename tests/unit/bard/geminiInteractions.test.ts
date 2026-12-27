/**
 * The three translations between our vocabulary and the Interactions API.
 *
 * Every figure asserted here was read off the live API during the design of this
 * transport, not inferred from the docs: the arithmetic of the usage block, the
 * shape a tool result has to arrive in, and the flat tool declaration. Each of the
 * three has a way of being wrong that costs money and says nothing while it does.
 */

const create = jest.fn().mockResolvedValue({ id: 'v1', status: 'completed', steps: [] });
const get = jest.fn();
const remove = jest.fn();
jest.mock('../../../src/bard/ai/geminiClient', () => ({
    getGeminiAi: () => ({ interactions: { create, get, delete: remove } }),
}));

import {
    createInteraction,
    deleteInteractions,
    functionCallsOf,
    functionResultStep,
    imageTokensOf,
    isMissingInteractionError,
    outputImageOf,
    outputTextOf,
    toFunctionTools,
    usageFrom,
    geminiTemperature,
    generateContentOutputTokens,
    type InteractionReply,
} from '../../../src/bard/ai/geminiInteractions';

describe('Gemini Interactions transport', () => {
    test("the caller's output cap survives the change of transport", async () => {
        // `generateContent` forwards `maxOutputTokens`; this one silently did not, so
        // a table that switched transport lost every cap the call sites had chosen on
        // purpose — the 1500 tokens of a moral reassessment among them — and paid for
        // the difference. It belongs in `generation_config`, beside `temperature`.
        create.mockClear();
        await createInteraction({} as any, {
            model: 'gemini-3.1-pro',
            input: 'ciao',
            maxOutputTokens: 1500,
            temperature: 1,
        });

        expect(create.mock.calls[0][0].generation_config).toMatchObject({
            max_output_tokens: 1500,
            temperature: 1,
        });
    });

    test('a Gemini 3 model is never sent a temperature below the 1.0 Google asks for', async () => {
        expect(geminiTemperature('gemini-3.8-flash', 0)).toBeUndefined();
        expect(geminiTemperature('gemini-3.1-flash-lite', 0.9)).toBeUndefined();
        expect(geminiTemperature('gemini-3.8-flash', 1)).toBe(1);
        expect(geminiTemperature('gemini-3.8-flash', undefined)).toBeUndefined();
        expect(geminiTemperature('gemini-2.5-flash', 0)).toBe(0);
        // Gemini 4 ignores it in range and refuses it out of range: never sent.
        expect(geminiTemperature('gemini-4-hydrogen', 1.2)).toBeUndefined();

        create.mockClear();
        await createInteraction({} as any, { model: 'gemini-3.8-flash', input: 'ciao', temperature: 0 });
        expect(create.mock.calls[0][0].generation_config?.temperature).toBeUndefined();
    });

    test('a call that named no cap sends none', async () => {
        // Absence stays absence: sending a ceiling nobody asked for would cut answers
        // that the other transport lets run.
        create.mockClear();
        await createInteraction({} as any, { model: 'gemini-3.1-pro', input: 'ciao' });

        expect(create.mock.calls[0][0].generation_config).toBeUndefined();
    });

    test('deliberation is output, because the provider bills it as output', () => {
        // Both of these are real replies. `total_tokens` reconciles only when the
        // thoughts are added to the output — which is to say `total_output_tokens`
        // does not contain them, and `candidatesTokenCount` on the
        // other transport behaves the same. Reading only the field named `output` under-reported
        // this first reply by 99 tokens of the 118 it actually produced.
        expect(usageFrom({
            total_input_tokens: 75,
            total_output_tokens: 19,
            total_thought_tokens: 99,
            total_cached_tokens: 0,
        })).toEqual({ input: 75, output: 118, cached: 0 });

        expect(usageFrom({
            total_input_tokens: 211,
            total_output_tokens: 25,
            total_thought_tokens: 74,
        })).toEqual({ input: 211, output: 99, cached: 0 });
    });

    test('a silent provider reports zero, never undefined', () => {
        expect(usageFrom(undefined)).toEqual({ input: 0, output: 0, cached: 0 });
    });

    test('generateContent thinking is billed output outside candidatesTokenCount', () => {
        // A real `gemini-3.8-flash` reply read in prod on 2026-09-25:
        // prompt 17 + candidates 3 + thoughts 178 = total 198.
        const usage = { promptTokenCount: 17, candidatesTokenCount: 3, thoughtsTokenCount: 178, totalTokenCount: 198 };
        expect(generateContentOutputTokens(usage)).toBe(181);
        expect(usage.promptTokenCount + generateContentOutputTokens(usage)).toBe(usage.totalTokenCount);

        // A model that did not think omits the field.
        expect(generateContentOutputTokens({ candidatesTokenCount: 3 })).toBe(3);
        expect(generateContentOutputTokens(undefined)).toBe(0);
    });

    test('image tokens are absent, not zero, when the provider did not break them down', () => {
        // Zero would price a picture at nothing. Null is the answer that lets the
        // caller fall back to the per-image rate instead of inventing a discount.
        expect(imageTokensOf({ total_output_tokens: 1439 })).toBeNull();
        expect(imageTokensOf({
            total_output_tokens: 1439,
            output_tokens_by_modality: [{ modality: 'image', tokens: 1120 }],
        })).toBe(1120);
    });

    test('a tool is declared flat, and only limit and chars may be omitted', () => {
        const [tool] = toFunctionTools([{
            name: 'search_transcripts',
            description: 'Search the campaign transcripts',
            parameters: { query: 'what to look for', limit: 'how many' },
        }]);

        expect(tool.type).toBe('function');
        expect(tool.name).toBe('search_transcripts');
        // A model allowed to omit `query` will, and the tool then runs on a
        // default nobody chose — the same rule the other transport applies.
        expect(tool.parameters.required).toEqual(['query']);
        expect(tool.parameters.additionalProperties).toBe(false);
    });

    test('a tool answer travels as a string', () => {
        // The field accepts an object, and the live API answered a bare
        // «Invalid input received.» to `{output: "…"}` — a 400 that names nothing.
        const step = functionResultStep('call_2176488', 'search_transcripts', '{"count":1}');
        expect(step).toEqual({
            type: 'function_result',
            call_id: 'call_2176488',
            name: 'search_transcripts',
            result: '{"count":1}',
        });
        expect(functionResultStep('c', 'n', 'boom', true).is_error).toBe(true);
    });

    test('reads the calls a reply is waiting on, and skips the thoughts', () => {
        const reply: InteractionReply = {
            id: 'v1_x',
            status: 'requires_action',
            steps: [
                { type: 'thought' },
                { type: 'function_call', id: 'call_1', name: 'search_transcripts', arguments: { query: 'doll' } },
            ],
        };
        expect(functionCallsOf(reply)).toEqual([
            { id: 'call_1', name: 'search_transcripts', arguments: { query: 'doll' } },
        ]);
    });

    test('recognises a conversation Google no longer has, by its real error', () => {
        // The shape measured against the live API with a well-formed id nobody owns.
        // An earlier draft required the word «interaction» in the message, which is
        // not there — so the guard read as a fix and behaved as if it were absent,
        // and a job parked past the retention would still have died.
        const gone = Object.assign(new Error('404 Requested entity was not found.'), {
            status: 404,
            statusCode: 404,
            body: '{"error":{"message":"Requested entity was not found.","code":"not_found"}}',
        });
        expect(isMissingInteractionError(gone)).toBe(true);

        // Still found when the status is missing and only the words survive.
        expect(isMissingInteractionError({ body: '{"code":"not_found"}' })).toBe(true);

        // And not for the error this actually has to be told apart from: an
        // overloaded provider, which the caller must keep retrying on the same handle.
        expect(isMissingInteractionError(Object.assign(new Error('503'), {
            status: 503,
            body: '{"error":{"message":"This model is currently experiencing high demand."}}',
        }))).toBe(false);
    });

    test('reads a picture from either place the API puts one', () => {
        // The convenience field when it is there, the step content when it is not:
        // the live reply that shaped this carried the image only in the steps.
        expect(outputImageOf({
            id: 'v1_x', status: 'completed', steps: [],
            output_image: { data: 'AAA', mime_type: 'image/jpeg' },
        } as any)).toEqual({ data: 'AAA', mimeType: 'image/jpeg' });

        expect(outputImageOf({
            id: 'v1_x', status: 'completed',
            steps: [{ type: 'model_output', content: [{ type: 'image', data: 'BBB', mime_type: 'image/png' }] }],
        } as any)).toEqual({ data: 'BBB', mimeType: 'image/png' });

        // A reply with no picture is a refusal, and the caller has to be able to see
        // that rather than receive an empty buffer.
        expect(outputImageOf({ id: 'v1_x', status: 'failed', steps: [] } as any)).toBeNull();
    });

    test('falls back to the steps when the convenience field is absent', () => {
        expect(outputTextOf({
            id: 'v1_x',
            status: 'completed',
            steps: [],
            output_text: 'the short way',
        })).toBe('the short way');

        expect(outputTextOf({
            id: 'v1_x',
            status: 'completed',
            steps: [
                { type: 'thought', content: [{ type: 'text', text: 'not this' }] },
                { type: 'model_output', content: [{ type: 'text', text: 'the long way' }] },
            ],
        })).toBe('the long way');
    });
});

/**
 * Queued work instead of a held-open socket.
 *
 * Measured against the live API while a model was saturated: a foreground request hung
 * for ninety seconds and returned nothing, while a background one sent seconds later was
 * accepted at once and finished. That is the whole reason this mode exists — and the
 * reason it is off for pictures is the API's own, not a preference.
 */
describe('background execution', () => {
    const creds = { provider: 'gemini', apiKey: null, source: 'none', scope: { guildId: 'g' } } as any;

    beforeEach(() => { create.mockReset(); get.mockReset(); remove.mockReset(); jest.useFakeTimers(); });
    afterEach(() => jest.useRealTimers());

    async function settled<T>(work: Promise<T>): Promise<T> {
        const outcome = work.then(value => ({ value }), (error: unknown) => ({ error }));
        await jest.runAllTimersAsync();
        const result = await outcome as { value?: T; error?: unknown };
        if ('error' in result && result.error !== undefined) throw result.error;
        return result.value as T;
    }

    it('queues a text request and polls it to the end', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });
        get
            .mockResolvedValueOnce({ id: 'v1_a', status: 'in_progress', steps: [] })
            .mockResolvedValueOnce({ id: 'v1_a', status: 'completed', steps: [], output_text: 'ok' });

        const reply = await settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi' }));

        expect(create.mock.calls[0][0].background).toBe(true);
        expect(reply.status).toBe('completed');
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('keeps polling a request that is still queued', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'queued', steps: [] });
        get.mockResolvedValueOnce({ id: 'v1_a', status: 'completed', steps: [], output_text: 'ok' });

        const reply = await settled(createInteraction(creds, { model: 'gemini-4-argon', input: 'hi' }));

        expect(reply.status).toBe('completed');
    });

    it('reports a failed interaction as a retryable error, never as an empty answer', async () => {
        // A real reply: 200, `failed`, no text, while the foreground twin answered 503.
        create.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });
        get.mockResolvedValue({
            id: 'v1_a', status: 'failed', steps: [],
            errors: [{ code: 'INTERNAL', message: 'There was a problem processing your request.' }],
        });

        await expect(settled(createInteraction(creds, { model: 'gemini-3.8-flash', input: 'hi' })))
            .rejects.toMatchObject({ status: 500, message: expect.stringContaining('INTERNAL') });
    });

    it('does not hand back an interaction that never finished', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });
        get.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });

        await expect(settled(createInteraction(creds, { model: 'gemini-3.8-flash', input: 'hi' })))
            .rejects.toMatchObject({ status: 504 });
    });

    it('stores what it queues, because Google requires the two together', async () => {
        // «store=true is required for background interactions», 400. The single-shot
        // callers ask for store:false — right about the intent, wrong about what the API
        // allows — and every one of them broke the moment background became the default.
        create.mockResolvedValue({ id: 'v1_a', status: 'completed', steps: [] });

        await settled(createInteraction(creds, {
            model: 'gemini-3.1-pro',
            input: 'hi',
            store: false,
        }));

        expect(create.mock.calls[0][0].background).toBe(true);
        expect(create.mock.calls[0][0].store).toBe(true);
    });

    it('goes to the foreground when Google refuses to queue for this model', async () => {
        // Intermittent on flash and flash-lite (Google forum, September 2026): the same request
        // succeeds an hour before and an hour after. As a plain 400 it is not retryable.
        create
            .mockRejectedValueOnce(Object.assign(
                new Error("400 Model 'gemini-3.8-flash' does not support background interactions."), { status: 400 }))
            .mockResolvedValueOnce({ id: 'v1_a', status: 'completed', steps: [], output_text: 'ok' });

        const reply = await settled(createInteraction(creds, { model: 'gemini-3.8-flash', input: 'hi', store: false }));

        expect(reply.output_text).toBe('ok');
        expect(create).toHaveBeenCalledTimes(2);
        expect(create.mock.calls[1][0].background).toBeUndefined();
        // Off the queue the caller's own preference is legal again.
        expect(create.mock.calls[1][0].store).toBe(false);
        expect(remove).not.toHaveBeenCalled();
    });

    it('believes any other refusal the first time', async () => {
        create.mockRejectedValue(Object.assign(new Error('400 nope'), { status: 400 }));

        await expect(settled(createInteraction(creds, { model: 'gemini-3.8-flash', input: 'hi' })))
            .rejects.toThrow('nope');
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('deletes what it had to store for a caller that asked to keep nothing', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'completed', steps: [], output_text: 'ok' });

        await settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi', store: false }));
        expect(remove.mock.calls).toEqual([['v1_a']]);

        remove.mockClear();
        await settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi', store: true }));
        expect(remove).not.toHaveBeenCalled();
    });

    it('deletes a stored interaction that failed, too', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'failed', steps: [], errors: [{ code: 'INTERNAL' }] });

        await expect(settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi', store: false })))
            .rejects.toMatchObject({ status: 500 });
        expect(remove.mock.calls).toEqual([['v1_a']]);
    });

    it('never fails a call because the clean-up did', async () => {
        remove.mockRejectedValue(new Error('gone already'));
        await expect(deleteInteractions(creds, ['a', 'b'])).resolves.toBeUndefined();
        expect(remove).toHaveBeenCalledTimes(2);
    });

    it('leaves store alone when the caller opted out of the queue', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'completed', steps: [] });

        await settled(createInteraction(creds, {
            model: 'gemini-3.1-pro',
            input: 'hi',
            background: false,
            store: false,
        }));

        expect(create.mock.calls[0][0].background).toBeUndefined();
        expect(create.mock.calls[0][0].store).toBe(false);
    });

    it('rides out a refused poll, because create already accepted the payload', async () => {
        // Measured: interactions.get on a background interaction carrying function
        // tools answers «Request contains an invalid argument» sometimes, and the very
        // next call succeeds on the same id seconds later. A 400 is classified
        // BAD_REQUEST and not retryable, so one flake killed a whole agent run — and a
        // character's appearance analysis came back empty because of it.
        create.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });
        get
            .mockRejectedValueOnce(Object.assign(new Error('400 Request contains an invalid argument.'), { status: 400 }))
            .mockResolvedValueOnce({ id: 'v1_a', status: 'completed', steps: [], output_text: 'ok' });

        const reply = await settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi' }));

        expect(reply.status).toBe('completed');
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('believes a poll that keeps refusing', async () => {
        create.mockResolvedValue({ id: 'v1_a', status: 'in_progress', steps: [] });
        get.mockRejectedValue(Object.assign(new Error('400 nope'), { status: 400 }));

        await expect(settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi' })))
            .rejects.toThrow('400 nope');
    });

    it('never queues a request for a picture, because the API refuses it', async () => {
        // Every image model answers «does not support background interactions» with a
        // 400, which would read like a broken request rather than a missing mode.
        create.mockResolvedValue({ id: 'v1_a', status: 'completed', steps: [] });

        await settled(createInteraction(creds, {
            model: 'gemini-3-pro-image',
            input: 'a red circle',
            image: { aspect_ratio: '4:5', image_size: '1K' },
        }));

        // The shape Google documents; the two fields it replaced are deprecated.
        expect(create.mock.calls[0][0].response_format)
            .toEqual([{ type: 'text' }, { type: 'image', aspect_ratio: '4:5', image_size: '1K' }]);
        expect(create.mock.calls[0][0]).not.toHaveProperty('response_modalities');
        expect(create.mock.calls[0][0]).not.toHaveProperty('generation_config');
        expect(create.mock.calls[0][0].background).toBeUndefined();
        expect(get).not.toHaveBeenCalled();
    });

    it('stops polling on requires_action, which is the loop\'s turn and not the model\'s', async () => {
        create.mockResolvedValue({
            id: 'v1_a',
            status: 'requires_action',
            steps: [{ type: 'function_call', id: 'call_1', name: 't', arguments: {} }],
        });

        const reply = await settled(createInteraction(creds, { model: 'gemini-3.1-pro', input: 'hi' }));

        expect(reply.status).toBe('requires_action');
        expect(get).not.toHaveBeenCalled();
    });
});
