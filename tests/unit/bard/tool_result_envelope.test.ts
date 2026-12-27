import { toolResultEnvelope } from '../../../src/bard/agent/runtime';

/**
 * A tool's answer reaches the model in one shape, whole.
 *
 * Two things used to happen and both were wrong. The answer was cut to 4000 characters chosen
 * against nothing — on a 262k window that dropped nine results out of ten the model had room for —
 * and the envelope changed with the size: a bare array when it fitted, `{results, omitted}` when it
 * did not, so the same question answered in two different forms depending on how much came back.
 */

const parse = (content: string) => JSON.parse(content);

describe('toolResultEnvelope', () => {
    it('wraps every answer in the same envelope', () => {
        const { content, count } = toolResultEnvelope([{ name: 'Tabita' }]);
        expect(parse(content)).toEqual({ count: 1, results: [{ name: 'Tabita' }] });
        expect(count).toBe(1);
    });

    it('gives a single record the same shape as a list', () => {
        expect(parse(toolResultEnvelope({ match: true, canonical: 'Tabita' }).content))
            .toEqual({ count: 1, results: [{ match: true, canonical: 'Tabita' }] });
    });

    it('survives an empty answer, which is a real answer', () => {
        expect(parse(toolResultEnvelope([]).content)).toEqual({ count: 0, results: [] });
        expect(parse(toolResultEnvelope(null).content)).toEqual({ count: 0, results: [] });
    });

    it('never cuts: a long scene arrives as a long scene', () => {
        const rows = Array.from({ length: 40 }, (_, i) => ({ id: `session-${i}`, content: 'x'.repeat(2200) }));
        const parsed = parse(toolResultEnvelope(rows).content);
        expect(parsed.count).toBe(40);
        expect(parsed.results.every((r: any) => r.content.length === 2200)).toBe(true);
    });
});

/**
 * A ceiling on one answer, because there was none.
 *
 * Ollama defaults `num_predict` to -1: generate until the context is full. A model in a repetition
 * loop therefore does not fail, it *works* — session 17's analyst emitted 151,000 tokens over 71
 * minutes and was still going, against a real answer of about 20,000, and nothing in the log said
 * anything was wrong.
 */
