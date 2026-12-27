/**
 * The summary pass: STEP A (Analyst, or hydration from the DB with skipAnalysis) and STEP B
 * (agentic Writer with a legacy fallback), over the whole session in one context.
 *
 * This used to be a loop over «acts», parts of a session cut by length and summarised one after
 * the other, their facts and prose glued back together. Removed on 2026-09-25: the model reads the
 * whole session or the run stops (`summary/index.ts`, `SessionTooLargeError`).
 */

import {
    getSessionLog,
    inventoryRepository,
    questRepository,
    bestiaryRepository,
    npcRepository,
    locationRepository
} from '../../db';
import { getSummaryClient, phaseConfigFor } from '../config';
import { contextLimitsFor, isAgenticSummaryEnabled } from '../ai/resolver';
import { scopeForCampaign } from '../ai/scope';
import { withRetry, safeJsonParse } from '../helpers';
import { AnalystOutput, ToneKey } from '../types';
import { monitor } from '../../monitor';
import { generateJson } from '../llm/generate';
import { WRITER_DM_PROMPT, WRITER_BARDO_PROMPT } from '../prompts';
import { aiOutputDirective, getCampaignLocale } from '../../i18n';
import { runWriterAgent } from '../agent/summaryAgents';
import { extractStructuredData, emptyAnalystOutput, hasAnalystOutputShape } from './analyst';
import { saveDebugFile } from './debug';
import {
    readSummaryCheckpoint,
    summaryCheckpointHash,
    writeSummaryCheckpoint,
} from './checkpoints';

interface PassTokens {
    input: number;
    output: number;
    inputChars: number;
    outputChars: number;
}

interface AnalystCheckpoint {
    data: AnalystOutput;
    tokens: PassTokens;
}

interface WriterCheckpoint {
    parsed: any;
    tokens: PassTokens;
}

/** A writer must return prose. Missing prose cannot be checkpointed as a completed pass. */
function writerNarrative(value: unknown): string | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = value as { narrative?: unknown };
    const prose = typeof result.narrative === 'string' ? result.narrative : null;
    return prose?.trim() || null;
}

/**
 * Checkpoints are keyed by act number (`session_summary_checkpoints.act_number`, part of the
 * primary key). There is one pass now, so it is always 1; the quest lifecycle keeps 0.
 */
const PASS = 1;

export interface SummaryPassParams {
    sessionId: string;
    tone: ToneKey;
    transcript: string;
    castContext: string;
    dynamicMemoryContext: string;
    worldManifesto: string;
    options: { skipAnalysis?: boolean; forceRegeneration?: boolean };
    campaignId: number | null;
    strictAgentic: boolean;
    /** generateSummary start timestamp (for the monitor). */
    startAI: number;
}

export interface SummaryPassResult {
    finalNarrative: string;
    accumulatedTokens: number;
    totalAnalystTokens: { input: number; output: number; inputChars: number; outputChars: number };
    totalWriterTokens: { input: number; output: number; inputChars: number; outputChars: number };
    aggregatedData: any;
}

export async function runSummaryPass(params: SummaryPassParams): Promise<SummaryPassResult> {
    const { sessionId, tone, transcript, castContext, dynamicMemoryContext, worldManifesto, options, campaignId, strictAgentic, startAI } = params;

    let accumulatedTokens = 0;
    const checkpointsEnabled = !options.forceRegeneration;
    const analystPhase = phaseConfigFor('analyst');
    const writerPhase = phaseConfigFor('summary');

    // Token Accumulators for Technical Report
    const totalAnalystTokens = { input: 0, output: 0, inputChars: 0, outputChars: 0 };
    const totalWriterTokens = { input: 0, output: 0, inputChars: 0, outputChars: 0 };

    // Data accumulator (Analyst + Writer)
    let aggregatedData: any = {
        title: "",
        narrativeBriefs: [] as string[],
        loot: [],
        loot_removed: [],
        quests: [],
        monsters: [],
        npc_dossier_updates: [],
        location_updates: [],
        travel_sequence: [],
        scenes: [],
        present_npcs: [],
        npc_locations: [],
        character_growth: [],
        npc_events: [],
        world_events: [],
        log: [],
        faction_updates: [],
        faction_affiliations: [],
        artifacts: [],
        artifact_events: []
    };

    // --- STEP A: ANALYST (for this part) ---
    let partialAnalystData: AnalystOutput = emptyAnalystOutput();

    if (!options.skipAnalysis) {
        const analystInputHash = summaryCheckpointHash([
            'analyst', analystPhase.provider, analystPhase.model,
            transcript, castContext,
            dynamicMemoryContext, worldManifesto,
            campaignId, strictAgentic,
        ]);
        const storedAnalyst = readSummaryCheckpoint<AnalystCheckpoint>(
            checkpointsEnabled, sessionId, PASS, 'analyst', analystInputHash,
        );
        let analystResult = storedAnalyst && hasAnalystOutputShape(storedAnalyst.data)
            ? storedAnalyst : null;
        if (analystResult) {
            console.log('[Bardo] 💾 Analyst ripreso dal checkpoint.');
        } else {
            analystResult = await extractStructuredData(
                sessionId,
                transcript,
                castContext,
                dynamicMemoryContext,
                worldManifesto,
            );
            // The provider has already answered successfully. Persist
            // before starting Writer so a later 503 never charges this
            // Analyst a second time.
            writeSummaryCheckpoint(
                checkpointsEnabled,
                sessionId,
                PASS,
                'analyst',
                analystInputHash,
                analystResult,
            );
        }
        partialAnalystData = analystResult.data;

        // Aggregate Analyst Tokens
        totalAnalystTokens.input += analystResult.tokens.input;
        totalAnalystTokens.output += analystResult.tokens.output;
        totalAnalystTokens.inputChars += analystResult.tokens.inputChars;
        totalAnalystTokens.outputChars += analystResult.tokens.outputChars;
    } else {
        // HYDRATION
        console.log(`[Bardo] ⏩ Skipping Analysis. Hydrating from DB for session ${sessionId}...`);

        // Hydrate Loot
        const dbLoot = inventoryRepository.getSessionInventory(sessionId);
        partialAnalystData.loot = dbLoot.map((l: any) => ({
            name: l.item_name,
            quantity: l.quantity,
            description: l.description
        }));

        // Hydrate Quests
        const dbQuests = questRepository.getSessionQuests(sessionId);
        partialAnalystData.quests = dbQuests.map((q: any) => ({
            title: q.title,
            description: q.description,
            status: q.status
        }));

        // Hydrate Monsters
        const dbMonsters = bestiaryRepository.getSessionMonsters(sessionId);
        partialAnalystData.monsters = dbMonsters.map((m: any) => ({
            name: m.name,
            status: m.status,
            description: m.description,
            abilities: safeJsonParse(m.abilities) || [],
            weaknesses: safeJsonParse(m.weaknesses) || [],
            resistances: safeJsonParse(m.resistances) || []
        }));

        // Hydrate NPCs
        const dbNpcs = npcRepository.getSessionEncounteredNPCs(sessionId);
        partialAnalystData.present_npcs = dbNpcs.map((n: any) => n.name);
        // Note: npc_dossier_updates is slightly different than encountered, it tracks CHANGES.
        // We might not be able to fully reconstruct "updates" vs "state", but for narrative context, present_npcs is key.

        // Hydrate Location/Travel
        const travelLog = locationRepository.getSessionTravelLog(sessionId);
        partialAnalystData.travel_sequence = travelLog.map((t: any) => ({
            macro: t.macro_location,
            micro: t.micro_location,
            reason: "Recorded in log"
        }));

        // If we have travel log, we can infer location updates roughly or leave empty as they are for atlas
        // partialAnalystData.location_updates = ...

        // Hydrate Logs
        partialAnalystData.log = getSessionLog(sessionId);
    }

    // Merge Analyst data
    if (partialAnalystData.loot) aggregatedData.loot.push(...partialAnalystData.loot);
    if (partialAnalystData.loot_removed) aggregatedData.loot_removed.push(...partialAnalystData.loot_removed);
    if (partialAnalystData.quests) aggregatedData.quests.push(...partialAnalystData.quests);
    if (partialAnalystData.monsters) aggregatedData.monsters.push(...partialAnalystData.monsters);
    if (partialAnalystData.npc_dossier_updates) aggregatedData.npc_dossier_updates.push(...partialAnalystData.npc_dossier_updates);
    if (partialAnalystData.location_updates) aggregatedData.location_updates.push(...partialAnalystData.location_updates);
    if (partialAnalystData.travel_sequence) aggregatedData.travel_sequence.push(...partialAnalystData.travel_sequence);
    // Scenes are their own cut of the evening; they aggregate like the travel, on their own minutes.
    if (partialAnalystData.scenes) aggregatedData.scenes.push(...partialAnalystData.scenes);
    if (partialAnalystData.present_npcs) aggregatedData.present_npcs.push(...partialAnalystData.present_npcs);
    if (partialAnalystData.npc_locations) aggregatedData.npc_locations.push(...partialAnalystData.npc_locations);
    if (partialAnalystData.log) aggregatedData.log.push(...partialAnalystData.log);
    if (partialAnalystData.character_growth) aggregatedData.character_growth.push(...partialAnalystData.character_growth);
    if (partialAnalystData.npc_events) aggregatedData.npc_events.push(...partialAnalystData.npc_events);
    if (partialAnalystData.world_events) aggregatedData.world_events.push(...partialAnalystData.world_events);
    // 🆕 Faction System
    if (partialAnalystData.faction_updates) aggregatedData.faction_updates.push(...partialAnalystData.faction_updates);
    if (partialAnalystData.faction_affiliations) aggregatedData.faction_affiliations.push(...partialAnalystData.faction_affiliations);
    // 🆕 Party Alignment
    if (partialAnalystData.party_alignment_change) {
        aggregatedData.party_alignment_change = partialAnalystData.party_alignment_change;
    }
    // 🆕 Artifacts
    if (partialAnalystData.artifacts) aggregatedData.artifacts.push(...partialAnalystData.artifacts);
    // 🆕 Artifact Events
    if (partialAnalystData.artifact_events) aggregatedData.artifact_events.push(...partialAnalystData.artifact_events);

    // --- STEP B: WRITER (for this part) ---
    console.log(`[Bardo] ✍️ STEP 2: Scrittore (${tone})...`);
    const partialAnalystJson = JSON.stringify(partialAnalystData, null, 2);
    let parsed: any = null;

    let reducePrompt = "";
    const narrativeContext = `TRANSCRIPT:\n${transcript}`;

    if (tone === 'DM') {
        reducePrompt = WRITER_DM_PROMPT(castContext, dynamicMemoryContext, partialAnalystJson)
            + `\n\n${narrativeContext}`;
    } else {
        reducePrompt = WRITER_BARDO_PROMPT(tone, castContext, dynamicMemoryContext, partialAnalystJson)
            + `\n\n${narrativeContext}`;
    }
    // The narration's output language = the campaign's language (prompt in canonical
    // English, the final directive imposes the output language).
    if (campaignId) {
        reducePrompt += aiOutputDirective(getCampaignLocale(campaignId));
    }

    console.log(`[Bardo] 📏 Dimensione Prompt Scrittore: ${reducePrompt.length} chars`);

    saveDebugFile(sessionId, 'writer_prompt.txt', reducePrompt);

    const agenticWriter = Boolean(campaignId && isAgenticSummaryEnabled(scopeForCampaign(campaignId)));
    const writerInputHash = summaryCheckpointHash([
        'writer', writerPhase.provider, writerPhase.model,
        reducePrompt, worldManifesto,
        campaignId, strictAgentic, agenticWriter,
    ]);
    const storedWriter = readSummaryCheckpoint<WriterCheckpoint>(
        checkpointsEnabled, sessionId, PASS, 'writer', writerInputHash,
    );
    const cachedWriter = storedWriter && writerNarrative(storedWriter.parsed) ? storedWriter : null;
    let writerTokens: PassTokens = { input: 0, output: 0, inputChars: 0, outputChars: 0 };

    if (cachedWriter) {
        parsed = cachedWriter.parsed;
        writerTokens = cachedWriter.tokens;
        console.log('[Bardo] 💾 Writer ripreso dal checkpoint.');
    } else {
        if (campaignId && agenticWriter) {
            try {
                console.log('[Bardo] 🧭 Scrittore agentico DB/RAG...');
                const writerAgent = await runWriterAgent({
                    campaignId,
                    sessionId,
                    tone,
                    narrativeText: transcript,
                    castContext,
                    memoryContext: dynamicMemoryContext,
                    analystData: partialAnalystData,
                    manifesto: worldManifesto
                });

                saveDebugFile(sessionId, 'writer_agent_response.json', writerAgent.debug);

                if (writerNarrative(writerAgent.data)) {
                    parsed = writerAgent.data;
                    writerTokens = {
                        input: writerAgent.tokens.input,
                        output: writerAgent.tokens.output,
                        inputChars: writerAgent.tokens.inputChars,
                        outputChars: writerAgent.tokens.outputChars,
                    };
                    monitor.logAIRequestWithCost('summary', writerAgent.provider, writerAgent.model, writerAgent.tokens.input, writerAgent.tokens.output, writerAgent.tokens.cached || 0, Date.now() - startAI, false);
                }
            } catch (writerAgentError: any) {
                console.warn(`[Bardo] ⚠️ Scrittore agentico fallito, fallback legacy: ${writerAgentError?.message || writerAgentError}`);
                if (strictAgentic) {
                    throw writerAgentError;
                }
            }
        } else if (campaignId) {
            console.log('[Bardo] Scrittore agentico disattivato per questa campagna.');
        }

        if (!parsed) {
            if (strictAgentic && campaignId && agenticWriter) {
                throw new Error('WRITER_OUTPUT_INVALID: Scrittore agentico senza narrazione valida');
            }
            const writerSystemContent = worldManifesto
                ? `You are an expert D&D assistant. Use the following WORLD MANIFESTO as the campaign's context:\n\n${worldManifesto}\n\nAnswer ONLY with valid JSON.`
                : "You are an expert D&D assistant. Answer ONLY with valid JSON.";

            const route = await getSummaryClient();
            const ai = await withRetry(() => generateJson({
                route,
                label: 'summary',
                system: writerSystemContent,
                prompt: reducePrompt,
                // No output cap, on any provider: the window is resolved from the node's own
                // measurement, and on a thinking model a cap is spent on the reasoning before
                // a character of the answer is emitted. This override used to force local
                // Ollama back to 8.192 despite a 262.144-token probe.
            }));
            const { input: inputTokens, output: outputTokens, cached: cachedTokens } = ai.usage;

            // 🆕 Context Window Logging + Prompt Caching Stats
            // The limit of the provider actually used by the route, not the instance's.
            const contextLimit = contextLimitsFor(route.provider).input;
            const contextPct = ((inputTokens / contextLimit) * 100).toFixed(1);
            const cachePct = inputTokens > 0 ? ((cachedTokens / inputTokens) * 100).toFixed(1) : '0';
            const cacheInfo = cachedTokens > 0 ? ` | 💾 Cached: ${cachedTokens.toLocaleString()} (${cachePct}%)` : '';
            console.log(`[Bardo] 📊 Token Usage: ${inputTokens.toLocaleString()}/${contextLimit.toLocaleString()} (${contextPct}%)${cacheInfo}`);

            const content = ai.content || "{}";
            saveDebugFile(sessionId, 'writer_response.txt', content);

            writerTokens = {
                input: inputTokens,
                output: outputTokens,
                inputChars: reducePrompt.length,
                outputChars: content.length,
            };

            parsed = ai.parsed;
        }

        if (!writerNarrative(parsed)) {
            throw new Error('WRITER_OUTPUT_INVALID: nessuna narrazione valida');
        }

        writeSummaryCheckpoint(
            checkpointsEnabled,
            sessionId,
            PASS,
            'writer',
            writerInputHash,
            { parsed, tokens: writerTokens } satisfies WriterCheckpoint,
        );
    }

    accumulatedTokens += writerTokens.input + writerTokens.output;
    totalWriterTokens.input += writerTokens.input;
    totalWriterTokens.output += writerTokens.output;
    totalWriterTokens.inputChars += writerTokens.inputChars;
    totalWriterTokens.outputChars += writerTokens.outputChars;

    const partialNarrative = writerNarrative(parsed)!;

    const finalNarrative = partialNarrative;

    // Merge the writer's data
    // NOTE: character_growth, npc_events, world_events, log are now handled by Analyst
    // if (parsed.character_growth) aggregatedData.character_growth.push(...parsed.character_growth);
    // if (parsed.npc_events) aggregatedData.npc_events.push(...parsed.npc_events);
    // if (parsed.world_events) aggregatedData.world_events.push(...parsed.world_events);
    // if (parsed.log) aggregatedData.log.push(...parsed.log);

    // Title (take the first valid one)
    if (!aggregatedData.title && typeof parsed.title === 'string' && parsed.title.trim()) {
        aggregatedData.title = parsed.title.trim();
    }

    // NarrativeBrief
    if (typeof parsed.narrativeBrief === 'string' && parsed.narrativeBrief.trim().length > 10) {
        aggregatedData.narrativeBriefs.push(parsed.narrativeBrief.trim());
    } else if (partialNarrative && partialNarrative.length > 10) {
        // Fallback: use the first 1800 chars of the partial narrative
        const fallbackBrief = partialNarrative.substring(0, 1800) + (partialNarrative.length > 1800 ? "..." : "");
        aggregatedData.narrativeBriefs.push(fallbackBrief);
    }


    return { finalNarrative, accumulatedTokens, totalAnalystTokens, totalWriterTokens, aggregatedData };
}
