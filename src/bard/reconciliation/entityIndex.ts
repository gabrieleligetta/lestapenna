/**
 * Entity Index - Fast local matching with trigram indexing
 * Provides O(1) exact match and fast fuzzy matching without API calls
 */

import {
    getAllNpcs,
    listAllAtlasEntries,
    listAllInventory,
    listAllQuests,
    listAllMonsters,
    factionRepository,
    getCampaignCharacters
} from '../../db';
import { levenshteinSimilarity } from '../helpers';

export type EntityType = 'npc' | 'location' | 'faction' | 'artifact' | 'item' | 'quest' | 'monster';

// ============================================
// TYPES
// ============================================

export interface IndexedEntity {
    id: number;
    shortId?: string;
    name: string;
    normalizedName: string;
    trigrams: Set<string>;
    type: EntityType;
    // Extra fields per type
    macro?: string;         // For locations
    micro?: string;         // For locations
    role?: string;          // For NPCs
    description?: string;
    aliases?: string[];     // Known aliases
}

export interface EntityIndex {
    npcs: Map<string, IndexedEntity>;           // key = normalized name
    locations: Map<string, IndexedEntity>;      // key = "macro|micro" normalized
    factions: Map<string, IndexedEntity>;
    artifacts: Map<string, IndexedEntity>;
    items: Map<string, IndexedEntity>;
    quests: Map<string, IndexedEntity>;
    monsters: Map<string, IndexedEntity>;
    playerCharacters: Set<string>;              // normalized PC names
    /**
     * Every alias a person or a confirmed reconciliation wrote down, normalized.
     *
     * It exists to be weighed against the PC guard, which matches fuzzily: the NPC `Vierre` carries
     * the alias `Pier`, the table has a player character called `Piero`, and one edit out of five
     * characters is a similarity of 0.8 — over the guard's 0.75, so every mention of `Pier` was
     * being skipped as a player and never reached the roster the Analyst reads.
     */
    aliases: Set<string>;
    /** The same aliases, pointing at what they name. First writer wins on a clash. */
    aliasOwners: Map<string, IndexedEntity>;
    /** Whose campaign this index describes: a confirmed alias is written back to it. */
    campaignId: number;
    // Trigram inverted index for fast fuzzy lookup
    trigramIndex: Map<string, Set<string>>;     // trigram -> entity keys
}

export interface MatchCandidate {
    entity: IndexedEntity;
    score: number;
    reason: string;
}

export interface MatchResult {
    matched: boolean;
    candidate?: IndexedEntity;
    score: number;
    reason: string;
    isPlayerCharacter?: boolean;
}

// ============================================
// UTILITY FUNCTIONS
// ============================================

/**
 * Normalize a string for matching: lowercase, remove accents, trim
 */
export function normalizeForIndex(str: string): string {
    return str
        .toLowerCase()
        .trim()
        .replace(/^(il|lo|la|i|gli|le|un|uno|una|the|a|an)\s+/, '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')  // Remove accents
        .replace(/[^a-z0-9\s]/g, '')       // Remove special chars
        .replace(/\s+/g, ' ');             // Normalize spaces
}

/**
 * Extract trigrams from a string
 */
export function extractTrigrams(str: string): Set<string> {
    const normalized = normalizeForIndex(str);
    const trigrams = new Set<string>();

    // Add padding for edge trigrams
    const padded = `  ${normalized}  `;

    for (let i = 0; i < padded.length - 2; i++) {
        trigrams.add(padded.substring(i, i + 3));
    }

    return trigrams;
}

/**
 * Calculate Jaccard similarity between two trigram sets
 */
export function trigramSimilarity(set1: Set<string>, set2: Set<string>): number {
    if (set1.size === 0 || set2.size === 0) return 0;

    let intersection = 0;
    for (const t of set1) {
        if (set2.has(t)) intersection++;
    }

    const union = set1.size + set2.size - intersection;
    return intersection / union;
}

// ============================================
// INDEX BUILDING
// ============================================

/**
 * Build the entity index for a campaign
 * Call this once at the start of reconciliation, not per-entity
 */
export function buildEntityIndex(campaignId: number): EntityIndex {
    console.log(`[EntityIndex] 🏗️ Building index for campaign ${campaignId}...`);
    const startTime = Date.now();

    const index: EntityIndex = {
        npcs: new Map(),
        locations: new Map(),
        factions: new Map(),
        artifacts: new Map(),
        items: new Map(),
        quests: new Map(),
        monsters: new Map(),
        playerCharacters: new Set(),
        aliases: new Set(),
        aliasOwners: new Map(),
        campaignId,
        trigramIndex: new Map()
    };

    // 1. Index Player Characters (for exclusion) — retired ones too: the index
    // answers «is this name a PC», which death does not change.
    const characters = getCampaignCharacters(campaignId, { includeRetired: true });
    for (const char of characters) {
        if (char.character_name) {
            index.playerCharacters.add(normalizeForIndex(char.character_name));
        }
    }

    // 2. Index NPCs
    const npcs = getAllNpcs(campaignId);
    for (const npc of npcs) {
        const normalized = normalizeForIndex(npc.name);
        const trigrams = extractTrigrams(npc.name);

        const entity: IndexedEntity = {
            id: npc.id,
            shortId: npc.short_id || undefined,
            name: npc.name,
            normalizedName: normalized,
            trigrams,
            type: 'npc',
            role: npc.role || undefined,
            description: npc.description || undefined,
            aliases: parseAliases(npc.aliases),
        };
        registerAliases(index, entity);

        index.npcs.set(normalized, entity);
        addToTrigramIndex(index.trigramIndex, trigrams, `npc:${normalized}`);
    }

    // 3. Index Locations
    const locations = listAllAtlasEntries(campaignId);
    for (const loc of locations) {
        const key = `${normalizeForIndex(loc.macro_location)}|${normalizeForIndex(loc.micro_location)}`;
        const fullName = `${loc.macro_location} - ${loc.micro_location}`;
        const trigrams = extractTrigrams(fullName);

        const entity: IndexedEntity = {
            id: loc.id,
            shortId: loc.short_id,
            name: fullName,
            normalizedName: key,
            trigrams,
            type: 'location',
            macro: loc.macro_location,
            micro: loc.micro_location,
            description: loc.description
        };

        index.locations.set(key, entity);
        addToTrigramIndex(index.trigramIndex, trigrams, `loc:${key}`);

        // Also index by micro name alone for partial matching
        addToTrigramIndex(index.trigramIndex, extractTrigrams(loc.micro_location), `loc:${key}`);
    }

    // 4. Index Factions
    const factions = factionRepository.listFactions(campaignId);
    for (const faction of factions) {
        const normalized = normalizeForIndex(faction.name);
        const trigrams = extractTrigrams(faction.name);

        const entity: IndexedEntity = {
            id: faction.id,
            shortId: faction.short_id || undefined,
            name: faction.name,
            normalizedName: normalized,
            trigrams,
            type: 'faction',
            description: faction.description || undefined,
            aliases: parseAliases(faction.aliases),
        };
        registerAliases(index, entity);

        index.factions.set(normalized, entity);
        addToTrigramIndex(index.trigramIndex, trigrams, `faction:${normalized}`);
    }

    // 5. Index Artifacts (if available)
    try {
        const { listArtifacts } = require('../../db');
        const artifacts = listArtifacts(campaignId);
        for (const artifact of artifacts) {
            const normalized = normalizeForIndex(artifact.name);
            const trigrams = extractTrigrams(artifact.name);

            const entity: IndexedEntity = {
                id: artifact.id,
                shortId: artifact.short_id,
                name: artifact.name,
                normalizedName: normalized,
                trigrams,
                type: 'artifact',
                description: artifact.description,
                aliases: parseAliases(artifact.aliases),
            };
            registerAliases(index, entity);

            index.artifacts.set(normalized, entity);
            addToTrigramIndex(index.trigramIndex, trigrams, `artifact:${normalized}`);
        }
    } catch (e) {
        // Artifacts table might not exist
    }

    // 6. Index Items (inventory - deduplicated by name)
    try {
        const items = listAllInventory(campaignId);
        for (const item of items) {
            const normalized = normalizeForIndex(item.item_name);
            if (index.items.has(normalized)) continue; // Keep first occurrence only
            const trigrams = extractTrigrams(item.item_name);

            const entity: IndexedEntity = {
                id: item.id,
                name: item.item_name,
                normalizedName: normalized,
                trigrams,
                type: 'item',
                description: item.description || undefined
            };

            index.items.set(normalized, entity);
            addToTrigramIndex(index.trigramIndex, trigrams, `item:${normalized}`);
        }
    } catch (e) {
        // Inventory might not exist for this campaign
    }

    // 7. Index Quests
    try {
        const quests = listAllQuests(campaignId);
        for (const quest of quests) {
            const normalized = normalizeForIndex(quest.title);
            const trigrams = extractTrigrams(quest.title);

            const entity: IndexedEntity = {
                id: quest.id,
                name: quest.title,
                normalizedName: normalized,
                trigrams,
                type: 'quest',
                description: quest.description || undefined
            };

            index.quests.set(normalized, entity);
            addToTrigramIndex(index.trigramIndex, trigrams, `quest:${normalized}`);
        }
    } catch (e) {
        // Quests might not exist for this campaign
    }

    // 8. Index Monsters (bestiary)
    try {
        const monsters = listAllMonsters(campaignId);
        for (const monster of monsters) {
            const normalized = normalizeForIndex(monster.name);
            const trigrams = extractTrigrams(monster.name);

            const entity: IndexedEntity = {
                id: monster.id,
                name: monster.name,
                normalizedName: normalized,
                trigrams,
                type: 'monster',
                description: monster.description || undefined
            };

            index.monsters.set(normalized, entity);
            addToTrigramIndex(index.trigramIndex, trigrams, `monster:${normalized}`);
        }
    } catch (e) {
        // Monsters might not exist for this campaign
    }

    const elapsed = Date.now() - startTime;
    console.log(`[EntityIndex] ✅ Index built in ${elapsed}ms: ${index.npcs.size} NPCs, ${index.locations.size} locations, ${index.factions.size} factions, ${index.artifacts.size} artifacts, ${index.items.size} items, ${index.quests.size} quests, ${index.monsters.size} monsters, ${index.playerCharacters.size} PCs`);

    return index;
}

/**
 * Files an entity's aliases in the index: the flat set the player-character guard
 * consults, and the map that turns a nickname back into the entity that owns it.
 * First writer wins, so two entities claiming one alias cannot flip between runs.
 */
function registerAliases(index: EntityIndex, entity: IndexedEntity) {
    for (const alias of entity.aliases ?? []) {
        const normalized = normalizeForIndex(alias);
        if (!normalized) continue;
        index.aliases.add(normalized);
        if (!index.aliasOwners.has(normalized)) index.aliasOwners.set(normalized, entity);
    }
}

function addToTrigramIndex(trigramIndex: Map<string, Set<string>>, trigrams: Set<string>, entityKey: string) {
    for (const trigram of trigrams) {
        if (!trigramIndex.has(trigram)) {
            trigramIndex.set(trigram, new Set());
        }
        trigramIndex.get(trigram)!.add(entityKey);
    }
}

// ============================================
// LOCAL MATCHING (NO API CALLS)
// ============================================

function getEntityMap(index: EntityIndex, type: EntityType): Map<string, IndexedEntity> {
    switch (type) {
        case 'npc': return index.npcs;
        case 'location': return index.locations;
        case 'faction': return index.factions;
        case 'artifact': return index.artifacts;
        case 'item': return index.items;
        case 'quest': return index.quests;
        case 'monster': return index.monsters;
    }
}

export function getAllEntitiesOfType(index: EntityIndex, type: EntityType): IndexedEntity[] {
    return Array.from(getEntityMap(index, type).values());
}

/**
 * Fast local matching using the pre-built index
 * Returns candidates sorted by score
 */
export function localMatch(
    index: EntityIndex,
    name: string,
    type: EntityType,
    context?: { currentMacro?: string; currentMicro?: string; description?: string }
): MatchCandidate[] {
    const normalized = normalizeForIndex(name);
    const queryTrigrams = extractTrigrams(name);
    const candidates: MatchCandidate[] = [];

    const entityMap = getEntityMap(index, type);

    // 1. Exact match (instant)
    if (entityMap.has(normalized)) {
        return [{
            entity: entityMap.get(normalized)!,
            score: 1.0,
            reason: 'exact_match'
        }];
    }

    // 1b. A registered alias: a person wrote it on the sheet, or a confirmed
    //     reconciliation wrote it back. Certainty, so it outranks every score below —
    //     the same precedence `reconcileNpcName` applies at its step 0b.
    const aliasOwner = index.aliasOwners.get(normalized);
    if (aliasOwner && aliasOwner.type === type) {
        return [{ entity: aliasOwner, score: 1.0, reason: 'registered_alias' }];
    }

    // 2. For locations, try context-aware matching
    if (type === 'location' && context?.currentMacro) {
        // Extract micro part from input (handle " - Micro" format)
        let microPart = name;
        if (name.includes(' - ')) {
            microPart = name.split(' - ').pop() || name;
        } else if (name.startsWith(' - ')) {
            microPart = name.substring(3);
        }

        const microNormalized = normalizeForIndex(microPart);
        const macroNormalized = normalizeForIndex(context.currentMacro);

        // Look for location in current macro context
        const contextKey = `${macroNormalized}|${microNormalized}`;
        if (entityMap.has(contextKey)) {
            return [{
                entity: entityMap.get(contextKey)!,
                score: 0.98,
                reason: 'context_match'
            }];
        }

        // Fuzzy match within current macro
        for (const [key, entity] of entityMap) {
            if (key.startsWith(macroNormalized + '|')) {
                const entityMicro = key.split('|')[1];
                const sim = levenshteinSimilarity(microNormalized, entityMicro);
                if (sim >= 0.7) {
                    candidates.push({
                        entity,
                        score: sim * 0.95, // Boost for being in current macro
                        reason: 'context_fuzzy'
                    });
                }
            }
        }
    }

    // 3. Trigram-based candidate retrieval
    const candidateKeys = new Set<string>();
    const prefixMap: Record<EntityType, string> = {
        npc: 'npc:', location: 'loc:', faction: 'faction:',
        artifact: 'artifact:', item: 'item:', quest: 'quest:', monster: 'monster:'
    };
    const prefix = prefixMap[type];

    for (const trigram of queryTrigrams) {
        const keys = index.trigramIndex.get(trigram);
        if (keys) {
            for (const key of keys) {
                if (key.startsWith(prefix)) {
                    candidateKeys.add(key.substring(prefix.length));
                }
            }
        }
    }

    // 4. Score candidates
    for (const key of candidateKeys) {
        const entity = entityMap.get(key);
        if (!entity) continue;

        // Skip if already added via context matching
        if (candidates.some(c => c.entity.id === entity.id)) continue;

        // Trigram similarity
        const trigramScore = trigramSimilarity(queryTrigrams, entity.trigrams);

        // Levenshtein similarity
        const levScore = levenshteinSimilarity(normalized, entity.normalizedName);

        // Combined score (weighted average)
        const combinedScore = (trigramScore * 0.4 + levScore * 0.6);

        if (combinedScore >= 0.5) {
            candidates.push({
                entity,
                score: combinedScore,
                reason: `trigram=${trigramScore.toFixed(2)},lev=${levScore.toFixed(2)}`
            });
        }
    }

    // 5. First-char typo detection for NPCs
    if (type === 'npc' && normalized.length >= 4) {
        for (const [key, entity] of entityMap) {
            if (candidates.some(c => c.entity.id === entity.id)) continue;

            if (key.length === normalized.length &&
                key.slice(1) === normalized.slice(1)) {
                candidates.push({
                    entity,
                    score: 0.95,
                    reason: 'first_char_typo'
                });
            }
        }
    }

    // 6. Description cross-check (alias detection, zero API cost)
    // Only when no good string-match candidates found AND a description is provided.
    // Checks if the query name appears in an existing entity's description (e.g. "nota come La Strega"),
    // or if an existing entity's name appears in the new entity's description.
    const hasGoodCandidate = candidates.some(c => c.score >= 0.5);
    if (!hasGoodCandidate && context?.description && context.description.length > 15) {
        const descLower = context.description.toLowerCase();
        const nameLower = name.toLowerCase();

        for (const [, entity] of entityMap) {
            if (candidates.some(c => c.entity.id === entity.id)) continue;

            if (entity.description && entity.description.toLowerCase().includes(nameLower)) {
                candidates.push({ entity, score: 0.87, reason: 'desc_mentions_query' });
            } else if (descLower.includes(entity.name.toLowerCase())) {
                candidates.push({ entity, score: 0.84, reason: 'query_desc_mentions_entity' });
            }
        }
    }

    // Sort by score descending
    candidates.sort((a, b) => b.score - a.score);

    return candidates.slice(0, 5); // Return top 5
}

/**
 * Check if a name matches a player character
 */
/** `"Pierre,Pier"` → the two names, as the dossier column stores them. */
function parseAliases(raw: unknown): string[] {
    return typeof raw === 'string' ? raw.split(',').map(a => a.trim()).filter(Boolean) : [];
}

export function isPlayerCharacter(index: EntityIndex, name: string): boolean {
    const normalized = normalizeForIndex(name);

    // Exact match: a player character named exactly this is a player character, whatever else
    // claims the name.
    if (index.playerCharacters.has(normalized)) return true;

    // An alias someone wrote down beats a fuzzy resemblance to a player's name. `Pier` is on file
    // as the paladin Vierre; it merely *looks* like the player `Piero`, and certainty outranks
    // similarity — the same precedence the reconcilers already apply when they check aliases before
    // scoring anything.
    if (index.aliases.has(normalized)) return false;

    // Fuzzy match for typos
    for (const pcName of index.playerCharacters) {
        const sim = levenshteinSimilarity(normalized, pcName);
        if (sim >= 0.75) return true;

        // First-char typo
        if (normalized.length >= 4 && pcName.length === normalized.length &&
            normalized.slice(1) === pcName.slice(1)) {
            return true;
        }
    }

    return false;
}
