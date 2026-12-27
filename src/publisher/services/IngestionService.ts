/**
 * Ingestion Service - RAG updates, batch validation, and database synchronization
 */

import { placeIdMatchesNames, resolveEntity, stampAnalystIds } from '../../services/entityResolver';
import { validationTally } from '../../utils/validationTally';
import { db } from '../../db/client';
import type { AtlasEntryFull, NpcEntry } from '../../db/types';
import { arriveAt, describePlace } from '../../services/atlasEntries';
import { TextChannel } from 'discord.js';
import { sessionPhaseManager } from '../../services/SessionPhaseManager';
import {
    updateSessionTitle,
    addNpcEvent,
    addWorldEvent,
    addQuest,
    upsertMonster,
    updateSessionPresentNPCs,
    markNpcDirty,
    markAtlasDirty,
    clearSessionDerivedData,
    addSessionLog,
    clearSessionLog,
    addQuestEvent,
    addBestiaryEvent,
    addAtlasEvent,
    factionRepository,
    locationRepository,
    npcRepository,
    getSessionStartTime,
    getNpcHistory,
    normalizeQuestStatus,
    normalizeQuestType,
    QuestStatus,
    questLifecycleRepository,
    questRepository,
    getSessionAIOutput,
    updateAnalystData,
} from '../../db';
import { t, getCampaignLocale, getGuildLocale } from '../../i18n';
import {
    ingestSessionComplete,
    validateBatch,
    ingestGenericEvent,
    deduplicateNpcBatch,
    reconcileNpcName,
    smartMergeBios,
    reconcileLocationName,
    deduplicateLocationBatch,
    deduplicateMonsterBatch,
    reconcileMonsterName,
    reconcileQuestTitle,
    syncAllDirtyNpcs,
    syncAllDirtyCharacters,
    syncAllDirtyAtlas,
    syncAllDirtyBestiary,
    syncAllDirtyInventory,
    syncAllDirtyQuests,
    syncAllDirtyFactions,
    syncAllDirtyArtifacts,
    syncAllDirtyTimeline,
    cleanEntityName
} from '../../bard';
import { invalidateManifesto } from '../../bard/manifesto';
import { resolveSessionPlaces, type TravelEntry } from '../../bard/places';
import {
    currentRagStaging,
    resetRagStaging,
    runWithRagStaging,
} from '../../bard/rag/staging';
import { flushRagStaging } from '../../bard/rag/sync';
import { sessionLifecycleRepository } from '../../db/repositories/SessionLifecycleRepository';
import { processArtifacts } from './artifactIngestion';
import { processValidatedEvents } from './validatedEventIngestion';
import { applyDeclaredRename, knownByShortId } from './renameOnIngest';
import { processFactionAffiliations, processFactionUpdates } from './factionIngestion';
import { isNearDuplicateOfExistingHistory } from './historyDedup';
export { isNearDuplicateOfExistingHistory } from './historyDedup';

/** Canonical atlas names keyed by the raw "macro|micro" the Analyst wrote. */
type AtlasNameMap = Map<string, { macro: string; micro: string }>;

const atlasNameKey = (macro?: string, micro?: string): string =>
    `${(macro || '').trim().toLowerCase()}|${(micro || '').trim().toLowerCase()}`;

function rememberCanonicalName(map: AtlasNameMap, rawMacro: string, rawMicro: string, macro: string, micro: string): void {
    map.set(atlasNameKey(rawMacro, rawMicro), { macro, micro });
}


export class IngestionService {
    /**
     * Ingests session summary into RAG
     */
    async ingestSummary(sessionId: string, summary: any): Promise<void> {
        await ingestSessionComplete(sessionId, summary);
        console.log(`[Monitor] 🧠 Memoria RAG aggiornata`);
    }

    /**
     * Updates session title in database
     */
    updateSessionTitle(sessionId: string, title: string): void {
        updateSessionTitle(sessionId, title);
    }

    /**
     * Clears all derived data for a session (history, loot, quests)
     */
    clearSessionData(sessionId: string): void {
        clearSessionDerivedData(sessionId);
    }

    /**
     * Processes and validates batch events, then writes to database
     */
    async processBatchEventsForFinalization(
        campaignId: number,
        sessionId: string,
        result: any,
        channel?: TextChannel,
        isSilent: boolean = false,
    ): Promise<void> {
        // DOMAIN_APPLIED is the owner of a fresh outbox — on its first attempt.
        // A resume keeps what the finished sub-steps staged, since they are not
        // run again; the one that failed re-stages by upsert on the same keys.
        if (!sessionLifecycleRepository.hasSubsteps(sessionId, 'DOMAIN_APPLIED')) {
            resetRagStaging(sessionId);
        }
        await runWithRagStaging(campaignId, sessionId, () =>
            this.processBatchEvents(campaignId, sessionId, result, channel, isSilent, true, true),
        );
    }

    /**
     * One named piece of the domain update, done at most once per session.
     *
     * The update is a long chain — a validator call, reconciliations that ask a
     * model, and history rows that only ever append — and it used to be one
     * checkpoint: a failure near the end, then a resume, bought the whole chain
     * again and wrote its history twice. Each piece now leaves its own mark and
     * its own result, so a resume starts at the piece that failed. That piece is
     * still replayed whole; the unit of repetition is a sub-step, not a row.
     * Off (`ledgerSessionId` null) for $rebuild and friends, which re-apply on
     * purpose.
     */
    private async checkpointed<T>(ledgerSessionId: string | null, name: string, run: () => Promise<T>): Promise<T> {
        if (!ledgerSessionId) return run();
        const key = `DOMAIN_APPLIED:${name}`;
        const done = sessionLifecycleRepository.getSubstep(ledgerSessionId, key);
        if (done) {
            console.log(`[Ingestion] ⏭️ ${name}: already applied before the interruption, skipped`);
            return done.value as T;
        }
        const value = await run();
        sessionLifecycleRepository.completeSubstep(ledgerSessionId, key, value);
        return value;
    }

    async processBatchEvents(
        campaignId: number,
        sessionId: string,
        result: any,
        channel?: TextChannel,
        isSilent: boolean = false,
        /**
         * Whether this run may pay for a transcript reading when the Analyst gave no
         * anchors. True only from the live finalization below: every other caller is
         * re-ingesting a cached `analyst_data`, and an archive of twenty sessions would
         * otherwise buy twenty calls nobody asked for.
         */
        allowPlacesDetection: boolean = false,
        /** Sub-step checkpoints: only the live finalization resumes, see `checkpointed`. */
        checkpoints: boolean = false,
    ): Promise<void> {
        const step = <T>(name: string, run: () => Promise<T>) =>
            this.checkpointed(checkpoints ? sessionId : null, name, run);

        // Prepare batch input
        const batchInput: any = {};

        // Fetch session timestamp for history records
        const sessionStartTime = getSessionStartTime(sessionId) || Date.now();

        if (result.character_growth?.length) batchInput.character_events = result.character_growth;
        if (result.npc_events?.length) batchInput.npc_events = result.npc_events;
        if (result.world_events?.length) batchInput.world_events = result.world_events;
        if (result.artifact_events?.length) batchInput.artifact_events = result.artifact_events;
        if (result.loot?.length) batchInput.loot = result.loot;
        if (result.loot_removed?.length) batchInput.loot_removed = result.loot_removed;
        // The new lifecycle is already a specialized evidence-based step:
        // it must not go back into the generic Validator, which historically
        // could discard or downgrade COMPLETED to IN_PROGRESS.
        if (!result.quest_lifecycle && result.quests?.length) batchInput.quests = result.quests;

        // 📍 PHASE: VALIDATING
        sessionPhaseManager.setPhase(sessionId, 'VALIDATING');

        // Execute batch validation
        let validated: any = {
            npc_events: { keep: [], skip: [] },
            character_events: { keep: [], skip: [] },
            world_events: { keep: [], skip: [] },
            artifact_events: { keep: [], skip: [] },
            loot: { keep: [], skip: [] },
            loot_removed: { keep: [], skip: [] },
            quests: { keep: [], skip: [] }
        };
        if (Object.keys(batchInput).length > 0) {
            console.log('[Validator] 🛡️ Validazione batch in corso...');
            validated = await step('validate', () => validateBatch(campaignId, batchInput));

            // A validator may classify only candidates it received; it must never become a
            // second extraction agent. This matters especially when quest_lifecycle owns quests:
            // `batchInput.quests` is intentionally absent, but a model once invented a quest in
            // `validated.quests.keep`, which then entered the legacy path beside the lifecycle
            // CREATE. Enforce lineage at the ingestion boundary even if the model/schema drifts.
            const inputQuests = batchInput.quests || [];
            const inputQuestIds = new Set(inputQuests.map((quest: any) => String(quest?.id || '').trim()).filter(Boolean));
            const inputQuestTitles = new Set(inputQuests.map((quest: any) => String(quest?.title || quest || '').trim().toLowerCase()).filter(Boolean));
            const validatedQuestKeep = validated.quests?.keep || [];
            const lineageQuestKeep = validatedQuestKeep.filter((quest: any) => {
                const id = String(quest?.id || '').trim();
                const title = String(quest?.title || quest || '').trim().toLowerCase();
                return (id && inputQuestIds.has(id)) || (title && inputQuestTitles.has(title));
            });
            if (lineageQuestKeep.length !== validatedQuestKeep.length) {
                console.warn(
                    `[Validator] ⚠️ Scartate ${validatedQuestKeep.length - lineageQuestKeep.length} ` +
                    'quest senza candidato di input (il Validator non può creare quest).'
                );
            }
            validated.quests = {
                keep: lineageQuestKeep,
                skip: validated.quests?.skip || []
            };

            const tally = validationTally(batchInput, validated);
            console.log(`[Validator] ✅ Validazione completata:`);
            console.log(`  - Tenuti: ${tally.kept}/${tally.given}`);
            console.log(`  - Scartati con motivo: ${tally.skipped}`);
            for (const reason of tally.reasons) console.log(`    · ${reason}`);
            if (tally.unaccounted !== 0) {
                console.warn(`[Validator] ⚠️ ${tally.unaccounted} voci senza esito: né tenute né scartate.`);
            }

            const factionsCount = (result.faction_updates?.length || 0);
            const artifactsCount = (result.artifacts?.length || 0);
            if (factionsCount > 0 || artifactsCount > 0) {
                console.log(`  - Rilevati: ${factionsCount} Fazioni, ${artifactsCount} Artefatti (Processati separatamente)`);
            }
        }

        if (result.quest_lifecycle?.decisions) {
            await step('quests', () => this.processQuestLifecycle(
                campaignId,
                sessionId,
                result.quest_lifecycle.decisions,
                sessionStartTime
            ));
        }

        // 🆕 Process Faction Updates (MOVED FIRST to ensure IDs exist)
        if (result.faction_updates?.length) {
            console.log(`[Ingestion] ⚔️ Salvataggio ${result.faction_updates.length} aggiornamenti fazioni...`);
            await step('factions', () => this.processFactionUpdates(campaignId, sessionId, result.faction_updates, sessionStartTime));
        }



        // 🆕 Process Party Alignment (via addFactionEvent on party faction)
        // Appends history rows: once per session, like everything around it.
        await step('alignment', async () => {
            if (result.party_alignment_change) {
                const { moral_impact, ethical_impact, reason, id } = result.party_alignment_change;
                if (moral_impact || ethical_impact) {
                    console.log(`[Ingestion] ⚖️ Allineamento Party: M:${moral_impact || 0} / E:${ethical_impact || 0} (${reason})`);

                    // Resolve party faction: try short_id first, then getPartyFaction
                    let partyFaction = null;
                    if (id) {
                        partyFaction = factionRepository.getFactionByShortId(campaignId, id);
                    }
                    if (!partyFaction) {
                        partyFaction = factionRepository.getPartyFaction(campaignId);
                    }

                    if (partyFaction) {
                        // addFactionEvent handles everything: inserts faction_history,
                        // updates factions.moral_score/ethical_score, recalculates labels,
                        // and if is_party=1 also updates campaigns.party_moral_score/party_ethical_score
                        factionRepository.addFactionEvent(partyFaction.id,
                            sessionId,
                            t(getCampaignLocale(campaignId), 'ingest.partyAlignment', { reason }),
                            'GENERIC',
                            false,
                            0, // reputation_change_value
                            moral_impact || 0,
                            ethical_impact || 0,
                            sessionStartTime
                        );
                        console.log(`[Ingestion] 🎭 Fazione Party aggiornata via addFactionEvent: ${partyFaction.name}`);
                    } else {
                        console.warn(`[Ingestion] ⚠️ Party faction non trovata per campagna ${campaignId}`);
                    }

                    // World event for audit trail
                    addWorldEvent(
                        campaignId,
                        sessionId,
                        t(getCampaignLocale(campaignId), 'ingest.partyAlignmentChanged', {
                            moral: moral_impact || 0, ethical: ethical_impact || 0, reason,
                        }),
                        'POLITICS',
                        undefined,
                        false,
                        sessionStartTime
                    );
                }
            }
        });

        // Process NPC dossier updates (metadata)
        if (result.npc_dossier_updates?.length) {
            await step('dossiers', () => this.processNpcDossierUpdates(campaignId, sessionId, result.npc_dossier_updates, sessionStartTime));
        }

        // Process location updates (metadata)
        let atlasNames: AtlasNameMap = new Map();
        if (result.location_updates?.length) {
            // Kept as entries: the travel step below reads it, possibly on a resume.
            atlasNames = new Map(await step('locations', async () => [
                ...(await this.processLocationUpdates(campaignId, sessionId, result.location_updates, sessionStartTime)),
            ]));
        }

        // Process monsters
        await step('monsters', () => this.processMonsters(campaignId, sessionId, result.monsters, sessionStartTime));

        // 🆕 Process Faction Affiliations (Process AFTER entities are created)
        if (result.faction_affiliations?.length) {
            console.log(`[Ingestion] 🤝 Salvataggio ${result.faction_affiliations.length} affiliazioni...`);
            await step('affiliations', () => this.processFactionAffiliations(campaignId, sessionId, result.faction_affiliations, sessionStartTime));
        }

        // Process present NPCs
        if (result.present_npcs?.length) {
            updateSessionPresentNPCs(sessionId, result.present_npcs);
        }

        // 🆕 Process Logs (Bullet points)
        if (result.log?.length) {
            console.log(`[Ingestion] 📝 Salvataggio ${result.log.length} voci di log...`);
            // Same rule as travel_sequence below: this method is re-run by
            // $racconta, $reprocess and by finalization resuming after a crash,
            // and session_logs only ever appends. Replace, never accumulate.
            clearSessionLog(sessionId);
            for (const entry of result.log) {
                addSessionLog(sessionId, entry);
                // Also ingest in RAG for better semantic search of specific actions
                await ingestGenericEvent(campaignId, sessionId, `[LOG AZIONE] ${entry}`, [], sessionStartTime);
            }
        }

        // 🆕 Process Travel Sequence and scenes
        // May buy a transcript-length places reading: once per session.
        await step('places', async () => {
            if (result.travel_sequence?.length || result.scenes?.length) {
                /*
                 * The places and the scenes of the evening, written onto the evening.
                 *
                 * The places used to be a loop of `updateLocation(..., sessionStartTime)`: every
                 * move of the session stamped with the same instant, which is why the history
                 * could say the party went down into the caves and the transcript could still
                 * show three hours in one room. `resolveSessionPlaces` turns the entries into
                 * segments — anchored by the `atMinute` the Analyst now reads off the markers in
                 * the transcript — writes the place onto the fragments each one covers, and
                 * rewrites this session's history with the real timestamps. When the answer came
                 * back without anchors it reads the transcript itself rather than leaving the
                 * evening in one place.
                 *
                 * The scenes ride along as a **separate cut**, on their own boundaries: an
                 * evening that never leaves one room still divides into what happened in it. The
                 * two never stand in for each other.
                 *
                 * Names are canonicalised first, exactly as before: location_history matches the
                 * atlas by name and nothing else, so a travel entry in the Analyst's raw wording
                 * points at no place at all once location_updates reconciled it to another.
                 */
                const travel = ((result.travel_sequence ?? []) as Array<TravelEntry & { location_id?: string }>).map((entry) => {
                    // An atlas id is taken only where it agrees with the names beside it (see
                    // `placeIdMatchesNames`); then the atlas spells the place.
                    const byId = entry.location_id ? locationRepository.getAtlasEntryByShortId(campaignId, entry.location_id) : null;
                    const canonical = byId && placeIdMatchesNames(byId, entry.macro, entry.micro)
                        ? { macro: byId.macro_location, micro: byId.micro_location }
                        : atlasNames.get(atlasNameKey(entry.macro, entry.micro));
                    return {
                        macro: canonical?.macro ?? entry.macro,
                        micro: canonical?.micro ?? entry.micro,
                        reason: entry.reason,
                        title: entry.title,
                        atMinute: entry.atMinute,
                    };
                });
                console.log(`[Ingestion] 🗺️ Salvataggio ${travel.length} spostamenti, ${result.scenes?.length ?? 0} scene...`);

                const placed = await resolveSessionPlaces({
                    sessionId,
                    campaignId,
                    travel,
                    scenes: result.scenes,
                    locale: getCampaignLocale(campaignId),
                    /*
                     * The net is for the evening being played, not for the archive.
                     *
                     * `analyst_data` cached before the markers existed carries no `atMinute`,
                     * and every cached re-ingestion reads
                     * exactly that cache. Leaving the fallback on here would make each of those
                     * commands quietly buy one transcript-length call per session. The archive
                     * pays for its places on purpose, through `npm run places:derive`.
                     */
                    detectWhenUnanchored: allowPlacesDetection,
                });

                if (placed.places.length === 0 && travel.length > 0) {
                    // Nothing anchorable and nothing detected: keep the old behaviour rather
                    // than leaving the campaign without a history at all.
                    locationRepository.clearSessionLocationHistory(sessionId);
                    for (const entry of travel) {
                        arriveAt(campaignId, entry.macro, entry.micro, { sessionId, reason: entry.reason, timestamp: sessionStartTime });
                    }
                } else {
                    console.log(`[Ingestion] 🗺️ ${placed.places.length} luoghi (${placed.source}) su ${placed.fragments} frammenti, ${placed.scenes.length} scene (${placed.sceneSource}).`);
                }
            }
        });

        await step('lastSeen', () => this.processNpcLastSeenLocations(
            campaignId,
            result.present_npcs || [],
            result.npc_locations || [],
            result.travel_sequence || []
        ));

        // 🆕 Process Artifacts (Magical/Legendary Items)
        if (result.artifacts?.length) {
            console.log(`[Ingestion] ✨ Salvataggio ${result.artifacts.length} artefatti...`);
            await step('artifacts', () => this.processArtifacts(campaignId, sessionId, result.artifacts, sessionStartTime));
        }

        // Process validated events (NOW CALLED AFTER UPDATES)
        if (validated) {
            await step('events', () => this.processValidatedEvents(campaignId, sessionId, validated, sessionStartTime));
        }

        // Every entity of the evening exists now: write its id into the stored analysis, so what the
        // session names keeps meaning that entity after a rename or a reused name. An enrichment, not
        // a step: if it fails the book still resolves the names at read, and the evening must not fail.
        try {
            const stored = getSessionAIOutput(sessionId)?.analystData;
            if (stored && stampAnalystIds(campaignId, stored)) updateAnalystData(sessionId, stored);
        } catch (error) {
            console.warn(`[Ingestion] ⚠️ Analysis ids not stamped for ${sessionId}: ${(error as Error).message}`);
        }

        if (!currentRagStaging()) {
            // Commands outside finalization preserve their historical immediate
            // behaviour. The session pipeline uses the durable final-stage path.
            sessionPhaseManager.setPhase(sessionId, 'SYNCING');
            await this.syncDirtyEntities(campaignId, validated, result, channel, isSilent);
            invalidateManifesto(campaignId);
        }
    }

    /** Generates all dirty cards, stages the summary, then loads embeddings once. */
    async syncRag(
        campaignId: number,
        sessionId: string,
        result: any,
        channel?: TextChannel,
        isSilent: boolean = false,
    ): Promise<void> {
        sessionPhaseManager.setPhase(sessionId, 'SYNCING');
        await runWithRagStaging(campaignId, sessionId, async () => {
            await this.syncDirtyEntities(campaignId, null, null, channel, isSilent, true);
            await this.ingestSummary(sessionId, result);
        });
        await flushRagStaging(campaignId, sessionId);
        invalidateManifesto(campaignId);
    }

    /**
     * Updates NPC last_seen_location using explicit per-NPC locations from the Analyst.
     * The location must resolve to an existing atlas entry; otherwise it is skipped.
     */
    private async processNpcLastSeenLocations(
        campaignId: number,
        presentNpcs: string[],
        npcLocations: Array<{ name: string; npc_id?: string; location_id?: string; macro?: string; micro?: string }>,
        travelSequence: Array<{ macro: string; micro: string; reason?: string }>
    ): Promise<void> {
        const locationsByNpc = new Map<string, { name: string; npc_id?: string; location_id?: string; macro?: string; micro?: string }>();
        const presentSet = new Set((presentNpcs || []).map(name => name.toLowerCase()));

        for (const raw of npcLocations || []) {
            if (!raw?.name) continue;
            // The id says which NPC; its filed name is what present_npcs and the dossier know.
            const byId = raw.npc_id ? npcRepository.getNpcByShortId(campaignId, raw.npc_id) : null;
            const loc = byId && !presentSet.has(raw.name.toLowerCase()) && presentSet.has(byId.name.toLowerCase())
                ? { ...raw, name: byId.name }
                : raw;
            if (presentSet.size > 0 && !presentSet.has(loc.name.toLowerCase())) continue;
            locationsByNpc.set(loc.name.toLowerCase(), loc);
        }

        // Backward-compatible safe fallback for old cached summaries: only stamp everyone
        // when the session has exactly one travel location. Multi-location sessions require
        // explicit per-NPC data to avoid assigning the party's final location to everyone.
        if (locationsByNpc.size === 0 && presentNpcs?.length && travelSequence?.length === 1) {
            const onlyLocation = travelSequence[0];
            for (const npcName of presentNpcs) {
                locationsByNpc.set(npcName.toLowerCase(), {
                    name: npcName,
                    macro: onlyLocation.macro,
                    micro: onlyLocation.micro
                });
            }
            console.log(`[NPC] 📍 Fallback posizione: sessione a luogo singolo (${onlyLocation.macro} - ${onlyLocation.micro})`);
        }

        if (locationsByNpc.size === 0) return;

        console.log(`[NPC] 📍 Risoluzione ultime posizioni per ${locationsByNpc.size} NPC...`);


        for (const npcLoc of locationsByNpc.values()) {
            const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: npcLoc.npc_id, names: [npcLoc.name] });
            if (!npc) {
                console.warn(`[NPC] ⚠️ Posizione ignorata per "${npcLoc.name}": NPC non trovato nel dossier.`);
                continue;
            }

            const atlasEntry = await this.resolveNpcAtlasLocation(campaignId, npcLoc);
            if (!atlasEntry) {
                const requested = [npcLoc.macro, npcLoc.micro].filter(Boolean).join(' - ') || npcLoc.location_id || 'sconosciuta';
                console.warn(`[NPC] ⚠️ Posizione ignorata per ${npc.name}: luogo non presente in atlante (${requested}).`);
                continue;
            }

            const location = [atlasEntry.macro_location, atlasEntry.micro_location].filter(Boolean).join(' - ');
            npcRepository.updateNpcLastSeenLocation(npc.id, location);
            markNpcDirty(npc.id);
        }
    }

    private async resolveNpcAtlasLocation(
        campaignId: number,
        npcLoc: { location_id?: string; macro?: string; micro?: string }
    ): Promise<any | null> {

        if (npcLoc.location_id) {
            const byId = locationRepository.getAtlasEntryByShortId(campaignId, npcLoc.location_id);
            // Same rule as processLocationUpdates: an id that disagrees with the names
            // beside it points at another place, and stamping it would move the NPC there.
            if (byId && (!npcLoc.macro || placeIdMatchesNames(byId, npcLoc.macro, npcLoc.micro || ''))) return byId;
            if (byId) {
                console.warn(`[NPC] ⚠️ Location id "${npcLoc.location_id}" ignored: it does not match "${npcLoc.macro}" / "${npcLoc.micro}".`);
            }
        }

        if (!npcLoc.macro || !npcLoc.micro) return null;

        const cleanMacro = cleanEntityName(npcLoc.macro).name;
        const cleanMicro = cleanEntityName(npcLoc.micro).name;

        const exact = locationRepository.findAtlasEntryByName(campaignId, cleanMacro, cleanMicro);
        if (exact) return exact;

        const reconciled = await reconcileLocationName(campaignId, cleanMacro, cleanMicro);
        if (!reconciled) return null;

        return locationRepository.findAtlasEntryByName(campaignId, reconciled.canonicalMacro, reconciled.canonicalMicro)
            || reconciled.existingEntry
            || null;
    }

    /**
     * Processes validated events
     */
    private processValidatedEvents(campaignId: number, sessionId: string, validated: any, timestamp: number): Promise<void> {
        return processValidatedEvents(campaignId, sessionId, validated, timestamp);
    }
    private async processQuestLifecycle(
        campaignId: number,
        sessionId: string,
        decisions: any[],
        timestamp: number
    ): Promise<void> {
        for (const decision of decisions) {
            if (!decision) continue;
            if (decision.action === 'NO_CHANGE') {
                // An audit that found the quest alive and wrote down what happened is a journal
                // entry, not silence. HIGH is the prompt's own word for "direct evidence in this
                // transcript"; rule 13 makes MEDIUM the answer for "no mention this session",
                // which is precisely the case with nothing to record.
                if (decision.confidence !== 'HIGH' || !decision.id) continue;
                const note = String(decision.description || decision.evidence || '').trim();
                if (!note) continue;
                if (questRepository.recordAiProgressByShortId(campaignId, decision.id, sessionId, note, timestamp)) {
                    console.log(`[Quest Lifecycle] 📖 Avanzamento: ${decision.title}`);
                }
                continue;
            }
            if (decision.action !== 'CREATE' && decision.action !== 'STATUS_CHANGE') {
                console.warn(`[Quest Lifecycle] Azione non canonica scartata: ${String(decision.action)}`);
                continue;
            }
            const proposedStatus = normalizeQuestStatus(decision.proposed_status);
            const proposedType = normalizeQuestType(decision.type);
            if (!proposedStatus || !proposedType) {
                console.warn(`[Quest Lifecycle] Enum non canonico scartato: ${JSON.stringify(decision)}`);
                continue;
            }

            const confidence = ['HIGH', 'MEDIUM', 'LOW'].includes(decision.confidence)
                ? decision.confidence
                : 'LOW';
            const action = decision.action;
            const existing = decision.id
                ? questRepository.getQuestByShortId(campaignId, decision.id)
                : null;
            if (
                action === 'STATUS_CHANGE' &&
                (!existing || normalizeQuestStatus(existing.status) === proposedStatus)
            ) continue;
            const suggestion = questLifecycleRepository.createSuggestion({
                campaignId,
                questId: existing?.id ?? null,
                sessionId,
                proposedAction: action,
                proposedTitle: existing?.title || decision.title,
                proposedDescription: decision.description || null,
                proposedStatus,
                proposedType,
                evidence: decision.evidence || decision.description || 'Evidenza non specificata.',
                confidence
            });

            if (suggestion.status !== 'PENDING') continue;

            if (action === 'STATUS_CHANGE') {
                // Changing an existing quest's status stays HIGH-only: it mutates something
                // already live, unlike CREATE below.
                if (confidence !== 'HIGH') continue;
                if (!existing?.short_id) continue;
                const updated = questRepository.applyAiStatusByShortId(
                    campaignId,
                    existing.short_id,
                    proposedStatus,
                    sessionId,
                    decision.description || decision.evidence || `Stato aggiornato a ${proposedStatus}.`,
                    timestamp
                );
                if (updated) {
                    questLifecycleRepository.resolveSuggestion(campaignId, suggestion.id, 'APPLIED');
                    console.log(`[Quest Lifecycle] ✅ ${updated.title}: ${existing.status} → ${updated.status}`);
                }
                continue;
            }

            // CREATE: HIGH or MEDIUM auto-applies — MEDIUM is the non-agentic fallback's own
            // deliberate ceiling (it cannot verify line-by-line against the transcript), not a
            // sign the extraction is shaky. LOW still stays a proposal to review.
            if (confidence !== 'HIGH' && confidence !== 'MEDIUM') continue;

            // A semantic match found at the last mile is not turned into an update by title;
            // it stays a proposal to review.
            const clean = cleanEntityName(decision.title);
            const reconciled = await reconcileQuestTitle(
                campaignId,
                clean.name,
                decision.description || ''
            );
            if (reconciled) {
                console.warn(`[Quest Lifecycle] ⚠️ CREATE "${clean.name}" somiglia a "${reconciled.canonicalTitle}": resta proposta.`);
                continue;
            }

            db.transaction(() => {
                const createdId = addQuest(
                    campaignId,
                    clean.name,
                    sessionId,
                    decision.description || '',
                    proposedStatus,
                    proposedType,
                    false,
                    timestamp
                );
                const created = createdId == null ? null : questRepository.getQuest(createdId);
                if (created) {
                    addQuestEvent(
                        created.id,
                        sessionId,
                        decision.description || `Quest aperta con stato ${proposedStatus}.`,
                        proposedStatus === QuestStatus.OPEN ? 'CREATED' : 'PROGRESS',
                        false,
                        timestamp
                    );
                    questLifecycleRepository.resolveSuggestion(campaignId, suggestion.id, 'APPLIED');
                    console.log(`[Quest Lifecycle] 🆕 ${created.title} (${created.status})`);
                }
            }).immediate();
        }
    }

    /**
     * Processes NPC dossier updates
     */
    private async processNpcDossierUpdates(campaignId: number, sessionId: string, npcUpdates: any[], sessionStartTime: number): Promise<void> {
        console.log(`[NPC Dossier] 📋 Aggiornamento ${npcUpdates.length} schede NPC...`);

        const dedupedNpcs = await deduplicateNpcBatch(npcUpdates);
        for (const npc of dedupedNpcs as any[]) {
            if (npc.name && (npc.description || npc.role || npc.status)) {
                // Name Cleaning
                const clean = cleanEntityName(npc.name);
                const npcName = clean.name;
                const npcDesc = clean.extra ? `${npc.description} (Nota: ${clean.extra})` : npc.description;

                await applyDeclaredRename(campaignId, 'npcs', { id: npc.id, previous: [npc.previous_name], next: [npcName] });

                // The id, the exact name or an alias; reconciliation only when those found nothing.
                let existing = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: npc.id, names: [npcName] });
                if (existing && npc.id) console.log(`[NPC Dossier] 🎯 ID Match: ${npc.id} → ${existing.name}`);
                if (!existing) {
                    const reconciled = await reconcileNpcName(campaignId, npcName, npcDesc);
                    if (reconciled?.isPlayerCharacter) {
                        console.log(`[NPC Dossier] 🎮 Skip PG rilevato in npc_dossier_updates: "${npcName}"`);
                        continue;
                    }
                    if (reconciled) {
                        console.log(`[NPC Dossier] 🔄 Riconciliato: "${npc.name}" → "${reconciled.canonicalName}"`);
                        existing = npcRepository.findNpcByName(campaignId, reconciled.canonicalName);
                    }
                }

                const mergedBio = await smartMergeBios(existing?.name ?? npcName, existing?.description || '', npcDesc);
                const fields = {
                    description: mergedBio, role: npc.role, status: npc.status, sessionId,
                    moral: npc.alignment_moral, ethical: npc.alignment_ethical,
                };
                let npcId: number;
                if (existing) {
                    npcRepository.updateNpcDossier(existing.id, fields);
                    npcId = existing.id;
                } else {
                    npcId = npcRepository.createNpc(campaignId, npcName, fields).id;
                }
                markNpcDirty(npcId);
                this.persistBackgroundFactIfNew(npcId, sessionId, npcDesc, sessionStartTime);
            }
        }
    }

    /**
     * Deterministic fact-preservation: whenever the Analyst supplies new descriptive
     * text about an NPC via npc_dossier_updates, persist it verbatim into npc_history
     * as a zero-weight BACKGROUND row, so it survives future description rewrites
     * (REGENERATE_NPC_NOTES_PROMPT only trusts npc_history as narrative "source of
     * truth" for facts like motive/backstory — the mutable dossier description alone
     * is not enough, it gets overwritten on every bio regeneration). Skips near-duplicates
     * of the NPC's recent history to avoid noisy repeats across sessions.
     */
    private persistBackgroundFactIfNew(
        npcId: number,
        sessionId: string,
        npcDesc: string | undefined,
        sessionStartTime: number,
    ): void {
        if (!npcDesc || !npcDesc.trim()) return;
        const recent = getNpcHistory(npcId).slice(-15);
        if (isNearDuplicateOfExistingHistory(npcDesc, recent)) return;
        addNpcEvent(npcId, sessionId, npcDesc, 'BACKGROUND', false, sessionStartTime, 0, 0);
    }

    /**
     * Processes location updates
     */
    private async processLocationUpdates(campaignId: number, sessionId: string, locationUpdates: any[], timestamp: number): Promise<AtlasNameMap> {
        const canonicalNames: AtlasNameMap = new Map();
        if (!locationUpdates?.length) return canonicalNames;

        console.log(`[Atlas] 🗺️ Aggiornamento ${locationUpdates.length} luoghi...`);

        // An id the Analyst already spent on another entry of the same batch cannot
        // identify this one too: the second entry would silently overwrite the first.
        const consumedIds = new Set<string>();

        const dedupedLocations = await deduplicateLocationBatch(locationUpdates);
        for (const loc of dedupedLocations) {
            // Allow processing even if description is empty, to catch parenthetical info in names
            if (loc.macro) {
                // Clean Names to remove parentheses (e.g. "Location (Extra)")
                const cleanMacro = cleanEntityName(loc.macro);
                const cleanMicro = cleanEntityName(loc.micro);

                const finalMacro = cleanMacro.name;
                const finalMicro = cleanMicro.name;

                // Append extra info to description if found
                let finalDesc = loc.description ? loc.description.trim() : "";

                if (cleanMacro.extra) {
                    finalDesc = finalDesc ? `${finalDesc} (${cleanMacro.extra})` : cleanMacro.extra;
                }
                if (cleanMicro.extra) {
                    finalDesc = finalDesc ? `${finalDesc} (${cleanMicro.extra})` : cleanMicro.extra;
                }

                // If completely empty after cleaning, skip
                if (!finalDesc && !cleanMacro.extra && !cleanMicro.extra) {
                    if (!finalDesc) continue;
                }

                // A declared rename turns the id guard below from a mismatch into a match.
                await applyDeclaredRename(campaignId, 'locations', {
                    id: (loc as any).id,
                    previous: [(loc as any).previous_macro, (loc as any).previous_micro],
                    next: [finalMacro, finalMicro],
                });

                // What was learned about the place, recorded against its row.
                const record = (place: AtlasEntryFull, type: string) => {
                    addAtlasEvent(place.id, sessionId, finalDesc, type, false, timestamp);
                    markAtlasDirty(place.id);
                    rememberCanonicalName(canonicalNames, loc.macro, loc.micro, place.macro_location, place.micro_location);
                };

                // 🆕 ID-First Lookup: If Analyst provided an ID, use it directly
                const rawId = (loc as any).id ? String((loc as any).id) : '';
                if (rawId) {
                    const idKey = rawId.toLowerCase();
                    const existingById = consumedIds.has(idKey)
                        ? null
                        : locationRepository.getAtlasEntryByShortId(campaignId, rawId);

                    // The id is authoritative only while it agrees with the names next to it.
                    // When it does not, it points at some other place and following it would
                    // overwrite that place and lose this one - fall through to the name path,
                    // which is the branch that creates a new entry.
                    if (existingById && placeIdMatchesNames(existingById, finalMacro, finalMicro)) {
                        console.log(`[Atlas] 🎯 ID Match: ${rawId} → ${existingById.macro_location}/${existingById.micro_location}`);
                        consumedIds.add(idKey);
                        locationRepository.updateAtlasDescription(existingById.id, { description: finalDesc, sessionId });
                        record(existingById, 'UPDATE');
                        continue; // Skip reconciliation
                    }

                    const why = consumedIds.has(idKey) ? 'already spent in this batch' : 'does not match the names given';
                    console.warn(`[Atlas] ⚠️ ID "${rawId}" ignored for "${finalMacro}" / "${finalMicro}" (${why}): falling back to name reconciliation.`);
                }

                // Fallback: Name-based reconciliation
                const reconciled = await reconcileLocationName(campaignId, finalMacro, finalMicro, finalDesc);

                if (reconciled) {
                    console.log(`[Atlas] 🔄 Riconciliato: "${loc.macro}" / "${loc.micro}" → "${reconciled.canonicalMacro}" / "${reconciled.canonicalMicro}"`);
                    record(describePlace(campaignId, reconciled.canonicalMacro, reconciled.canonicalMicro, { description: finalDesc, sessionId }), 'RECONCILED');
                } else {
                    record(describePlace(campaignId, finalMacro, finalMicro, { description: finalDesc, sessionId }), 'UPDATE');
                }
            }
        }

        return canonicalNames;
    }

    /**
     * Processes monster encounters
     */
    private async processMonsters(campaignId: number, sessionId: string, monsters: any[], timestamp: number): Promise<void> {
        if (!monsters?.length) return;

        console.log(`[Bestiario] 👹 Registrazione ${monsters.length} creature...`);

        const dedupedMonsters = await deduplicateMonsterBatch(monsters);
        for (const monster of dedupedMonsters) {
            if (monster.name) {
                // Name Cleaning
                const clean = cleanEntityName(monster.name);
                const monsterName = clean.name;
                // Append extra info to description or notes? Description seems safer.
                const monsterDesc = clean.extra ? `${monster.description || ''} (${clean.extra})`.trim() : (monster.description || '');

                await applyDeclaredRename(campaignId, 'bestiary', { id: monster.id, previous: [monster.previous_name], next: [monsterName] });
                const known = knownByShortId(campaignId, 'bestiary', monster.id);
                // Signature: (campaignId: number, newName: string, newDescription: string = "")
                const reconciled = known ? null : await reconcileMonsterName(campaignId, monsterName, monsterDesc);
                const finalName = known ? known.names[0] : reconciled ? reconciled.canonicalName : monsterName;
                if (reconciled) console.log(`[Bestiario] 🔄 Riconciliato: "${monster.name}" → "${finalName}"`);

                db.transaction(() => {
                    const monsterId = upsertMonster(
                        campaignId,
                        finalName,
                        monster.status || 'ALIVE',
                        sessionId,
                        {
                            description: monsterDesc,
                            abilities: monster.abilities,
                            weaknesses: monster.weaknesses,
                            resistances: monster.resistances
                        },
                        // Pass original cleaned name as "originalName" to treat it as variant if different
                        // ALSO: If we extracted "extra" info (e.g. "Archer"), treating "Goblin (Archer)" as originalName
                        // automagically works because "Goblin (Archer)" != "Goblin".
                        monster.name,
                        false,
                        timestamp
                    );

                    // 🆕 History Tracking
                    addBestiaryEvent(monsterId, sessionId, t(getCampaignLocale(campaignId), 'ingest.monsterEncounter', { desc: monsterDesc || t(getCampaignLocale(campaignId), 'ingest.noDescription') }), 'ENCOUNTER', false, timestamp);
                }).immediate();
            }
        }
    }

    /**
     * Syncs dirty entities to RAG
     */
    async syncDirtyEntities(
        campaignId: number,
        validated: any,
        result: any,
        channel?: TextChannel,
        isSilent: boolean = false,
        forceAll: boolean = false,
    ): Promise<void> {
        const hasValidatedEvents = validated
            && (validated.npc_events?.keep?.length > 0 || validated.character_events?.keep?.length > 0);
        const hasNewMetadata = (result?.npc_dossier_updates?.length || 0) > 0
            || (result?.location_updates?.length || 0) > 0;
        if (!forceAll && !hasValidatedEvents && !hasNewMetadata) return;

        console.log('[Sync] 📊 Controllo NPC, PG e Atlante da sincronizzare...');

        try {
            // Sync NPCs
            const syncedNpcCount = await syncAllDirtyNpcs(campaignId);
            if (syncedNpcCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedNpcCount} NPC con RAG.`);
            }

            // Sync Characters
            const charSyncResult = await syncAllDirtyCharacters(campaignId);
            if (charSyncResult.synced > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${charSyncResult.synced} PG: ${charSyncResult.names.join(', ')}`);

                // Notify in channel
                if (channel && charSyncResult.names.length > 0 && !isSilent) {
                    channel.send(`${t(getGuildLocale(channel.guild.id), 'ingest.sheetsUpdated')}\n${charSyncResult.names.map(n => `• ${n}`).join('\n')}`)
                        .catch((error) => console.warn(`[Sync] ⚠️ Sheet-update notice not delivered to ${channel.id}: ${(error as Error).message}`));
                }
            }

            // Sync Atlas
            if (forceAll || result?.location_updates?.length) {
                const syncedAtlasCount = await syncAllDirtyAtlas(campaignId);
                if (syncedAtlasCount > 0) {
                    console.log(`[Sync] ✅ Sincronizzati ${syncedAtlasCount} luoghi con RAG.`);
                }
            }

            // Sync Bestiary
            const syncedBestiaryCount = await syncAllDirtyBestiary(campaignId);
            if (syncedBestiaryCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedBestiaryCount} mostri con RAG.`);
            }

            // Sync Inventory
            const syncedInventoryCount = await syncAllDirtyInventory(campaignId);
            if (syncedInventoryCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedInventoryCount} oggetti con RAG.`);
            }

            // Sync Quests
            const syncedQuestCount = await syncAllDirtyQuests(campaignId);
            if (syncedQuestCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedQuestCount} quest con RAG.`);
            }

            // 🆕 Sync Factions
            const syncedFactionCount = await syncAllDirtyFactions(campaignId);
            if (syncedFactionCount > 0) {
                console.log(`[Sync] ✅ Sincronizzate ${syncedFactionCount} fazioni con RAG.`);
            }

            // 🆕 Sync Artifacts
            const syncedArtifactCount = await syncAllDirtyArtifacts(campaignId);
            if (syncedArtifactCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedArtifactCount} artefatti con RAG.`);
            }

            /*
             * The world's own events, which nothing had ever synced.
             *
             * `syncAllDirtyTimeline` existed and was missing from this list, so
             * `world_history.rag_sync_needed` was raised by every insert and lowered by
             * nobody: measured in production, 42 events out of 42 dirty, none of them
             * ever carded.
             */
            const syncedTimelineCount = await syncAllDirtyTimeline(campaignId);
            if (syncedTimelineCount > 0) {
                console.log(`[Sync] ✅ Sincronizzati ${syncedTimelineCount} eventi del mondo con RAG.`);
            }
        } catch (e) {
            console.error('[Sync] ⚠️ Errore batch sync:', e);
            // Finalization must park before archive/publication; legacy manual
            // commands retain their best-effort sync semantics.
            if (forceAll) throw e;
        }
    }

    /**
     * Process faction updates from the Analyst
     */
    private processFactionUpdates(campaignId: number, sessionId: string, updates: any[], timestamp: number): Promise<void> {
        return processFactionUpdates(campaignId, sessionId, updates, timestamp);
    }

    private processFactionAffiliations(campaignId: number, sessionId: string, affiliations: any[], timestamp: number): Promise<void> {
        return processFactionAffiliations(campaignId, sessionId, affiliations, timestamp);
    }
    /** Compatibility seam for focused ingestion tests and callers. */
    private processArtifacts(campaignId: number, sessionId: string, artifacts: any[], timestamp: number): Promise<void> {
        return processArtifacts(campaignId, sessionId, artifacts, timestamp);
    }
}
