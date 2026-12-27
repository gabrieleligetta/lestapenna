/**
 * The first session of a table whose node has never been measured.
 *
 * The ladder used to be run by the Analyst, while the phases that ask first —
 * the Scout, the manifesto — got `LocalContextUnmeasuredError` and quietly fell
 * back. The first run, the one where the table is watching hardest, lost two
 * pieces and said nothing.
 */

jest.mock('../../../src/bard/ai/localContext', () => {
    const actual = jest.requireActual('../../../src/bard/ai/localContext');
    return { ...actual, ensureMeasuredContext: jest.fn() };
});

import { wipeDatabase } from '../../../src/db/maintenance';
import { localModelContextRepository } from '../../../src/db';
import { ensureMeasuredContext } from '../../../src/bard/ai/localContext';
import {
    hasMeasuredContext,
    LocalContextUnmeasuredError,
    resolveAgentNumCtx,
} from '../../../src/bard/ai/resolver';

const NODE = 'http://pc-del-tavolo:11434';
const MODEL = 'qwen36-moe-q4kxl:latest';
const measure = ensureMeasuredContext as jest.MockedFunction<typeof ensureMeasuredContext>;

beforeEach(() => {
    wipeDatabase();
    measure.mockReset();
    delete process.env.AGENTIC_OLLAMA_NUM_CTX;
    process.env.AGENTIC_LOCAL_CONTEXT_PROBE = 'true';
    // The architectural ceiling comes from the node; nothing here is a real one.
    global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ model_info: { 'qwen3.context_length': 262144 } }),
        text: async () => '{}',
    }) as unknown as typeof fetch;
});

function record(usable: number): void {
    localModelContextRepository.save({
        node_key: NODE,
        model: MODEL,
        usable_context: usable,
        architectural_context: usable,
        ollama_version: null,
        source: 'ladder',
    });
}

it('measures on the first ask instead of failing on the absence of a measurement', async () => {
    measure.mockImplementation(async () => { record(262144); return 262144; });

    await expect(resolveAgentNumCtx(MODEL, `${NODE}/v1`)).resolves.toBe(262144);
    expect(measure).toHaveBeenCalledTimes(1);
});

it('still fails loudly when the climb finds nothing: 32k invented here chunks transcripts nobody asked to chunk', async () => {
    measure.mockResolvedValue(0);

    await expect(resolveAgentNumCtx(MODEL, `${NODE}/v1`)).rejects.toThrow(LocalContextUnmeasuredError);
});

it('does not climb a second time for a caller that has just climbed', async () => {
    await expect(resolveAgentNumCtx(MODEL, `${NODE}/v1`, undefined, { measureOnMiss: false }))
        .rejects.toThrow(LocalContextUnmeasuredError);
    expect(measure).not.toHaveBeenCalled();
});

/**
 * The unload before a phase exists to clear the card for a measurement. On a
 * pair already in the table no measurement runs, so it threw away the very model
 * the next line loads again — twenty gigabytes, twice in one session.
 */
it('knows when there is nothing left to measure, which is when the unload is pure cost', () => {
    expect(hasMeasuredContext(MODEL, `${NODE}/v1`)).toBe(false);

    record(262144);

    expect(hasMeasuredContext(MODEL, `${NODE}/v1`)).toBe(true);
});
