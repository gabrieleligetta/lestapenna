import {
    addArtifactEvent,
    addCharacterEvent,
    addInventoryEvent,
    addLoot,
    addNpcEvent,
    addQuest,
    addQuestEvent,
    addWorldEvent,
    findArtifactByName,
    markArtifactDirty,
    markCharacterDirty,
    markNpcDirty,
    removeLoot,
} from '../../db';
import {
    cleanEntityName,
    deduplicateItemBatch,
    ingestBioEvent,
    ingestLootEvent,
    ingestWorldEvent,
    reconcileItemName,
    reconcileQuestTitle,
} from '../../bard';
import { inventoryRepository } from '../../db/repositories/InventoryRepository';
import { eventTypeLabel, getCampaignLocale, t } from '../../i18n';
import { parseCurrencyItem } from '../../utils/inventoryCategory';
import { applyDeclaredRename, knownByShortId } from './renameOnIngest';
import { resolveEntity, resolveEntityId } from '../../services/entityResolver';
import { db } from '../../db/client';
import type { ArtifactEntry, CharacterRow, NpcEntry } from '../../db/types';

/** Resolve the Analyst's short id/name while preserving legacy numeric database ids. */
function resolveEventFactionId(campaignId: number, reference: unknown): number | null | undefined {
    // Keep the old pass-through behavior for absent/falsy legacy payload values.
    if (!reference) return reference as number | null | undefined;
    if (typeof reference === 'number') return reference;

    return resolveEntityId(campaignId, 'factions', { id: reference, names: [reference] });
}

/** Persist the already-validated event groups without reinterpreting their contract. */
export async function processValidatedEvents(
    campaignId: number,
    sessionId: string,
    validated: any,
    timestamp: number,
): Promise<void> {
    for (const evt of validated.character_events.keep) {
        const safeDesc = evt.event || 'Evento significativo registrato.';
        const character = resolveEntity<CharacterRow>(campaignId, 'characters', { id: evt.id, names: [evt.name] });
        if (!character) {
            // No sheet answers to this name: a history row needs one (migration 1009). The
            // memory still tells it, below.
            console.warn(`[PG] ⚠️ Evento senza scheda, non registrato in cronologia: "${evt.name}" [${evt.id ?? '—'}]`);
            await ingestBioEvent(campaignId, sessionId, evt.name, safeDesc, 'PG', timestamp);
            continue;
        }
        console.log(`[PG] ➕ ${character.character_name}: ${safeDesc}`);
        const fixedFactionId = resolveEventFactionId(campaignId, evt.faction_id);

        addCharacterEvent(
            character.id,
            sessionId,
            safeDesc,
            evt.type || 'GROWTH',
            false,
            timestamp,
            evt.moral_impact || 0,
            evt.ethical_impact || 0,
            fixedFactionId as number | undefined,
        );
        await ingestBioEvent(campaignId, sessionId, character.character_name ?? evt.name, safeDesc, 'PG', timestamp);
        markCharacterDirty(character.id);
    }

    if (validated.npc_events?.keep?.length) {
        for (const evt of validated.npc_events.keep) {
            const safeDesc = evt.event || 'Interazione rilevante registrata.';
            const npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: evt.id, names: [evt.name] });
            const fixedFactionId = resolveEventFactionId(campaignId, evt.faction_id);
            if (npc) {
                if (evt.id && npc.name !== evt.name) console.log(`[NPC Event] 🎯 ID Match event: ${evt.id} → ${npc.name}`);
                console.log(`[NPC] ➕ ${npc.name}: ${safeDesc}`);
                addNpcEvent(
                    npc.id,
                    sessionId,
                    safeDesc,
                    evt.type || 'EVENT',
                    false,
                    timestamp,
                    evt.moral_impact || 0,
                    evt.ethical_impact || 0,
                    fixedFactionId as number | undefined,
                );
                markNpcDirty(npc.id);
            } else {
                // No dossier answers to this NPC: a history row needs one (migration 1009). The
                // memory still tells it, below.
                console.warn(`[NPC] ⚠️ Evento senza dossier, non registrato in cronologia: "${evt.name}" [${evt.id ?? '—'}]`);
            }
            await ingestBioEvent(campaignId, sessionId, npc?.name ?? evt.name, safeDesc, 'NPC', timestamp);
        }
    }

    for (const evt of validated.world_events.keep) {
        const clean = cleanEntityName(evt.event);
        const safeDesc = clean.extra
            ? `${clean.name} (${clean.extra})`
            : clean.name || t(getCampaignLocale(campaignId), 'ingest.worldEventFallback');

        console.log(`[World] ➕ ${safeDesc}`);
        addWorldEvent(campaignId, sessionId, safeDesc, evt.type || 'EVENT', undefined, false, timestamp);
        await ingestWorldEvent(campaignId, sessionId, safeDesc, evt.type || 'EVENT', timestamp);
    }

    if (validated.artifact_events?.keep?.length) {
        for (const evt of validated.artifact_events.keep) {
            const safeDesc = evt.event || t(getCampaignLocale(campaignId), 'ingest.artifactEventFallback');
            const artifact = resolveEntity<ArtifactEntry>(campaignId, 'artifacts', { id: evt.id, names: [cleanEntityName(evt.name).name] });
            if (!artifact) {
                // No artifact answers to it: a history row needs one (migration 1009).
                console.warn(`[Artifact Event] ⚠️ Evento senza artefatto, non registrato: "${evt.name}" [${evt.id ?? '—'}]`);
                continue;
            }
            console.log(`[Artifact Event] ➕ ${artifact.name}: ${safeDesc} [${evt.type || 'GENERIC'}]`);
            addArtifactEvent(artifact.id, sessionId, safeDesc, evt.type || 'GENERIC', false, timestamp);
            markArtifactDirty(artifact.id);
        }
    }

    if (validated.loot?.keep?.length) {
        const dedupedLoot = await deduplicateItemBatch(validated.loot.keep);
        for (const item of dedupedLoot) {
            // A pile of coins is an amount, not an item: fold it into one purse before anything
            // tries to reconcile it, or every haul opens another row (production holds `40 mo`,
            // `50 mo` and `600 mo` for one purse of 690). See `parseCurrencyItem`.
            const currency = parseCurrencyItem(item.name);
            const clean = currency ? { name: currency.name, extra: null } : cleanEntityName(item.name);
            const itemName = clean.name;
            const itemDesc = clean.extra ? `${item.description || ''} (${clean.extra})`.trim() : item.description;
            const artifact = [itemName, clean.extra]
                .map(name => name && findArtifactByName(campaignId, name))
                .find(Boolean);
            if (artifact && inventoryRepository.getArtifactTwin(artifact.id)) {
                console.log(`[Loot] 🔮 "${item.name}" è l'artefatto "${artifact.name}", già in inventario: salto.`);
                continue;
            }

            if (!currency) {
                await applyDeclaredRename(campaignId, 'inventory', { id: item.id, previous: [item.previous_name], next: [itemName] });
            }
            const known = currency || artifact ? null : knownByShortId(campaignId, 'inventory', item.id);
            const reconciled = artifact || known ? null : await reconcileItemName(campaignId, { ...item, name: itemName });
            const finalName = artifact ? artifact.name : known ? known.names[0] : reconciled ? reconciled.canonicalName : itemName;
            if (reconciled) console.log(`[Loot] 🔄 Riconciliato: "${item.name}" → "${finalName}"`);

            // The amount read off the name wins: it is what the narrator said, and the extraction
            // puts it in both places (`40 mo` arrives with quantity 40) or in the name alone.
            db.transaction(() => {
                const gainedId = addLoot(campaignId, finalName, currency?.quantity ?? item.quantity ?? 1, sessionId, itemDesc, false, timestamp, item.category);
                addInventoryEvent(
                    campaignId,
                    gainedId,
                    sessionId,
                    t(getCampaignLocale(campaignId), 'ingest.lootAcquired', {
                        desc: itemDesc || t(getCampaignLocale(campaignId), 'ingest.noDescription'),
                    }),
                    'LOOT',
                    false,
                    timestamp,
                );
            }).immediate();

            // Coins get no archive card: the same recognition that folded them decides it, instead
            // of a second regex against a name that has since been rewritten anyway.
            if (!currency) {
                await ingestLootEvent(campaignId, sessionId, { ...item, name: finalName }, timestamp);
            }
        }
    }

    if (validated.loot_removed?.keep?.length) {
        const dedupedLostLoot = await deduplicateItemBatch(validated.loot_removed.keep);
        for (const item of dedupedLostLoot) {
            // Spending has to fold the same way as earning, or "pagati 50 mo" decrements a row
            // called `50 mo` that does not exist while the purse stays full.
            const currency = parseCurrencyItem(item.name);
            const known = currency ? null : knownByShortId(campaignId, 'inventory', item.id);
            const reconciled = currency || known ? null : await reconcileItemName(campaignId, item);
            const finalName = currency ? currency.name : known ? known.names[0] : reconciled ? reconciled.canonicalName : item.name;
            if (reconciled) console.log(`[Loot] 🔄 Riconciliato: "${item.name}" → "${finalName}"`);

            // The item it spent, by key; an item the party never declared is still worth a line,
            // under the name the narrator used — the one history allowed to hold a row with no key.
            db.transaction(() => {
                const spentId = removeLoot(campaignId, finalName, currency?.quantity ?? item.quantity ?? 1);
                addInventoryEvent(
                    campaignId,
                    spentId ?? finalName,
                    sessionId,
                    t(getCampaignLocale(campaignId), 'ingest.lootRemoved', {
                        desc: item.description || t(getCampaignLocale(campaignId), 'ingest.noDescription'),
                    }),
                    'USE',
                    false,
                    timestamp,
                );
            }).immediate();
            await ingestLootEvent(campaignId, sessionId, {
                ...item,
                name: t(getCampaignLocale(campaignId), 'ingest.removedName', { name: finalName }),
            }, timestamp);
        }
    }

    // Legacy cache compatibility: newer sessions use quest_lifecycle upstream.
    for (const quest of validated.quests.keep || []) {
        const rawTitle = typeof quest === 'string' ? quest : quest.title;
        const rawDesc = typeof quest === 'string' ? '' : quest.description;
        const status = typeof quest === 'string' ? 'OPEN' : (quest.status || 'OPEN');
        const clean = cleanEntityName(rawTitle);
        const description = clean.extra
            ? (rawDesc ? `[${clean.extra}] ${rawDesc}` : `[${clean.extra}]`)
            : rawDesc;

        let title = clean.name;
        if (typeof quest !== 'string') {
            await applyDeclaredRename(campaignId, 'quests', { id: quest.id, previous: [quest.previous_title], next: [title] });
        }
        const known = typeof quest === 'string' ? null : knownByShortId(campaignId, 'quests', quest.id);
        if (known) {
            title = known.names[0];
        } else {
            try {
                const reconciled = await reconcileQuestTitle(campaignId, title, description || '');
                if (reconciled && reconciled.canonicalTitle !== title) {
                    console.log(`[Quest] 🔄 Riconciliata: "${title}" → "${reconciled.canonicalTitle}"`);
                    title = reconciled.canonicalTitle;
                }
            } catch (error) {
                console.error(`[Quest] ⚠️ Errore riconciliazione "${title}":`, error);
            }
        }

        console.log(`[Quest] ➕ ${title} (${status})`);
        // The event follows the quest `addQuest` actually wrote to — which may be a close match
        // under another title, and which the exact title alone would never have found.
        db.transaction(() => {
            const questId = addQuest(campaignId, title, sessionId, description, status, quest.type || 'MAJOR', false, timestamp);
            if (questId == null) return;
            addQuestEvent(
                questId,
                sessionId,
                description || t(getCampaignLocale(campaignId), 'ingest.questUpdated', {
                    status: eventTypeLabel(getCampaignLocale(campaignId), status),
                }),
                status === 'OPEN' ? 'PROGRESS' : status,
                false,
                timestamp,
            );
        }).immediate();
    }
}
