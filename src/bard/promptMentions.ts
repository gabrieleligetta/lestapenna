/**
 * The names a person can point at from inside an image prompt.
 *
 * Writing «the party finds Kishot in the Nosocomio» hands a model three words it
 * has never heard. The campaign knows all three — what they look like, and in
 * most cases what they look like *in a picture* — and the only thing missing was
 * a way to say which ones are meant. That is what a mention is: not a search, a
 * pointer. It is chosen from a list, so nothing is guessed and nothing costs
 * money to disambiguate.
 *
 * Six species plus one word. The five of `ENTITY_MEDIA_TYPES` carry an
 * appearance dossier and a gallery — the bestiary among them, because «il party
 * combatte tre infetti fungini» is a scene that wants their faces and not a
 * paraphrase of them — plus the faction, which carries the livery its members
 * wear and no member's own sheet ever repeats. The word is `party`, which is not
 * an entity at all but the table itself, and expands to whoever is sitting at
 * it.
 */

import { artifactRepository } from '../db/repositories/ArtifactRepository';
import { bestiaryRepository } from '../db/repositories/BestiaryRepository';
import { characterRepository } from '../db/repositories/CharacterRepository';
import { entityMediaRepository } from '../db/repositories/EntityMediaRepository';
import { entityProfileRepository } from '../db/repositories/EntityProfileRepository';
import { factionRepository } from '../db/repositories/FactionRepository';
import { locationRepository } from '../db/repositories/LocationRepository';
import { npcRepository } from '../db/repositories/NpcRepository';
import { referencePresetRepository } from '../db/repositories/ReferencePresetRepository';
import type { EntityMediaType } from '../db/types';

export const MENTION_KINDS = [
    'character',
    'npc',
    'location',
    'artifact',
    'monster',
    'faction',
    'party',
    // One saved arrangement of pictures for a subject — «Astrid in her pyjamas»
    // beside «Astrid». The subject's own mention is its base look, so the two
    // sit side by side in the same list and read the same way in a prompt.
    'look',
] as const;

export type MentionKind = (typeof MENTION_KINDS)[number];

/**
 * The `party` mention has no record of its own, so it has no key either.
 *
 * Everything else is addressed the way the URL addresses it: the short id —
 * player characters included, since they gained one — never the internal row id,
 * which is what `entity_media` stores and what a prompt must never see.
 */
export const PARTY_MENTION_KEY = '';

export interface MentionOption {
    kind: MentionKind;
    key: string;
    /** The campaign's own name, with its spaces. What the list shows. */
    name: string;
    /**
     * What is actually written after the `@`.
     *
     * No spaces, ever. A token that can contain one turns the moment somebody
     * types a space into an ambiguity — is the sentence continuing, or is this
     * still the name? — and every editor that has tried it ends up guessing.
     * Underscores instead, and the campaign's real name is put back before the
     * model reads it, so the prompt still says «Astrid Foe».
     */
    token: string;
    /** There is a picture of this to hand the model. */
    has_image: boolean;
    /** Its appearance has been analysed, so there are words to hand the model. */
    has_dossier: boolean;
}

/**
 * Every mentionable thing in a campaign, optionally narrowed by what is typed.
 *
 * The match is a plain case-insensitive substring on the name, not the trigram
 * machinery of `reconciliation/entityIndex.ts`: this list is *picked from*, so a
 * near miss is corrected by the eye in front of it, and being clever here would
 * only reorder rows somebody is already reading.
 *
 * **It is not a page.** This used to answer with the first twenty rows, and the
 * browser — which fetches once and filters what it holds — could therefore only
 * ever offer the first twenty: the species collected last, every place and every
 * artefact, were unreachable, and so was any NPC past the fifteenth. A register
 * is bounded by `PER_KIND_SCAN` per species and is meant to arrive whole.
 */
export function listMentionOptions(
    campaignId: number,
    query = '',
    limit = Number.MAX_SAFE_INTEGER,
): MentionOption[] {
    const analysed = entityProfileRepository.listAnalysed(campaignId);
    const candidates = collect(campaignId);

    const media = entityMediaRepository.getForEntities(
        campaignId,
        candidates
            .filter(candidate => candidate.mediaKey !== null)
            .slice(0, 500)
            .map(candidate => ({
                entityType: candidate.kind as EntityMediaType,
                entityKey: candidate.mediaKey!,
            })),
    );

    const options = candidates.map(candidate => ({
        kind: candidate.kind,
        key: candidate.key,
        name: candidate.name,
        token: candidate.token,
        has_image: candidate.mediaKey !== null
            && media.has(`${candidate.kind}:${candidate.mediaKey}`),
        has_dossier: analysed.has(`${candidate.dossierKind}:${candidate.dossierKey}`),
    }));

    // A look inherits what is known about its subject: it *is* that subject,
    // wearing different pictures. So it is listed *next to* that subject rather
    // than after everything — the picker shows the first eight matches, and a
    // look appended to the tail of a register is the first thing that cap cuts.
    // «@Dama» would offer the Dama and not the Dama in her armour, which is the
    // one case a person types a look for.
    const byEntity = new Map(options.map(option => [`${option.kind}:${option.key}`, option]));
    const looksBySubject = new Map<string, MentionOption[]>();
    for (const look of looksOf(campaignId)) {
        const subjectKey = `${look.entityType}:${look.entityKey}`;
        const subject = byEntity.get(subjectKey);
        if (!subject) continue;
        const beside = looksBySubject.get(subjectKey);
        const option: MentionOption = {
            kind: 'look',
            key: look.id,
            name: `${subject.name} — ${look.name}`,
            token: `${subject.token}_${slug(look.name)}`,
            has_image: look.hasPictures,
            has_dossier: subject.has_dossier,
        };
        if (beside) beside.push(option);
        else looksBySubject.set(subjectKey, [option]);
    }

    const needle = query.trim().toLowerCase();
    return options
        .flatMap(option => [
            option,
            ...(looksBySubject.get(`${option.kind}:${option.key}`) ?? []),
        ])
        .filter(option => !needle
            || option.name.toLowerCase().includes(needle)
            || option.token.toLowerCase().includes(needle))
        .slice(0, limit);
}

/**
 * A name as it is written after an `@`.
 *
 * Accents folded and everything that is not a letter or a digit collapsed into
 * one underscore, so `Nosocomio — Ala Est` is written `@Nosocomio_Ala_Est`.
 * Two subjects with the same name would produce the same token, so a collision
 * takes the key as its tail rather than letting one `@` mean two things.
 */
export function slug(name: string): string {
    return name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        || 'unnamed';
}

function looksOf(campaignId: number): Array<{
    id: string;
    name: string;
    entityType: string;
    entityKey: string;
    hasPictures: boolean;
}> {
    return referencePresetRepository.listForEntities(campaignId).map(row => {
        let hasPictures = false;
        try {
            hasPictures = (JSON.parse(row.entries_json) as unknown[]).length > 0;
        } catch {
            hasPictures = false;
        }
        return {
            id: row.id,
            name: row.name,
            entityType: row.entity_type!,
            entityKey: row.entity_key!,
            hasPictures,
        };
    });
}

/** Resolves one chosen mention back to its canonical name, or null if it is gone. */
export function findMentionOption(
    campaignId: number,
    kind: MentionKind,
    key: string,
): MentionOption | null {
    if (kind === 'party') {
        const party = factionRepository.getPartyFaction(campaignId);
        return party
            ? {
                kind: 'party',
                key: PARTY_MENTION_KEY,
                name: party.name,
                token: slug(party.name),
                has_image: false,
                has_dossier: false,
            }
            : null;
    }
    return listMentionOptions(campaignId)
        .find(option => option.kind === kind && option.key === key) ?? null;
}

/**
 * Whoever runs the table is not in the picture.
 *
 * `characters` holds one row per member of the campaign, the DM included, and
 * the class is where that is written down — the same test the party faction has
 * always used to decide who gets affiliated.
 */
export function isDungeonMaster(row: { class?: string | null }): boolean {
    return row.class?.trim().toLowerCase() === 'dungeon master';
}

interface Candidate {
    kind: MentionKind;
    /** The public id, the one a prompt and a URL use. */
    key: string;
    name: string;
    token: string;
    /** How `entity_profile` addresses it; `party` borrows nothing. */
    dossierKind: string;
    dossierKey: string;
    /**
     * How `entity_media` addresses the same thing, which for three species out
     * of four is the internal row id. `null` when the species has no gallery.
     */
    mediaKey: string | null;
}

function collect(campaignId: number): Candidate[] {
    const out: Candidate[] = [];
    const add = (candidate: Omit<Candidate, 'token' | 'dossierKind' | 'dossierKey'>) => {
        out.push({
            ...candidate,
            token: slug(candidate.name),
            dossierKind: candidate.kind,
            dossierKey: candidate.key,
        });
    };

    const party = factionRepository.getPartyFaction(campaignId);
    if (party) {
        add({ kind: 'party', key: PARTY_MENTION_KEY, name: party.name, mediaKey: null });
    }

    for (const row of characterRepository.getCampaignCharacters(campaignId)) {
        const name = row.character_name?.trim();
        // A player who never named a character has nothing to point at, and the
        // person running the table is not a character in the picture.
        if (name && row.short_id && !isDungeonMaster(row)) {
            add({ kind: 'character', key: row.short_id, name, mediaKey: String(row.id) });
        }
    }
    for (const row of npcRepository.listNpcs(campaignId)) {
        if (row.short_id) {
            add({ kind: 'npc', key: row.short_id, name: row.name, mediaKey: String(row.id) });
        }
    }
    for (const row of locationRepository.listAtlasEntries(campaignId)) {
        if (row.short_id) {
            add({
                kind: 'location',
                key: row.short_id,
                name: [row.macro_location, row.micro_location].filter(Boolean).join(' - '),
                mediaKey: String(row.id),
            });
        }
    }
    for (const row of artifactRepository.listArtifacts(campaignId)) {
        if (row.short_id) {
            add({ kind: 'artifact', key: row.short_id, name: row.name, mediaKey: String(row.id) });
        }
    }
    for (const row of bestiaryRepository.listMonsters(campaignId)) {
        if (row.short_id) {
            add({ kind: 'monster', key: row.short_id, name: row.name, mediaKey: String(row.id) });
        }
    }
    for (const row of factionRepository.listFactions(campaignId, true)) {
        // The party faction is already offered under its own word; offering it
        // twice would let one prompt mean two different things.
        if (row.short_id && row.is_party !== 1) {
            add({ kind: 'faction', key: row.short_id, name: row.name, mediaKey: null });
        }
    }

    // Two subjects with the same name must not answer to the same `@`.
    const seen = new Map<string, number>();
    for (const candidate of out) {
        const taken = seen.get(candidate.token);
        seen.set(candidate.token, (taken ?? 0) + 1);
        if (taken !== undefined) candidate.token = `${candidate.token}_${slug(candidate.key)}`;
    }
    return out;
}
