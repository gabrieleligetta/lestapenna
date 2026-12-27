/**
 * Bard summary pipeline facade and orchestrator.
 */

import {
    factionRepository,
    clearSessionSummaryCheckpoints,
    getSessionAIOutput,
    getSessionCampaignId,
    getSessionNotes,
    getSessionStartTime,
    getSessionTranscript
} from '../../db';
import { config } from '../../config';
import { monitor } from '../../monitor';
import { getSummaryClient } from '../config';
import { getOrCreateManifesto } from '../manifesto';
import { normalizeMonsterList } from '../monsterContract';
import { parseSummaryData } from '../summaryData';
import { SummaryResponse, ToneKey } from '../types';
import { runSummaryPass } from './pass';
import { QuestLifecycleOutputError, runQuestLifecycleAgent } from '../agent/questLifecycle';
import { agentContextWindow, isPaidCloudProvider } from '../agent/runtime';
import { assertFitsOneCall } from '../agent/summaryAgents';
import { buildCastContext, buildDynamicMemoryContext } from './hydration';
import { saveDebugFile } from './debug';
import { finalizeSummary } from './finalize';
import { processChronologicalSession } from '../../utils/transcript';
import { SummaryPipelineContext } from './types';
import { ProviderCallError } from '../ai/providerErrors';
import { releaseSessionCaches, sweepOrphanCaches } from '../ai/geminiCache';
import { DEFAULT_LOCALE, getCampaignLocale, t } from '../../i18n';
import { readSummaryCheckpoint, summaryCheckpointHash, writeSummaryCheckpoint } from './checkpoints';
import type { QuestLifecycleRunResult } from '../agent/questLifecycle';

function readCachedSummary(sessionId: string, tone: ToneKey): SummaryResponse | null {
    const cached = getSessionAIOutput(sessionId);
    const cachedSummary = cached ? parseSummaryData(cached.summaryData) : null;
    if (!cached || !cachedSummary) return null;

    if (cachedSummary.metadata.tone !== tone) {
        console.log(`[Bardo] ⚠️ Cache trovata ma con tono diverso (${cachedSummary.metadata.tone} vs ${tone}). Rigenero.`);
        return null;
    }

    console.log(`[Bardo] 💾 Trovata cache valida (generata il ${new Date(cached.lastGeneratedAt).toLocaleString()}). Uso dati salvati.`);
    // Covers a crash between saveSessionAIOutput() and the ordinary cleanup in
    // finalizeSummary(): the completed cache supersedes every per-act row.
    clearSessionSummaryCheckpoints(sessionId);
    console.log(`[Bardo] 🔍 DEBUG Cache artifacts: ${JSON.stringify(cached.analystData.artifacts?.slice(0, 2) || 'undefined')}`);
    return {
        summary: cachedSummary.narrative,
        title: cachedSummary.metadata.title,
        tokens: cachedSummary.metadata.tokens,
        narrativeBrief: cachedSummary.brief,
        log: cached.analystData.log,
        character_growth: cached.analystData.character_growth,
        npc_events: cached.analystData.npc_events,
        world_events: cached.analystData.world_events,
        loot: cached.analystData.loot,
        loot_removed: cached.analystData.loot_removed,
        quests: cached.analystData.quests,
        quest_lifecycle: cached.analystData.quest_lifecycle,
        monsters: normalizeMonsterList(cached.analystData.monsters),
        npc_dossier_updates: cached.analystData.npc_dossier_updates,
        location_updates: cached.analystData.location_updates,
        travel_sequence: cached.analystData.travel_sequence,
        scenes: cached.analystData.scenes,
        present_npcs: cached.analystData.present_npcs,
        npc_locations: cached.analystData.npc_locations || [],
        faction_updates: cached.analystData.faction_updates || [],
        faction_affiliations: cached.analystData.faction_affiliations || [],
        party_alignment_change: cached.analystData.party_alignment_change,
        artifacts: cached.analystData.artifacts || [],
        artifact_events: cached.analystData.artifact_events || []
    };
}

export async function generateSummary(
    sessionId: string,
    tone: ToneKey = 'DM',
    narrativeText?: string,
    options: { skipAnalysis?: boolean; forceRegeneration?: boolean } = {}
): Promise<SummaryResponse> {
    const startAI = Date.now();
    try {
        const { model, provider, creds, contextTokens } = await getSummaryClient();
        console.log(`[Bardo] 📚 Generazione Riassunto per sessione ${sessionId} (Model: ${model}, Force: ${options.forceRegeneration})...`);

        // A Gemini cache is billed by the hour, and the `finally` below cannot run after a
        // SIGKILL. This is the only thing that collects what a killed process left behind —
        // including this very session's, if this is a rerun after one.
        if (provider === 'gemini') await sweepOrphanCaches(creds, sessionId);

        if (!options.forceRegeneration) {
            const cached = readCachedSummary(sessionId, tone);
            if (cached) return cached;
        }

        const transcriptions = getSessionTranscript(sessionId);
        const notes = getSessionNotes(sessionId);
        const startTime = getSessionStartTime(sessionId) || 0;
        const campaignId = getSessionCampaignId(sessionId) ?? null;

        if (transcriptions.length === 0 && notes.length === 0) {
            const emptyLocale = campaignId ? getCampaignLocale(campaignId) : DEFAULT_LOCALE;
            return {
                summary: t(emptyLocale, 'summary.noTranscript'),
                title: t(emptyLocale, 'summary.emptySession'),
                tokens: 0,
                isEmpty: true,
            };
        }

        const partyFaction = campaignId ? factionRepository.getPartyFaction(campaignId) : null;
        const { castContext, playerCharacterNames } = buildCastContext(transcriptions, campaignId, partyFaction);

        let fullDialogue: string;
        if (narrativeText && narrativeText.length > 100) {
            fullDialogue = narrativeText;
            console.log(`[Bardo] ✅ Usando testo narrativo pulito (${fullDialogue.length} chars)`);
        } else {
            fullDialogue = processChronologicalSession(transcriptions, notes, startTime, campaignId || 0).linearText;
            console.log(`[Bardo] ⚠️ Fallback a trascrizioni standard (${fullDialogue.length} chars)`);
        }

        const dynamicMemoryContext = campaignId
            ? await buildDynamicMemoryContext(campaignId, fullDialogue, playerCharacterNames, partyFaction)
            : "";

        let worldManifesto = "";
        if (campaignId) {
            try {
                worldManifesto = await getOrCreateManifesto(campaignId);
            } catch (err) {
                console.error(`[Bardo] ⚠️ Failed to generate World Manifesto:`, err);
            }
        }

        const strictAgentic = Boolean((config.features as any).enableLocalStructuredPipeline || process.env.AGENTIC_STRICT === 'true');

        // One context or an error: the session is never cut into acts (see `SessionTooLargeError`).
        // Checked here on the transcript alone, before the memory and the manifesto are built,
        // so a session that cannot fit pays for nothing; the agents re-check their full input.
        // Only a node we actually measure gets asked — a paid provider's window is far above a
        // session, and `agentContextWindow` answers a placeholder for it.
        if (!isPaidCloudProvider(provider)) {
            const measuredWindow = await agentContextWindow(provider, model, creds?.baseUrl, contextTokens);
            assertFitsOneCall('Bardo', provider, model, measuredWindow, [fullDialogue]);
        }

        const pipelineContext: SummaryPipelineContext = {
            sessionId,
            tone,
            options,
            startAI,
            campaignId,
            castContext,
            playerCharacterNames,
            fullDialogue,
            dynamicMemoryContext,
            worldManifesto,
            strictAgentic
        };

        const result = await runSummaryPass({
            sessionId: pipelineContext.sessionId,
            tone: pipelineContext.tone,
            transcript: fullDialogue,
            castContext: pipelineContext.castContext,
            dynamicMemoryContext: pipelineContext.dynamicMemoryContext,
            worldManifesto: pipelineContext.worldManifesto,
            options: pipelineContext.options,
            campaignId: pipelineContext.campaignId,
            strictAgentic: pipelineContext.strictAgentic,
            startAI: pipelineContext.startAI
        });

        if (campaignId && !options.skipAnalysis) {
            // The quest lifecycle runs after the pass: a closure is judged against the whole
            // session and the analyst's facts, once.
            try {
                const lifecycleStartedAt = Date.now();
                /*
                 * The last paid stage of the summary that could still be bought
                 * twice.
                 *
                 * Every act is checkpointed, so a failure after the acts resumed
                 * them for free — and then replayed this multi-turn agent in
                 * full, at full price, because it had no checkpoint of its own.
                 * Same mechanism as the acts, stored as the analyst work it is
                 * (it runs in the analyst phase) but under act 0: the acts own
                 * 1..n, so the slot is free and no migration is needed — the
                 * table's CHECK constraint allows only 'analyst' and 'writer'.
                 */
                const lifecycleInputHash = summaryCheckpointHash([
                    'quest-lifecycle', campaignId, fullDialogue,
                    JSON.stringify(result.aggregatedData ?? null), worldManifesto,
                ]);
                const checkpointsEnabled = !options.forceRegeneration;
                const cachedLifecycle = readSummaryCheckpoint<QuestLifecycleRunResult>(
                    checkpointsEnabled, sessionId, 0, 'analyst', lifecycleInputHash,
                );
                if (cachedLifecycle) {
                    console.log('[Bardo] 💾 Quest lifecycle ripreso dal checkpoint.');
                }
                const lifecycle = cachedLifecycle ?? await runQuestLifecycleAgent({
                    campaignId,
                    sessionId,
                    narrativeText: fullDialogue,
                    analystData: result.aggregatedData,
                    manifesto: worldManifesto
                });
                if (!cachedLifecycle) {
                    writeSummaryCheckpoint(
                        checkpointsEnabled, sessionId, 0, 'analyst',
                        lifecycleInputHash, lifecycle,
                    );
                }
                result.accumulatedTokens += lifecycle.tokens.input + lifecycle.tokens.output;
                result.totalAnalystTokens.input += lifecycle.tokens.input;
                result.totalAnalystTokens.output += lifecycle.tokens.output;
                result.totalAnalystTokens.inputChars += lifecycle.tokens.inputChars;
                result.totalAnalystTokens.outputChars += lifecycle.tokens.outputChars;
                if (!cachedLifecycle
                    && lifecycle.provider && lifecycle.model
                    && lifecycle.tokens.input + lifecycle.tokens.output > 0) {
                    monitor.logAIRequestWithCost(
                        'quest-lifecycle',
                        lifecycle.provider,
                        lifecycle.model,
                        lifecycle.tokens.input,
                        lifecycle.tokens.output,
                        lifecycle.tokens.cached || 0,
                        Date.now() - lifecycleStartedAt,
                        false
                    );
                }
                result.aggregatedData.quest_lifecycle = lifecycle.data;
                result.aggregatedData.quests = lifecycle.data.decisions
                    .filter(decision =>
                        decision.confidence === 'HIGH' &&
                        (decision.action === 'STATUS_CHANGE' || decision.action === 'CREATE')
                    )
                    .map(decision => ({
                        id: decision.id,
                        title: decision.title,
                        description: decision.description,
                        status: decision.proposed_status,
                        type: decision.type
                    }));
                saveDebugFile(sessionId, 'quest_lifecycle_agent.json', lifecycle.debug);
            } catch (error: any) {
                // A malformed specialist result is not equivalent to a valid audit with no
                // decisions. Stop here so the session can be retried from its checkpoints instead
                // of persisting `quests: []` and silently losing a candidate the Analyst found.
                if (error instanceof QuestLifecycleOutputError) throw error;
                if (error instanceof ProviderCallError && (error.classification.retryable
                    || ['AUTH_FAILED', 'QUOTA_EXHAUSTED'].includes(error.classification.kind))) {
                    throw error;
                }
                // Fail closed: no output of the general Analyst may mutate a quest
                // if the lifecycle specialist has not completed its check.
                console.error(`[Quest Lifecycle] ⚠️ Valutazione fallita, quest invariate: ${error?.message || error}`);
                result.aggregatedData.quest_lifecycle = { decisions: [] };
                result.aggregatedData.quests = [];
            }
        }

        return finalizeSummary(sessionId, tone, result);
    } catch (err: any) {
        console.error("[Bardo] ❌ Errore finale:", err);
        throw err;
    } finally {
        // Deliberately here and not on the success path: an explicit cache keeps costing money
        // until its TTL runs out, and the two ways out of this function that are not `return`
        // are exactly the ways a session goes wrong.
        await releaseSessionCaches(sessionId);
    }
}

export { extractStructuredData } from './analyst';
export { prepareCleanText } from './transcript';
