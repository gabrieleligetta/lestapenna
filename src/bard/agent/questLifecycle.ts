import {
    normalizeQuestStatus,
    normalizeQuestType,
    QuestStatus,
    questRepository
} from '../../db';
import type { AIProvider } from '../../config';
import { aiOutputDirective, getCampaignLocale } from '../../i18n';
import { getAnalystClient } from '../config';
import {
    AnalystOutput,
    QuestLifecycleDecision,
    QuestLifecycleOutput
} from '../types';
import { AgentTool, missingRequiredPaths, runAgent } from './runtime';
import { SessionRagIndex } from './sessionRag';
import { createAgentTools } from './tools';
import { sessionAgentSystemPrompt, sessionTranscriptPrefix, TRANSCRIPT_IN_PREFIX } from './sessionCache';
import { generateJson } from '../llm/generate';
import { withRetry } from '../helpers';

const QUEST_LIFECYCLE_OUTPUT_SCHEMA = {
    type: 'object' as const,
    properties: {
        decisions: {
            type: 'array' as const,
            items: {
                type: 'object' as const,
                properties: {
                    id: { type: 'string' as const },
                    title: { type: 'string' as const },
                    current_status: {
                        type: 'string' as const,
                        enum: ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED']
                    },
                    proposed_status: {
                        type: 'string' as const,
                        enum: ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED']
                    },
                    description: { type: 'string' as const },
                    type: { type: 'string' as const, enum: ['MAJOR', 'MINOR'] },
                    evidence: { type: 'string' as const },
                    confidence: { type: 'string' as const, enum: ['HIGH', 'MEDIUM', 'LOW'] },
                    action: {
                        type: 'string' as const,
                        enum: ['NO_CHANGE', 'STATUS_CHANGE', 'CREATE']
                    }
                },
                required: [
                    'id', 'title', 'current_status', 'proposed_status',
                    'description', 'type', 'evidence', 'confidence', 'action'
                ],
                additionalProperties: false
            }
        }
    },
    required: ['decisions'],
    additionalProperties: false
};

export interface QuestLifecycleRunResult {
    data: QuestLifecycleOutput;
    debug: string;
    tokens: {
        input: number;
        output: number;
        inputChars: number;
        outputChars: number;
        cached?: number;
    };
    provider?: AIProvider;
    model?: string;
}

export class QuestLifecycleOutputError extends Error {
    constructor(readonly issues: string[]) {
        super(`Output quest lifecycle non valido: ${issues.join('; ')}`);
        this.name = 'QuestLifecycleOutputError';
    }
}

const ZERO_TOKENS = { input: 0, output: 0, inputChars: 0, outputChars: 0 };
export const HISTORICAL_QUEST_AUDIT_MAX_TURNS = 5;
export const HISTORICAL_QUEST_AUDIT_MAX_TOOL_CALLS = 3;
/** What a tool answer typically weighs, for the price quote — no longer a cap the runtime enforces. */
export const HISTORICAL_QUEST_AUDIT_EXPECTED_TOOL_RESULT_CHARS = 8000;
export const HISTORICAL_QUEST_AUDIT_SYSTEM_PROMPT =
    'You conservatively audit D&D quest history. Use canonical enums and direct chronological evidence. Never mutate data or invent.';

function compact(value: string, maxChars: number): string {
    if (value.length <= maxChars) return value;
    const half = Math.floor(maxChars / 2);
    return `${value.slice(0, half)}\n\n[... transcript compacted ...]\n\n${value.slice(-half)}`;
}

export function normalizeLifecycleOutput(campaignId: number, raw: any): QuestLifecycleOutput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new QuestLifecycleOutputError(['la risposta non è un oggetto JSON']);
    }
    const missing = missingRequiredPaths(QUEST_LIFECYCLE_OUTPUT_SCHEMA, raw);
    if (missing.length > 0) {
        throw new QuestLifecycleOutputError(missing.map(path => `campo richiesto mancante: ${path}`));
    }
    if (!Array.isArray(raw.decisions)) {
        throw new QuestLifecycleOutputError(['decisions non è un array']);
    }

    const openQuests = questRepository.getOpenQuests(campaignId);
    const openById = new Map(
        openQuests
            .filter(quest => quest.short_id)
            .map(quest => [String(quest.short_id).toLowerCase(), quest])
    );
    const allTitles = new Set(
        questRepository.listAllQuests(campaignId).map(quest => quest.title.trim().toLowerCase())
    );
    const seenExisting = new Set<string>();
    const decisions: QuestLifecycleDecision[] = [];
    const malformed: string[] = [];

    for (const [index, candidate] of raw.decisions.entries()) {
        const action = candidate?.action;
        const proposedStatus = normalizeQuestStatus(candidate?.proposed_status);
        const type = normalizeQuestType(candidate?.type);
        const confidence = candidate?.confidence;
        const evidence = String(candidate?.evidence || '').trim();
        const description = String(candidate?.description || '').trim();
        const title = String(candidate?.title || '').trim();
        const path = `decisions[${index}]`;
        if (!['NO_CHANGE', 'STATUS_CHANGE', 'CREATE'].includes(action)) {
            malformed.push(`${path}.action non canonica: ${String(action)}`);
        }
        if (!proposedStatus) malformed.push(`${path}.proposed_status non canonico: ${String(candidate?.proposed_status)}`);
        if (!type) malformed.push(`${path}.type non canonico: ${String(candidate?.type)}`);
        if (!['HIGH', 'MEDIUM', 'LOW'].includes(confidence)) {
            malformed.push(`${path}.confidence non canonica: ${String(confidence)}`);
        }
        if (!title) malformed.push(`${path}.title vuoto`);
        if (
            !['NO_CHANGE', 'STATUS_CHANGE', 'CREATE'].includes(action) ||
            !proposedStatus || !type || !['HIGH', 'MEDIUM', 'LOW'].includes(confidence) || !title
        ) continue;

        if (action === 'CREATE') {
            if (
                proposedStatus === QuestStatus.COMPLETED ||
                proposedStatus === QuestStatus.FAILED
            ) {
                console.warn(`[Quest Lifecycle] CREATE ignorata per stato terminale: "${title}" (${proposedStatus}).`);
                continue;
            }
            if (allTitles.has(title.toLowerCase())) {
                console.warn(`[Quest Lifecycle] CREATE duplicata ignorata: "${title}".`);
                continue;
            }
            allTitles.add(title.toLowerCase());
            decisions.push({
                title,
                proposed_status: proposedStatus,
                description,
                type,
                evidence,
                confidence,
                action
            });
            continue;
        }

        const id = String(candidate?.id || '').trim().toLowerCase();
        const existing = openById.get(id);
        if (!existing) {
            malformed.push(`${path}.id non identifica una quest aperta: ${id || '(vuoto)'}`);
            continue;
        }
        if (seenExisting.has(id)) {
            console.warn(`[Quest Lifecycle] Decisione duplicata ignorata per quest #${id}.`);
            continue;
        }
        seenExisting.add(id);
        const currentStatus = normalizeQuestStatus(existing.status) || QuestStatus.OPEN;
        const finalAction = action === 'STATUS_CHANGE' && proposedStatus !== currentStatus
            ? 'STATUS_CHANGE'
            : 'NO_CHANGE';
        decisions.push({
            id: existing.short_id,
            title: existing.title,
            current_status: currentStatus,
            proposed_status: finalAction === 'NO_CHANGE' ? currentStatus : proposedStatus,
            description,
            type: normalizeQuestType(existing.type) || type,
            evidence,
            confidence,
            action: finalAction
        });
    }

    if (malformed.length > 0) throw new QuestLifecycleOutputError(malformed);

    // Deterministic coverage: a quest omitted by the model counts as NO_CHANGE.
    for (const quest of openQuests) {
        const id = String(quest.short_id || '').toLowerCase();
        if (!id || seenExisting.has(id)) continue;
        const status = normalizeQuestStatus(quest.status) || QuestStatus.OPEN;
        decisions.push({
            id: quest.short_id,
            title: quest.title,
            current_status: status,
            proposed_status: status,
            description: '',
            type: normalizeQuestType(quest.type) || 'MAJOR',
            evidence: '',
            confidence: 'LOW',
            action: 'NO_CHANGE'
        });
    }
    return { decisions };
}

/**
 * Feed semantic lifecycle failures back through the agent's normal retry channel.
 *
 * The JSON schema can prove that an `id` string exists, but it cannot prove that the ID names an
 * open quest or that a first-session candidate used CREATE instead of NO_CHANGE with `id=""`.
 * Validating only after `runAgent` returned made that repairable model mistake abort the whole
 * summary after both Analyst and Writer had completed.
 */
export function validateLifecycleOutput(campaignId: number, raw: any): string[] {
    try {
        normalizeLifecycleOutput(campaignId, raw);
        return [];
    } catch (error) {
        if (error instanceof QuestLifecycleOutputError) return error.issues;
        throw error;
    }
}

/**
 * The plain-JSON escape hatch does not have the agent runtime's schema-repair turn. Local models
 * therefore sometimes return the only decision as the root object and omit fields that are
 * already authoritative in the open-quest snapshot. Canonicalize only that fallback shape: do
 * not weaken the normal agent boundary, and do not invent fields for CREATE decisions.
 */
export function normalizeLifecycleFallbackOutput(campaignId: number, raw: any): QuestLifecycleOutput {
    const decisionLike = raw && typeof raw === 'object' && !Array.isArray(raw)
        && !Array.isArray(raw.decisions)
        && ('action' in raw || 'proposed_status' in raw);
    const wrapped = decisionLike ? { decisions: [raw] } : raw;
    if (!wrapped || !Array.isArray(wrapped.decisions)) {
        return normalizeLifecycleOutput(campaignId, wrapped);
    }

    const openById = new Map(
        questRepository.getOpenQuests(campaignId)
            .filter(quest => quest.short_id)
            .map(quest => [String(quest.short_id).toLowerCase(), quest])
    );
    const decisions = wrapped.decisions.map((candidate: any) => {
        if (!candidate || candidate.action === 'CREATE') return candidate;
        const id = String(candidate.id || '').trim().toLowerCase();
        const existing = openById.get(id);
        if (!existing) return candidate;
        const currentStatus = normalizeQuestStatus(existing.status) || QuestStatus.OPEN;
        return {
            ...candidate,
            id: existing.short_id,
            title: String(candidate.title || existing.title),
            current_status: candidate.current_status || currentStatus,
            proposed_status: candidate.proposed_status || currentStatus,
            description: String(candidate.description ?? existing.description ?? ''),
            type: candidate.type || normalizeQuestType(existing.type) || 'MAJOR',
        };
    });

    return normalizeLifecycleOutput(campaignId, { decisions });
}

export async function runQuestLifecycleAgent(input: {
    campaignId: number;
    sessionId: string;
    narrativeText: string;
    analystData: AnalystOutput;
    manifesto?: string;
}): Promise<QuestLifecycleRunResult> {
    // All of them: `normalizeLifecycleOutput` reads up to 1000, so a cap of 30 meant a campaign
    // with more open quests audited only the first thirty and left the rest looking untouched.
    const openQuests = questRepository.getOpenQuests(input.campaignId);
    const analystCandidates = Array.isArray(input.analystData.quests)
        ? input.analystData.quests
        : [];
    // Zero-cost fast path: no state to evaluate and no candidate to open.
    if (openQuests.length === 0 && analystCandidates.length === 0) {
        return {
            data: { decisions: [] },
            debug: 'Skipped: no open quests or quest candidates.',
            tokens: ZERO_TOKENS
        };
    }

    const sessionRag = new SessionRagIndex(input.narrativeText);
    const tools = createAgentTools(input.campaignId, sessionRag, input.manifesto || '');
    const {
        client, model, provider, creds, scope,
        reasoningEffort: chosenEffort, temperature, contextTokens,
    } = await getAnalystClient();
    const prompt = `You are the Quest Lifecycle specialist inside a D&D Analyst pipeline.

## CANONICAL ENUM CONTRACT — COPY THESE VALUES EXACTLY
- status: OPEN | IN_PROGRESS | COMPLETED | FAILED
- type: MAJOR | MINOR
- action: NO_CHANGE | STATUS_CHANGE | CREATE
- confidence: HIGH | MEDIUM | LOW

## DEFINITIONS
- OPEN: a known objective that has not been actively pursued yet.
- IN_PROGRESS: an accepted or implicit narrative objective that the party is actively pursuing.
- COMPLETED: the objective described by that exact quest was achieved successfully.
- FAILED: the objective became impossible or was explicitly failed.
- MAJOR: a main narrative arc, or an objective that spans several sessions.
- MINOR: an errand, a favour, a delivery or a fetch task the party settles within a session or two.

## BINDING RULES
1. Call get_open_quests before answering and evaluate EVERY returned quest.
2. Existing quests MUST use their exact five-character id and canonical title.
3. Search the current transcript for concrete evidence before STATUS_CHANGE.
4. Completing a milestone does not complete a broader multi-part objective.
5. Never reopen a completed/failed quest. Never create a duplicate or a renamed copy.
6. CREATE may include an implicit narrative arc when the party clearly commits to pursuing it.
7. HIGH means direct, unambiguous evidence. MEDIUM/LOW decisions are review suggestions only.
8. For unchanged quests emit NO_CHANGE with proposed_status equal to current_status.
9. For CREATE use id="" and current_status="OPEN"; proposed_status may be OPEN or IN_PROGRESS only.
10. Return only JSON matching the schema.
11. Tool budget is strict: one get_open_quests call plus at most two targeted transcript calls.
12. If the transcript shows the party ACCEPTED or committed to a NEW objective absent from the OPEN
    QUEST SNAPSHOT — including any candidate listed under GENERAL ANALYST QUEST CANDIDATES — you
    MUST emit a CREATE decision for it with concrete evidence and HIGH/MEDIUM confidence. Do NOT
    default to NO_CHANGE just because no existing quest matches; a new mission is CREATE, not silence.
13. Never emit NO_CHANGE with empty evidence and LOW confidence — that means the quest was never
    audited. If you found no mention this session, set confidence MEDIUM with a one-line evidence
    ("no mention this session"); if you did not look, call get_transcript_window first.

## OPEN QUEST SNAPSHOT
${JSON.stringify(openQuests, null, 2)}

## GENERAL ANALYST QUEST CANDIDATES
${JSON.stringify(analystCandidates, null, 2)}

## CURRENT SESSION TRANSCRIPT
<!-- Whole. This was compact(…, 40000): head 20k, tail 20k, the middle replaced by a
     placeholder — so the quest audit never saw the middle of any session longer than
     40.000 characters, which is nearly all of them. It now sits at the head of the
     conversation instead, cached or inlined, so the three session agents can share it. -->
${TRANSCRIPT_IN_PREFIX}

${aiOutputDirective(getCampaignLocale(input.campaignId))}`;

    const result = await runAgent({
        name: 'Analista:quest-lifecycle',
        client,
        model,
        provider,
        creds,
        scope,
        temperature,
        contextTokens,
        maxTurns: 5,
        jsonMode: true,
        outputSchema: QUEST_LIFECYCLE_OUTPUT_SCHEMA,
        // Back to 'medium': 'low' traded away the deliberation this phase needs to notice its own
        // mistakes (see outputValidator above — added after a 'low'-effort answer shipped a
        // decision missing `description` with nothing catching it). The known cost is real: with
        // #14's fix (reasoningEffort reaches Ollama's `think`), 'medium' spent 5-8 minutes on turns
        // with empty tool results — accepted deliberately, per-instruction, no more 'low' phases.
        reasoningEffort: chosenEffort ?? 'medium',
        tools,
        requireToolUse: true,
        // `get_open_quests` is mandatory only when there are open quests to evaluate. When the
        // campaign has none (the seed-empty session 1 case), the snapshot above is already empty
        // and the tool only returns `count:0` — which a weaker model (Ornith) iterates as if it
        // were a list, producing "is not iterable" every turn until exhaustion. Dropping the
        // requirement when there is nothing to fetch lets the model go straight to evaluating the
        // analyst candidates and creating new quests from the transcript.
        requiredTools: openQuests.length > 0 ? ['get_open_quests'] : [],
        maxToolCalls: 3,
        outputValidator: output => validateLifecycleOutput(input.campaignId, output),
        // Shared with the Analyst and the Writer so all three can read one cache. The role
        // sentence this drops was already the user prompt's first line; the manifesto it gains
        // is context the other two always had and this one did not.
        cachedPrefix: sessionTranscriptPrefix(input.sessionId, input.narrativeText, input.campaignId),
        systemPrompt: sessionAgentSystemPrompt(input.manifesto || ''),
        userPrompt: prompt
    });

    // Code-mode exhaustion: the model never produced a script that answered. Unlike the Writer,
    // this phase had no second chance — it returned deterministic NO_CHANGE everywhere and every
    // quest the cloud would have created from the transcript was lost. The prompt already carries
    // the open-quest snapshot, the analyst candidates and the transcript, so a single non-agentic
    // JSON call (no tools) over the same prompt is enough to recover it. Mirrors the Writer's own
    // fallback in summary/pass.ts: a weaker model that cannot program its way out still gets to
    // answer in plain JSON, where the same model on the same node already works in `json` arms.
    if (result.output === null) {
        console.warn('[Quest Lifecycle] code-mode esaurito, fallback non-agentic (JSON, no tools).');
        const route = { client, model, provider, creds, scope, temperature, contextTokens };
        const fallbackPrompt = `${prompt}\n\n## NON-AGENTIC FALLBACK — BINDING OVERRIDE
No tools are available in this call. Treat OPEN QUEST SNAPSHOT above as the complete result of
get_open_quests. Do not ask for or simulate a tool call. Return exactly one root JSON object of
the form {"decisions":[...]}. Every decision must contain all fields required by the schema,
including title, current_status, description and type. Evaluate every open quest.`;
        // Was 'low': on a first session (no open quests, so no field to copy from) a CREATE
        // decision needs the model to actually think through what belongs in `description`, and
        // without thinking it silently dropped the field — confirmed by forcing 'medium' and
        // inspecting the raw response, which then came back complete.
        const ai = await withRetry(() => generateJson({
            route,
            label: 'quest-lifecycle',
            system: sessionAgentSystemPrompt(input.manifesto || ''),
            prompt: fallbackPrompt,
            reasoningEffort: chosenEffort ?? 'medium',
            // The caller folds this usage into the session-wide monitor event below.
            costLoggedByCaller: true,
        }));
        return {
            // `null` means the fallback did not produce valid JSON; it must fail loudly rather
            // than masquerade as a valid audit that intentionally returned no decisions.
            data: normalizeLifecycleFallbackOutput(input.campaignId, ai.parsed),
            debug: 'Non-agentic fallback after code-mode exhaustion.\n' + JSON.stringify(ai, null, 2),
            tokens: {
                input: ai.usage.input,
                output: ai.usage.output,
                inputChars: prompt.length,
                outputChars: (ai.content || '').length,
                cached: ai.usage.cached || 0,
            },
            provider,
            model
        };
    }

    return {
        data: normalizeLifecycleOutput(input.campaignId, result.output),
        debug: JSON.stringify(result.transcript, null, 2),
        tokens: result.usage,
        provider,
        model
    };
}

/**
 * Administrative audit, separate from the session flow: a single call evaluates
 * every open quest against the already summarized chronicle. The caller persists
 * only reviewable proposals and never applies states automatically.
 */
export interface HistoricalQuestAuditPreparation {
    timelineText: string;
    tools: AgentTool[];
    systemPrompt: string;
    userPrompt: string;
    openQuestCount: number;
    toolSchema: string;
}

export function prepareHistoricalQuestAudit(input: {
    campaignId: number;
    timelineText: string;
}): HistoricalQuestAuditPreparation {
    const timelineText = compact(input.timelineText, 120000);
    const timelineRag = new SessionRagIndex(timelineText);
    const tools = createAgentTools(input.campaignId, timelineRag);
    const openQuests = questRepository.getOpenQuests(input.campaignId);
    const userPrompt = `You are auditing the historical lifecycle of D&D quests.

## CANONICAL ENUM CONTRACT — COPY THESE VALUES EXACTLY
- status: OPEN | IN_PROGRESS | COMPLETED | FAILED
- type: MAJOR | MINOR
- action: NO_CHANGE | STATUS_CHANGE
- confidence: HIGH | MEDIUM | LOW

## AUDIT RULES
1. Call get_open_quests exactly once and evaluate EVERY returned quest.
2. Existing quests MUST use their exact five-character id and canonical title.
3. Use only events at or after each quest's created_at timestamp.
4. COMPLETED requires direct evidence that the exact objective was achieved.
5. FAILED requires direct evidence that the exact objective became impossible or explicitly failed.
6. A mention, meeting, partial milestone or broader plot progress is not completion.
7. Never CREATE, rename, reopen, or modify a quest. This audit only proposes terminal STATUS_CHANGE decisions.
8. Include the session number/id and concise factual evidence when proposing a change.
9. HIGH means unambiguous historical evidence. MEDIUM/LOW remain review-only.
10. For unchanged quests emit NO_CHANGE with proposed_status equal to current_status.
11. Return only JSON matching the schema.
12. Tool budget is strict: one get_open_quests call plus at most two targeted timeline calls.

## OPEN QUEST SNAPSHOT
${JSON.stringify(openQuests, null, 2)}

## CHRONOLOGICAL SESSION TIMELINE
${timelineText}

${aiOutputDirective(getCampaignLocale(input.campaignId))}`;
    const toolSchema = JSON.stringify(
        tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
        })),
    );
    return {
        timelineText,
        tools,
        systemPrompt: HISTORICAL_QUEST_AUDIT_SYSTEM_PROMPT,
        userPrompt,
        openQuestCount: openQuests.length,
        toolSchema,
    };
}

export async function runHistoricalQuestAuditAgent(input: {
    campaignId: number;
    timelineText: string;
}): Promise<QuestLifecycleRunResult> {
    const prepared = prepareHistoricalQuestAudit(input);
    const {
        client, model, provider, creds, scope,
        reasoningEffort: chosenEffort, temperature, contextTokens,
    } = await getAnalystClient();

    const result = await runAgent({
        name: 'Analista:quest-history-audit',
        client,
        model,
        provider,
        creds,
        scope,
        temperature,
        contextTokens,
        maxTurns: HISTORICAL_QUEST_AUDIT_MAX_TURNS,
        jsonMode: true,
        outputSchema: QUEST_LIFECYCLE_OUTPUT_SCHEMA,
        reasoningEffort: chosenEffort ?? 'medium',
        tools: prepared.tools,
        requireToolUse: true,
        requiredTools: ['get_open_quests'],
        maxToolCalls: HISTORICAL_QUEST_AUDIT_MAX_TOOL_CALLS,
        systemPrompt: prepared.systemPrompt,
        userPrompt: prepared.userPrompt
    });

    const normalized = normalizeLifecycleOutput(input.campaignId, result.output);
    return {
        data: {
            decisions: normalized.decisions.filter(decision => decision.action !== 'CREATE')
        },
        debug: JSON.stringify(result.transcript, null, 2),
        tokens: result.usage,
        provider,
        model
    };
}
