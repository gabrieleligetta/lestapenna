/**
 * What the campaign's own records say about one subject.
 *
 * Extracted from `imagePrompt.ts` when the appearance analysis needed the same
 * reading: two callers looking up the same entity through two slightly
 * different sets of repositories is how a dossier ends up describing a subject
 * the portrait was never drawn from.
 *
 * Everything here is a lookup by the **public** short id — the one in the URL —
 * because that is the only identifier the web and the bot both hold. Passing an
 * internal row id here type-checks and finds nothing.
 */

import { entityProfileRepository, parseAppearance, parsePersonality } from '../db/repositories/EntityProfileRepository';
import { artifactRepository } from '../db/repositories/ArtifactRepository';
import { bestiaryRepository } from '../db/repositories/BestiaryRepository';
import { characterRepository } from '../db/repositories/CharacterRepository';
import { factionRepository } from '../db/repositories/FactionRepository';
import { locationRepository } from '../db/repositories/LocationRepository';
import { npcRepository } from '../db/repositories/NpcRepository';
import type {
    EntityMediaType,
    ObjectAppearance,
    PersonAppearance,
    PlaceAppearance,
} from '../db/types';

/**
 * Which vocabulary of visible traits applies.
 *
 * A place has no temperament and a sword has no bearing: the three shapes are
 * what stops the extractor being asked for fields that cannot exist.
 */
export type SubjectKind = 'person' | 'place' | 'object';

export const SUBJECT_KIND: Record<EntityMediaType, SubjectKind> = {
    npc: 'person',
    character: 'person',
    location: 'place',
    artifact: 'object',
    // A creature is a body with a bearing, so it takes the person vocabulary:
    // build, skin, eyes, marks, what it wears and what it carries. The object
    // vocabulary — form, material, wear — would describe a statue of it.
    monster: 'person',
};

export interface SubjectFacts {
    name: string;
    kind: SubjectKind;
    /** `Label: value` lines, ready to hand to a model or render for a person. */
    facts: string[];
    /** Factions the subject belongs to — where livery and uniform are described. */
    factions: string[];
}

export function subjectFacts(
    campaignId: number,
    entityType: EntityMediaType,
    entityId: string,
): SubjectFacts | null {
    if (entityType === 'npc') {
        const npc = npcRepository.getNpcByShortId(campaignId, entityId);
        if (!npc) return null;
        return {
            name: npc.name,
            kind: 'person',
            facts: labelled([
                ['Role', npc.role],
                ['Status', npc.status],
                // What a person wrote by hand outranks what was inferred from play.
                ['Description', npc.manual_description ?? npc.description],
                ['Also known as', npc.aliases],
                ['Last seen at', npc.last_seen_location],
            ]),
            factions: factionNames('npc', npc.id),
        };
    }

    if (entityType === 'location') {
        const place = locationRepository.getAtlasEntryByShortId(campaignId, entityId);
        if (!place) return null;
        return {
            name: place.micro_location,
            kind: 'place',
            facts: labelled([
                ['Region', place.macro_location],
                ['Description', place.manual_description ?? place.description],
            ]),
            factions: factionNames('location', place.id),
        };
    }

    if (entityType === 'artifact') {
        const artifact = artifactRepository.getArtifactByShortId(campaignId, entityId);
        if (!artifact) return null;
        return {
            name: artifact.name,
            kind: 'object',
            facts: labelled([
                ['Description', artifact.description],
                ['Effects', artifact.effects],
                ['Cursed', artifact.is_cursed === 1 ? (artifact.curse_description ?? 'yes') : null],
                ['Status', artifact.status],
            ]),
            factions: [],
        };
    }

    if (entityType === 'monster') {
        const monster = bestiaryRepository.getMonsterByShortId(campaignId, entityId);
        if (!monster) return null;
        return {
            name: monster.name,
            kind: 'person',
            facts: labelled([
                ['Status', monster.status],
                ['Description', monster.manual_description ?? monster.description],
                ['Abilities', jsonList(monster.abilities)],
                ['Weaknesses', jsonList(monster.weaknesses)],
                ['Resistances', jsonList(monster.resistances)],
                ['Variants', jsonList(monster.variants)],
                ['Notes', monster.notes],
            ]),
            // The bestiary has no affiliations: a creature belongs to nobody's
            // livery, and inventing one would put a uniform on a beast.
            factions: [],
        };
    }

    // A character is addressed by its own short id, not by its player's Discord
    // id: a player may have had several, and they do not look alike.
    const profile = characterRepository.getCharacterByShortId(campaignId, entityId);
    if (!profile?.character_name) return null;
    return {
        name: profile.character_name,
        kind: 'person',
        facts: labelled([
            ['Race', profile.race],
            ['Class', profile.class],
            // The player's own words about their character outrank the generated bio.
            ['Description', profile.foundation_description ?? profile.description],
        ]),
        factions: factionNames('pc', profile.id),
    };
}

function factionNames(entityType: 'npc' | 'location' | 'pc', entityId: number): string[] {
    try {
        return factionRepository
            .getEntityFactions(entityType, entityId)
            .map(affiliation => (affiliation as { faction_name?: string }).faction_name)
            .filter((name): name is string => typeof name === 'string' && name.trim() !== '');
    } catch {
        // A subject with no affiliations is the common case, and a campaign
        // without the affiliation table populated is not a reason to fail a
        // portrait.
        return [];
    }
}

/**
 * A bestiary list column, which is JSON in a TEXT column, as one line.
 *
 * Malformed JSON degrades to nothing: an unreadable column is a column with
 * nothing to say about how the creature looks, not a reason to fail a portrait.
 */
function jsonList(raw: string | null | undefined): string | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) && parsed.length > 0 ? parsed.map(String).join(', ') : null;
    } catch {
        return raw.trim() || null;
    }
}

function labelled(pairs: Array<[string, string | null | undefined]>): string[] {
    return pairs
        .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
        .map(([label, value]) => `${label}: ${String(value).trim()}`);
}

/**
 * The subject's recorded traits, as one paragraph of fixed slots.
 *
 * Returns null when the campaign has no dossier for it, or has one with nothing
 * in it — a subject nobody ever described stays undescribed here too.
 */
export function describeFromDossier(
    campaignId: number,
    entityType: EntityMediaType,
    entityId: string,
): string | null {
    const entry = entityProfileRepository.getForEntity(campaignId, entityType, entityId);
    const appearance = parseAppearance(entry);
    // The sheet comes first, and only for a player character, because only they have
    // one. Race and class are the two facts a table wrote down by hand and this
    // function used to throw away: it read `entity_profile` alone, so a party of a
    // minotaur monk, two gnomes and a human warlock reached the image model as four
    // names with «the records describe nothing of its appearance» beside them, and it
    // drew four strangers.
    //
    // They belong here and the biography does not. `description` is a life story —
    // «nacque tra i velluti di una nobiltà decadente» — and this dossier only ever
    // carries what a picture can show. A race and a class are a body and a kit.
    //
    // Nor does this weaken the rule the appearance analysis defends. That rule is
    // that nothing reaches a picture unless somebody put it on file; a sheet filled
    // in by the player is the strongest form of on file there is, and demanding a
    // transcript quote for it was asking the table to prove its own character sheet.
    const sheet = entityType === 'character'
        ? sheetLine(campaignId, entityId, appearance as PersonAppearance | null)
        : null;
    if (!appearance) return sheet;

    const kind = SUBJECT_KIND[entityType];
    const lines = kind === 'person'
        ? personLines(appearance as PersonAppearance)
        : kind === 'place'
            ? placeLines(appearance as PlaceAppearance)
            : objectLines(appearance as ObjectAppearance);

    if (lines.length === 0) return null;

    // The temperament, only where it can be seen: a portrait shows a bearing,
    // not a biography, so only `manner` reaches the picture.
    const personality = kind === 'person' ? parsePersonality(entry).fields : null;
    if (personality?.manner) lines.push(`Expression and manner: ${personality.manner}.`);

    return [sheet, ...lines].filter(Boolean).join(' ');
}

/**
 * What the player wrote on the sheet, in the two fields a picture can show.
 *
 * Null when the character has neither, so a campaign that never filled them in is
 * left exactly as it was.
 */
/**
 * How tall this subject is, as the dossier recorded it, or null.
 *
 * A field of its own rather than a phrase pulled back out of the paragraph
 * above. `personLines` folds it into «Subject: 30, muscolosa, 2 metro, …», where
 * it is one clause among four and a model reads it as flavour: a scene of a
 * two-metre monk and a three-metre beast came back with the two the same size,
 * and both the size of the mushrooms behind them. Two subjects that both have
 * one is the only case where a height means anything, so the caller compares.
 */
export function subjectHeight(
    campaignId: number,
    entityType: EntityMediaType,
    entityId: string,
): string | null {
    if (SUBJECT_KIND[entityType] !== 'person') return null;
    const entry = entityProfileRepository.getForEntity(campaignId, entityType, entityId);
    const appearance = parseAppearance(entry) as PersonAppearance | null;
    return appearance?.height?.trim() || null;
}

function sheetLine(campaignId: number, shortId: string, recorded?: PersonAppearance | null): string | null {
    const profile = characterRepository.getCharacterByShortId(campaignId, shortId);
    if (!profile) return null;
    // Only what the analysed card does not already carry. Since `race` and `class` are
    // fields of that card now, a subject whose analysis ran says them once, in its own
    // voice; this line is the floor for a subject whose analysis never ran or found
    // nothing, which is where three player characters were this morning.
    const parts = [
        recorded?.race ? null : profile.race,
        recorded?.class ? null : profile.class,
    ].map(v => (v ?? '').trim()).filter(Boolean);
    return parts.length > 0 ? `Sheet: ${parts.join(', ')}.` : null;
}

function personLines(appearance: PersonAppearance): string[] {
    const lines: string[] = [];

    // First, because everything after it is read against it: «tall, brown hair» is a
    // different person under «gnome» than under «minotaur».
    const kind = list([appearance.sex, appearance.race, appearance.class]);
    if (kind) lines.push(`Kind: ${kind}.`);

    const build = list([appearance.age_band, appearance.build, appearance.height, appearance.skin && `${appearance.skin} skin`]);
    if (build) lines.push(`Subject: ${build}.`);

    const hair = list([appearance.hair?.colour, appearance.hair?.length, appearance.hair?.style]);
    if (hair) lines.push(`Hair: ${hair}.`);
    if (appearance.eyes) lines.push(`Eyes: ${appearance.eyes}.`);
    const marks = asList(appearance.face_marks);
    if (marks.length > 0) lines.push(`Distinguishing marks: ${marks.join(', ')}.`);

    const armour = list([appearance.armour?.type, appearance.armour?.material, appearance.armour?.finish]);
    const worn = [...asList(appearance.garments), ...(armour ? [armour] : [])];
    if (worn.length > 0) lines.push(`Wearing: ${worn.join('; ')}.`);
    if (appearance.insignia) lines.push(`Insignia: ${appearance.insignia}.`);
    const carried = asList(appearance.weapons);
    if (carried.length > 0) lines.push(`Carrying: ${carried.join(', ')}.`);
    if (appearance.bearing) lines.push(`Bearing: ${appearance.bearing}.`);
    const habits = asList(appearance.habits);
    if (habits.length > 0) lines.push(`Habitually: ${habits.join(', ')}.`);

    return lines;
}

function placeLines(appearance: PlaceAppearance): string[] {
    const lines: string[] = [];
    const setting = list([appearance.setting, appearance.scale]);
    if (setting) lines.push(`Place: ${setting}.`);
    const built = list([appearance.architecture, appearance.materials, appearance.state]);
    if (built) lines.push(`Built of: ${built}.`);
    const air = list([appearance.light, appearance.weather]);
    if (air) lines.push(`Light and weather: ${air}.`);
    const notable = asList(appearance.notable_features);
    if (notable.length > 0) lines.push(`Notable: ${notable.join(', ')}.`);
    return lines;
}

function objectLines(appearance: ObjectAppearance): string[] {
    const lines: string[] = [];
    const body = list([appearance.form, appearance.size, appearance.material]);
    if (body) lines.push(`Object: ${body}.`);
    if (appearance.ornament) lines.push(`Ornament: ${appearance.ornament}.`);
    if (appearance.wear) lines.push(`Condition: ${appearance.wear}.`);
    if (appearance.glow) lines.push(`Magical effect: ${appearance.glow}.`);
    return lines;
}

/**
 * A repeatable field, whatever shape it was stored in.
 *
 * `face_marks`, `garments`, `weapons` and `notable_features` are arrays by
 * schema, and the extractor and the by-hand editor both enforce that — but this
 * reads a JSON column written by earlier versions and by a model, and a single
 * value saved as a plain string used to reach `.join` and throw inside a paid
 * request. A dossier that is odd is not a reason to fail a button.
 */
function asList(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
    }
    return typeof value === 'string' && value.trim() !== '' ? [value] : [];
}

function list(values: Array<string | null | undefined | false>): string | null {
    const kept = values.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
    return kept.length > 0 ? kept.join(', ') : null;
}
