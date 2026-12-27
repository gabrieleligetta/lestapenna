/**
 * The one door through which a reference from outside becomes an entity.
 *
 * Inside the code an entity is its row id. Outside it is whatever someone wrote: the Analyst's
 * short id and name, a name typed in a Discord command, an agent tool's argument. This turns
 * those into a row — and nothing past this point looks an entity up by name again.
 *
 * The order is the trust order: the short id says which record and wins over a name; an exact
 * name comes next; an alias last, for the families that keep them. Fuzzy matching is not here:
 * it is reconciliation's job (`bard/reconciliation/`), asked by ingestion only after this has
 * found nothing, because a close name is a guess and this answers only what is certain.
 */
import { db } from '../db/client';
import { ENTITY_FAMILIES, type FamilyName } from '../db/entityFamilies';
import { findByName, getByShortId } from '../db/repositories/shared';
import { normalizeLocationNames } from '../bard/reconciliation/location';

export interface EntityReference {
    /** A short id copied from somewhere, `#` tolerated. */
    id?: unknown;
    /** The name, as the family spells it: one value, or region + spot for a place. */
    names?: ReadonlyArray<unknown>;
}

/** Families that keep a comma-separated `aliases` column. */
const WITH_ALIASES: ReadonlySet<FamilyName> = new Set(['npcs', 'factions', 'artifacts']);

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const placeKey = (macro: string, micro: string): string => {
    const names = normalizeLocationNames(macro.trim(), micro.trim());
    return `${names.macro.toLowerCase()}|${names.micro.toLowerCase()}`;
};

/**
 * Whether a place short id leads where the names beside it point. An id is a shortcut past
 * reconciliation, so for a place it is taken only then: the model reuses an id it has seen for
 * a place that merely resembles the one it means, and following it would write onto the wrong
 * atlas entry while the intended place is never created.
 */
export function placeIdMatchesNames(row: { macro_location?: string; micro_location?: string }, macro: string, micro: string): boolean {
    return placeKey(macro, micro) === placeKey(row.macro_location ?? '', row.micro_location ?? '');
}

export function resolveEntity<T = Record<string, unknown>>(
    campaignId: number,
    family: FamilyName,
    reference: EntityReference,
): T | null {
    const shortId = text(reference.id).replace(/^#/, '');
    const names = (reference.names ?? []).map(text);
    const named = names.length === ENTITY_FAMILIES[family].nameColumns.length && names.every(Boolean);

    if (shortId) {
        const row = getByShortId<T & { macro_location?: string; micro_location?: string }>(
            ENTITY_FAMILIES[family].table, campaignId, shortId,
        );
        const agrees = family !== 'locations' || !named || (row && placeIdMatchesNames(row, names[0], names[1]));
        if (row && agrees) return row;
    }
    if (!named) return null;

    const exact = findByName<T>(family, campaignId, names);
    if (exact || !WITH_ALIASES.has(family)) return exact;

    return (db.prepare(`SELECT * FROM ${ENTITY_FAMILIES[family].table}
        WHERE campaign_id = ? AND ',' || lower(replace(aliases, ', ', ',')) || ',' LIKE ? ESCAPE '\\'
        ORDER BY id LIMIT 1`)
        .get(campaignId, `%,${names[0].toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)},%`) as T | undefined) ?? null;
}

/** The id of what a reference designates, or null. */
export function resolveEntityId(campaignId: number, family: FamilyName, reference: EntityReference): number | null {
    return resolveEntity<{ id: number }>(campaignId, family, reference)?.id ?? null;
}

/** The analysis lists whose entries name one entity of a family: what the session book links. */
const ANALYST_REFERENCE_LISTS: ReadonlyArray<readonly [string, FamilyName]> = [
    ['artifacts', 'artifacts'],
    ['artifact_events', 'artifacts'],
    ['npc_events', 'npcs'],
    ['npc_dossier_updates', 'npcs'],
    ['character_growth', 'characters'],
    ['faction_updates', 'factions'],
];

/** The short id a stored analysis entry designates: its own id when it still leads somewhere, else its name. */
export function analystEntryShortId(
    campaignId: number,
    family: FamilyName,
    entry: { id?: unknown; name?: unknown },
): string | null {
    const row = resolveEntity<{ short_id: string }>(campaignId, family, { id: entry.id, names: [entry.name] });
    return row?.short_id ?? (text(entry.id) || null);
}

/**
 * Writes into a stored analysis the short id of every entity it names.
 *
 * The Analyst only knows the ids of entities that existed before the evening: one born that night is
 * created by ingestion afterwards, so the analysis names it and nothing more. Read later by name, it
 * follows the name — and a name gets renamed, or reused by somebody else (session 25 called La Regina
 * «La Spietata», a name that two sessions later belonged to another NPC). Stamped right after ingestion,
 * the id is the one of the entity that evening meant. Answers whether anything changed.
 */
export function stampAnalystIds(campaignId: number, analyst: Record<string, unknown>): boolean {
    let changed = false;
    for (const [list, family] of ANALYST_REFERENCE_LISTS) {
        const entries = analyst[list];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries as Array<{ id?: unknown; name?: unknown }>) {
            if (!entry || typeof entry !== 'object' || !text(entry.name)) continue;
            const shortId = analystEntryShortId(campaignId, family, entry);
            if (shortId && shortId !== text(entry.id).replace(/^#/, '')) {
                entry.id = shortId;
                changed = true;
            }
        }
    }
    return changed;
}
