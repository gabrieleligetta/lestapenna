import {
    alignmentWeightForLabel,
    computeAggregatedAlignmentScore,
    computeGroupAlignmentScore,
    getEthicalAlignment,
    getMoralAlignment,
} from '../../../src/utils/alignmentUtils';

describe('computeAggregatedAlignmentScore', () => {
    it('returns 0 for an empty list', () => {
        expect(computeAggregatedAlignmentScore([])).toBe(0);
    });

    it('returns 0 when all weights are zero (e.g. only FIRST_APPEARANCE/BACKGROUND events)', () => {
        expect(computeAggregatedAlignmentScore([0, 0, 0])).toBe(0);
    });

    it('is not moved by zero-weight events: an event without a choice says nothing', () => {
        expect(computeAggregatedAlignmentScore([0, -8, 0])).toBe(computeAggregatedAlignmentScore([-8]));
    });

    // The flaw of the average it replaced: on production an NPC with seven good acts read NEUTRAL,
    // because each small good deed pulled the average down.
    it('rises with every good act and falls with every bad one, however small', () => {
        const great = [6, 5];
        expect(computeAggregatedAlignmentScore([...great, 1])).toBeGreaterThan(computeAggregatedAlignmentScore(great));
        expect(computeAggregatedAlignmentScore([...great, -1])).toBeLessThan(computeAggregatedAlignmentScore(great));
        expect(getMoralAlignment(computeAggregatedAlignmentScore([2, 3, 2, 3, 2, 3, 1]))).toBe('GOOD');
    });

    it('sums under a soft ceiling: 100 · tanh(Σ / 15)', () => {
        expect(computeAggregatedAlignmentScore([-4, -4])).toBe(-49);
        expect(computeAggregatedAlignmentScore([5, -5])).toBe(0);
        expect(computeAggregatedAlignmentScore([10, 12])).toBe(90);
    });

    it('stays within -100..100 however long the history', () => {
        expect(computeAggregatedAlignmentScore(Array(50).fill(-10))).toBe(-100);
        expect(computeAggregatedAlignmentScore(Array(50).fill(10))).toBe(100);
    });

    it('crosses a threshold with a lone ±4, not with a lone ±3', () => {
        expect(getMoralAlignment(computeAggregatedAlignmentScore([-4]))).toBe('EVIL');
        expect(getMoralAlignment(computeAggregatedAlignmentScore([-3]))).toBe('NEUTRAL');
        expect(getEthicalAlignment(computeAggregatedAlignmentScore([4]))).toBe('LAWFUL');
    });
});

// Factions and the party: the typical conduct of the group, not the accumulation.
describe('computeGroupAlignmentScore', () => {
    it('averages the nonzero weights × 10, so the number of members does not make a faction extreme', () => {
        expect(computeGroupAlignmentScore([4, 4, 4, 4, 4, 4, 4, 4])).toBe(computeGroupAlignmentScore([4]));
        expect(computeGroupAlignmentScore([0, -8, 0])).toBe(-80);
        expect(computeGroupAlignmentScore([5, -5])).toBe(0);
        expect(computeGroupAlignmentScore([])).toBe(0);
    });

    it('clamps to -100..100', () => {
        expect(computeGroupAlignmentScore([-25])).toBe(-100);
    });

    it('reads a lone seeded label back as that label (only factions are seeded)', () => {
        expect(getMoralAlignment(computeGroupAlignmentScore([alignmentWeightForLabel('GOOD')]))).toBe('GOOD');
        expect(getEthicalAlignment(computeGroupAlignmentScore([alignmentWeightForLabel('CHAOTIC')]))).toBe('CHAOTIC');
    });
});
