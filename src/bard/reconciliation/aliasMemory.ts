import { recordAliases, type AliasTable } from '../../db/utils/aliases';
import type { EntityType } from './entityIndex';

/**
 * What the reconciler learns about a name, kept instead of thrown away.
 *
 * Every session the same question was asked again: «Vescovo» finds no string
 * match, the AI reads the dossier and answers «that is Theophile Deschamps», the
 * canonical name is used to file the event — and the answer is discarded. The
 * next transcript pays for it a second time, and the step that exists precisely
 * to short-circuit this (`reconcileNpcName` 0b, `localMatch`'s alias lookup) only
 * ever saw what a person had typed by hand.
 *
 * A confirmation is evidence of the same kind a merge produces, so it is written
 * to the same column, through the same guard: an alias that collides with
 * another entity's name or with a player character is refused and logged.
 */

/** Only three families have somewhere to keep a name. Locations, items, quests and monsters do not. */
const ALIAS_TABLES: Partial<Record<EntityType, AliasTable>> = {
    npc: 'npc_dossier',
    faction: 'factions',
    artifact: 'artifacts',
};

/**
 * Files `spelling` as another name for `entity`, after something confirmed they
 * are the same. Never throws: learning is a side effect of reconciling, never a
 * precondition for it — a failed write must not cost the caller its match.
 */
export function learnAlias(
    campaignId: number,
    type: EntityType,
    entity: { id: number; name: string },
    spelling: string,
): void {
    const table = ALIAS_TABLES[type];
    if (!table || !campaignId || !entity?.id || !spelling?.trim()) return;
    if (spelling.trim().toLowerCase() === entity.name.trim().toLowerCase()) return;

    try {
        recordAliases(campaignId, table, entity, { name: spelling });
    } catch (e) {
        console.warn(`[Alias] ⚠️ "${spelling}" not recorded on "${entity.name}": ${(e as Error).message}`);
    }
}
