/**
 * The canonical roster: a dense, authoritative index of everything the campaign already knows,
 * built from the DB and handed to the Analyst on every path (non-agentic, cloud legacy agentic,
 * local fragmented).
 *
 * It replaces the location-only atlas this prompt used to carry. The reason is measured, not
 * aesthetic: cast + dynamic memory + atlas are ~31.000 chars (~7.750 tokens) of PROSE describing
 * ~129 entities — ~60 tokens per entity — repeated in each of the 48-168 Analyst calls a session
 * makes. Name + short id + type + status costs ~12 tokens per entity, and unlike the prose it is
 * complete: `compactText` keeps head 35% / tail 65% and drops the middle silently, so today the
 * model never even sees the whole list it is asked not to duplicate against.
 *
 * Continuity is the point. The dominant extraction loss is not accuracy inside a chunk, it is the
 * NPC that appears in chunk 3 and again in chunk 27 and is never seen in one place: by chunk 42
 * the accumulated `stateBrief` has compressed 41 chunks into ~20 names the model itself guessed.
 * The roster is the authoritative version of that list.
 */

import {
    getCampaignCharacters,
    getAllNpcs,
    listAllAtlasEntries,
    listAllQuests,
    listAllArtifacts,
    listAllMonsters,
    listAllInventory,
    listFactions
} from '../../db';

export interface CampaignRoster {
    /** The prompt block. Empty when there is no campaign. */
    text: string;
    /** PC names, reused by the chunk triage in summaryAgents. */
    playerCharacterNames: string[];
}

/**
 * Total cap. A campaign is expected to sit far below it (129 entities land around 6.000 chars);
 * this only exists so a decade-long campaign cannot silently eat the window. It was 24.000 —
 * ~6.000 tokens, a share of 32768 — which on a measured 262.144 window would start dropping
 * factions and artifacts from the canonical index long before the window noticed.
 */
function rosterMaxChars(): number {
    // Read per call, not at module load: an env-configurable constant frozen at import time is one
    // no test and no runtime override can reach.
    return parseInt(process.env.ROSTER_MAX_CHARS || '', 10) || 120_000;
}

/** Low priority first: what gets dropped when a campaign overflows the cap. */
const TRIM_ORDER = ['PARTY INVENTORY', 'BESTIARY', 'ARTIFACTS', 'FACTIONS'];

interface RosterSection {
    title: string;
    /** Rendered above the entries, verbatim, when the section is non-empty. */
    instructions?: string;
    entries: string[];
    /** Entries joined on one line with ` · ` instead of one per line. */
    inline?: boolean;
}

function shortId(value?: string | null): string {
    return value ? `[${value}] ` : '';
}

function alignment(entity: { alignment_ethical?: string | null; alignment_moral?: string | null; moral_score?: number; ethical_score?: number }): string {
    const moral = entity.moral_score ?? 0;
    const ethical = entity.ethical_score ?? 0;
    if (!entity.alignment_moral && !entity.alignment_ethical && moral === 0 && ethical === 0) return '';
    const sign = (value: number) => `${value >= 0 ? '+' : ''}${value}`;
    return ` · ${entity.alignment_ethical || 'NEUTRAL'} ${entity.alignment_moral || 'NEUTRAL'} (M:${sign(moral)},E:${sign(ethical)})`;
}

/** ` · a · b`, or nothing at all when every fact is empty. */
function facts(...values: Array<string | false | null | undefined>): string {
    const kept = values.map(value => (value || '').trim()).filter(Boolean);
    return kept.length ? ` · ${kept.join(' · ')}` : '';
}

function renderSection(section: RosterSection, keep: number): string {
    const kept = section.entries.slice(0, keep);
    const dropped = section.entries.length - kept.length;
    const body = section.inline ? kept.join(' · ') : kept.map(entry => `- ${entry}`).join('\n');
    // An elided list says so. Silently shortening it is the compactText failure this whole block
    // exists to undo: the model would read a partial index as the complete one and re-create
    // entities it was never shown.
    const more = dropped > 0 ? `\n… +${dropped} more not listed` : '';
    const header = `### ${section.title} (${section.entries.length})`;
    return `${header}${section.instructions ? `\n${section.instructions}` : ''}\n${body}${more}`;
}

/**
 * Drops entries from the lowest-priority sections until the block fits. Sections not in
 * TRIM_ORDER (party, atlas, NPCs, quests) are never trimmed: they are the ones that carry the
 * short ids the output schema asks the model to reuse.
 */
function fitToBudget(sections: RosterSection[], header: string, maxChars: number): string {
    const keep = new Map(sections.map(section => [section.title, section.entries.length]));
    const render = () => [header, ...sections.map(section => renderSection(section, keep.get(section.title)!))].join('\n\n');

    for (const title of TRIM_ORDER) {
        if (render().length <= maxChars) break;
        const section = sections.find(candidate => candidate.title === title);
        if (!section) continue;
        // Binary-free: halve until it fits or the section is gone. Sections are small enough
        // that a smarter search would cost more to read than it saves to run.
        while (keep.get(title)! > 0 && render().length > maxChars) {
            keep.set(title, Math.floor(keep.get(title)! / 2));
        }
    }

    return render();
}

export function buildCampaignRoster(campaignId: number | null | undefined): CampaignRoster {
    if (!campaignId) return { text: '', playerCharacterNames: [] };

    const characters = getCampaignCharacters(campaignId);

    /**
     * The names that are **not** candidates for an NPC — retired ones included.
     *
     * This list does two jobs and only one of them is «who is at the table».
     * `normalizeNpcPresence` strips these from the extraction's NPC fields
     * and the Scout is told to skip them, so a character who died would drop out
     * of the guard the moment they stopped playing — and the first reprocessing
     * of a session they were in would write them into the world as an NPC with
     * their own name. Death does not make somebody an NPC.
     *
     * The PARTY list below stays the living: it answers the other question, and
     * a session's own cast is named by `buildCastContext` from what the
     * recordings froze.
     */
    const playerCharacterNames = getCampaignCharacters(campaignId, { includeRetired: true })
        .map(character => character.character_name || '')
        .filter(Boolean);

    const sections: RosterSection[] = [
        {
            title: 'PARTY (player characters)',
            entries: characters
                .filter(character => character.character_name)
                .map(character => {
                    const build = [character.race, character.class].filter(Boolean).join(' ');
                    return `${shortId(character.short_id)}${character.character_name}${build ? ` [${build}]` : ''}${alignment(character)}`;
                })
        },
        {
            // The title is quoted verbatim to the model in prompts.ts ("the place from the
            // CANONICAL ATLAS"): renaming it here breaks that reference silently.
            title: 'CANONICAL ATLAS',
            instructions: 'Use this list to pick location_id/macro/micro in npc_locations when the NPC is in an already-known place. Do not invent IDs.',
            entries: listAllAtlasEntries(campaignId).map((location: any) => `${shortId(location.short_id)}${location.macro_location} - ${location.micro_location}`)
        },
        {
            title: 'NPCS',
            entries: getAllNpcs(campaignId).map(npc => `${shortId(npc.short_id)}${npc.name}${facts(npc.role, npc.status || 'ALIVE')}${alignment(npc)}`)
        },
        {
            title: 'QUESTS',
            entries: listAllQuests(campaignId).map(quest => `${shortId(quest.short_id)}${quest.title}${facts(quest.status, quest.type)}`)
        },
        {
            title: 'FACTIONS',
            entries: listFactions(campaignId).map(faction => `${shortId(faction.short_id)}${faction.name}${facts(faction.type, faction.is_party ? 'PARTY FACTION' : '')}${alignment(faction)}`)
        },
        {
            title: 'ARTIFACTS',
            entries: listAllArtifacts(campaignId).map(artifact => `${shortId(artifact.short_id)}${artifact.name}${facts(artifact.owner_name && `held by ${artifact.owner_name}`, artifact.is_cursed ? 'CURSED' : '', artifact.status)}`)
        },
        {
            title: 'BESTIARY',
            inline: true,
            entries: listAllMonsters(campaignId).map(monster => monster.name)
        },
        {
            title: 'PARTY INVENTORY',
            inline: true,
            entries: Array.from(new Set(listAllInventory(campaignId).map(item => item.item_name)))
        }
    ].filter(section => section.entries.length > 0);

    if (sections.length === 0) return { text: '', playerCharacterNames };

    const total = sections.reduce((sum, section) => sum + section.entries.length, 0);
    const header = `\n## CANONICAL ROSTER (${total} entities)
Complete, authoritative index of everything this campaign already knows. Use these exact names and short IDs, and never invent an ID. A name that is NOT in this list is new: introduce it with its full name.`;

    return { text: `${fitToBudget(sections, header, rosterMaxChars())}\n`, playerCharacterNames };
}
