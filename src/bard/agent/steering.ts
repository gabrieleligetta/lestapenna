/**
 * What the loop says back to the model when a turn goes wrong.
 *
 * These are prompt, not log: every one of them is pushed into the conversation
 * as a `user` turn (or as a tool result) and read by the model. They belong to
 * the same canonical-English rule as `bard/prompts.ts` — the instruction
 * language is one language for every provider, and the *output* language is
 * imposed separately with `aiOutputDirective(locale)`. They used to be Italian,
 * which meant a Spanish table's agent turn carried an English system prompt, an
 * Italian correction and a Spanish transcript at once.
 *
 * They live here because there were four copies of them — `runtime.ts`,
 * `geminiNative.ts`, `geminiInteractions.ts`, `anthropicNative.ts` — and four
 * copies of a sentence drift: the three native transports asked for «valid JSON,
 * no markdown» while `runtime.ts` had learned to also name trailing commas and
 * `+5`, because those are what models actually emit. One constant means the next
 * thing we learn is learned once.
 */

/** The turn's tool budget is spent; sent as the result of a call that was not run. */
export const TOOL_BUDGET_SPENT = 'The tool budget for this turn is spent.';

/** A call to a tool this agent was never given. */
export function unknownTool(name?: string): string {
    return name
        ? `Tool not allowed or not found: ${name}`
        : 'Tool not allowed or not found.';
}

/** The budget is spent but the model kept asking: close it out with what it has. */
export const ENOUGH_TOOLS =
    'You have used enough tools. Now return only the final valid JSON, using the evidence you gathered.';

/**
 * The answer was not parseable JSON.
 *
 * Names the three failures that actually occur, rather than only "no markdown":
 * fenced blocks, a trailing comma, and a signed number (`+5`, which is not JSON).
 */
export const JSON_ONLY =
    'The final answer must be strictly valid JSON: no markdown, no trailing commas, '
    + 'no numbers with a leading + (write 5, not +5). Try again, returning JSON only.';

/** Top-level keys the output schema requires and the answer did not carry. */
export function missingSchemaKeys(missing: string[]): string {
    return `Your answer does not contain ${missing.map(key => `"${key}"`).join(', ')}, `
        + 'which the schema requires at the top level. Answer again with the same content '
        + 'under those keys, without inventing others.';
}

/** The gate that requires evidence before an answer. */
export const TOOL_REQUIRED_FIRST =
    'Before the final JSON you must use at least one native tool to gather evidence.';

/** Same gate, on an answer that already arrived. */
export const FINAL_WITHOUT_TOOLS =
    'You produced the final JSON without using any tool. Use at least one native tool first, '
    + 'then return the final JSON.';

/** Specific tools this agent is required to have called. */
export function missingRequiredTools(missing: string[]): string {
    return `Before the final JSON you must use these missing native tools: ${missing.join(', ')}.`;
}

/** The answer parsed and passed the gates, but `validateAgentOutputContent` found holes. */
export function incompleteAnswer(issues: string[]): string {
    return `The final answer is incomplete:\n- ${issues.join('\n- ')}\n`
        + 'Fix only the points listed, leaving the rest of the answer unchanged.';
}

/** Neither a well-formed tool request nor a final answer. */
export const INVALID_ACTION =
    'Invalid action. Use native tool calling, or return the final JSON directly.';
