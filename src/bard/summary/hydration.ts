/**
 * Context hydration: the PC cast, the Scout phase (extraction of candidate entities),
 * batch reconciliation and assembly of the dynamic context for the Analyst.
 * Blocks moved verbatim from the generateSummary monolith.
 */

import {
    getUserProfile,
    characterRepository,
    getCampaignById,
    getCampaignSnapshot,
    getAllNpcs,
    findArtifactByName,
    npcRepository,
    locationRepository,
    factionRepository,
    bestiaryRepository,
    inventoryRepository
} from '../../db';
import { getMetadataClient } from '../config';
import { generateJson, LlmOutputTruncatedError } from '../llm/generate';
import { SCOUT_PROMPT } from '../prompts';
import { searchKnowledge } from '../rag';
import {
    buildEntityIndex,
    batchReconcile,
    type EntityToReconcile,
    type ReconciliationContext
} from '../reconciliation';
import { augmentNpcNamesFromAppositions, augmentNpcNamesFromKnownMentions } from '../entityExtraction';
import { reconcileQuestTitle } from '../reconciliation/quest';
import { MASTER_CHARACTER_NAME } from '../../services/worldReadiness';

interface ScoutEntities {
    npcs: string[];
    locations: string[];
    quests: string[];
    factions: string[];
    artifacts: string[];
    /** Optional: added later, and a scout that leaves them out is still a usable scout. */
    monsters?: string[];
    items?: string[];
}

class InvalidScoutOutputError extends Error {}

function isScoutEntities(value: unknown): value is ScoutEntities {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return ['npcs', 'locations', 'quests', 'factions', 'artifacts']
        .every(key => Array.isArray(candidate[key]));
}

/**
 * Builds the cast context (PCs + party) and collects the PC names
 * so they can be excluded from the Scout.
 *
 * **The cast is who spoke that evening, not who is at the table today.**
 *
 * It used to be the second: the speakers' Discord ids, each resolved to that
 * player's current sheet. With one character per player for ever the two were
 * the same sentence. They are not any more — reprocess a session played by a
 * character who has since died and the cast declared a successor who was not
 * there, while the name on 113 lines of transcript appeared in no cast entry at
 * all. A model handed a name its cast does not know writes it into the world as
 * somebody it does not have: an NPC.
 *
 * `character_name_snapshot` is the fix and the reason it exists — the recording
 * froze the attribution at the time, so the session can be read as it was. The
 * player's active sheet stays the fallback for recordings older than the
 * snapshot.
 */
export function buildCastContext(
    transcriptions: any[],
    campaignId: number | null,
    partyFaction: any
): { castContext: string; playerCharacterNames: string[] } {
    /**
     * One entry per speaker, carrying the name they answered to that evening.
     *
     * Keyed by the user so a player who somehow appears twice is still one cast
     * member, and the first snapshot found wins — the same rule
     * `getSessionParticipants` uses.
     */
    const spokenAs = new Map<string, { name: string | null; characterId: number | null }>();
    for (const line of transcriptions as Array<{ user_id?: string; character_name_snapshot?: string | null; character_id?: number | null }>) {
        if (!line?.user_id) continue;
        const snapshot = (line.character_name_snapshot ?? '').trim();
        if (!spokenAs.has(line.user_id) || (snapshot && !spokenAs.get(line.user_id)?.name)) {
            spokenAs.set(line.user_id, { name: snapshot || null, characterId: line.character_id ?? null });
        }
    }
    const userIds = new Set(spokenAs.keys());
    let castContext = "CHARACTERS (Use this info to enrich the narration):\n";

    // Collect player character names for Scout exclusion
    const playerCharacterNames: string[] = [];

    if (campaignId) {
        const campaign = getCampaignById(campaignId);
        if (campaign) castContext += `CAMPAIGN: ${campaign.name}\n`;
        userIds.forEach(uid => {
            // The character that name belonged to, and only then the sheet this
            // player is playing now.
            // By the sheet the recording froze; by its name only for recordings older than 1011.
            const snapshot = spokenAs.get(uid);
            const p = snapshot?.name === MASTER_CHARACTER_NAME
                ? { character_name: MASTER_CHARACTER_NAME, race: null, class: null, description: null }
                : (snapshot?.characterId && characterRepository.getCharacterById(snapshot.characterId, campaignId))
                    || (snapshot?.name && characterRepository.findCharacterByName(campaignId, snapshot.name))
                    || getUserProfile(uid, campaignId);
            if (p.character_name) {
                playerCharacterNames.push(p.character_name); // 🆕 Collect for Scout
                let charInfo = `- **${p.character_name}**`;
                const details = [];
                if (p.race) details.push(p.race);
                if (p.class) details.push(p.class);
                if (details.length > 0) charInfo += ` (${details.join(' ')})`;
                // 🆕 Add alignment info
                const moralLabel = (p as any).alignment_moral || 'NEUTRAL';
                const ethicalLabel = (p as any).alignment_ethical || 'NEUTRAL';
                const moralScore = (p as any).moral_score ?? 0;
                const ethicalScore = (p as any).ethical_score ?? 0;
                charInfo += ` [Alignment: ${ethicalLabel} ${moralLabel} (M:${moralScore >= 0 ? '+' : ''}${moralScore}, E:${ethicalScore >= 0 ? '+' : ''}${ethicalScore})]`;
                if (p.description) charInfo += `: "${p.description}"`;
                castContext += charInfo + "\n";
            }
        });

        // Always include party name + alignment
        if (partyFaction) {
            const pMoral = partyFaction.alignment_moral || 'NEUTRAL';
            const pEthical = partyFaction.alignment_ethical || 'NEUTRAL';
            const pMoralScore = partyFaction.moral_score ?? 0;
            const pEthicalScore = partyFaction.ethical_score ?? 0;
            castContext += `\n🎭 GROUP OF HEROES (PARTY): **${partyFaction.name}** [ID: ${partyFaction.short_id || 'N/A'}] [Alignment: ${pEthical} ${pMoral} (M:${pMoralScore >= 0 ? '+' : ''}${pMoralScore}, E:${pEthicalScore >= 0 ? '+' : ''}${pEthicalScore})]\n`;
        }
    }

    return { castContext, playerCharacterNames };
}

/**
 * Scout phase + batch reconciliation + hydration: produces the dynamic
 * context (the entities detected) for the Analyst and the Writer.
 */

/**
 * What the campaign already remembers about the people at the table.
 *
 * Read **before** the Scout, and that ordering is the whole point on a local
 * node. These are RAG searches, so each one embeds its question — and asking
 * them where they used to be asked, between the Scout and the manifesto, made
 * the node swap models in the middle of the pipeline: the embedding model came
 * in, the twenty-two gigabytes of the text model went out, and putting them back
 * cost 29 seconds plus every token of KV cache the run had built (measured on
 * 2026-09-09). Nothing here depends on what the Scout finds — the names come
 * from the campaign's own sheets — so the reading simply happens first, while
 * the card is still free.
 *
 * Best effort: a table whose memory cannot be reached still gets its session
 * summarised, with one section missing.
 */
async function readCharacterHistory(campaignId: number, playerCharacterNames: string[]): Promise<string> {
    if (playerCharacterNames.length === 0) return '';
    try {
        const historyResults = await Promise.all(
            playerCharacterNames.map(async (pgName) => {
                const fragments = await searchKnowledge(campaignId, pgName, 3);
                return { pgName, fragments };
            })
        );
        const historyLines: string[] = [];
        for (const { pgName, fragments } of historyResults) {
            for (const fragment of fragments) {
                historyLines.push(`[${pgName}] ${fragment}`);
            }
        }
        if (historyLines.length === 0) return '';
        console.log(`[Bardo] 📚 Character history: ${historyLines.length} frammenti per ${playerCharacterNames.length} PG`);
        return `\n📚 PC HISTORY (PAST EVENTS FROM PREVIOUS SESSIONS):\n${historyLines.join('\n\n')}\n`;
    } catch (e) {
        console.warn(`[Bardo] ⚠️ Character history RAG lookup fallito:`, e);
        return '';
    }
}

export async function buildDynamicMemoryContext(
    campaignId: number,
    fullDialogue: string,
    playerCharacterNames: string[],
    partyFaction: any
): Promise<string> {
    let dynamicMemoryContext = "";
    // Every embedding this function needs, taken in one go before anything loads
    // a text model onto the card. See `readCharacterHistory`.
    const characterHistory = process.env.AGENTIC_SKIP_SCOUT === 'true'
        ? ''
        : await readCharacterHistory(campaignId, playerCharacterNames);
    console.log(`[Bardo] 🧠 Avvio Scout Phase...`);

    if (process.env.AGENTIC_SKIP_SCOUT === 'true') {
        console.log('[Bardo] ⏩ Scout saltata da AGENTIC_SKIP_SCOUT=true; uso contesto base DB/RAG.');
        const snapshot = getCampaignSnapshot(campaignId);
        dynamicMemoryContext = `\n[[BASE CONTEXT (SCOUT SKIP)]]\n📍 LOCATION: ${snapshot.location_context}\n⚔️ QUESTS: ${snapshot.quest_context || 'N/A'}\n`;
        if (partyFaction) {
            dynamicMemoryContext += `\n🎭 PARTY FACTION: ${partyFaction.name} [ID: ${partyFaction.short_id || 'N/A'}] ${partyFaction.description || ''}\n`;
        }
    } else {
    try {
        // 1. Run the Scout (excluding the PCs)
        console.log(`[Bardo] 🕵️ Scout esclude PG: ${playerCharacterNames.join(', ') || 'nessuno'}`);
        const route = await getMetadataClient();
        const runScout = async () => {
            const result = await generateJson<ScoutEntities>({
                route,
                label: 'metadata',
                system: 'You are a D&D archival scout. Extract only candidate entities from the text. Answer ONLY with valid JSON.',
                prompt: SCOUT_PROMPT(fullDialogue, playerCharacterNames),
                // No maxTokensNative cap: 8000 was a local-hardware ceiling and was hitting every
                // provider, including Gemini in prod, not just local Ollama sweeps.
                // 'medium' by default now — no more 'low' phases. Confirmed clean on
                // glm-5.3-flash:cloud with temperature 0 once the earlier repetition-collapse
                // trigger (see below) was actually fixed elsewhere; AGENTIC_SCOUT_REASONING_EFFORT
                // still overrides for a model that needs more.
                ...(route.provider === 'ollama' ? {
                    reasoningEffort: (process.env.AGENTIC_SCOUT_REASONING_EFFORT as 'low' | 'medium' | 'high' | 'max') || 'medium',
                    // Greedy decoding (temperature 0) is a known trigger for a repetition-collapse
                    // loop in a long thinking channel — seen live on glm-5.3-flash:cloud at 'medium'
                    // (thinking stuck repeating a single token). AGENTIC_SCOUT_TEMPERATURE='default'
                    // omits the field so the model's own sampling default applies, to test that
                    // hypothesis without touching the reproducible-by-default behavior other models
                    // (Qwen) already rely on.
                    ...(process.env.AGENTIC_SCOUT_TEMPERATURE === 'default' ? {} : {
                        temperature: process.env.AGENTIC_SCOUT_TEMPERATURE
                            ? Number(process.env.AGENTIC_SCOUT_TEMPERATURE)
                            : 0
                    })
                } : {})
            });
            if (!isScoutEntities(result.parsed)) {
                throw new InvalidScoutOutputError(`Scout returned invalid JSON shape (${result.content.length} chars)`);
            }
            return result;
        };
        let scoutAi;
        try {
            scoutAi = await runScout();
        } catch (error) {
            // Scout is a pure read: retry once when the provider answered but the answer is
            // objectively unusable. Do not duplicate calls for auth, quota, network or any
            // generic provider failure — especially when the route is paid.
            if (!(error instanceof LlmOutputTruncatedError) && !(error instanceof InvalidScoutOutputError)) {
                throw error;
            }
            console.warn(`[Bardo] ⚠️ Output Scout inutilizzabile; unico retry: ${(error as Error).message}`);
            scoutAi = await runScout();
        }

        // The retry callback above validated all five arrays; `parsed` remains optional in the
        // generic result type because other generateJson callers may accept an unparsable answer.
        const entities = scoutAi.parsed as ScoutEntities;
        if (Array.isArray(entities.npcs)) {
            entities.npcs = augmentNpcNamesFromAppositions(fullDialogue, entities.npcs);
        }
        console.log(`[Bardo] 🕵️ Scout ha trovato: ${entities.npcs?.length || 0} NPC, ${entities.locations?.length || 0} Luoghi, ${entities.factions?.length || 0} Fazioni, ${entities.artifacts?.length || 0} Artefatti, ${entities.monsters?.length || 0} Mostri, ${entities.items?.length || 0} Oggetti.`);

        // ============================================
        // 🆕 BATCH RECONCILIATION SYSTEM
        // Replaces individual reconcile calls with one batch
        // ============================================

        // Build entity index once (local, no API call)
        const entityIndex = buildEntityIndex(campaignId);

        if (Array.isArray(entities.npcs)) {
            entities.npcs = augmentNpcNamesFromKnownMentions(fullDialogue, entities.npcs, getAllNpcs(campaignId));
        }

        // Get current location context for smarter matching
        const snapshot = getCampaignSnapshot(campaignId);
        const [currentMacro, currentMicro] = (snapshot.location_context || '').split(' - ').map((s: string) => s.trim());

        const reconcileContext: ReconciliationContext = {
            currentMacro: currentMacro || undefined,
            currentMicro: currentMicro || undefined
        };

        // Prepare all entities for batch reconciliation
        const entitiesToReconcile: EntityToReconcile[] = [];

        // Add NPCs
        if (entities.npcs && Array.isArray(entities.npcs)) {
            for (const name of entities.npcs) {
                entitiesToReconcile.push({ name, type: 'npc' });
            }
        }

        // Add Locations
        if (entities.locations && Array.isArray(entities.locations)) {
            for (const name of entities.locations) {
                // Parse location format: "Macro - Micro" or just "Micro"
                let macro = currentMacro || '';
                let micro = name;
                if (name.includes(' - ')) {
                    const parts = name.split(' - ');
                    macro = parts[0].trim() || currentMacro || '';
                    micro = parts.slice(1).join(' - ').trim();
                }
                entitiesToReconcile.push({ name, type: 'location', macro, micro });
            }
        }

        // Add Factions
        if (entities.factions && Array.isArray(entities.factions)) {
            for (const name of entities.factions) {
                entitiesToReconcile.push({ name, type: 'faction' });
            }
        }

        // Add Artifacts
        if (entities.artifacts && Array.isArray(entities.artifacts)) {
            for (const name of entities.artifacts) {
                entitiesToReconcile.push({ name, type: 'artifact' });
            }
        }

        // Monsters and items too: without their line in the context the Analyst never saw an
        // id for them, so it could neither link them nor rename them like every other family.
        if (Array.isArray(entities.monsters)) {
            for (const name of entities.monsters) entitiesToReconcile.push({ name, type: 'monster' });
        }
        if (Array.isArray(entities.items)) {
            for (const name of entities.items) entitiesToReconcile.push({ name, type: 'item' });
        }

        // 🚀 SINGLE BATCH CALL for all entities
        const reconcileResults = await batchReconcile(entityIndex, entitiesToReconcile, reconcileContext);

        // ============================================
        // HYDRATE CONTEXT FROM RESULTS
        // The lines are accumulated per section and assembled AFTER the loop:
        // the old approach inserted the headers afterwards with replace/
        // regex over the already concatenated text (fragile: headers in random places).
        // ============================================
        const scoutFactions: string[] = [];
        const foundNpcs = new Set<string>();
        const foundLocs = new Set<string>();
        const foundFactions = new Set<string>();
        const foundArtifacts = new Set<string>();
        const foundMonsters = new Set<string>();
        const foundItems = new Set<string>();
        const npcLines: string[] = [];
        const locLines: string[] = [];
        const artifactLines: string[] = [];
        const monsterLines: string[] = [];
        const itemLines: string[] = [];

        // Process reconciliation results
        for (const result of reconcileResults) {
            if (result.isPlayerCharacter) continue; // Skip PCs

            if (result.matched && result.matchedEntity) {
                const entity = result.matchedEntity;

                switch (result.type) {
                    // The descriptions below arrive whole. They used to be cut at 200 characters
                    // — a sentence and a half of a character the campaign has known for ten
                    // sessions — and the roster is what the Analyst reads *before* it can ask a
                    // tool anything, so a cut there is one no tool call can undo.
                    case 'npc':
                        if (!foundNpcs.has(entity.name)) {
                            foundNpcs.add(entity.name);
                            // Get full NPC data from DB
                            const npc = npcRepository.getNpcByShortId(campaignId, entity.shortId || '');
                            if (npc) {
                                let npcLine = `- **${npc.name}** [ID: ${npc.short_id || 'N/A'}] (${npc.role || 'No role'}): ${(npc.description || 'No description.')} [Status: ${npc.status || 'ALIVE'}]`;
                                const npcMoralScore = (npc as any).moral_score ?? 0;
                                const npcEthicalScore = (npc as any).ethical_score ?? 0;
                                if (npcMoralScore !== 0 || npcEthicalScore !== 0 || (npc as any).alignment_moral || (npc as any).alignment_ethical) {
                                    npcLine += ` [Alignment: ${(npc as any).alignment_ethical || 'NEUTRAL'} ${(npc as any).alignment_moral || 'NEUTRAL'} (M:${npcMoralScore >= 0 ? '+' : ''}${npcMoralScore}, E:${npcEthicalScore >= 0 ? '+' : ''}${npcEthicalScore})]`;
                                }
                                npcLines.push(npcLine);

                                // Collect factions from NPC affiliations
                                const affiliations = factionRepository.getEntityFactions('npc', npc.id);
                                for (const aff of affiliations) {
                                    if (aff.faction_name && !scoutFactions.includes(aff.faction_name)) {
                                        scoutFactions.push(aff.faction_name);
                                    }
                                }
                            }
                        }
                        break;

                    case 'location':
                        const locKey = `${entity.macro} - ${entity.micro}`;
                        if (!foundLocs.has(locKey)) {
                            foundLocs.add(locKey);
                            const loc = locationRepository.findAtlasEntryByName(campaignId, entity.macro || '', entity.micro || '');
                            if (loc) {
                                locLines.push(`- **${locKey}** [ID: ${loc.short_id || 'N/A'}]: ${(loc.description || 'No description.')}`);

                                // Collect factions from location affiliations
                                const affiliations = factionRepository.getEntityFactions('location', loc.id);
                                for (const aff of affiliations) {
                                    if (aff.faction_name && !scoutFactions.includes(aff.faction_name)) {
                                        scoutFactions.push(aff.faction_name);
                                    }
                                }
                            }
                        }
                        break;

                    case 'faction':
                        if (!foundFactions.has(entity.name)) {
                            foundFactions.add(entity.name);
                            // Will be processed below with party faction
                        }
                        break;

                    case 'artifact':
                        if (!foundArtifacts.has(entity.name)) {
                            foundArtifacts.add(entity.name);
                            try {
                                const artifact = findArtifactByName(campaignId, entity.name);
                                if (artifact) {
                                    let artifactInfo = `- **${artifact.name}** [ID: ${artifact.short_id || 'N/A'}]: ${(artifact.description || 'No description.')}`;
                                    if (artifact.is_cursed) artifactInfo += ` [CURSED]`;
                                    if (artifact.owner_name) artifactInfo += ` [Owner: ${artifact.owner_name}]`;
                                    artifactLines.push(artifactInfo);
                                }
                            } catch (e) {
                                // The artifact drops out of the context the
                                // writer is given, so it goes unmentioned in a
                                // chronicle that should have named it.
                                console.warn(`[Hydration] ⚠️ ARTIFACT_LOOKUP_FAILED "${entity.name}" (campaign ${campaignId}): ${(e as Error).message}`);
                            }
                        }
                        break;

                    case 'monster':
                        if (!foundMonsters.has(entity.name)) {
                            foundMonsters.add(entity.name);
                            const monster = bestiaryRepository.findMonsterByName(campaignId, entity.name);
                            if (monster) {
                                monsterLines.push(`- **${monster.name}** [ID: ${monster.short_id || 'N/A'}]: ${monster.description || 'No description.'} [Status: ${monster.status || 'ALIVE'}]`);
                            }
                        }
                        break;

                    case 'item':
                        if (!foundItems.has(entity.name)) {
                            foundItems.add(entity.name);
                            const item = inventoryRepository.findInventoryItemByName(campaignId, entity.name);
                            if (item) {
                                itemLines.push(`- **${item.item_name}** [ID: ${item.short_id || 'N/A'}] (x${item.quantity}): ${item.description || 'No description.'}`);
                            }
                        }
                        break;
                }
            }
        }

        // Assembling the sections (with headers) from the accumulated lines
        dynamicMemoryContext = "\n[[DYNAMIC CONTEXT (DETECTED ENTITIES)]]\n";
        if (npcLines.length > 0) {
            dynamicMemoryContext += `\n👥 NPCS PRESENT (Historical Data):\n${npcLines.join('\n')}\n`;
        }
        if (locLines.length > 0) {
            dynamicMemoryContext += `\n🗺️ MENTIONED LOCATIONS (${locLines.length}):\n${locLines.join('\n')}\n`;
        }
        if (artifactLines.length > 0) {
            dynamicMemoryContext += `\n✨ MENTIONED ARTIFACTS:\n${artifactLines.join('\n')}\n`;
        }
        if (monsterLines.length > 0) {
            dynamicMemoryContext += `\n👹 KNOWN CREATURES:\n${monsterLines.join('\n')}\n`;
        }
        if (itemLines.length > 0) {
            dynamicMemoryContext += `\n🎒 KNOWN INVENTORY ITEMS:\n${itemLines.join('\n')}\n`;
        }

        // Quest hydration (still uses legacy reconciler for now)
        if (entities.quests && Array.isArray(entities.quests) && entities.quests.length > 0) {
            const foundQuests = new Set<string>();
            dynamicMemoryContext += `\n⚔️ RELEVANT QUESTS:\n`;

            for (const title of entities.quests) {
                try {
                    const match = await reconcileQuestTitle(campaignId, title);
                    if (match && !foundQuests.has(match.canonicalTitle)) {
                        foundQuests.add(match.canonicalTitle);
                        const q = match.existingQuest;
                        let questInfo = `- **${q.title}** [ID: ${q.short_id || 'N/A'}]: ${q.description || 'No description.'} [Status: ${q.status}]`;
                        if (q.type) questInfo += ` [${q.type}]`;
                        dynamicMemoryContext += questInfo + '\n';
                    }
                } catch (e) {
                    console.error(`[Bardo] ⚠️ Errore riconciliazione Quest "${title}":`, e);
                }
            }

            if (foundQuests.size === 0) {
                dynamicMemoryContext += `- No matching known quest found.\n`;
            }
        } else {
            dynamicMemoryContext += `\n⚔️ NO QUEST MENTIONED.\n`;
        }

        // Faction hydration (Party + Scout + from NPC/Location affiliations)
        if (partyFaction || scoutFactions.length > 0 || foundFactions.size > 0) {
            dynamicMemoryContext += `\n⚔️ MENTIONED FACTIONS:\n`;

            // Add party faction first
            if (partyFaction) {
                foundFactions.add(partyFaction.name);
                const members = factionRepository.countFactionMembers(partyFaction.id);
                const totalMembers = members.npcs + members.locations + members.pcs;
                const reputation = factionRepository.getFactionReputation(campaignId, partyFaction.id);

                const dmMoral = partyFaction.alignment_moral || 'NEUTRAL';
                const dmEthical = partyFaction.alignment_ethical || 'NEUTRAL';
                const dmMoralScore = partyFaction.moral_score ?? 0;
                const dmEthicalScore = partyFaction.ethical_score ?? 0;
                let factionInfo = `- **${partyFaction.name}** [ID: ${partyFaction.short_id || 'N/A'}] (${partyFaction.type || 'ORGANIZATION'}): ${partyFaction.description || 'No description.'}`;
                factionInfo += ` [Alignment: ${dmEthical} ${dmMoral} (M:${dmMoralScore >= 0 ? '+' : ''}${dmMoralScore}, E:${dmEthicalScore >= 0 ? '+' : ''}${dmEthicalScore})]`;
                if (totalMembers > 0) factionInfo += ` [Members: ${totalMembers}]`;
                if (reputation && reputation !== 'NEUTRAL') factionInfo += ` [Reputation: ${reputation}]`;
                factionInfo += ` [PARTY FACTION]`;
                dynamicMemoryContext += factionInfo + '\n';
            }

            // Add other factions from scout and affiliations
            const allFactionNames = [...new Set([...scoutFactions, ...foundFactions])];
            for (const name of allFactionNames) {
                if (partyFaction && name === partyFaction.name) continue; // Already added
                try {
                    const factions = factionRepository.searchFactions(campaignId, name);
                    const faction = factions.length > 0 ? factions[0] : null;
                    if (faction) {
                        const members = factionRepository.countFactionMembers(faction.id);
                        const totalMembers = members.npcs + members.locations + members.pcs;
                        const reputation = factionRepository.getFactionReputation(campaignId, faction.id);

                        let factionInfo = `- **${faction.name}** [ID: ${faction.short_id || 'N/A'}] (${faction.type || 'ORGANIZATION'}): ${faction.description || 'No description.'}`;
                        const fMoralScore = faction.moral_score ?? 0;
                        const fEthicalScore = faction.ethical_score ?? 0;
                        if (fMoralScore !== 0 || fEthicalScore !== 0 || faction.alignment_moral || faction.alignment_ethical) {
                            factionInfo += ` [Alignment: ${faction.alignment_ethical || 'NEUTRAL'} ${faction.alignment_moral || 'NEUTRAL'} (M:${fMoralScore >= 0 ? '+' : ''}${fMoralScore}, E:${fEthicalScore >= 0 ? '+' : ''}${fEthicalScore})]`;
                        }
                        if (totalMembers > 0) factionInfo += ` [Members: ${totalMembers}]`;
                        if (reputation && reputation !== 'NEUTRAL') factionInfo += ` [Reputation: ${reputation}]`;
                        dynamicMemoryContext += factionInfo + '\n';
                    }
                } catch (e) {
                    console.error(`[Bardo] ⚠️ Errore idratazione Fazione "${name}":`, e);
                }
            }
        }

        // LOG RIEPILOGATIVO CONTESTO
        console.log(`[Bardo] 📋 Riepilogo Contesto Analista:`);
        if (entities.npcs?.length) console.log(`  - NPCs: ${entities.npcs.join(', ')}`);
        if (entities.locations?.length) console.log(`  - Luoghi: ${entities.locations.join(', ')}`);
        if (entities.quests?.length) console.log(`  - Quest: ${entities.quests.join(', ')}`);
        if (entities.factions?.length) console.log(`  - Fazioni: ${entities.factions.join(', ')}`);
        if (entities.artifacts?.length) console.log(`  - Artefatti: ${entities.artifacts.join(', ')}`);

        // 🆕 DEBUG: print the whole hydrated context (opt-in: in prod it is
        // extremely noisy — the content ends up in debug_prompts anyway)
        if (process.env.DEBUG_HYDRATION === 'true') {
            console.log(`[Bardo] 📝 DETTAGLIO CONTESTO IDRATO:\n${dynamicMemoryContext}\n-----------------------------------`);
        }

        // Fallback location corrente (snapshot already fetched above)
        let locationContext = snapshot.location_context || 'Unknown';

        // 🆕 Try to resolve ID for current location
        if (snapshot.location_context) {
            const [macro, micro] = snapshot.location_context.split(' - ').map((s: string) => s.trim());
            if (macro && micro) {
                const atlasEntry = locationRepository.findAtlasEntryByName(campaignId, macro, micro);
                if (atlasEntry) {
                    locationContext = `${snapshot.location_context} [ID: ${atlasEntry.short_id}]`;
                }
            }
        }
        dynamicMemoryContext += `\n📍 CURRENT LOCATION: ${locationContext}\n`;

        // What the RAG remembers about each PC — recurring devices, habits, past
        // traumas — visible to the Analyst regardless of the quality of this
        // transcript. Read at the top of this function, appended here: it is
        // where it belongs in the text the Analyst reads.
        dynamicMemoryContext += characterHistory;

    } catch (e) {
        console.error("[Bardo] ⚠️ Errore fase Scout, fallback a contesto base:", e);
        const snapshot = getCampaignSnapshot(campaignId);
        dynamicMemoryContext = `\n[[BASE CONTEXT (FALLBACK)]]\n📍 LOCATION: ${snapshot.location_context}\n⚔️ QUESTS: ${snapshot.quest_context}\n`;
    }
    }

    console.log(`[Bardo] 💧 Contesto Idrato (${dynamicMemoryContext.length} chars).`);
    return dynamicMemoryContext;
}
