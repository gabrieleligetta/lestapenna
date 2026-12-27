import { BadRequestException } from '@nestjs/common';
import { db } from '../../../db/client';
import {
    artifactRepository,
    bestiaryRepository,
    characterRepository,
    factionRepository,
    inventoryRepository,
    locationRepository,
    npcRepository,
    questRepository,
    sessionRepository,
    worldRepository,
} from '../../../db';
import {
    ENTITY_DELETE_SPECS,
    familyHistory,
    asRow,
    type CrudEntityType,
    type CrudRow,
    type EntityDeleteSpec,
    type EventEditableType,
    type HistorySpec,
} from '../../../services/entityDeletion';
import {
    ARTIFACT_STATUSES,
    BESTIARY_STATUSES,
    FACTION_STATUSES,
    FACTION_TYPES,
    INVENTORY_CATEGORIES,
    NPC_STATUSES,
    QUEST_STATUSES,
    QUEST_TYPES,
    TIMELINE_EVENT_TYPES,
} from './entity-crud.enums';
import {
    CrudFieldSpec,
    CrudInput,
    pickRequired,
    pickString,
} from './entity-crud.fields';

/**
 * The entity vocabulary and everything to do with their deletion lives in
 * `services/entityDeletion.ts`: the cascade has two callers — this CRUD and the
 * Discord commands — and could not stay under `src/api/`. It is re-exported
 * here so the API consumers do not depend on the domain path.
 */
export {
    CRUD_ENTITY_TYPES,
    EVENT_EDITABLE_TYPES,
    isCrudEntityType,
    isEventEditableType,
    type CrudEntityType,
    type CrudRow,
    type EventEditableType,
    type HistorySpec,
} from '../../../services/entityDeletion';

/**
 * The delete spec (history, RAG, relations, readable name) plus what is needed
 * only for writing from the web: field schema, lookups and mutations. Every spec
 * below starts from `...ENTITY_DELETE_SPECS.<family>`, so the two halves cannot
 * diverge.
 */
export interface EntityCrudSpec extends EntityDeleteSpec {
    /** Editable fields, in the order the editor shows them. */
    fields: readonly CrudFieldSpec[];
    find(campaignId: number, shortId: string): CrudRow | null;
    /** The entity with the same natural key, to catch conflicts. */
    findByInput(campaignId: number, input: CrudInput): CrudRow | null;
    create(campaignId: number, input: CrudInput): CrudRow;
    update(campaignId: number, current: CrudRow, input: CrudInput): CrudRow;
}

/** Re-reads the row just written; its absence here is always a bug, not a 404. */
function reread(value: unknown, what: string): CrudRow {
    const row = asRow(value);
    if (!row) throw new BadRequestException(`${what} could not be read back after the write`);
    return row;
}

const npcSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.npcs,
    fields: [
        { key: 'name', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'role', type: 'text', maxLength: 120 },
        { key: 'status', type: 'enum', values: NPC_STATUSES },
        { key: 'aliases', type: 'stringList', maxLength: 120, maxItems: 25 },
    ],
    find: (campaignId, shortId) => asRow(npcRepository.getNpcByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const name = pickString(input, 'name');
        return name ? asRow(npcRepository.findNpcByName(campaignId, name)) : null;
    },
    create: (campaignId, input) => db.transaction(() => {
        const created = npcRepository.createNpc(campaignId, pickRequired(input, 'name', ''), {
            description: pickString(input, 'description') ?? '',
            role: pickString(input, 'role') ?? undefined,
            status: pickString(input, 'status') ?? 'ALIVE',
            isManual: true,
        });
        const aliases = input.aliases as string[] | undefined;
        if (aliases?.length) npcRepository.updateNpcAliases(created.id, aliases);
        return reread(npcRepository.getNpc(created.id), 'NPC');
    }).immediate(),
    // One transaction, by id: the order of the writes no longer matters, and a save that
    // fails halfway — a name taken in between — leaves the dossier exactly as it was.
    update: (_campaignId, current, input) => db.transaction(() => {
        const id = Number(current.id);
        const fields: Record<string, unknown> = {};
        if (input.description !== undefined) fields.description = pickString(input, 'description') ?? '';
        if (input.role !== undefined) fields.role = pickString(input, 'role');
        if (input.status !== undefined) fields.status = pickString(input, 'status');
        if (Object.keys(fields).length > 0) npcRepository.updateNpcFields(id, fields, true);
        if (input.aliases !== undefined) npcRepository.updateNpcAliases(id, (input.aliases as string[]) ?? []);
        const nextName = pickString(input, 'name');
        if (nextName) npcRepository.renameNpc(id, nextName);
        return reread(npcRepository.getNpc(id), 'NPC');
    }).immediate(),
};

const locationSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.locations,
    fields: [
        { key: 'macro_location', type: 'text', required: true, maxLength: 160 },
        { key: 'micro_location', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
    ],
    find: (campaignId, shortId) => asRow(locationRepository.getAtlasEntryByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const macro = pickString(input, 'macro_location');
        const micro = pickString(input, 'micro_location');
        if (!macro || !micro) return null;
        return asRow(locationRepository.findAtlasEntryByName(campaignId, macro, micro));
    },
    create: (campaignId, input) => {
        const created = locationRepository.createAtlasEntry(
            campaignId,
            pickRequired(input, 'macro_location', ''),
            pickRequired(input, 'micro_location', ''),
            { description: pickString(input, 'description') ?? '', isManual: true },
        );
        return reread(locationRepository.getAtlasEntry(created.id), 'Location');
    },
    // One transaction, by id: a rename refused halfway leaves the description unwritten too.
    update: (_campaignId, current, input) => db.transaction(() => {
        const id = Number(current.id);
        if (input.description !== undefined) {
            locationRepository.updateAtlasDescription(id, { description: pickString(input, 'description') ?? '', isManual: true });
        }
        const macro = pickString(input, 'macro_location', String(current.macro_location)) ?? String(current.macro_location);
        const micro = pickString(input, 'micro_location', String(current.micro_location)) ?? String(current.micro_location);
        locationRepository.renameAtlasEntry(id, macro, micro);
        return reread(locationRepository.getAtlasEntry(id), 'Location');
    }).immediate(),
};

const factionSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.factions,
    fields: [
        { key: 'name', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'type', type: 'enum', values: FACTION_TYPES },
        { key: 'status', type: 'enum', values: FACTION_STATUSES },
    ],
    find: (campaignId, shortId) => asRow(factionRepository.getFactionByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const name = pickString(input, 'name');
        return name ? asRow(factionRepository.findFactionByName(campaignId, name)) : null;
    },
    create: (campaignId, input) => db.transaction(() => {
        const created = factionRepository.createFaction(campaignId, pickRequired(input, 'name', ''), {
            description: pickString(input, 'description') ?? undefined,
            type: (pickString(input, 'type') ?? 'GENERIC') as never,
            isManual: true,
        });
        if (!created) throw new BadRequestException('Faction could not be created');
        const status = pickString(input, 'status');
        if (status) factionRepository.updateFaction(created.id, { status } as never, true);
        return reread(factionRepository.getFactionById(created.id), 'Faction');
    }).immediate(),
    // One transaction, by id: a rename refused halfway leaves the other fields unwritten too.
    update: (_campaignId, current, input) => db.transaction(() => {
        const id = Number(current.id);
        const fields: Record<string, unknown> = {};
        if (input.description !== undefined) fields.description = pickString(input, 'description');
        if (input.type !== undefined) fields.type = pickString(input, 'type');
        if (input.status !== undefined) fields.status = pickString(input, 'status');
        if (Object.keys(fields).length > 0) factionRepository.updateFaction(id, fields as never, true);
        const nextName = pickString(input, 'name');
        if (nextName) factionRepository.renameFaction(id, nextName);
        return reread(factionRepository.getFactionById(id), 'Faction');
    }).immediate(),
};

const questSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.quests,
    fields: [
        { key: 'title', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'status', type: 'enum', required: true, values: QUEST_STATUSES },
        { key: 'type', type: 'enum', required: true, values: QUEST_TYPES },
    ],
    find: (campaignId, shortId) => asRow(questRepository.getQuestByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const title = pickString(input, 'title');
        if (!title) return null;
        return asRow(questRepository.findQuestByTitle(campaignId, title));
    },
    create: (campaignId, input) =>
        reread(questRepository.createManualQuest(campaignId, {
            title: pickRequired(input, 'title', ''),
            description: pickString(input, 'description'),
            status: pickRequired(input, 'status', 'OPEN') as never,
            type: pickRequired(input, 'type', 'MAJOR') as never,
        }), 'Quest'),
    update: (campaignId, current, input) =>
        reread(questRepository.updateQuestByShortId(campaignId, String(current.short_id), {
            title: pickRequired(input, 'title', String(current.title)),
            description: pickString(input, 'description', (current.description as string) ?? null),
            status: pickRequired(input, 'status', String(current.status)) as never,
            type: pickRequired(input, 'type', String(current.type)) as never,
        }), 'Quest'),
};

/** The session an item was picked up in: null clears it, one from another campaign is refused. */
function inventorySessionOf(campaignId: number, input: CrudInput): string | null {
    const sessionId = pickString(input, 'session_id');
    if (sessionId && !sessionRepository.belongsToCampaign(sessionId, campaignId)) {
        throw new BadRequestException('session_id does not belong to this campaign');
    }
    return sessionId;
}

const inventorySpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.inventory,
    fields: [
        { key: 'item_name', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'quantity', type: 'int', min: 0, max: 1_000_000 },
        { key: 'category', type: 'enum', values: INVENTORY_CATEGORIES },
        { key: 'session_id', type: 'text', maxLength: 64 },
        { key: 'notes', type: 'longtext', maxLength: 4000 },
    ],
    find: (campaignId, shortId) => asRow(inventoryRepository.getInventoryItemByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const name = pickString(input, 'item_name');
        return name ? asRow(inventoryRepository.findInventoryItemByName(campaignId, name)) : null;
    },
    create: (campaignId, input) => db.transaction(() => {
        const id = inventoryRepository.addLoot(
            campaignId,
            pickRequired(input, 'item_name', ''),
            typeof input.quantity === 'number' ? input.quantity : 1,
            inventorySessionOf(campaignId, input) ?? undefined,
            pickString(input, 'description') ?? undefined,
            true,
            undefined,
            (pickString(input, 'category') ?? undefined) as never,
        );
        const notes = pickString(input, 'notes');
        if (notes !== null) inventoryRepository.updateInventoryFields(id, { notes }, true);
        return reread(inventoryRepository.getInventoryItem(id), 'Item');
    }).immediate(),
    // One transaction, by id: a rename refused halfway leaves the other fields unwritten too.
    update: (campaignId, current, input) => db.transaction(() => {
        const id = Number(current.id);
        const fields: Record<string, unknown> = {};
        if (input.item_name !== undefined) fields.item_name = pickString(input, 'item_name', String(current.item_name));
        if (input.description !== undefined) fields.description = pickString(input, 'description');
        if (input.notes !== undefined) fields.notes = pickString(input, 'notes');
        if (input.quantity !== undefined) fields.quantity = input.quantity;
        if (input.session_id !== undefined) fields.session_id = inventorySessionOf(campaignId, input);
        if (Object.keys(fields).length > 0) inventoryRepository.updateInventoryFields(id, fields as never, true);
        if (input.category !== undefined) {
            inventoryRepository.updateInventoryCategory(campaignId, String(current.short_id), pickString(input, 'category') as never);
        }
        return reread(inventoryRepository.getInventoryItem(id), 'Item');
    }).immediate(),
};

const artifactSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.artifacts,
    fields: [
        { key: 'name', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'effects', type: 'longtext', maxLength: 4000 },
        { key: 'status', type: 'enum', values: ARTIFACT_STATUSES },
        { key: 'is_cursed', type: 'bool' },
        { key: 'curse_description', type: 'longtext', maxLength: 4000 },
        { key: 'owner_name', type: 'text', maxLength: 160 },
        { key: 'location_macro', type: 'text', maxLength: 160 },
        { key: 'location_micro', type: 'text', maxLength: 160 },
    ],
    find: (campaignId, shortId) => asRow(artifactRepository.getArtifactByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const name = pickString(input, 'name');
        return name ? asRow(artifactRepository.findArtifactByName(campaignId, name)) : null;
    },
    create: (campaignId, input) => {
        const name = pickRequired(input, 'name', '');
        artifactRepository.upsertArtifact(
            campaignId,
            name,
            (pickString(input, 'status') ?? 'FUNCTIONAL') as never,
            undefined,
            {
                description: pickString(input, 'description') ?? undefined,
                effects: pickString(input, 'effects') ?? undefined,
                is_cursed: input.is_cursed === true,
                curse_description: pickString(input, 'curse_description') ?? undefined,
                owner_name: pickString(input, 'owner_name') ?? undefined,
                location_macro: pickString(input, 'location_macro') ?? undefined,
                location_micro: pickString(input, 'location_micro') ?? undefined,
            } as never,
            true,
        );
        return reread(artifactRepository.findArtifactByName(campaignId, name), 'Artifact');
    },
    update: (_campaignId, current, input) => {
        const fields: Record<string, unknown> = {};
        for (const key of [
            'name', 'description', 'effects', 'status',
            'curse_description', 'owner_name', 'location_macro', 'location_micro',
        ]) {
            if (input[key] !== undefined) fields[key] = pickString(input, key);
        }
        if (input.is_cursed !== undefined) fields.is_cursed = input.is_cursed === true;
        // The name is required: a patch that empties it does not delete it.
        if (fields.name === null) delete fields.name;

        // One statement by id; a name another artifact has is refused before it is written.
        if (Object.keys(fields).length > 0) {
            artifactRepository.updateArtifactFields(Number(current.id), fields as never, true);
        }
        return reread(artifactRepository.getArtifact(Number(current.id)), 'Artifact');
    },
};

const bestiarySpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.bestiary,
    fields: [
        { key: 'name', type: 'text', required: true, maxLength: 160 },
        { key: 'description', type: 'longtext' },
        { key: 'description_is_manual', type: 'bool' },
        { key: 'status', type: 'enum', values: BESTIARY_STATUSES },
        { key: 'abilities', type: 'stringList', maxLength: 200, maxItems: 40 },
        { key: 'weaknesses', type: 'stringList', maxLength: 200, maxItems: 40 },
        { key: 'resistances', type: 'stringList', maxLength: 200, maxItems: 40 },
        { key: 'notes', type: 'longtext', maxLength: 4000 },
    ],
    find: (campaignId, shortId) => asRow(bestiaryRepository.getMonsterByShortId(campaignId, shortId)),
    findByInput: (campaignId, input) => {
        const name = pickString(input, 'name');
        return name ? asRow(bestiaryRepository.findMonsterByName(campaignId, name)) : null;
    },
    create: (campaignId, input) => {
        const id = bestiaryRepository.upsertMonster(
            campaignId,
            pickRequired(input, 'name', ''),
            pickString(input, 'status') ?? 'ALIVE',
            undefined,
            {
                description: pickString(input, 'description') ?? undefined,
                abilities: (input.abilities as string[]) ?? undefined,
                weaknesses: (input.weaknesses as string[]) ?? undefined,
                resistances: (input.resistances as string[]) ?? undefined,
                notes: pickString(input, 'notes') ?? undefined,
            } as never,
            undefined,
            true,
        );
        return reread(bestiaryRepository.getMonster(id), 'Monster');
    },
    // By id, atomically inside `updateBestiaryFields`: a rename onto a name in use writes nothing.
    update: (_campaignId, current, input) => {
        const id = Number(current.id);
        const fields: Record<string, unknown> = {};
        if (input.name !== undefined && pickString(input, 'name')) fields.name = pickString(input, 'name');
        if (input.description !== undefined) fields.description = pickString(input, 'description');
        if (input.status !== undefined) fields.status = pickString(input, 'status');
        if (input.notes !== undefined) fields.notes = pickString(input, 'notes');
        for (const key of ['abilities', 'weaknesses', 'resistances']) {
            if (input[key] !== undefined) fields[key] = (input[key] as string[]) ?? [];
        }
        if (Object.keys(fields).length > 0) bestiaryRepository.updateBestiaryFields(id, fields as never, true);
        return reread(bestiaryRepository.getMonster(id), 'Monster');
    },
};

const timelineSpec: EntityCrudSpec = {
    ...ENTITY_DELETE_SPECS.timeline,
    fields: [
        { key: 'description', type: 'longtext', required: true },
        { key: 'event_type', type: 'enum', values: TIMELINE_EVENT_TYPES },
        { key: 'year', type: 'int', min: -100_000, max: 100_000 },
    ],
    find: (campaignId, shortId) => asRow(worldRepository.getWorldEventByShortId(campaignId, shortId)),
    // No natural key: two events can have the same description.
    findByInput: () => null,
    create: (campaignId, input) => {
        const shortId = worldRepository.addWorldEvent(
            campaignId,
            null,
            pickRequired(input, 'description', ''),
            pickString(input, 'event_type') ?? 'GENERIC',
            typeof input.year === 'number' ? input.year : undefined,
            true,
        );
        if (!shortId) throw new BadRequestException('A world event with this description already exists');
        return reread(worldRepository.getWorldEventByShortId(campaignId, shortId), 'World event');
    },
    update: (campaignId, current, input) => {
        worldRepository.updateWorldEvent(current.id, {
            description: input.description !== undefined
                ? pickRequired(input, 'description', String(current.description))
                : undefined,
            event_type: input.event_type !== undefined
                ? (pickString(input, 'event_type') ?? undefined)
                : undefined,
            year: typeof input.year === 'number' ? input.year : undefined,
        });
        return reread(
            worldRepository.getWorldEventByShortId(campaignId, String(current.short_id)),
            'World event',
        );
    },
};

/**
 * What the event routes need, which is far less than editing the record itself: the entity, and
 * where its history lives. `EntityCrudSpec` already satisfies it, so the CRUD families come in
 * unchanged and only `characters` has to be described here.
 */
export interface EntityEventSpec {
    find(campaignId: number, shortId: string): CrudRow | null;
    history: HistorySpec | null;
}

export const ENTITY_CRUD_SPECS: Record<CrudEntityType, EntityCrudSpec> = {
    npcs: npcSpec,
    locations: locationSpec,
    factions: factionSpec,
    quests: questSpec,
    inventory: inventorySpec,
    artifacts: artifactSpec,
    bestiary: bestiarySpec,
    timeline: timelineSpec,
};

/**
 * A player character has no record CRUD — it is born from a Discord user — but its chronicle is
 * corrected like anyone else's, by the sheet's key — which is also why a character who is
 * renamed, or succeeded under the same name, keeps exactly their own past.
 */
const characterEventSpec: EntityEventSpec = {
    find: (campaignId, shortId) => asRow(characterRepository.getCharacterByShortId(campaignId, shortId)),
    history: familyHistory('characters'),
};

export const ENTITY_EVENT_SPECS: Record<EventEditableType, EntityEventSpec> = {
    ...ENTITY_CRUD_SPECS,
    characters: characterEventSpec,
};
