/**
 * 1004 — a polymorphic reference is also a real one.
 *
 * Six tables point at «an entity of some family» with a type column and a key column, which
 * no foreign key can back: a portrait, an appearance sheet, a reference preset, the subject
 * of a campaign picture, a faction membership, a faction rebuild suggestion. The key is not
 * even the same thing everywhere — `entity_media` keeps the row id as text, the others the
 * short id, `faction_affiliations` the row id as an integer.
 *
 * Each of them gains one nullable column per family it can point at, each a foreign key, at
 * most one set. They are resolved from the type and key by triggers (the same mechanism as
 * 1003), so the writers and the API keep speaking type + key and nothing has to change at
 * once; what changes is that the database now knows what a row points at.
 *
 * `ON DELETE SET NULL` everywhere, CASCADE nowhere: deleting or merging an entity is done
 * by code that moves or deletes pictures together with their bucket objects, and a cascade
 * would delete the row the code is about to read. A row whose typed id is NULL while its key
 * is set points at nothing — measured on production: one appearance sheet, of a place that
 * no longer exists — and that is for `db:coherence` to report, not for the schema to hide.
 *
 * `faction_rebuild_suggestions.fragment_id` stays without a key on purpose: a reindex replaces
 * fragment rows, and the quote it verified must stay reviewable.
 */
import type { Migration } from './runner';
import { addColumn, addForeignKeys, tableExists } from './helpers';
import { installResolver } from './1003_holder_references';

const FAMILIES = {
    npc: { column: 'npc_id', parent: 'npc_dossier' },
    location: { column: 'location_id', parent: 'location_atlas' },
    character: { column: 'character_id', parent: 'characters' },
    artifact: { column: 'artifact_id', parent: 'artifacts' },
    monster: { column: 'monster_id', parent: 'bestiary' },
    faction: { column: 'faction_id', parent: 'factions' },
} as const;
type Family = keyof typeof FAMILIES;

interface Polymorphic {
    table: string;
    typeColumn: string;
    keyColumn: string;
    /** Type value as written in the table → family. */
    types: Record<string, Family>;
    /** How a parent row `p` is matched by the key, given the table name. */
    match: (table: string) => string;
}

const byShortId = (key: string) => (table: string) => `lower(p.short_id) = lower(${table}.${key})`;
const sameCampaign = (table: string) => `p.campaign_id = ${table}.campaign_id`;
const MEDIA_TYPES = { npc: 'npc', location: 'location', character: 'character', artifact: 'artifact', monster: 'monster' } as const;

const POLYMORPHIC: Polymorphic[] = [
    {
        table: 'entity_media', typeColumn: 'entity_type', keyColumn: 'entity_key', types: MEDIA_TYPES,
        match: (t) => `CAST(p.id AS TEXT) = ${t}.entity_key AND ${sameCampaign(t)}`,
    },
    {
        table: 'entity_profile', typeColumn: 'entity_type', keyColumn: 'entity_key', types: MEDIA_TYPES,
        match: (t) => `${byShortId('entity_key')(t)} AND ${sameCampaign(t)}`,
    },
    {
        table: 'reference_preset', typeColumn: 'entity_type', keyColumn: 'entity_key',
        types: { npc: 'npc', location: 'location', character: 'character', artifact: 'artifact' },
        match: (t) => `${byShortId('entity_key')(t)} AND ${sameCampaign(t)}`,
    },
    {
        // Keyed on the picture, which carries the campaign.
        table: 'campaign_media_subject', typeColumn: 'entity_type', keyColumn: 'entity_key',
        types: { ...MEDIA_TYPES, faction: 'faction' },
        match: (t) => `${byShortId('entity_key')(t)}
            AND p.campaign_id = (SELECT m.campaign_id FROM campaign_media m WHERE m.id = ${t}.media_id)`,
    },
    {
        table: 'faction_affiliations', typeColumn: 'entity_type', keyColumn: 'entity_id',
        types: { npc: 'npc', location: 'location', pc: 'character' },
        match: (t) => `p.id = ${t}.entity_id`,
    },
    {
        table: 'faction_rebuild_suggestions', typeColumn: 'entity_type', keyColumn: 'entity_short_id',
        types: { npc: 'npc', location: 'location', pc: 'character' },
        match: (t) => `${byShortId('entity_short_id')(t)} AND ${sameCampaign(t)}`,
    },
];

export const polymorphicReferences: Migration = {
    version: 1004,
    name: 'polymorphic_references',
    up(db) {
        for (const spec of POLYMORPHIC) {
            if (!tableExists(db, spec.table)) continue;
            const families = Object.entries(spec.types) as Array<[string, Family]>;
            const columns = families.map(([, family]) => FAMILIES[family].column);
            for (const column of columns) addColumn(db, spec.table, column, 'INTEGER');

            addForeignKeys(db, spec.table, families.map(([, family]) => ({
                column: FAMILIES[family].column,
                references: `${FAMILIES[family].parent}(id) ON DELETE SET NULL`,
            })), { checks: [`${columns.map((column) => `(${column} IS NOT NULL)`).join(' + ')} <= 1`] });

            installResolver(db, {
                table: spec.table,
                key: 'rowid',
                on: [spec.typeColumn, spec.keyColumn],
                set: families.map(([type, family]) => `${FAMILIES[family].column} = CASE WHEN ${spec.table}.${spec.typeColumn} = '${type}'
                    THEN (SELECT p.id FROM ${FAMILIES[family].parent} p WHERE ${spec.match(spec.table)}) END`).join(',\n'),
            });
        }
    },
};
