/**
 * Bard Validation - Batch validation system
 */

import { resolveEntity } from '../services/entityResolver';
import type { NpcEntry } from '../db/types';
import { ValidationBatchInput, ValidationBatchOutput } from './types';
import { getMetadataClient } from './config';
import { monitor } from '../monitor';
import { getNpcHistory, getCharacterHistory, getOpenQuests, npcRepository, characterRepository, artifactRepository, inventoryRepository, questRepository, locationRepository } from '../db';
import { normalizeQuestStatus, QuestStatus } from '../db/types';
import { VALIDATION_PROMPT } from './prompts';
import { generateJson } from './llm/generate';
import { reassessNpcMoralWeights, MoralReassessmentCandidate } from './moralReassessment';

// Threshold above which an npc_event goes through the second pass that reassesses
// the motive (src/bard/moralReassessment.ts) — deliberately low so it also catches
// serious INTERACTION/COMBAT events, not just BETRAYAL/DEATH. Rare by construction: most
// sessions have no NPC events above this threshold.
const MORAL_REASSESSMENT_THRESHOLD = 3;

// Prefixes of the positional refs the Validator copies back on each event.
const NPC_EVENT_REF = 'n';
const CHARACTER_EVENT_REF = 'c';

// ============================
// ID-First Resolution System
// ============================

type EntityLookupFn<T> = (campaignId: number, id: string) => T | null;

interface IdResolutionConfig<T, E> {
    events: E[];
    campaignId: number;
    lookupFn: EntityLookupFn<T>;
    entityType: string;
    eventNameField: keyof E;
    dbNameField: keyof T;
}

/**
 * Resolves ids into canonical names for a list of events.
 * ID-first pattern: it always tries to resolve by id first, then falls back to the name.
 * It mutates the events' name/title field directly when the id is resolved.
 * Logs every successful resolution in the format: [EntityType Event] 🎯 ID Match: id → canonicalName
 */
function resolveEntityIds<T extends object, E extends { id?: string }>(
    config: IdResolutionConfig<T, E>
): void {
    const { events, campaignId, lookupFn, entityType, eventNameField, dbNameField } = config;

    for (const event of events) {
        if (!event.id) continue;

        const entity = lookupFn(campaignId, event.id);
        if (entity) {
            const canonicalName = entity[dbNameField] as string;
            const currentName = event[eventNameField] as string;

            if (canonicalName && currentName !== canonicalName) {
                console.log(`[${entityType} Event] 🎯 ID Match: ${event.id} → ${canonicalName}`);
                (event as any)[eventNameField] = canonicalName;
            }
        }
    }
}

/**
 * Builds the prompt for batch validation
 */
function buildValidationPrompt(context: any, input: ValidationBatchInput): string {
    return VALIDATION_PROMPT(context, input);
}

/**
 * Targeted second pass: for the npc_events with a significant moral/ethical impact, it
 * recalibrates moral_impact/ethical_impact using the NPC's dossier description (the motive) +
 * recent history as context, instead of the categorical value assigned by the Analyst alone.
 * It mutates the items in place. A no-op when no event passes the threshold (the common case).
 */
async function applyMoralReassessment(
    campaignId: number,
    npcEventsKeep: any[],
    npcHistories: Record<string, string> | undefined
): Promise<void> {
    const flagged = npcEventsKeep.filter(evt =>
        Math.abs(evt.moral_impact || 0) >= MORAL_REASSESSMENT_THRESHOLD ||
        Math.abs(evt.ethical_impact || 0) >= MORAL_REASSESSMENT_THRESHOLD
    );
    if (flagged.length === 0) return;

    const candidates: MoralReassessmentCandidate[] = flagged.map(evt => {
        const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: evt.id, names: [evt.name] });
        return {
            name: evt.name,
            event: evt.event || '',
            type: evt.type || 'GENERIC',
            moral_impact: evt.moral_impact || 0,
            ethical_impact: evt.ethical_impact || 0,
            dossierDescription: npc?.description || '',
            recentHistory: npcHistories?.[evt.name] || ''
        };
    });

    console.log(`[Validator] 🎭 ${candidates.length} evento/i NPC sopra soglia impatto (>=${MORAL_REASSESSMENT_THRESHOLD}), avvio reassessment movente...`);
    // Same order as the candidates: by name, two events of one NPC took the same values.
    const reassessed = await reassessNpcMoralWeights(candidates);
    flagged.forEach((evt, i) => {
        const revised = reassessed[i];
        if (!revised) return;
        evt.moral_impact = revised.moral_impact;
        evt.ethical_impact = revised.ethical_impact;
    });
}

/**
 * UNIFIED BATCH VALIDATOR - optimized for cost
 */
export async function validateBatch(
    campaignId: number,
    input: ValidationBatchInput
): Promise<ValidationBatchOutput> {

    const context: any = {};

    // ============================
    // ID-First Resolution Phase
    // ============================
    // Resolves ALL the ids into canonical names BEFORE building the context.
    // This guarantees that the history lookup and the prompt use consistent names.

    // 1. NPC Events - ID Resolution
    if (input.npc_events && input.npc_events.length > 0) {
        resolveEntityIds({
            events: input.npc_events,
            campaignId,
            lookupFn: npcRepository.getNpcByShortId,
            entityType: 'NPC',
            eventNameField: 'name',
            dbNameField: 'name'
        });
    }

    /*
     * 2. Character events — the id the model gives back, resolved to a name.
     *
     * The prompt asks for «the PC's ID», and until characters had a short id the
     * only thing they could be addressed by was their player's Discord id, so
     * this looked one up. They have one now: the roster, the manifesto and
     * `find_entities` all hand the model a 5-character id, which is what it
     * would send back — and looking *that* up as a Discord id finds nobody and
     * silently leaves an unnormalised name to open a history under.
     *
     * Short id first, then the Discord id for a model still answering the old
     * way. A name is what the history is keyed on, so getting it right here is
     * what keeps one character's chapters in one place.
     */
    if (input.character_events && input.character_events.length > 0) {
        for (const event of input.character_events) {
            if (!event.id) continue;
            const character = characterRepository.getCharacterByShortId(campaignId, String(event.id))
                ?? (characterRepository.getUserProfile(String(event.id), campaignId).character_name
                    ? characterRepository.getActiveCharacter(String(event.id), campaignId)
                    : null);
            if (character?.character_name && event.name !== character.character_name) {
                console.log(`[Character Event] 🎯 ID Match: ${event.id} → ${character.character_name}`);
                event.name = character.character_name;
            }
        }
    }

    // 3. Artifact Events - ID Resolution
    if (input.artifact_events && input.artifact_events.length > 0) {
        resolveEntityIds({
            events: input.artifact_events,
            campaignId,
            lookupFn: artifactRepository.getArtifactByShortId,
            entityType: 'Artifact',
            eventNameField: 'name',
            dbNameField: 'name'
        });
    }

    // 4. Quest - ID Resolution
    if (input.quests && input.quests.length > 0) {
        resolveEntityIds({
            events: input.quests,
            campaignId,
            lookupFn: questRepository.getQuestByShortId,
            entityType: 'Quest',
            eventNameField: 'title',
            dbNameField: 'title'
        });
    }

    // 5. Loot - ID Resolution
    if (input.loot && input.loot.length > 0) {
        resolveEntityIds({
            events: input.loot,
            campaignId,
            lookupFn: inventoryRepository.getInventoryItemByShortId,
            entityType: 'Loot',
            eventNameField: 'name',
            dbNameField: 'item_name'
        });
    }

    // 6. Loot Removed - ID Resolution
    if (input.loot_removed && input.loot_removed.length > 0) {
        resolveEntityIds({
            events: input.loot_removed,
            campaignId,
            lookupFn: inventoryRepository.getInventoryItemByShortId,
            entityType: 'Loot Removed',
            eventNameField: 'name',
            dbNameField: 'item_name'
        });
    }

    // 7. World Events - ID Resolution (location-based)
    // World events possono riferirsi a location tramite ID
    if (input.world_events && input.world_events.length > 0) {
        for (const event of input.world_events) {
            if (!event.id) continue;
            const location = locationRepository.getAtlasEntryByShortId(campaignId, event.id);
            if (location) {
                const locationName = `${location.macro_location} - ${location.micro_location}`;
                console.log(`[World Event] 🎯 ID Match: ${event.id} → ${locationName}`);
                // World events have no 'name' field, but the ID is kept for reference
            }
        }
    }

    // ============================
    // Context Building Phase
    // ============================
    // Builds the historical context using the ALREADY canonicalized names.

    // NPC History Context
    if (input.npc_events && input.npc_events.length > 0) {
        context.npcHistories = {};
        const processedNpcs = new Set<string>();

        for (const event of input.npc_events) {
            if (processedNpcs.has(event.name)) continue;
            processedNpcs.add(event.name);

            const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: event.id, names: [event.name] });
            const history = npc ? getNpcHistory(npc.id).slice(-10) : [];
            if (history.length > 0) {
                context.npcHistories[event.name] = history.map((h: any) =>
                    `[${h.event_type}] ${h.description}`
                ).join('; ');
            }
        }
    }

    // Character History Context
    if (input.character_events && input.character_events.length > 0) {
        context.charHistories = {};
        const processedChars = new Set<string>();

        for (const event of input.character_events) {
            if (processedChars.has(event.name)) continue;
            processedChars.add(event.name);

            const character = resolveEntity<{ id: number }>(campaignId, 'characters', { id: event.id, names: [event.name] });
            const history = character ? getCharacterHistory(character.id).slice(-3) : [];
            if (history.length > 0) {
                context.charHistories[event.name] = history.map((h: any) =>
                    `[${h.event_type}] ${h.description}`
                ).join('; ');
            }
        }
    }

    // Artifact History Context
    if (input.artifact_events && input.artifact_events.length > 0) {
        context.artifactHistories = {};
        const processedArtifacts = new Set<string>();

        for (const event of input.artifact_events) {
            if (processedArtifacts.has(event.name)) continue;
            processedArtifacts.add(event.name);

            const artifact = resolveEntity<{ id: number }>(campaignId, 'artifacts', { id: event.id, names: [event.name] });
            const history = artifact ? artifactRepository.getArtifactHistory(artifact.id).slice(-5) : [];
            if (history.length > 0) {
                context.artifactHistories[event.name] = history.map((h: any) =>
                    `[${h.event_type}] ${h.description}`
                ).join('; ');
            }
        }
    }

    // Quest Context
    if (input.quests && input.quests.length > 0) {
        context.existingQuests = getOpenQuests(campaignId).map((q: any) => q.title);
    }

    // Each event carries its position, which the Validator copies back: a name cannot tell
    // two events of the same PC or NPC apart (see mergeValidationResults).
    const withRefs = (events: any[] | undefined, prefix: string) =>
        events?.map((event, i) => ({ ...event, ref: `${prefix}${i}` }));
    const prompt = buildValidationPrompt(context, {
        ...input,
        npc_events: withRefs(input.npc_events, NPC_EVENT_REF),
        character_events: withRefs(input.character_events, CHARACTER_EVENT_REF),
    });

    const startAI = Date.now();
    try {
        const ai = await generateJson({
            route: await getMetadataClient(),
            label: 'metadata',
            system: "You are the Archive Keeper of a D&D campaign. Validate data in batch. Answer ONLY with valid JSON, keeping the rewritten texts in the SAME language as the input data.",
            prompt,
            lightModel: true,
            // No maxTokensNative cap: 12000 was a local-hardware ceiling and was hitting every
            // provider, including Gemini in prod, not just local Ollama sweeps.
            // 'low' (no deliberation) was live when this batch produced two consecutive unparseable
            // JSON responses at 16k output tokens with zero thinking — no room to notice the
            // syntax break mid-batch. 'medium' everywhere now (see docs/local-vs-cloud).
            reasoningEffort: 'medium'
        });

        console.log(`[Validator] Validazione completata in ${ai.latencyMs}ms (${ai.usage.input}+${ai.usage.output} tokens)`);

        const result = ai.parsed || {};

        // Normalize Quests with robust fallback logic
        const normalizeStatus = (s?: string): QuestStatus => {
            return normalizeQuestStatus(s) || QuestStatus.OPEN;
        };

        let normalizedQuests;
        if (result.quests && result.quests.keep) {
            normalizedQuests = {
                keep: result.quests.keep.map((q: any) => {
                    if (typeof q === 'string') return { title: q, description: '', status: QuestStatus.OPEN };
                    return { ...q, status: normalizeStatus(q.status) };
                }),
                skip: result.quests.skip || []
            };
        } else if (Array.isArray(result.quests)) {
            // Fallback if AI returns flat array instead of {keep, skip}
            normalizedQuests = {
                keep: result.quests.map((q: any) => {
                    if (typeof q === 'string') return { title: q, description: '', status: QuestStatus.OPEN };
                    return { ...q, status: normalizeStatus(q.status) };
                }),
                skip: []
            };
        } else {
            // Fallback if AI omits field or returns unknown format: Keep everything from input
            normalizedQuests = {
                keep: (input.quests || []).map((q: any) => {
                    if (typeof q === 'string') return { title: q, description: '', status: QuestStatus.OPEN };
                    return { ...q, status: normalizeStatus(q.status) };
                }),
                skip: []
            };
            console.log(`[Validator] ⚠️ Campo 'quests' mancante o malformato nella risposta IA. Applicato fallback conservativo.`);
        }

        /*
         * Merges the Validator's rewrite (text/type) with the Analyst's entry it came from (ids, weights).
         *
         * Matched by the positional `ref` stamped on the events sent, then by name+type, then by name,
         * each input taken once. Matching by name alone gave every event of one PC or NPC the first
         * one's weights: on production a TRAUMA scored 0 by the Analyst was stored as +2, and a -5
         * betrayal behind a 0-weight first event was stored as 0.
         */
        const mergeValidationResults = (outputItems: any[], inputItems: any[], nameField: string = 'name', refPrefix?: string) => {
            if (!outputItems || !inputItems) return outputItems;
            const used = new Set<number>();
            const sameName = (inItem: any, outItem: any) =>
                Boolean(inItem[nameField] && outItem[nameField]) &&
                String(inItem[nameField]).toLowerCase() === String(outItem[nameField]).toLowerCase();
            const take = (accept: (inItem: any) => boolean) => {
                const index = inputItems.findIndex((inItem, i) => !used.has(i) && accept(inItem));
                if (index < 0) return undefined;
                used.add(index);
                return inputItems[index];
            };
            return outputItems.map(({ ref, ...outItem }) => {
                // A ref names its input only if the name agrees: a ref copied onto the wrong entity is ignored.
                // An event split in two keeps the same ref, so a ref match does not require an unused input.
                const refIndex = refPrefix && typeof ref === 'string' && ref.startsWith(refPrefix)
                    ? Number(ref.slice(refPrefix.length))
                    : NaN;
                const byRef = Number.isInteger(refIndex) && inputItems[refIndex] && sameName(inputItems[refIndex], outItem)
                    ? (used.add(refIndex), inputItems[refIndex])
                    : undefined;
                const match = byRef
                    ?? take((inItem) => sameName(inItem, outItem) && inItem.type === outItem.type)
                    ?? take((inItem) => sameName(inItem, outItem));

                if (match) {
                    return {
                        ...outItem,
                        // Preserve Critical Metadata from Analyst if missing in Validator output
                        id: outItem.id || match.id,
                        // The proof a rename needs (renameOnIngest): the Validator never echoes it back.
                        previous_name: outItem.previous_name ?? match.previous_name,
                        previous_title: outItem.previous_title ?? match.previous_title,
                        // The weights are the Analyst's: the Validator only rewrites the sentence.
                        moral_impact: match.moral_impact ?? outItem.moral_impact,
                        ethical_impact: match.ethical_impact ?? outItem.ethical_impact,
                        faction_id: outItem.faction_id ?? match.faction_id, // 🆕 Preserve Faction ID
                        category: outItem.category ?? match.category // loot: the Validator never echoes it back
                    };
                }
                return outItem;
            });
        };

        // Loot is normalized here, never filtered: it is what the party has, and a model weighing
        // the value of a common sword kept it one run in two. A shorter answer means it dropped
        // something, so the guarantee is here and not in the prompt: the Analyst's list stands.
        const lootAnswer = mergeValidationResults(result.loot?.keep || result.loot || [], input.loot || []);
        const lootKept = lootAnswer.length >= (input.loot?.length ?? 0) ? lootAnswer : (input.loot || []);

        const npcEventsKeep = mergeValidationResults(result.npc_events?.keep || [], input.npc_events || [], 'name', NPC_EVENT_REF);
        await applyMoralReassessment(campaignId, npcEventsKeep, context.npcHistories);

        return {
            npc_events: {
                keep: npcEventsKeep,
                skip: result.npc_events?.skip || []
            },
            character_events: {
                keep: mergeValidationResults(result.character_events?.keep || [], input.character_events || [], 'name', CHARACTER_EVENT_REF),
                skip: result.character_events?.skip || []
            },
            world_events: result.world_events || { keep: input.world_events || [], skip: [] },
            // The Validator prompt is never given artifact_events or loot_removed and never
            // returns them, so filtering against its answer drops every entry: mirror
            // world_events above and keep the Analyst's input when there is nothing to merge.
            artifact_events: result.artifact_events
                ? {
                    keep: mergeValidationResults(result.artifact_events.keep || [], input.artifact_events || []),
                    skip: result.artifact_events.skip || []
                }
                : { keep: input.artifact_events || [], skip: [] },
            loot: { keep: lootKept, skip: [] },
            loot_removed: result.loot_removed
                ? {
                    keep: mergeValidationResults(result.loot_removed.keep || result.loot_removed || [], input.loot_removed || []),
                    skip: result.loot_removed.skip || []
                }
                : { keep: input.loot_removed || [], skip: [] },
            quests: {
                keep: mergeValidationResults(normalizedQuests.keep, input.quests || [], 'title'),
                skip: normalizedQuests.skip
            },
            atlas: result.atlas || { action: 'keep' }
        };

    } catch (e: any) {
        console.error('[Validator] Errore batch validation:', e);
        monitor.logAIRequestWithCost('metadata', 'openai', 'gpt-4o-mini', 0, 0, 0, Date.now() - startAI, true);

        return {
            npc_events: { keep: input.npc_events || [], skip: [] },
            character_events: { keep: input.character_events || [], skip: [] },
            world_events: { keep: input.world_events || [], skip: [] },
            artifact_events: { keep: input.artifact_events || [], skip: [] },
            loot: { keep: input.loot || [], skip: [] },
            loot_removed: { keep: input.loot_removed || [], skip: [] },
            quests: { keep: input.quests || [], skip: [] },
            atlas: { action: 'keep' }
        };
    }
}
