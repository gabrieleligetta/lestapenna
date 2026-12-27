/**
 * Programmatic Tool Calling: the model writes ONE script instead of emitting JSON tool calls.
 *
 * The JSON loop in `runtime.ts` pays a full inference turn per link of the chain, and every raw
 * tool result lands back in the window whether the model needed it or not. Here the same tools are
 * compiled into typed stub declarations, handed to the model as source, and the model answers with
 * a single async JavaScript program that calls them — loops, filters and `Promise.all` included —
 * executed once in a `node:vm` context. One turn, one script, whatever fan-out the task wants.
 *
 * The evidence and its limits (arXiv:2608.06370, *The Bitter Lesson of Tool Calling*): programmatic
 * tool calling matches or beats JSON on 11 of 14 models, 13 of 14 under parallel fan-out, and takes
 * roughly half the wall clock on chaining — but on the paper's own macro average across all 14 it
 * is *behind*, 77.0 against 78.6, and its token cost only crosses over above ~26 registered tools.
 * The largest tool set here has 18. So this is a **second flow, not a replacement**: `json` stays
 * the default and this runs only where a table asks for it (`agentToolCallingMode`).
 *
 * The paper's dominant failure mode is not orchestration — the models pick the right tools in the
 * right order — it is emitting the two characters `\` and `n` where a real newline belongs, which
 * kills the script before a single tool runs and costs three models 20-27 points. That class of
 * model is exactly what runs on a table's local Ollama node, so it is handled twice: repaired
 * before execution when the whole script arrived on one line, and otherwise fed back as an error
 * for the model to fix within its existing turn budget.
 */

import vm from 'node:vm';
import type { AgentRunOptions, AgentRunResult, AgentTool, CodeAgentCheckpoint } from './runtime';
import {
    addAgentUsage,
    agentCheckpointFromError,
    attachAgentCheckpoint,
    attachAgentUsage,
    missingRequiredPaths,
    newAgentUsage,
    toolResultEnvelope,
    validateAgentOutputContent,
} from './runtime';
import { generateText } from '../llm/generate';
import { safeJsonParse } from '../helpers';

/**
 * The synchronous slice of the script — a `while (true)` between two awaits.
 *
 * `vm`'s own timeout only covers synchronous execution: it cannot interrupt a script parked on an
 * await, which is where a script that calls tools spends nearly all of its time. So it bounds the
 * runaway loop and `WALL_MS` below bounds everything else.
 */
const SYNC_TIMEOUT_MS = 30_000;

/** The whole run, awaits included. Generous: one script may legitimately make many tool calls. */
const WALL_MS = parseInt(process.env.AGENTIC_CODE_WALL_MS || '300000', 10);

/**
 * The stub module the model programs against.
 *
 * Every `AgentTool.parameters` value is a string (see the `AgentTool` contract), so the stub is a
 * mechanical rendering of what the JSON schema builders in `runtime.ts`/`geminiNative.ts`/
 * `anthropicNative.ts` already produce — same names, same descriptions, same return envelope the
 * JSON loop puts in its `role:'tool'` messages. The model sees one interface in both flows.
 */
export function buildToolStubs(tools: AgentTool[]): string {
    return tools.map(tool => {
        const params = Object.entries(tool.parameters)
            .map(([name, description]) => `${name}: string /* ${description} */`)
            .join('; ');
        return `/** ${tool.description} */\ndeclare function ${tool.name}(args: { ${params} }): Promise<{ count: number; results: any[] }>;`;
    }).join('\n\n');
}

/**
 * A JSON schema as the TypeScript type a model reads in a stub: required keys plain, optional ones
 * with `?`, enums as unions.
 */
export function schemaToTs(schema: any, indent = ''): string {
    if (!schema || typeof schema !== 'object') return 'any';
    if (Array.isArray(schema.enum)) return schema.enum.map((value: unknown) => JSON.stringify(value)).join(' | ');
    const type = Array.isArray(schema.type) ? schema.type.find((t: string) => t !== 'null') : schema.type;
    if (type === 'array') return `Array<${schemaToTs(schema.items, indent)}>`;
    if (type === 'object' || schema.properties) {
        const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
        const inner = `${indent}    `;
        const fields = Object.entries(schema.properties ?? {})
            .map(([key, value]) => `${inner}${key}${required.has(key) ? '' : '?'}: ${schemaToTs(value, inner)};`);
        return fields.length ? `{\n${fields.join('\n')}\n${indent}}` : 'Record<string, any>';
    }
    if (type === 'integer') return 'number';
    return type || 'any';
}

/**
 * `answer` as a stub like the tools, typed from the run's `outputSchema`.
 *
 * The tools were declared and `answer` was not: the model learnt the shape of its result only from
 * the task's prose, and the schema was checked after the fact. On the session 22 replay that was
 * four failed attempts out of five phases — a missing `faction_affiliations`, `coverage_verdicts`
 * for `verdicts`, `evaluations` for `decisions` — each one a whole script written again at output
 * price. Declared with the task, the shape is in front of the model before it writes a line.
 */
export function answerStub(outputSchema: unknown): string {
    const shape = outputSchema ? schemaToTs(outputSchema) : 'any';
    return `/** Call exactly once, at the end, with the finished result. Its shape is checked. */\ndeclare function answer(result: ${shape}): void;`;
}

const SCRIPT_INSTRUCTIONS = `## HOW TO ANSWER

Do not emit tool calls. Write ONE JavaScript program that gathers what you need and produces the
final answer. It runs in an async context, so you may use \`await\` at the top level.

The task — below, or in an earlier message of this conversation — may separately say "answer ONLY
with valid JSON" or show a JSON schema to fill in.
That describes what to pass to \`answer(...)\`, not the shape of your reply. Your reply is always
the JS program described here — never bare JSON, and never that JSON wrapped in a \`\`\`json
fence. A reply that is just the filled-in schema, with no \`answer(...)\` call around it, is not
a program and will fail.

Available functions (already defined — do not redeclare or import them):

%STUBS%

Rules:
- Reply with a single \`\`\`js code block and nothing else. No prose before or after it.
- Use REAL newlines between statements. Never write the two characters \\ and n as a line break:
  the script is parsed as source and that is a syntax error.
- \`answer\` is the function that returns your result. Do NOT declare a variable with that name:
  \`const answer = {...}\` shadows it, and the program then fails either with "answer is not a
  function" or by finishing having returned nothing. Name your object anything else — \`result\`.
- Call \`answer(obj)\` exactly once, at the end, with the **finished** result the task asks for —
  not the raw tool results you collected. Reading, judging and extracting are your job; the tools
  only fill the gaps. A program that gathers four lookups and hands them back has done nothing.
- Material already present in this conversation is yours to read directly. Do not write code to go
  and fetch what you can already see.
- This does not make tools optional: when the task requires grounding (it will say so), a script
  with zero tool calls is rejected before its content is even read, no matter how correct that
  content is. The transcript is for reading events; the tools are for the registry — existing IDs,
  open quests, known entities — that the transcript alone cannot tell you. Call at least one before
  \`answer(...)\`.
- Independent lookups should run together: \`const [a, b] = await Promise.all([...])\`.
- Every tool returns \`{ count, results }\`. \`count === 0\` means it found nothing — do not invent
  a value to fill the gap, leave the field out.
- You may loop, filter and compare in memory. That is the point of this interface.
- Never write \`...\` as a placeholder for a value you have not filled in yet — bare inside an
  object or array literal it is not valid JavaScript (\`{ ... }\` throws \`Unexpected token '}'\`)
  and the whole script fails. Every field in the object passed to \`answer(...)\` needs its actual,
  finished value; there is no shorthand for "fill this in later".
- If you draft the answer's content while reasoning — deciding field by field what each entity's
  entry should say — that draft is invisible to the caller. Only the \`\`\`js code block you reply
  with is read. Transcribe what you worked out into the actual script and call \`answer(...)\` with
  it; reasoning that never becomes code produces nothing.

## EXAMPLE SHAPE

Every reply looks like this — a tool call before the result, never a result on its own:

\`\`\`js
const overview = await get_transcript_overview({});
// ...read the conversation above, call whatever else you need, then build the result...
const result = { /* the fields this task's schema asks for */ };
answer(result);
\`\`\`

Even when you are confident of the answer already, open with a tool call anyway — a script that
starts with \`answer(\` or \`const result = {\` and nothing before it is the exact shape that gets
rejected.`;

/**
 * A bare-bones alternative to SCRIPT_INSTRUCTIONS, for testing whether the long rule list is
 * itself the problem rather than the fix — CODEMODE_MINIMAL_INSTRUCTIONS=true swaps it in. Not
 * wired into any default: SCRIPT_INSTRUCTIONS carries the fixes for failures already measured on
 * Qwen in production (see its own history), and this must not touch that path.
 */
const MINIMAL_SCRIPT_INSTRUCTIONS = `## HOW TO ANSWER

Write ONE JavaScript program (an \`async\` context, top-level \`await\` is fine) that gathers what
you need and calls \`answer(obj)\` with the finished result. Reply with a single \`\`\`js code block,
nothing else.

Available functions (already defined):

%STUBS%`;

/**
 * The script inside the model's reply. Tolerant: a bare program with no fence is still a program.
 *
 * The language tag is matched generously — including \`json\`, which SCRIPT_INSTRUCTIONS now
 * warns against but a model still slips into on a cold first attempt — because the alternative is
 * worse: an unrecognized tag left the whole fenced reply, backticks included, as "the code", and
 * that stray \`\`\` soup is what produced \`"" is not a function\` (see \`executeScript\`'s JSON
 * short-circuit for the other half of that fix). Stripping the fence here is what lets that
 * short-circuit actually see the JSON underneath instead of three backticks and the word "json".
 */
export function extractScript(content: string): string {
    const blocks = [...content.matchAll(/```[a-zA-Z]*\s*\n([\s\S]*?)```/g)].map(m => m[1]);
    // A model that ignores "reply with a single block" typically writes a short exploratory
    // snippet first and the real, complete script later in the same reply — seen live: a 2-line
    // fragment with no `answer(` call executed instead of the ~40k-char block that followed it and
    // did call it. Picking the first match (the original behaviour) silently runs the wrong one
    // whenever this happens. Prefer whichever block actually calls answer(; last one wins if
    // several do, on the same "the final draft is the real one" logic; otherwise fall back to the
    // last block, then to the raw content for a bare, unfenced reply.
    const withAnswer = blocks.filter(b => /\banswer\s*\(/.test(b));
    const code = (withAnswer.length ? withAnswer[withAnswer.length - 1]
        : blocks.length ? blocks[blocks.length - 1]
        : content).trim();
    return repairEscapedNewlines(code);
}

/**
 * The paper's number one failure, undone in two lines.
 *
 * Three of its 14 models emitted whole multi-line programs as a single line with `\n` typed out as
 * two characters, and every entry needing more than one line scored zero. The signature is
 * unmistakable — no real newline anywhere, several escaped ones — and it cannot collide with a
 * legitimate `"\n"` inside a string literal of a normally formatted script, because that script
 * has real newlines of its own.
 */
export function repairEscapedNewlines(code: string): string {
    if (code.includes('\n') || !code.includes('\\n')) return code;
    return code.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
}

/**
 * The sandbox.
 *
 * The context is built from an explicit allow-list, so `require`, `process`, `fetch`, `Buffer`,
 * `globalThis` and the timers are simply absent rather than removed — a script that reaches for one
 * gets a ReferenceError, which comes back as a retry, not as an escape.
 *
 * ponytail: `node:vm` is not a security boundary — a determined prototype-chain escape is possible.
 * The code is written by the table's own model and runs in the process that already executes that
 * table's DB queries, so the threat it defends against is a confused script, not a hostile one.
 * If real isolation is ever needed: a child process speaking JSON-RPC per tool call, or isolated-vm.
 */
async function executeScript(
    code: string,
    tools: AgentTool[],
    name: string,
    maxToolCalls: number | undefined
): Promise<{ output: any; calls: number; usedTools: Set<string> }> {
    // A reply that is the filled-in schema with no `answer(...)` around it — the failure
    // SCRIPT_INSTRUCTIONS now names directly — is not a program to run, it is already the answer.
    // Feeding it to the vm as JS is what produced `"" is not a function` and `Unexpected token
    // ':'`: the stray braces/colons parse as a chain of template literals and labeled statements,
    // neither of which is the syntax error the model can actually act on. Recognizing the shape
    // here instead lets the normal `requireToolUse` gate reject it as "answered without calling a
    // tool" — the same message a JS script gets for the same mistake, and one the retry can fix.
    const trimmed = code.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = safeJsonParse(trimmed);
        if (parsed !== undefined && parsed !== null) {
            return { output: parsed, calls: 0, usedTools: new Set() };
        }
    }

    let toolCallCount = 0;
    /** Which tools the script actually reached, so `requiredTools` can be checked like the JSON loop does. */
    const usedTools = new Set<string>();
    let answered: any;
    let hasAnswered = false;

    const toolFunctions: Record<string, (args: any) => Promise<any>> = {};
    for (const tool of tools) {
        toolFunctions[tool.name] = async (args: Record<string, any> = {}) => {
            if (maxToolCalls && toolCallCount >= maxToolCalls) {
                // Returned, not thrown — same choice the JSON loop makes at runtime.ts:405. A
                // script that gets an exception here dies with everything it had already gathered;
                // one that gets an object carries on and answers with what it has.
                return { count: 0, results: [], error: 'Tool call budget exhausted for this run.' };
            }
            toolCallCount++;
            usedTools.add(tool.name);
            console.log(`[CodeAgent:${name}] 🔧 tool_call ${tool.name} ${JSON.stringify(args).substring(0, 500)}`);
            try {
                const { content, count } = toolResultEnvelope(await tool.run(args));
                // The preview earns its place for the same reason as in the JSON loop: a tool that
                // fails does not throw, it answers `[]`, and without this the only trace is a
                // `2 chars` sliding past in the log.
                console.log(`[CodeAgent:${name}] ✅ tool_result ${tool.name} ${count} risultati, ${content.length} chars ${content.substring(0, 300)}`);
                return JSON.parse(content);
            } catch (error: any) {
                console.warn(`[CodeAgent:${name}] ⚠️ tool_error ${tool.name}: ${error?.message || String(error)}`);
                return { count: 0, results: [], error: error?.message || String(error) };
            }
        };
    }

    const context = vm.createContext({
        ...toolFunctions,
        answer: (value: any) => { answered = value; hasAnswered = true; },
        console: { log: (...args: any[]) => console.log(`[CodeAgent:${name}] 📝`, ...args) },
        JSON, Math, Promise, Array, Object, String, Number, Boolean, Date, RegExp, Error,
        parseInt, parseFloat, isNaN
    });

    // The IIFE gives the script its async context and, with it, two more ways to answer than
    // `answer({...})`, because a model that means the same thing should not lose its work over the
    // spelling of the exit.
    //
    // A model that ends on `return {...}` is saying the same thing. And a model that names its
    // result `answer` — the most natural name in the domain, and one this sandbox took first —
    // shadows the function with an object. That single mistake produces both of code mode's
    // recurring failures: "answer is not a function" if it then calls it, and "finished without
    // calling answer()" if it does not. The tail below recovers the second, which is the silent
    // one; the first throws before reaching it and comes back as a retry with a legible message.
    //
    // It cannot misfire on a correct script: there `answer` is still the function, and a `typeof`
    // check on a function returns early to nothing.
    const salvageShadowedAnswer = `\n;try { if (typeof answer === 'object' && answer !== null) return answer; } catch (e) {}\n`;
    const script = new vm.Script(`(async () => {\n${code}${salvageShadowedAnswer}})()`);
    let timer: NodeJS.Timeout | undefined;
    try {
        const returned = await Promise.race([
            script.runInContext(context, { timeout: SYNC_TIMEOUT_MS }),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Script exceeded ${WALL_MS}ms`)), WALL_MS);
            })
        ]);
        return { output: hasAnswered ? answered : returned, calls: toolCallCount, usedTools };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Same signature and same result shape as `runAgent`, so the two flows are interchangeable at the
 * single dispatch point and no call site knows which one ran.
 *
 * `jsonMode` is unused and `outputSchema` cannot be *enforced* here: the final object is the
 * argument to `answer()` inside a program, so constrained decoding would constrain the program,
 * which is meaningless. But the schema can still be **checked**, and it has to be — on session 2
 * both `-code` arms produced a correct quest analysis and filed it under `quests` where the schema
 * says `decisions`, and with nothing looking, the whole thing was dropped by a normaliser reading
 * a key that was not there. The retry loop below already knows how to hand an error back; a
 * missing top-level key is just another one.
 */
// `process.on('unhandledRejection', ...)` below is a process-wide listener, not a per-call one:
// Node invokes every registered listener for the event regardless of which call's sandboxed
// script actually rejected. Two `runCodeModeAgent` calls in flight at once (plausible in
// production — SESSION_ORCHESTRATION_CONCURRENCY runs several guilds' pipelines side by side)
// would each set their own `strayRejection` from whichever script rejected first, aborting an
// unrelated attempt with a bogus "stray rejection" failure.
// ponytail: serializes all code-mode executions process-wide rather than scoping attribution
// per call (which needs AsyncLocalStorage/vm-realm tracking) — trades code-mode's own
// concurrency for correctness. Upgrade to per-call attribution if code-mode throughput under
// concurrent sessions is ever measured to matter.
let codeModeQueue: Promise<unknown> = Promise.resolve();
export function runCodeModeAgent(options: AgentRunOptions): Promise<AgentRunResult> {
    const run = codeModeQueue.then(() => runCodeModeAgentOnce(options));
    codeModeQueue = run.catch(() => undefined);
    return run;
}

async function runCodeModeAgentOnce(options: AgentRunOptions): Promise<AgentRunResult> {
    const stubs = buildToolStubs(options.tools);
    const instructions = /^(1|true|yes|on)$/i.test(process.env.CODEMODE_MINIMAL_INSTRUCTIONS || '')
        ? MINIMAL_SCRIPT_INSTRUCTIONS
        : SCRIPT_INSTRUCTIONS;
    const system = `${options.systemPrompt}\n\n${instructions.replace('%STUBS%', stubs)}`;
    const route = {
        client: options.client,
        model: options.model,
        provider: options.provider,
        creds: options.creds,
        scope: options.scope,
        temperature: options.temperature,
        contextTokens: options.contextTokens,
    };

    // One generation per phase, so per phase a cache would be created and used once — a loss.
    // Across a session it is three phases reading the same transcript, which is K=3 and well past
    // break-even, so the block is handed to the dispatcher rather than inlined here. Off Gemini,
    // or with the cache off, `generate.ts` puts it straight back in front of the prompt.
    // The answer() stub rides in the message, not in the system prompt: the system prompt is part of
    // a Gemini cache's identity, and a stub that differs per phase split the one shared cache into
    // one per phase — cache creation doubled on the session 22 replay.
    const userPrompt = `${options.userPrompt}\n\n## THE SHAPE OF answer()\n${answerStub(options.outputSchema)}`;
    const resumed = options.checkpoint?.format === 'programmatic-code'
        && options.checkpoint.provider === options.provider
        && options.checkpoint.model === options.model
        ? options.checkpoint
        : null;
    if (resumed?.state === 'complete') {
        return {
            output: resumed.output ?? null,
            transcript: resumed.transcript,
            turns: resumed.turns,
            usage: resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage },
            checkpoint: resumed,
        };
    }

    const transcript: any[] = resumed?.transcript
        ? [...resumed.transcript]
        : [{ role: 'system', content: system }, { role: 'user', content: userPrompt }];
    const usage = resumed
        ? (resumed.usageAccounted ? newAgentUsage(0) : { ...resumed.usage })
        : newAgentUsage(system.length + userPrompt.length + (options.cachedPrefix?.text.length ?? 0));
    let prompt = resumed?.prompt ?? userPrompt;
    let completedTurns = resumed?.turns ?? 0;
    let pendingCode = resumed?.state === 'execute' ? resumed.pendingCode : undefined;
    let pendingContent = resumed?.state === 'execute' ? resumed.pendingContent : undefined;
    let pendingThinking = resumed?.state === 'execute' ? resumed.pendingThinking : undefined;
    let durable: CodeAgentCheckpoint | undefined = resumed ?? undefined;
    const checkpointEnabled = Boolean(options.onCheckpoint || resumed);

    const checkpoint = async (
        state: CodeAgentCheckpoint['state'],
        output?: any,
    ): Promise<CodeAgentCheckpoint | undefined> => {
        if (!checkpointEnabled) return undefined;
        durable = {
            version: 1,
            format: 'programmatic-code',
            provider: options.provider,
            model: options.model,
            state,
            prompt,
            ...(pendingCode !== undefined ? { pendingCode } : {}),
            ...(pendingContent !== undefined ? { pendingContent } : {}),
            ...(pendingThinking !== undefined ? { pendingThinking } : {}),
            ...(state === 'complete' ? { output } : {}),
            transcript: [...transcript],
            turns: completedTurns,
            usage: { ...usage },
            usageAccounted: false,
        };
        try {
            await options.onCheckpoint?.(durable);
        } catch (error) {
            throw attachAgentCheckpoint(error, durable);
        }
        return durable;
    };

    // No ceiling on the script call either: Ollama's default (-1) applies. The two runaways this
    // flow has seen are on the record — session 17's analyst at 151.000 tokens over 71 minutes, and
    // Quest Lifecycle on a first session at 23 minutes and 309.000 characters, both killed by hand —
    // but the ceiling that stopped them counted thinking tokens too, and now that every model here
    // reasons before answering it cut the good answers as readily as the looping ones.

    // A model script commonly writes `array.find(async (x) => ...)` — `.find`/`.filter`/`.map`
    // never await an async callback, so a throw inside one becomes a promise nobody is holding.
    // Node's default is to kill the whole process on an unhandled rejection, and that is exactly
    // what happened live on S01's Quest Lifecycle: `executeScript`'s own try/catch only sees the
    // promise it awaited, so the stray one crashed run-session.ts entirely, well outside any retry.
    // Reset per attempt, so a rejection is credited to whichever attempt was live when it surfaced —
    // approximate, but the alternative (crash) is worse, and a rejection that fires after its
    // attempt has already moved on is simply dropped rather than misfiring on a later one forever.
    let strayRejection: Error | null = null;
    const onUnhandledRejection = (reason: unknown): void => {
        if (!strayRejection) strayRejection = reason instanceof Error ? reason : new Error(String(reason));
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
    // One attempt is the whole point of this flow. The rest exist for the failure the paper
    // measured: a script that does not parse, or one that never answers.
    for (let attempt = 0; attempt < Math.max(1, options.maxTurns); attempt++) {
        strayRejection = null;
        let reply: { content: string; thinking?: string };
        if (pendingCode !== undefined && pendingContent !== undefined) {
            reply = { content: pendingContent, ...(pendingThinking ? { thinking: pendingThinking } : {}) };
        } else {
            const generated = await generateText({
                route,
                label: options.name,
                system,
                prompt,
                ...(options.cachedPrefix ? { cachedPrefix: options.cachedPrefix } : {}),
                temperature: options.temperature ?? 0,
                reasoningEffort: completedTurns > 0
                    ? (options.retryReasoningEffort ?? options.reasoningEffort)
                    : options.reasoningEffort,
                // The agent's cost is reported once, by the call site, from the aggregated usage below
                // — the contract the three JSON loops satisfy by never touching the monitor. Without
                // this every agentic call would be billed twice, and it was: the first PTC run on real
                // material reported $0.3552 against a true $0.2104.
                costLoggedByCaller: true
            });

            addAgentUsage(usage, {
                input: generated.usage.input,
                output: generated.usage.output,
                cached: generated.usage.cached || 0,
            }, generated.content.length);
            transcript.push({ role: 'assistant', content: generated.content });
            completedTurns += 1;
            pendingContent = generated.content;
            pendingThinking = generated.thinking;
            pendingCode = extractScript(generated.content);
            await checkpoint('execute');
            reply = generated;
        }

        const code = pendingCode;
        try {
            const { output, calls, usedTools } = await executeScript(code, options.tools, options.name, options.maxToolCalls);
            if (strayRejection) throw strayRejection;
            if (output === undefined || output === null) {
                throw new Error('The script finished without calling answer() and returned nothing.');
            }
            // `requireToolUse` and `requiredTools` are the caller's way of saying the answer has to be
            // grounded in the world, and until now this flow ignored both — they were enforced only in
            // the JSON loop. So a script that consulted nothing was accepted as an agentic answer,
            // which is the linear pipeline with extra steps. Seen on session 2's Writer and session
            // 3's Analyst, both answering with zero tool calls while the registry and the
            // deterministic candidate list sat there unread.
            //
            // Checked before the schema, which is the order the JSON loop had to be corrected into
            // today: grounding is a property of the answer, the shape is only how it is written down.
            if (options.requireToolUse && calls === 0) {
                throw new Error(
                    'The script answered without calling a single tool. Gather evidence first — the '
                    + 'registry and the transcript tools exist so the answer is grounded — then answer.'
                );
            }
            const missingTools = (options.requiredTools || []).filter(name => !usedTools.has(name));
            if (missingTools.length > 0) {
                throw new Error(
                    `The script never called ${missingTools.map(t => `\`${t}\``).join(', ')}, which this task requires. `
                    + 'Call it and use what it returns before answering.'
                );
            }

            // Code mode cannot constrain the object passed to answer(), so validate required keys
            // recursively before accepting it. This catches both a whole section filed under the
            // wrong top-level name and incomplete array entries such as a quest-lifecycle CREATE
            // without `type`/`description`.
            const parsedOutput = typeof output === 'string' ? safeJsonParse(output) ?? output : output;
            if (options.outputSchema) {
                if (!parsedOutput || typeof parsedOutput !== 'object' || Array.isArray(parsedOutput)) {
                    throw new Error('answer() must return one JSON object matching the output schema.');
                }
                const missing = missingRequiredPaths(options.outputSchema, parsedOutput);
                if (missing.length > 0) {
                    throw new Error(
                        `answer() was given ${JSON.stringify(Object.keys(parsedOutput).slice(0, 6))} but the schema requires `
                        + `${missing.map(k => `"${k}"`).join(', ')}. Add those fields without discarding the evidence already gathered.`
                    );
                }
            }
            // The schema check above validates required-field presence, not content. A placeholder
            // (`narrative: "..."`) satisfies `required: ['title','narrative']` and slips through to
            // become a silent empty summary. `validateAgentOutputContent` (shared with the other
            // three agent paths — see runtime.ts) is the caller's way of saying a field must carry
            // real content and that a schema alone cannot prove: too-short strings via
            // `minFieldLengths`, anything else via `options.outputValidator`.
            const outputIssues = validateAgentOutputContent(options, parsedOutput);
            if (outputIssues.length > 0) {
                throw new Error(
                    'The final answer is internally incomplete:\n- ' + outputIssues.join('\n- ')
                    + '\nThis is a targeted repair, not a new analysis. Copy the previous result, preserve every '
                    + 'unaffected field, correct only the arrays named above from the cited evidence, and return '
                    + 'the complete schema. Start the program directly; do not restart a full transcript review.'
                );
            }
            console.log(`[CodeAgent:${options.name}] ✔️ script eseguito: ${calls} tool call, 1 turno modello.`);
            // A model asked for JSON sometimes hands back the object as a string; both are the
            // same statement, and the JSON loop already accepts both shapes for tool arguments.
            pendingCode = undefined;
            pendingContent = undefined;
            pendingThinking = undefined;
            const complete = await checkpoint('complete', parsedOutput);
            return {
                output: parsedOutput,
                transcript,
                turns: completedTurns,
                usage,
                ...(complete ? { checkpoint: complete } : {}),
            };
        } catch (error: any) {
            // Persistence failures are not script failures. In particular, retrying a completed
            // answer as a "corrected script" would buy another inference for the same result.
            if (agentCheckpointFromError(error)) throw error;
            const message = error?.message || String(error);
            console.warn(`[CodeAgent:${options.name}] ⚠️ tentativo ${attempt + 1}/${options.maxTurns} fallito: ${message}`);
            // Debug-only: this is the one place that can show WHY a script failed rather than just
            // that it did — the reasoning trace and the actual script are otherwise discarded once
            // this catch block returns. Opt-in (own flag, not the streaming diagnostic's) because it
            // can print table transcript content reflected back in the model's own reasoning.
            if (/^(1|true|yes|on)$/i.test(process.env.CODEMODE_LOG_FAILED_ATTEMPTS || '')) {
                if (reply.thinking) {
                    console.warn(`[CodeAgent:${options.name}] 🧠 pensiero (${reply.thinking.length} chars):\n${reply.thinking}`);
                }
                console.warn(`[CodeAgent:${options.name}] 📜 script fallito:\n${code}`);
            }
            // The generic "write a corrected script" line does not stop this specific mistake from
            // recurring — seen live three times in a row on a dense, repetitive schema (many
            // same-shaped objects in one array): the general rule against `...` sits far above in
            // the system prompt and the model reaches for the shorthand again anyway. Call it out
            // by name, right next to the exact line that broke, only when it is actually present.
            const usedEllipsisPlaceholder = /(?:^|[,{[]\s*)\.\.\.\s*(?:[,}\]]|$)/m.test(code);
            const ellipsisWarning = usedEllipsisPlaceholder
                ? '\n\n**You wrote `...` as a placeholder in the object or array above — that is why '
                    + 'it failed.** It is not valid JavaScript on its own. If the array has several '
                    + 'same-shaped entries, write every one of them out in full; there is no shorthand '
                    + 'for "and so on".'
                : '';
            prompt = `${userPrompt}\n\n## YOUR PREVIOUS SCRIPT FAILED\n\`\`\`js\n${code}\n\`\`\`\n\nError: ${message}${ellipsisWarning}\n\nWrite a corrected script. Remember: real newlines, one \`\`\`js block, end with answer(obj).`;
            pendingCode = undefined;
            pendingContent = undefined;
            pendingThinking = undefined;
            transcript.push({ role: 'user', content: message });
            await checkpoint('continue');
        }
    }

    // Exhausted. `null` is the answer every call site already handles by falling back to the
    // non-agentic path (summary/analyst.ts:176-204) — which is why this does not throw.
    return { output: null, transcript, turns: completedTurns, usage, checkpoint: durable };
    } catch (error) {
        throw attachAgentUsage(attachAgentCheckpoint(error, durable), usage);
    } finally {
        process.off('unhandledRejection', onUnhandledRejection);
    }
}
