import { normalizeAnalystOutput } from '../../../src/bard/summary/analyst';

/**
 * The Analyst's answer survives four whitelists on its way to the database, and every one
 * of them lists its fields by hand: the normaliser here, the per-act aggregator, the
 * finaliser and the cached-answer path. A field the prompt and the schema both ask for is
 * still dropped in silence by any one of them that has not heard of it — which is exactly
 * what happened to `scenes` the day it was added, and what these assert cannot happen
 * again without a red test.
 */
describe('the analyst answer carries the scenes', () => {
    it('keeps the scenes the model reported, with their minutes', () => {
        const out = normalizeAnalystOutput({
            scenes: [
                { atMinute: 0, title: 'La trattativa' },
                { atMinute: 47, title: 'Lo scontro nel corridoio' },
            ],
        });

        expect(out.scenes).toEqual([
            { atMinute: 0, title: 'La trattativa' },
            { atMinute: 47, title: 'Lo scontro nel corridoio' },
        ]);
    });

    it('drops a scene with no name, because a heading needs something to show', () => {
        const out = normalizeAnalystOutput({
            scenes: [{ atMinute: 0, title: '   ' }, { atMinute: 10, title: 'Il risveglio' }],
        });

        expect(out.scenes).toEqual([{ atMinute: 10, title: 'Il risveglio' }]);
    });

    it('keeps a scene the model would not place, rather than inventing a minute', () => {
        const out = normalizeAnalystOutput({ scenes: [{ title: 'Senza ora' }] });

        expect(out.scenes).toEqual([{ atMinute: undefined, title: 'Senza ora' }]);
    });

    it('answers with an empty list when the model said nothing about scenes', () => {
        expect(normalizeAnalystOutput({}).scenes).toEqual([]);
        expect(normalizeAnalystOutput({ scenes: 'non è una lista' }).scenes).toEqual([]);
    });

    it('leaves the travel alone: the two cuts do not feed each other', () => {
        const out = normalizeAnalystOutput({
            travel_sequence: [{ macro: 'Pestum', micro: 'Nosocomio', atMinute: 0 }],
            scenes: [{ atMinute: 30, title: 'La discesa' }],
        });

        expect(out.travel_sequence).toHaveLength(1);
        expect(out.scenes).toHaveLength(1);
        expect(out.travel_sequence[0].atMinute).toBe(0);
    });
});
