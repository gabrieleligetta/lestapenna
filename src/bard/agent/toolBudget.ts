/**
 * Whether an agent turn may call tools.
 *
 * The three loops (Gemini native, Anthropic native, OpenAI-compat) each express
 * this in their own provider's vocabulary — `FunctionCallingConfigMode`,
 * `tool_choice`, dropping the `tools` array — but the decision itself is one rule,
 * and it used to be written out twice and forgotten once. The forgetting is what
 * this file exists to stop: leaving the tools on offer after the budget is spent
 * turns "you have used enough tools" into advice, and a model that keeps taking
 * it collects an error per call and loses a turn per round. A thorough model could
 * spend every turn it had and return nothing at all.
 */
export type ToolOffer =
    /** Tool use is required this turn: the model must call something. */
    | 'forced'
    /** The model chooses. */
    | 'optional'
    /** The budget is spent: calling is not available, only the final answer is. */
    | 'forbidden';

export function toolOfferFor(state: {
    /** True once toolCallCount has reached maxToolCalls. */
    budgetSpent: boolean;
    /** True once at least one tool has actually run. */
    usedTool: boolean;
    requireToolUse?: boolean;
}): ToolOffer {
    // Checked first on purpose: an exhausted budget outranks `requireToolUse`.
    // The opposite order deadlocks a run configured with both — the loop would
    // demand a call it has no budget to satisfy, every turn, until maxTurns.
    if (state.budgetSpent) return 'forbidden';
    if (state.requireToolUse && !state.usedTool) return 'forced';
    return 'optional';
}

/**
 * Whether a cache-backed turn has to give its cache up.
 *
 * A Gemini cache freezes the tool mode at AUTO, so `forbidden` cannot be said while cached — the
 * only way to take the tools away is to leave the cache, and from then on every turn pays the whole
 * prefix at full price. That used to happen the moment the budget ran out, which is exactly before
 * the most expensive turns: on session 22 the two turns after it were about 70% of the analyst's
 * input. So the cache is kept, the model is told the budget is spent (`ENOUGH_TOOLS`), and it is
 * given up only once the model has actually called a tool past the budget — the case the guard
 * exists for, a model re-calling tools it has no budget for until it runs out of turns.
 */
export function mustLeaveCache(offer: ToolOffer, calledPastBudget: boolean): boolean {
    return offer === 'forbidden' && calledPastBudget;
}
