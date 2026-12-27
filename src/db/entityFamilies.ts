/**
 * The entity families, described once.
 *
 * Which table a family lives in, which columns spell its name, where its history is kept and
 * which column of that history is the key: the same facts used to be re-declared by every
 * registry that needed them (the entity graph, deletion, merge, rename, the agent tools, the
 * coherence report). Since the code went id-first those facts are what the generic primitives in
 * `repositories/shared.ts` are driven by, so they are written here and nowhere else.
 *
 * Every name below is a static identifier, never user input: the primitives interpolate them.
 */

export interface EntityFamily {
    table: string;
    /** The columns that spell the entity's name. Two for a place: region and spot. */
    nameColumns: readonly string[];
    history: {
        table: string;
        /** The copy of the name each history row carries, in the same order as `nameColumns`. */
        nameColumns: readonly string[];
        /** The foreign key to `table(id)`. */
        key: string;
    };
    /** The prefix of the family's typed reference on RAG fragments (`npc:12`). */
    ref: string;
    /** Which row a name designates where it is not unique; the oldest when unset. */
    nameOrder?: string;
}

export const ENTITY_FAMILIES = {
    npcs: {
        table: 'npc_dossier', nameColumns: ['name'],
        history: { table: 'npc_history', nameColumns: ['npc_name'], key: 'entity_id' }, ref: 'npc',
    },
    locations: {
        table: 'location_atlas', nameColumns: ['macro_location', 'micro_location'],
        history: { table: 'atlas_history', nameColumns: ['macro_location', 'micro_location'], key: 'location_id' }, ref: 'loc',
    },
    factions: {
        table: 'factions', nameColumns: ['name'],
        history: { table: 'faction_history', nameColumns: ['faction_name'], key: 'entity_id' }, ref: 'faction',
    },
    quests: {
        table: 'quests', nameColumns: ['title'],
        history: { table: 'quest_history', nameColumns: ['quest_title'], key: 'entity_id' }, ref: 'quest',
    },
    inventory: {
        table: 'inventory', nameColumns: ['item_name'],
        history: { table: 'inventory_history', nameColumns: ['item_name'], key: 'entity_id' }, ref: 'item',
    },
    artifacts: {
        table: 'artifacts', nameColumns: ['name'],
        history: { table: 'artifact_history', nameColumns: ['artifact_name'], key: 'entity_id' }, ref: 'artifact',
    },
    bestiary: {
        table: 'bestiary', nameColumns: ['name'],
        history: { table: 'bestiary_history', nameColumns: ['monster_name'], key: 'entity_id' }, ref: 'monster',
    },
    characters: {
        table: 'characters', nameColumns: ['character_name'],
        history: { table: 'character_history', nameColumns: ['character_name'], key: 'character_id' }, ref: 'pc',
        // A successor may take a fallen character's name: the name means the one being played.
        nameOrder: "(status = 'ACTIVE') DESC, id DESC",
    },
} as const satisfies Record<string, EntityFamily>;

export type FamilyName = keyof typeof ENTITY_FAMILIES;

/** The entity's name as its row spells it: one value, or region and spot for a place. */
export const namesOf = (family: FamilyName, row: Record<string, unknown>): string[] =>
    ENTITY_FAMILIES[family].nameColumns.map((column) => String(row[column] ?? ''));

/** The same, as one line of text. */
export const nameOf = (family: FamilyName, row: Record<string, unknown>): string => namesOf(family, row).join(' - ');
