/**
 * The rule that keeps an agent run from starving itself.
 *
 * Measured against a real campaign: the analyst on gemini-3.1-pro exhausted all
 * four of its turns and returned nothing at all on two sessions out of three,
 * because a spent tool budget was communicated as a sentence in the prompt while
 * the function declarations stayed on offer. The model kept calling them, got an
 * error per call, and lost a turn per round. Flash, which calls one tool and
 * answers, never hit it — so the failure looked like a model quality difference
 * and was not one.
 *
 * The last case here is the one that matters most: `budgetSpent` has to outrank
 * `requireToolUse`, or a run configured with both deadlocks by construction.
 */

import { mustLeaveCache, toolOfferFor } from '../../../src/bard/agent/toolBudget';

describe('toolOfferFor', () => {
    it('forces a call on the first turn when the caller requires tool use', () => {
        expect(toolOfferFor({ budgetSpent: false, usedTool: false, requireToolUse: true })).toBe('forced');
    });

    it('leaves the choice to the model once a tool has run', () => {
        expect(toolOfferFor({ budgetSpent: false, usedTool: true, requireToolUse: true })).toBe('optional');
    });

    it('leaves the choice to the model when tool use was never required', () => {
        expect(toolOfferFor({ budgetSpent: false, usedTool: false, requireToolUse: false })).toBe('optional');
    });

    it('forbids calling once the budget is spent', () => {
        expect(toolOfferFor({ budgetSpent: true, usedTool: true, requireToolUse: false })).toBe('forbidden');
    });

    it('forbids calling even when tool use is required and none has run yet', () => {
        // Otherwise the loop demands a call it has no budget to satisfy, every
        // turn, until maxTurns — returning no answer at all.
        expect(toolOfferFor({ budgetSpent: true, usedTool: false, requireToolUse: true })).toBe('forbidden');
    });
});

describe('a spent budget does not cost the cache by itself', () => {
    // Leaving the cache makes every remaining turn pay the whole transcript again: on session 22
    // that was about 70% of the analyst's input, for a model that had simply stopped calling tools.
    it('keeps the cache when the budget is spent and the model has not called past it', () => {
        expect(mustLeaveCache('forbidden', false)).toBe(false);
    });

    it('gives it up once the model calls a tool past the budget', () => {
        expect(mustLeaveCache('forbidden', true)).toBe(true);
    });

    it('never leaves it while tools are still on offer', () => {
        expect(mustLeaveCache('optional', true)).toBe(false);
        expect(mustLeaveCache('forced', true)).toBe(false);
    });
});
