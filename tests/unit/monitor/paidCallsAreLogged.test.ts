/**
 * Every place that spends the table's money has to be a place someone looked at.
 *
 * This is not a correctness test — it cannot tell a right cost from a wrong one. It exists for a
 * failure no other test can see: a paid operation that records **nothing at all**. On 23-08-2026
 * `caches.create` was added and billed at the full input rate, and the ledger never mentioned it;
 * the session read a third cheaper than it was, and it took a hand audit of real numbers to find.
 * An arithmetic test cannot catch a row that does not exist. This can.
 *
 * So the rule is deliberately dumb: find every direct call into a provider SDK, and require that
 * the file it lives in appears below with a written reason. Adding a provider call costs one line
 * here. Forgetting to think about its cost costs a red test.
 *
 * On a BYOK product the number we print lands on someone else's card, so "we forgot to record it"
 * and "we recorded it wrong" are the same kind of failure.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The shapes that reach a provider and cost money. `sendMessage` is the Gemini chat transport. */
const PAID_CALL = /\.(models\.generateContent|models\.generateImages|messages\.create|chat\.completions\.create|embeddings\.create|caches\.create|images\.generate|images\.edit|sendMessage)\(/;

/**
 * Reviewed, with why. Three legitimate answers: this file logs, its caller logs, or the call is
 * not a billable unit of work.
 */
const REVIEWED: Record<string, string> = {
    'bard/llm/generate.ts': 'logs here, unless the caller declared costLoggedByCaller',
    'bard/geminiNativeGenerate.ts': 'transport for generate.ts, which logs',
    'bard/anthropicNativeGenerate.ts': 'transport for generate.ts, which logs',
    'bard/geminiNativeTranscribe.ts': 'returns usage; workers/scriba.ts logs it',
    'bard/llm/embeddings.ts': 'logs via its own logUsage',
    'bard/llm/image.ts': 'logs per image, priced per picture rather than per token',
    'bard/agent/runtime.ts': 'accumulates into AgentUsage; the call site logs the run once',
    'bard/agent/geminiNative.ts': 'accumulates into AgentUsage; the call site logs the run once',
    'bard/agent/anthropicNative.ts': 'accumulates into AgentUsage; the call site logs the run once',
    'bard/ai/geminiCache.ts': 'logs cache-create at full input rate and cache-storage by the hour',
    'bard/ai/providerFactory.ts': 'one-token probe to see whether a key is accepted, not work',
    'reporter/generator.ts': 'logs the summary phase itself',
};

function walk(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
}

describe('every provider call is a call someone priced', () => {
    const root = path.join(__dirname, '..', '..', '..', 'src');
    const callers = walk(root)
        .filter(file => PAID_CALL.test(fs.readFileSync(file, 'utf8')))
        .map(file => path.relative(root, file).split(path.sep).join('/'))
        .sort();

    it('finds the provider calls at all, so an empty pass cannot look like a green one', () => {
        expect(callers.length).toBeGreaterThan(5);
    });

    it('has a written reason for every file that reaches a provider', () => {
        const unreviewed = callers.filter(file => !(file in REVIEWED));
        expect(unreviewed).toEqual([]);
    });

    it('lists nothing that has stopped calling a provider', () => {
        const stale = Object.keys(REVIEWED).filter(file => !callers.includes(file));
        expect(stale).toEqual([]);
    });
});
