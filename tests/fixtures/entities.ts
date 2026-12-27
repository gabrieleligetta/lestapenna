/**
 * Setting up entities by name, then acting on them by id.
 *
 * The repositories take ids (see `services/entityResolver.ts`): a name is resolved once at a
 * boundary. A test's setup is such a boundary — it is natural to say «an NPC called Marcell» —
 * so these helpers take the name and hand back what the code under test is given: the row, or
 * its id.
 */
import { npcRepository, type NpcDossierFields } from '../../src/db/repositories/NpcRepository';
import { findByName } from '../../src/db/repositories/shared';
import type { AtlasEntryFull, NpcEntry } from '../../src/db/types';
import { describePlace } from '../../src/services/atlasEntries';

/** The id of the NPC with this name; throws when there is none, which in a test is a bug. */
export function npcId(campaignId: number, name: string): number {
    const npc = findByName<NpcEntry>('npcs', campaignId, [name]);
    if (!npc) throw new Error(`test setup: no NPC "${name}" in campaign ${campaignId}`);
    return npc.id;
}

/**
 * An NPC with this name: created, or updated when it already exists — the shape the old
 * name-keyed upsert had, kept here so a test can still say what it needs in one line.
 */
export function seedNpc(
    campaignId: number,
    name: string,
    description: string = '',
    role?: string,
    status?: string,
    sessionId?: string,
    isManual: boolean = false,
    moral?: string,
    ethical?: string,
): NpcEntry {
    const fields: NpcDossierFields = { description, role, status, sessionId, isManual, moral, ethical };
    const existing = findByName<NpcEntry>('npcs', campaignId, [name]);
    if (existing) {
        npcRepository.updateNpcDossier(existing.id, fields);
        return npcRepository.getNpc(existing.id)!;
    }
    return npcRepository.createNpc(campaignId, name, fields);
}

/** The id of the atlas place with this pair of names; throws when there is none. */
export function placeId(campaignId: number, macro: string, micro: string): number {
    const place = findByName<AtlasEntryFull>('locations', campaignId, [macro, micro]);
    if (!place) throw new Error(`test setup: no place "${macro} - ${micro}" in campaign ${campaignId}`);
    return place.id;
}

/** An atlas place with this pair of names, described: created, or updated when it exists. */
export function seedPlace(
    campaignId: number,
    macro: string,
    micro: string,
    description: string = '',
    sessionId?: string,
    isManual: boolean = false,
): AtlasEntryFull {
    return describePlace(campaignId, macro, micro, { description, sessionId, isManual });
}

/** The id of the faction with this name; throws when there is none. */
export function factionId(campaignId: number, name: string): number {
    const faction = findByName<{ id: number }>('factions', campaignId, [name]);
    if (!faction) throw new Error(`test setup: no faction "${name}" in campaign ${campaignId}`);
    return faction.id;
}

/** The id of the quest with this title; throws when there is none. */
export function questId(campaignId: number, title: string): number {
    const quest = findByName<{ id: number }>('quests', campaignId, [title]);
    if (!quest) throw new Error(`test setup: no quest "${title}" in campaign ${campaignId}`);
    return quest.id;
}

/** The id of the artifact with this name; throws when there is none. */
export function artifactId(campaignId: number, name: string): number {
    const artifact = findByName<{ id: number }>('artifacts', campaignId, [name]);
    if (!artifact) throw new Error(`test setup: no artifact "${name}" in campaign ${campaignId}`);
    return artifact.id;
}

/** The id of the character with this name — the one being played, when a successor took it. */
export function characterId(campaignId: number, name: string): number {
    const character = findByName<{ id: number }>('characters', campaignId, [name]);
    if (!character) throw new Error(`test setup: no character "${name}" in campaign ${campaignId}`);
    return character.id;
}
