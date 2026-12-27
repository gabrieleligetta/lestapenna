import { db } from '../client';
import { calculateSimilarity } from '../utils';

/**
 * The names an entity has answered to, written down instead of thrown away.
 *
 * Two places in the system establish that a spelling names a known entity: a
 * merge (a person declaring that two records are one) and a confirmed
 * reconciliation (the AI answering the same question, at a price). Both used to
 * discard the answer, so the next transcript saying «Vescovo» sent the
 * reconciler back to square one and paid for it again. The alias column is
 * where that certainty is kept — the reconciler reads it before scoring
 * anything (`bard/reconciliation/npc.ts`, step 0b) — so this is where both
 * write it.
 */

/** The tables whose rows can carry aliases. A whitelist: the name reaches SQL. */
export type AliasTable = 'npc_dossier' | 'artifacts' | 'factions';

/**
 * How close an alias may get to a player character's name before it is refused.
 *
 * The same bar `isPlayerCharacter` uses, and for the same reason read backwards:
 * a registered alias *outranks* the fuzzy PC guard
 * (`entityIndex.ts` → `if (index.aliases.has(normalized)) return false`). An
 * alias that resembles a player's name therefore does not merely add noise — it
 * switches the guard off for that name.
 */
const PC_SIMILARITY_LIMIT = 0.75;

const norm = (value: string): string =>
    value.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** `"Pierre,Pier"` → the two names, as the column stores them. */
const parseAliases = (raw: string | null | undefined): string[] =>
    (raw ?? '').split(',').map(entry => entry.trim()).filter(Boolean);

/**
 * Adds `source`'s name — and any aliases it had already collected — to `owner`.
 *
 * From a merge, call it inside the transaction, before the loser row is deleted:
 * `source.id` is what keeps the loser from being read as a homonym of itself.
 *
 * A candidate that is already a name in play is dropped and logged rather than
 * written: an alias pointing at two different things is worse than no alias.
 *
 * @returns the aliases actually written.
 */
export function recordAliases(
    campaignId: number,
    table: AliasTable,
    owner: { id: number; name: string },
    source: { id?: number; name: string; aliases?: string | null },
): string[] {
    const row = db.prepare(`SELECT aliases FROM ${table} WHERE id = ?`).get(owner.id) as
        | { aliases: string | null }
        | undefined;
    if (!row) return [];

    const current = parseAliases(row.aliases);
    const taken = new Set([norm(owner.name), ...current.map(norm)]);

    // Retired characters included: the question is «is this a player's name»,
    // which leaving the table does not change.
    const playerNames = (db.prepare(
        `SELECT character_name FROM characters
         WHERE campaign_id = ? AND TRIM(COALESCE(character_name, '')) <> ''`,
    ).all(campaignId) as Array<{ character_name: string }>).map(entry => entry.character_name);

    const added: string[] = [];
    for (const candidate of [source.name, ...parseAliases(source.aliases)]) {
        const key = norm(candidate);
        if (!key || taken.has(key)) continue;

        const homonym = db.prepare(
            `SELECT name FROM ${table}
             WHERE campaign_id = ? AND lower(name) = lower(?) AND id NOT IN (?, ?)`,
        ).get(campaignId, candidate, owner.id, source.id ?? owner.id) as { name: string } | undefined;
        if (homonym) {
            console.warn(`[Alias] 🏷️ alias "${candidate}" skipped: "${homonym.name}" already owns that name in ${table}`);
            continue;
        }

        const player = playerNames.find(
            name => norm(name) === key || calculateSimilarity(key, norm(name)) >= PC_SIMILARITY_LIMIT,
        );
        if (player) {
            console.warn(`[Alias] 🏷️ alias "${candidate}" skipped: too close to player character "${player}"`);
            continue;
        }

        taken.add(key);
        added.push(candidate);
    }

    if (added.length === 0) return [];

    db.prepare(`UPDATE ${table} SET aliases = ?, rag_sync_needed = 1 WHERE id = ?`)
        .run([...current, ...added].join(','), owner.id);
    console.log(`[Alias] 🏷️ ${table}#${owner.id} "${owner.name}" now also answers to: ${added.join(', ')}`);
    return added;
}
