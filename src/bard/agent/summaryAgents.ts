import { getAnalystClient, getSummaryClient } from '../config';
import { AnalystOutput, ToneKey } from '../types';
import { ANALYST_PROMPT, WRITER_BARDO_PROMPT, WRITER_DM_PROMPT } from '../prompts';
import { runAgent, unloadAgentModel, isPaidCloudProvider, agentContextWindow, localContextProbeEnabled, addAgentUsage, agentUsageFromError } from './runtime';
import { agentToolCallingMode, hasMeasuredContext } from '../ai/resolver';
import { AGENT_PROMPT_IN_PREFIX, AGENT_PROMPT_IN_PREFIX_CODE, sessionAgentSystemPrompt, sessionTranscriptPrefix, TRANSCRIPT_IN_PREFIX, withAgentPrompt } from './sessionCache';
import { createAgentTools } from './tools';
import { SessionRagIndex } from './sessionRag';
import { CampaignRoster } from '../summary/campaignRoster';
import { ANALYST_OUTPUT_SCHEMA, COVERAGE_VERDICT_SCHEMA, WRITER_OUTPUT_SCHEMA } from './outputSchemas';
import { aiOutputDirective, getCampaignLocale } from '../../i18n';
import { countTokens } from '../ai/tokenEstimate';
import { listFactions } from '../../db';
import { applyCoverageVerdicts, combatNpcEventName, coverageVerificationPrompt, validateAnalystCoverage } from './analystCoverage';
import { saveDebugFile } from '../summary/debug';
import { cleanName } from '../helpers';
import type { AIProvider } from '../../config';

/**
 * How much of the window the input may occupy for the session to go in one call — everything left
 * over is what the answer (and the tool round trips before it) has to fit in.
 *
 * Not tuned by guessing a safe reserve: the dominant unknown is thinking-token volume at high
 * reasoning effort, which scales with the reasoning level, not with input size — no input-relative
 * ratio can predict it. So this stays high (input almost never the bottleneck) and the real signal
 * is empirical: if a run's output gets cut off (finish_reason `length`, or the model runs out of
 * room mid-turn), that is measured directly from the run, and the fix is lowering
 * `AGENTIC_ANALYST_REASONING_EFFORT` for that phase/model, not shrinking this further.
 */
const MONOLITHIC_INPUT_SHARE = 0.9;

/**
 * Tools the run must have called before its answer is accepted.
 *
 * A probe knob, empty by default. `runAgent` already knew how to insist — it sends the model back
 * with the list of what it still has not called — but no call site ever gave it anything to insist
 * on, so the feature was unreachable.
 *
 * It exists because of a measurement: given eight tool calls, the local model used three, all on
 * this session's transcript, and never once asked the campaign's memory. That was not laziness —
 * the analyst prompt gates `search_historical_rag` behind "only if historical context is needed"
 * and the writer prompt does not name it at all. Forcing the calls is how we find out whether the
 * evidence those tools return is worth the turns it costs to fetch it.
 *
 * ⚠️ Every required tool can cost a turn, and running out of turns returns `output: null` — the
 * whole extraction lost. Raise `AGENTIC_GEMINI_LEGACY_MAX_TURNS` well above the list's length.
 */
function requiredToolsFromEnv(fallback: string[] = []): string[] {
    const declared = (process.env.AGENTIC_REQUIRED_TOOLS || '')
        .split(',').map(name => name.trim()).filter(Boolean);
    return declared.length > 0 ? declared : fallback;
}

/**
 * A session is summarised in one context, or it is not summarised.
 *
 * There used to be two ways round a session that did not fit: cut it into acts one layer up
 * (`summary/index.ts`), and one layer down a «fragmented» Analyst and a «reduced» Writer that
 * never read the transcript at all — they got evidence the code had picked. Neither was ever
 * measured against the one-call path, both were marked WIP, and both answered a capacity problem
 * with a worse extraction presented as a normal one. Decided on 2026-09-25: the model reads the
 * whole session, or the run stops and says why, with the numbers to act on.
 *
 * A paid provider is not asked: nothing here measures its window, and every one of them offers
 * several times what a session needs. The check is for a local node, whose window is measured.
 */
export class SessionTooLargeError extends Error {
    constructor(phase: string, readonly neededTokens: number, readonly availableTokens: number, readonly model: string) {
        super(
            `Session too large for one context (${phase}): ${neededTokens.toLocaleString('en-US')} input tokens, `
            + `${availableTokens.toLocaleString('en-US')} available on ${model}. `
            + 'Choose a model with a larger context window, then retry the session.',
        );
        this.name = 'SessionTooLargeError';
    }
}

export function assertFitsOneCall(phase: string, provider: AIProvider, model: string, numCtx: number, inputBlocks: string[]): void {
    if (isPaidCloudProvider(provider)) return;
    const inputTokens = countTokens(inputBlocks.join('\n\n'));
    const affordable = Math.floor(numCtx * MONOLITHIC_INPUT_SHARE);
    if (inputTokens > affordable) throw new SessionTooLargeError(phase, inputTokens, affordable, model);
}

export interface AgentTokens {
    input: number;
    output: number;
    inputChars: number;
    outputChars: number;
    cached?: number;
}

export interface AnalystAgentInput {
    campaignId: number;
    sessionId: string;
    narrativeText: string;
    castContext: string;
    memoryContext: string;
    roster: CampaignRoster;
    manifesto?: string;
}

export interface WriterAgentInput {
    campaignId: number;
    sessionId: string;
    tone: ToneKey;
    narrativeText: string;
    castContext: string;
    memoryContext: string;
    analystData: AnalystOutput;
    manifesto?: string;
}

/**
 * Minimum length the Writer's `narrative` field must reach, enforced inside code mode as a retry
 * error (see `minFieldLengths` in `AgentRunOptions`). A placeholder like `narrative: "..."` passes
 * the output-schema check (which only verifies the key is present) but fails this one and comes
 * back to the model as a correction — the same channel every other code-mode defect uses. 500 is
 * far below the prompt's own floor ("at least 3000-5000 characters") so a real tale never trips it;
 * a run that cannot clear it within its turns falls through to the non-agentic Writer fallback.
 */
export const WRITER_MIN_NARRATIVE_LEN = parseInt(process.env.WRITER_MIN_NARRATIVE_LEN || '500', 10);

/**
 * The Analyst has one more repair slot than the Writer. Structural schema correction and the
 * cross-register coverage audit can legitimately consume two separate retries on a weak local
 * model; five leaves one final reserve while remaining a ceiling that costs nothing on success.
 */
function analystMaxTurns(): number {
    return parseInt(
        process.env.AGENTIC_ANALYST_MAX_TURNS
        || process.env.AGENTIC_GEMINI_LEGACY_MAX_TURNS
        || '5',
        10,
    );
}

function agenticLegacyAnalystPrompt(castContext: string, memoryContext: string, narrativeText: string, rosterContext: string): string {
    return `${ANALYST_PROMPT(castContext, memoryContext, narrativeText, rosterContext)}

## AGENTIC INSTRUCTIONS
The SESSION INDEX right after the transcript already gives you what the first tools used to: the
overview (size, speakers, places), the recurring proper names with their frequency, and every
scene with the register entities it names. Do not call get_transcript_overview,
list_candidate_names or list_scenes to read those again.
Every candidate name has to end up in your output or be left out on purpose — that list is what
stops omissions, and it also shows where the transcription spelled one name several ways. It covers
PEOPLE and PLACES only: items, purchases, payments, crafted goods, missions and faction activity are
not in it.
The tools are for what the index cannot tell you. Spend them only where they change the answer:
1. find_entities before naming an entity that may already exist under another spelling, so a
   variant does not become a duplicate; resolve_entity only if it stays ambiguous;
2. search_session_rag / list_transcript_mentions / get_scene to check an item, a quest or a faction
   the candidate list does not cover, or a claim you are about to make;
3. get_npc_dossier / get_entity_history / search_historical_rag / search_manifesto only for
   continuity with past sessions.
If nothing needs checking, answer at once: a tool call is never required. The transcript is in
front of you: use the tools to verify and to avoid omissions, never to discover what you can
already read.
After gathering evidence, return ONLY the legacy JSON required by the prompt above.

## MANDATORY FINAL CHECKLIST (anti-omission)
Before emitting the JSON, re-scan the text and explicitly verify these often-forgotten fields. Do NOT invent: include only what the text supports, but do NOT omit what is there.
- temporal boundary: first identify recaps of yesterday/the previous session/"last time". Exclude
  their historical actions from EVERY current-session array; only present-time consequences count.
- quests: emit an entry whenever the party ACCEPTS, is ASSIGNED or commits to a new objective/mission, and whenever an existing objective makes concrete progress or completes. A mission briefed by an NPC, a quest given by the emperor, a contract accepted are all quests. Do NOT omit a quest just because it was only announced or received this session.
- loot: include items ACQUIRED, FOUND, BOUGHT, CRAFTED or RECEIVED — not only removed ones.
  Purchases, crafted potions/scrolls, payments and rewards received, gifts, found items, quest
  spoils. Money spent, items bought and goods crafted during the session are all loot; if the
  transcript shows a purchase, a payment or a crafting attempt, that item belongs here.
  Treat maps, permits/passes, travel rations and supplies as loot too. Do not count an item merely
  shown or used if the party already owned it before this session. Do not re-extract acquisitions
  narrated in a recap of yesterday/the previous session: explicit past events are still historical.
- loot_removed: include items CONSUMED, USED, LOST, SPENT or GIVEN AWAY (not only found ones). Potions drunk, arrows/ammo used, items donated or stolen from the party.
- faction_updates: create an entry for EVERY faction that ACTS or is ACTED UPON in the session — including ones the party merely witnesses (e.g. a faction's messengers intercepted, an army on the move, a cult mentioned as active). reputation_change is OPTIONAL: add it (positive or negative) only when the party's standing toward that faction actually changed; omit it for neutral contact, or set value 0 with a reason to log a witnessed world event the party did not cause. Do not drop a faction just because the party did not change its reputation. moral_impact/ethical_impact (-10..10) with impact_reason only when the faction ITSELF acts as a body with moral/ethical weight (decree, purge, ritual, sheltering refugees, breaking a treaty) — never for the party's own faction, never for one member's act (that is npc_events with faction_id).
- artifacts: every magic/legendary/unique item with a PROPER NAME or described as significant goes in artifacts (not just the most striking ones). Every physical copy is a separate record: if a second copy is forged/given to another owner, do not collapse both copies into one description/owner.
- artifact_events: for each artifact create event entries even at low intensity: OBSERVATION (the artifact reacts/pulses), REVELATION (a property is discovered), ACTIVATION, TRANSFER, DISCOVERY.
- character_growth: BINDING RULE — EVERY CAST PC must have AT LEAST ONE event, even minor (observation, decision, reaction). No cast PC can be left without an entry.
- NPC cross-field coverage: a proper-named enemy who physically speaks, acts or fights belongs in present_npcs and npc_events even when it is also in monsters; add npc_dossier_updates when the text reveals a durable fact. A first remote appearance (dream, vision, letter or voice) still creates the NPC with FIRST_APPEARANCE plus a dossier, but is not physical presence and gets no npc_location. Generic creature types stay only in monsters.
- npc_locations: for each NPC in present_npcs whose observable physical place the text shows, emit their LAST seen position (respect the NOTICE: never stamp everyone on the party's last location).
- location_updates coverage: every distinct place in travel_sequence must also appear once in location_updates, using its canonical Atlas name/ID when known and recording what was observed, learned or changed there. A known place is not exempt merely because it already exists in the DB.
- location_updates / travel_sequence macro: for a NEW place (no existing atlas entry), use the geographic region or biome as macro (e.g. 'Deserto Anomalo', 'Terre Selvagge', 'Est') — not the political kingdom/empire (e.g. 'Impero di Caelum'). Reserve the political name for the capital city itself. If the place already exists in the atlas, copy its macro exactly (do not invent a new one).`;
}

function agenticLegacyWriterPrompt(input: WriterAgentInput, analystJson: string, transcript: string): string {
    const base = input.tone === 'DM'
        ? WRITER_DM_PROMPT(input.castContext, input.memoryContext, analystJson)
        : WRITER_BARDO_PROMPT(input.tone, input.castContext, input.memoryContext, analystJson);

    return `${base}

TRANSCRIPT:
${transcript}

## AGENTIC INSTRUCTIONS
The SESSION INDEX right after the transcript already gives the shape of the session: overview,
recurring names and every scene. Use the native tools only where they add something:
1. get_scene / get_transcript_window / search_session_rag to reread one specific passage;
2. search_manifesto / search_historical_rag / get_entity_history for consistency with past sessions.
If nothing needs checking, write at once: a tool call is never required.
Do not rewrite or correct the structured data: use it as a constraint.
Then return ONLY the legacy JSON required by the Writer prompt.`;
}

/**
 * The party is not a cast of NPCs.
 *
 * `present_npcs` asks for "ALL NPC names that are PHYSICALLY PRESENT, ACT or SPEAK" and never says
 * that the player characters are not among them — so a model watching Tommy speak for a hundred
 * turns lists Tommy, reasonably. Measured on session 12: three of the eight names returned were
 * PCs, and they arrived in `npc_locations` too, on their way to the NPC dossier.
 *
 * The prompt is not the place to fix *this* half. The roster already *knows* who the party is, so
 * the guarantee belongs where it cannot be argued with — the same reason
 * `normalizeAppearanceOutput` discards traits without evidence instead of asking the model nicely.
 *
 * But a filter can only remove. Session 17 showed the other half: the model returned the four PCs
 * and the DM, this stripped all five, and the list came back empty — while Trillo (named eleven
 * times) and Ding Dong (six) were never considered at all. Forcing the scene index on it, which
 * reports `known: ["Trillo"]` on six scenes straight from the register, changed nothing and cost
 * 2.8x the time. So the prompt now also *says* the party are not candidates and that a familiar
 * listed under NPCS is one — the two work together, neither replaces the other. Session 17 later
 * exposed the same contradiction in reverse: three named Avatars had COMBAT events but were left
 * out of `present_npcs` because they were also monsters. Those categories answer different
 * questions, so a COMBAT event that also names a fought monster closes that exact gap
 * deterministically. Other event types deliberately do not: a dream, vision or remote message is
 * lore about an NPC, not physical presence and not a location.
 */
export function normalizeNpcPresence(data: any, playerCharacterNames: string[]): any {
    if (!data || typeof data !== 'object') return data;
    const key = (name: unknown) => cleanName(String(name ?? '')).trim().toLowerCase();
    const party = new Set(playerCharacterNames.map(key).filter(Boolean));
    const presentNpcs: string[] = [];
    const seen = new Set<string>();
    const foughtMonsterNames = new Set(
        (Array.isArray(data.monsters) ? data.monsters : [])
            .map((monster: any) => key(monster?.name))
            .filter(Boolean),
    );
    const addPresent = (name: unknown) => {
        const cleaned = cleanName(String(name ?? '')).trim();
        const normalized = key(cleaned);
        if (!cleaned || !normalized || seen.has(normalized) || party.has(normalized)) return;
        seen.add(normalized);
        presentNpcs.push(cleaned);
    };

    if (Array.isArray(data.present_npcs)) data.present_npcs.forEach(addPresent);
    if (Array.isArray(data.npc_events)) {
        (data.npc_events as any[])
            .map(combatNpcEventName)
            .filter((name: string | null): name is string => Boolean(name) && foughtMonsterNames.has(key(name)))
            .forEach(addPresent);
    }

    return {
        ...data,
        present_npcs: presentNpcs,
        npc_locations: Array.isArray(data.npc_locations)
            ? data.npc_locations.filter((entry: any) => seen.has(key(entry?.name)))
            : data.npc_locations,
    };
}

export async function runAnalystAgent(input: AnalystAgentInput): Promise<{ data: any | null; tokens: AgentTokens; debug: string; provider: AIProvider; model: string }> {
    // The extracted texts (events, descriptions) end up in the DB: campaign language.
    const langDirective = aiOutputDirective(getCampaignLocale(input.campaignId));
    const sessionRag = new SessionRagIndex(input.narrativeText);
    const tools = createAgentTools(input.campaignId, sessionRag, input.manifesto || '');
    const {
        client, model, provider, creds, scope,
        reasoningEffort: chosenEffort, temperature, contextTokens,
    } = await getAnalystClient();

    // Measuring loads the model, so the unload has to come first or it would throw away the load
    // it is about to make. Non-Ollama providers skip both and get the historical constant.
    //
    // But only when a measurement is actually going to happen — and «the probe is on» was not
    // that question. On a node that has already measured this model no ladder runs, so the
    // unload threw away the very model the next line loads again: seen twice in one session on
    // 2026-09-09, twenty gigabytes reloaded to arrive at the same number already in the table,
    // plus every token of KV cache the node had built.
    if (provider === 'ollama'
        && process.env.AGENTIC_UNLOAD_BEFORE_PHASE !== 'false'
        && localContextProbeEnabled()
        && !hasMeasuredContext(model, creds.baseUrl || '')) {
        console.log(`[Analista/Agent] 🧹 Unload modello prima della fase: ${model}`);
        await unloadAgentModel(model, creds.baseUrl);
    }
    const numCtx = await agentContextWindow(provider, model, creds.baseUrl, contextTokens);
    assertFitsOneCall('Analista', provider, model, numCtx, [
        input.narrativeText, input.castContext, input.memoryContext, input.roster.text, input.manifesto || ''
    ]);

    console.log(`[Analista/Agent] ${provider}: una chiamata sola, trascrizione intera + tool nativi (numCtx ${numCtx}).`);
    // The Analyst's instructions ride in its own cache with the session block (`withAgentPrompt`):
    // its turns are real checks now, and each one used to pay them in full. The coverage check
    // below reads the same cache.
    const cachedPrefix = withAgentPrompt(
        sessionTranscriptPrefix(input.sessionId, input.narrativeText, input.campaignId),
        agenticLegacyAnalystPrompt(input.castContext, input.memoryContext, TRANSCRIPT_IN_PREFIX, input.roster.text) + langDirective,
    );
    const systemPrompt = sessionAgentSystemPrompt(input.manifesto || '');
    const result = await runAgent({
        name: `Analista:legacy-${provider}`,
        client,
        model,
        provider,
        creds,
        scope,
        temperature,
        contextTokens,
        maxTurns: analystMaxTurns(),
        // Unset by default: the first pass gets whatever the provider's own default is (on
        // native Ollama that is unset `think`, which falls through to the model's own).
        // The first measurement of what that costs was taken on 2026-09-05 — 18.332 tokens
        // of thinking on one turn of a two-sentence session, which never produced an answer,
        // against 688 at `medium` — but one session is not a policy, and the other phases
        // have no number at all yet. `AGENTIC_REASONING_EFFORT` (agent/runtime.ts) sets them
        // all at once for a run; this one stays per-phase, `max` being Ollama's own top tier.
        // The table's per-phase choice first, the env knob after it: one is a
        // setting somebody made on their own hardware, the other a lever for
        // measuring runs.
        ...(chosenEffort ?? process.env.AGENTIC_ANALYST_REASONING_EFFORT
            ? { reasoningEffort: (chosenEffort ?? process.env.AGENTIC_ANALYST_REASONING_EFFORT) as 'low' | 'medium' | 'high' | 'max' }
            : {}),
        // The first pass may reason over the whole session. A retry already has a complete
        // script plus precise validation errors — 'medium' per no-more-'low' policy; the risk
        // this used to dodge (a small repair ballooning into another full-session analysis on
        // Ornith) is about turn budget, not effort level, and is bounded by maxTurns instead.
        retryReasoningEffort: 'medium',
        jsonMode: true,
        outputSchema: ANALYST_OUTPUT_SCHEMA,
        tools,
        // No mandatory call. The one that used to be required, get_transcript_overview, is now
        // in the cached SESSION INDEX along with the other two every run spent its budget on
        // (sessions 19-22: three calls, always those three, each turn after the third paying the
        // whole transcript again). What a tool can still add is a check, and a check is optional.
        requiredTools: requiredToolsFromEnv(),
        ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        maxToolCalls: parseInt(process.env.AGENTIC_GEMINI_MAX_TOOL_CALLS || '3', 10),
        // Off Gemini, or with the cache off, `inlineCachedPrefix` puts the block straight back.
        cachedPrefix,
        systemPrompt,
        userPrompt: agentToolCallingMode(scope) === 'code' ? AGENT_PROMPT_IN_PREFIX_CODE : AGENT_PROMPT_IN_PREFIX
    });

    let data = normalizeNpcPresence(result.output, input.roster.playerCharacterNames);
    const usage = { ...result.usage };
    const issues = data ? validateAnalystCoverage(data, {
        transcript: input.narrativeText,
        factions: listFactions(input.campaignId).map(faction => ({
            id: faction.short_id,
            name: faction.name,
            isParty: faction.is_party === 1,
        })),
    }) : [];
    if (issues.length > 0) {
        // One small question on the same cache, not a rewrite: see `coverageVerificationPrompt`.
        // A failure here keeps the extraction as it is — the check is advice, and the extraction
        // it would amend has already been paid for.
        try {
            const check = await runAgent({
                name: `Analista:coverage-${provider}`,
                client, model, provider, creds, scope, temperature, contextTokens,
                maxTurns: 3,
                jsonMode: true,
                outputSchema: COVERAGE_VERDICT_SCHEMA,
                tools,
                maxToolCalls: 2,
                cachedPrefix,
                systemPrompt,
                userPrompt: coverageVerificationPrompt(issues, data) + langDirective,
            });
            addAgentUsage(usage, check.usage, 0);
            const applied = applyCoverageVerdicts(data, check.output?.verdicts);
            data = normalizeNpcPresence(applied.output, input.roster.playerCharacterNames);
            console.log(`[Analista/Agent] 🔎 copertura: ${issues.length} punti → ${applied.added} aggiunti, ${applied.declined} respinti, ${applied.discarded} scartati senza prova.`);
            saveDebugFile(input.sessionId, 'analyst_coverage.json', JSON.stringify({
                issues, verdicts: check.output?.verdicts ?? null, applied: { added: applied.added, declined: applied.declined, discarded: applied.discarded },
                transcript: check.transcript,
            }, null, 2));
        } catch (error: any) {
            const spent = agentUsageFromError(error);
            if (spent) addAgentUsage(usage, spent, 0);
            console.warn(`[Analista/Agent] ⚠️ verifica di copertura non riuscita, tengo l'estrazione: ${error?.message || error}`);
        }
    }

    return {
        data,
        tokens: usage,
        debug: JSON.stringify(result.transcript, null, 2),
        provider,
        model
    };
}

export async function runWriterAgent(input: WriterAgentInput): Promise<{ data: any | null; tokens: AgentTokens; debug: string; provider: AIProvider; model: string }> {
    // The narration comes out in the campaign's language (directive on both paths).
    const langDirective = aiOutputDirective(getCampaignLocale(input.campaignId));
    const sessionRag = new SessionRagIndex(input.narrativeText);
    const tools = createAgentTools(input.campaignId, sessionRag, input.manifesto || '');
    const analystJson = JSON.stringify(input.analystData, null, 2);
    const {
        client, model, provider, creds, scope,
        reasoningEffort: chosenEffort, temperature, contextTokens,
    } = await getSummaryClient();

    // Same order as the Analyst, for the same reason: measuring loads the model, so the unload
    // has to happen first or it throws away the load it is about to make.
    // Same rule as the Analyst: unload only ahead of a measurement that will reload anyway.
    if (provider === 'ollama'
        && process.env.AGENTIC_UNLOAD_BEFORE_PHASE !== 'false'
        && localContextProbeEnabled()
        && !hasMeasuredContext(model, creds.baseUrl || '')) {
        console.log(`[Scrittore/Agent] 🧹 Unload modello prima della fase: ${model}`);
        await unloadAgentModel(model, creds.baseUrl);
    }
    const numCtx = await agentContextWindow(provider, model, creds.baseUrl, contextTokens);

    // The Writer never receives the transcript on either path — it narrates from validated data —
    // so what has to fit is the cast, the memory and the Analyst's JSON, and it fits easily.
    //
    // The two prompts had drifted apart, and not in small ways. The tuned one asks for "novelistic
    // prose, dialogue, atmospheric descriptions, the characters' emotions — at least 3000-5000
    // characters"; the local one asked for a "complete tale of this part" and nothing else, then
    // capped the Analyst's data at 18000 chars, the cast at 5000 and the memory at 10000 — numbers
    // chosen against a 32768 window. Measured on the same session, the local prompt produced 2214
    // characters of narration against the tuned one's 4884. The model was not writing less: it was
    // asked for less.
    assertFitsOneCall('Scrittore', provider, model, numCtx, [input.castContext, input.memoryContext, analystJson, input.manifesto || '']);

    console.log(`[Scrittore/Agent] ${provider}: una chiamata sola, prompt narrativo completo + tool nativi (numCtx ${numCtx}).`);
    const result = await runAgent({
        name: `Scrittore:legacy-${provider}`,
        client,
        model,
        provider,
        creds,
        scope,
        temperature,
        contextTokens,
        maxTurns: parseInt(process.env.AGENTIC_GEMINI_LEGACY_MAX_TURNS || '4', 10),
        jsonMode: true,
        outputSchema: WRITER_OUTPUT_SCHEMA,
        tools,
        // Optional for the same reason as the Analyst's: the shape of the session is in the
        // cached SESSION INDEX, so a mandatory overview call only bought a turn.
        requiredTools: requiredToolsFromEnv(),
        // The table's per-phase level, same as every other agent. Without it this branch —
        // the one that actually runs — fell through to the model's own default, which on a
        // local hybrid model means it thinks until it stops wanting to: 18.332 tokens on one
        // turn that never answered, measured 2026-09-05, against 688 at `medium`. The reduced
        // fallback below always passed it; only this path dropped it.
        ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        maxToolCalls: parseInt(process.env.AGENTIC_GEMINI_MAX_TOOL_CALLS || '3', 10),
        // Reject a placeholder/empty narrative so a `narrative: "..."` does not become a silent
        // empty summary. The model sees the shortfall as a retry error; the non-agentic Writer
        // fallback (acts.ts) catches anything that still cannot clear it.
        minFieldLengths: { narrative: WRITER_MIN_NARRATIVE_LEN },
        cachedPrefix: sessionTranscriptPrefix(input.sessionId, input.narrativeText, input.campaignId),
        systemPrompt: sessionAgentSystemPrompt(input.manifesto || ''),
        userPrompt: agenticLegacyWriterPrompt(input, analystJson, TRANSCRIPT_IN_PREFIX) + langDirective
    });

    return {
        data: result.output,
        tokens: result.usage,
        debug: JSON.stringify(result.transcript, null, 2),
        provider,
        model
    };
}
