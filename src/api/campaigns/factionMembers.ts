/**
 * Setting and ending a faction's memberships by hand: NPCs, characters and
 * the places a faction holds.
 *
 * A membership a person sets is `is_manual`, so a later session can neither
 * change its role nor end it (FactionRepository.addAffiliation). Each change
 * lands in the faction's timeline as a manual MEMBER_JOIN/MEMBER_LEAVE, and the
 * card waits for the hourly RAG sweep (ragSweep.service.ts): the flag is raised
 * here, nothing is embedded inside the request.
 */

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { factionRepository } from '../../db/repositories/FactionRepository';
import { npcRepository } from '../../db/repositories/NpcRepository';
import { locationRepository } from '../../db/repositories/LocationRepository';
import { characterRepository } from '../../db/repositories/CharacterRepository';
import type { AffiliationEntityType, AffiliationRole, FactionEntry } from '../../db/types';
import { eventTypeLabel, getCampaignLocale, t, type MessageKey } from '../../i18n';

const PERSON_ROLES: readonly AffiliationRole[] = ['LEADER', 'MEMBER', 'ALLY', 'ENEMY', 'PRISONER'];

/** The roles each kind of member can hold, the same sets ingestion accepts. */
export const FACTION_ROLES_BY_TYPE: Record<AffiliationEntityType, readonly AffiliationRole[]> = {
    npc: PERSON_ROLES,
    pc: PERSON_ROLES,
    location: ['HQ', 'PRESENCE', 'CONTROLLED', 'HOSTILE'],
};

const EVENT_KEYS: Record<AffiliationEntityType, { joined: MessageKey; left: MessageKey }> = {
    npc: { joined: 'ingest.npcJoinedFaction', left: 'ingest.npcLeftFaction' },
    pc: { joined: 'ingest.pcJoinedFaction', left: 'ingest.pcLeftFaction' },
    location: { joined: 'ingest.locationJoinedFaction', left: 'ingest.locationLeftFaction' },
};

function parseEntityType(value: unknown): AffiliationEntityType {
    if (value === 'npc' || value === 'pc' || value === 'location') return value;
    throw new BadRequestException('entityType must be one of: npc, pc, location');
}

/** The member's row id and display name, from the short id the client knows it by. */
function resolveMember(campaignId: number, entityType: AffiliationEntityType, shortId: unknown): { id: number; name: string } {
    if (typeof shortId !== 'string' || !shortId.trim()) throw new BadRequestException('shortId is required');
    const found = entityType === 'npc'
        ? (row => row && { id: row.id, name: row.name })(npcRepository.getNpcByShortId(campaignId, shortId))
        : entityType === 'pc'
            ? (row => row && { id: row.id, name: row.character_name ?? '' })(characterRepository.getCharacterByShortId(campaignId, shortId))
            : (row => row && { id: row.id, name: `${row.macro_location} | ${row.micro_location}` })(locationRepository.getAtlasEntryByShortId(campaignId, shortId));
    if (!found) throw new NotFoundException(`No ${entityType} with that short id in this campaign`);
    return found;
}

export function requireFaction(campaignId: number, shortId: string): FactionEntry {
    const faction = factionRepository.getFactionByShortId(campaignId, shortId);
    if (!faction) throw new NotFoundException('Faction not found');
    return faction;
}

/** Adds a member, or changes the role or notes of one already there. */
export function setFactionMember(campaignId: number, faction: FactionEntry, body: unknown): void {
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const entityType = parseEntityType(input.entityType);
    const role = input.role;
    if (typeof role !== 'string' || !FACTION_ROLES_BY_TYPE[entityType].includes(role as AffiliationRole)) {
        throw new BadRequestException(`role must be one of: ${FACTION_ROLES_BY_TYPE[entityType].join(', ')}`);
    }
    if (input.notes !== undefined && input.notes !== null && typeof input.notes !== 'string') {
        throw new BadRequestException('notes must be a string');
    }
    const member = resolveMember(campaignId, entityType, input.shortId);

    const change = factionRepository.addAffiliation(faction.id, entityType, member.id, {
        role: role as AffiliationRole,
        notes: input.notes === undefined ? undefined : String(input.notes ?? '').trim().slice(0, 500),
        isManual: true,
    });
    if (change === 'failed') throw new BadRequestException('The membership could not be saved');

    if (change === 'created' || change === 'reactivated' || change === 'role_changed') {
        const locale = getCampaignLocale(campaignId);
        factionRepository.addFactionEvent(faction.id, null,
            t(locale, EVENT_KEYS[entityType].joined, { name: member.name, role: eventTypeLabel(locale, role) }),
            'MEMBER_JOIN', true,
        );
    }
    factionRepository.markFactionDirty(faction.id);
}

/** Ends a membership. 404 when there is no active one to end. */
export function removeFactionMember(campaignId: number, faction: FactionEntry, rawType: string, shortId: string): void {
    const entityType = parseEntityType(rawType);
    const member = resolveMember(campaignId, entityType, shortId);
    if (!factionRepository.removeAffiliation(faction.id, entityType, member.id, { isManual: true })) {
        throw new NotFoundException('No active membership to remove');
    }
    const locale = getCampaignLocale(campaignId);
    factionRepository.addFactionEvent(faction.id, null,
        t(locale, EVENT_KEYS[entityType].left, { name: member.name }),
        'MEMBER_LEAVE', true,
    );
    factionRepository.markFactionDirty(faction.id);
}
