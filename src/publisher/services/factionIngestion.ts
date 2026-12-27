import { resolveEntity } from '../../services/entityResolver';
import type { FactionEntry, NpcEntry } from '../../db/types';
import {
    factionRepository,
    findAtlasEntryByName,
    locationRepository,
    npcRepository,
} from '../../db';
import { cleanEntityName, reconcileNpcName } from '../../bard';
import { manualBioOverride } from '../../bard/sync/entitySync';
import { eventTypeLabel, getCampaignLocale, t } from '../../i18n';
import { clampEventWeight } from '../../utils/alignmentUtils';
import { applyDeclaredRename } from './renameOnIngest';

export async function processFactionUpdates(campaignId: number, sessionId: string, factionUpdates: any[], timestamp: number): Promise<void> {
    for (const update of factionUpdates) {
        if (!update.name) continue;

        const cleanName = cleanEntityName(update.name);
        const factionName = cleanName.name;
        await applyDeclaredRename(campaignId, 'factions', { id: update.id, previous: [update.previous_name], next: [factionName] });

        // The id, the exact name or an alias; created when none of them answers.
        let faction = resolveEntity<FactionEntry>(campaignId, 'factions', { id: update.id, names: [factionName] });
        if (faction && update.id) console.log(`[Faction] 🎯 ID Match: ${update.id} → ${faction.name}`);

        if (!faction) {
            faction = factionRepository.createFaction(campaignId, factionName, {
                description: update.description || cleanName.extra,
                type: update.type || 'GENERIC',
                sessionId,
                isManual: false
            });
            console.log(`[Faction] ➕ Nuova fazione creata: ${factionName}`);

            // The alignment it was introduced with becomes its first weighted event.
            if (faction) {
                factionRepository.seedInitialAlignment(faction.id, update.alignment_moral, update.alignment_ethical, sessionId);
            }
        } else if (update.description && manualBioOverride(faction) === null) {
            // A known faction: no alignment label here, the events decide. And hand-written prose
            // is protected — the question is whether prose was written by hand, not whether the
            // row was ever touched by hand: a faction typed in during a session carries
            // `is_manual = 1` and no description at all, and the flag alone would lock it empty.
            factionRepository.updateFaction(faction.id, { description: update.description }, false);
            console.log(`[Faction] 🔄 Aggiornata: ${faction.name}`);
        } else if (update.description) {
            console.log(`[Faction] 🔒 Descrizione manuale protetta per: ${faction.name}`);
        }

        // Always log the faction processing
        const safeDesc = update.description || faction?.description || '(no description)';
        const safeRep = faction ? factionRepository.getFactionReputation(campaignId, faction.id) : 'NEUTRAL';

        console.log(`[Faction] ➕ ${factionName}: ${safeDesc.substring(0, 50)}${safeDesc.length > 50 ? '...' : ''} (Rep: ${safeRep})`);

        // The faction acting as a body: a weighted event of its own, the
        // counterpart of an NPC's moral_impact/ethical_impact. The party's
        // alignment comes from party_alignment_change, never from here.
        const moralImpact = clampEventWeight(update.moral_impact);
        const ethicalImpact = clampEventWeight(update.ethical_impact);
        if (faction && !faction.is_party && (moralImpact !== 0 || ethicalImpact !== 0)) {
            factionRepository.addFactionEvent(faction.id,
                sessionId,
                update.impact_reason || t(getCampaignLocale(campaignId), 'ingest.noReason'),
                'GENERIC',
                false,
                0,
                moralImpact,
                ethicalImpact,
                timestamp
            );
            console.log(`[Faction] ⚖️ ${faction.name}: M ${moralImpact} / E ${ethicalImpact}`);
        }

        if (update.reputation_change && faction) {
            const changeValue = update.reputation_change.value || 0;
            if (!factionRepository.hasManualSessionReputationChange(faction.id, sessionId)) {
                // Idempotency: replace only generated entries; reviewed corrections survive reprocessing.
                factionRepository.clearSessionFactionEvents(faction.id, sessionId);
                factionRepository.addFactionEvent(
                    faction.id,
                    sessionId,
                    t(getCampaignLocale(campaignId), 'ingest.reputationChange', { value: changeValue, reason: update.reputation_change.reason || t(getCampaignLocale(campaignId), 'ingest.noReason') }),
                    'REPUTATION_CHANGE',
                    false,
                    changeValue,
                    0,
                    0,
                    timestamp
                );
                console.log(`[Faction] 📊 Reputazione ${faction.name}: CHANGE ${changeValue}`);
            }
        }
    }
}

/**
 * Process faction affiliations from the Analyst
 */
export async function processFactionAffiliations(campaignId: number, sessionId: string, affiliations: any[], timestamp: number): Promise<void> {

    for (const affiliation of affiliations) {
        if (!affiliation.entity_name || !affiliation.faction_name) continue;

        const cleanFactionName = cleanEntityName(affiliation.faction_name);
        const factionName = cleanFactionName.name;

        // Find the faction: ID-first, then name fallback
        let faction = null;
        if (affiliation.faction_id) {
            faction = factionRepository.getFactionByShortId(campaignId, affiliation.faction_id);
            if (faction) console.log(`[Faction Affil] 🎯 Faction ID Match: ${affiliation.faction_id} → ${faction.name}`);
        }
        if (!faction) {
            faction = factionRepository.findFactionByName(campaignId, factionName);
        }
        if (!faction) {
            // Create faction if it doesn't exist
            faction = factionRepository.createFaction(campaignId, factionName, {
                type: 'GENERIC',
                sessionId,
                isManual: false
            });
        }

        if (!faction) continue;

        // Determine entity type and find it
        const entityType = affiliation.entity_type?.toLowerCase() || 'npc';
        const cleanEntityName_ = cleanEntityName(affiliation.entity_name);
        const entityName = cleanEntityName_.name;

        if (entityType === 'npc') {
            // The id first, then the exact name or an alias (the resolver), then reconciliation.
            let npc = resolveEntity<NpcEntry>(campaignId, 'npcs', { id: affiliation.entity_id, names: [entityName] });

            if (!npc) {
                // Fallback: name-based reconciliation
                const reconciled = await reconcileNpcName(campaignId, entityName);
                if (reconciled?.isPlayerCharacter) {
                    console.log(`[Faction Affil] 🎮 Skip affiliazione NPC per PG: "${entityName}"`);
                    continue;
                }
                if (reconciled) npc = npcRepository.findNpcByName(campaignId, reconciled.canonicalName);
            }

            if (npc) {
                const action = affiliation.action?.toUpperCase() || 'JOIN';
                const role = affiliation.role?.toUpperCase() || 'MEMBER';
                const validNpcRoles = ['LEADER', 'MEMBER', 'ALLY', 'ENEMY', 'PRISONER'];

                // Events only for what actually changed: a membership already in
                // place, or one a person set by hand, logs nothing.
                if (action === 'LEAVE') {
                    if (!factionRepository.removeAffiliation(faction.id, 'npc', npc.id)) continue;
                    factionRepository.addFactionEvent(faction.id,
                        sessionId,
                        t(getCampaignLocale(campaignId), 'ingest.npcLeftFaction', { name: npc.name }),
                        'MEMBER_LEAVE',
                        false
                    );
                    console.log(`[Faction] 👋 ${npc.name} ← ${faction.name} (LEAVE)`);
                } else if (validNpcRoles.includes(role)) {
                    const change = factionRepository.addAffiliation(faction.id, 'npc', npc.id, { role: role as any, sessionId });
                    if (change !== 'created' && change !== 'reactivated' && change !== 'role_changed') continue;
                    factionRepository.addFactionEvent(faction.id,
                        sessionId,
                        t(getCampaignLocale(campaignId), 'ingest.npcJoinedFaction', { name: npc.name, role: eventTypeLabel(getCampaignLocale(campaignId), role) }),
                        'MEMBER_JOIN',
                        false
                    );
                    console.log(`[Faction] 🤝 ${npc.name} → ${faction.name} (${role})`);
                }
            }
        } else if (entityType === 'location') {

            // ID-first lookup for location
            let loc = null;
            if (affiliation.entity_id) {
                loc = locationRepository.getAtlasEntryByShortId(campaignId, affiliation.entity_id);
                if (loc) console.log(`[Faction Affil] 🎯 Location ID Match: ${affiliation.entity_id} → ${loc.macro_location}/${loc.micro_location}`);
            }

            if (!loc) {
                // Fallback: name-based lookup
                if (entityName.includes('|')) {
                    const [macro, micro] = entityName.split('|').map(s => s.trim());
                    loc = findAtlasEntryByName(campaignId, macro, micro);
                } else {
                    const allLocs = locationRepository.listAllAtlasEntries(campaignId);
                    const match = allLocs.find((l: any) => l.micro_location.toLowerCase() === entityName.toLowerCase());
                    if (match) loc = findAtlasEntryByName(campaignId, match.macro_location, match.micro_location);
                }
            }

            if (loc) {
                const action = affiliation.action?.toUpperCase() || 'JOIN';
                const role = affiliation.role?.toUpperCase() || 'CONTROLLED';
                const validLocationRoles = ['CONTROLLED', 'HQ', 'PRESENCE', 'HOSTILE'];

                if (action === 'LEAVE') {
                    if (!factionRepository.removeAffiliation(faction.id, 'location', loc.id)) continue;
                    factionRepository.addFactionEvent(faction.id,
                        sessionId,
                        t(getCampaignLocale(campaignId), 'ingest.locationLeftFaction', { name: entityName }),
                        'MEMBER_LEAVE',
                        false
                    );
                    console.log(`[Faction] 👋📍 ${entityName} ← ${faction.name} (LEAVE)`);
                } else if (validLocationRoles.includes(role)) {
                    const change = factionRepository.addAffiliation(faction.id, 'location', loc.id, { role: role as any, sessionId });
                    if (change !== 'created' && change !== 'reactivated' && change !== 'role_changed') continue;
                    factionRepository.addFactionEvent(faction.id,
                        sessionId,
                        t(getCampaignLocale(campaignId), 'ingest.locationJoinedFaction', { name: entityName, role: eventTypeLabel(getCampaignLocale(campaignId), role) }),
                        'GENERIC',
                        false
                    );
                    console.log(`[Faction] 📍 ${entityName} → ${faction.name} (${role})`);
                }
            }
        }
    }
}
