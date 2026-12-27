/**
 * Turning the names in a prompt into material the model can draw from.
 *
 * A mention carries two different things, and they are not interchangeable. The
 * words — what the campaign's records say this subject looks like — are cheap,
 * always available once the subject has been analysed, and enough to place
 * somebody in a scene. The picture is what keeps a face the same face, and it is
 * scarce: every model has a ceiling on how many inputs it takes, and a lower one
 * on how many of those may carry a likeness.
 *
 * So the two are allocated separately. Everybody mentioned contributes words.
 * Pictures are handed out until the model's own limit is reached, in an order
 * that is fixed rather than clever — and whoever does not get one is *reported*,
 * never silently dropped, because the report is shown before anybody pays.
 *
 * The order, and why: what a person ticked by hand keeps its slot, because it
 * was chosen; then people, whose likeness is the thing a viewer checks first;
 * then objects, whose silhouette is nearly as recognisable; then places, which
 * a paragraph describes better than any other kind of subject; then liveries,
 * which are a detail on top of a figure that is already right or already wrong.
 */

import { artifactRepository } from '../db/repositories/ArtifactRepository';
import { bestiaryRepository } from '../db/repositories/BestiaryRepository';
import { characterRepository } from '../db/repositories/CharacterRepository';
import { entityMediaRepository } from '../db/repositories/EntityMediaRepository';
import { locationRepository } from '../db/repositories/LocationRepository';
import { npcRepository } from '../db/repositories/NpcRepository';
import { referenceImageRepository } from '../db/repositories/ReferenceImageRepository';
import { referencePresetRepository } from '../db/repositories/ReferencePresetRepository';
import { SUBJECT_KIND, describeFromDossier, subjectFacts, subjectHeight } from './entityFacts';
import { findMentionOption, isDungeonMaster, type MentionKind } from './promptMentions';
import { canonicalEntityReferenceRoles, parseStoredReferenceRoles } from './imageReferences';
import type {
    ImageModelCapabilities,
    ReferenceManifestEntry,
    ReferenceRole,
} from './imageReferences';
import type { EntityMediaType } from '../db/types';

/** One name a person pointed at, as it travels beside the prompt text. */
export interface PromptMention {
    kind: MentionKind;
    key: string;
    /** Exactly as it appears after the `@` in the text. */
    display: string;
}

/**
 * A resolved subject.
 *
 * Never `party`, which expands into its members, and never `look`, which is not
 * a subject at all: it is one subject wearing a different set of pictures, and
 * resolves to whoever it is a look of.
 */
export type CastKind = Exclude<MentionKind, 'party' | 'look'>;

export interface CastMember {
    kind: CastKind;
    key: string;
    /** The campaign's own name for it, which replaces `@display` in the prompt. */
    name: string;
    /** As typed, so the substitution can find it. */
    display: string;
    /** What the records say it looks like; null when nobody has analysed it. */
    dossier: string | null;
    /**
     * The pictures that stand for it, in the order they should be handed over.
     *
     * A plain mention brings the one its sheet shows. A look brings whatever
     * that look catalogues — up to three, each with its own job, which is what
     * makes «Astrid in her pyjamas» a different request from «Astrid» rather
     * than the same request with a sentence bolted on.
     */
    pictures: Array<{ id: string; roles: ReferenceRole[]; instruction: string | null }>;
    /**
     * Its appearance has never been analysed and nobody wrote it by hand, so
     * there is nothing to say about it beyond its name. Whoever draws it will
     * be asked to analyse it first.
     */
    needsAppearance: boolean;
    /**
     * How tall the records say it is, when they say.
     *
     * Carried separately from `dossier`, where it is one clause of a sentence
     * about build, because the only thing a height is good for in a scene is
     * being compared with another one — and that comparison has to be a sentence
     * of its own or it is not read.
     */
    height?: string | null;
}

/** What each mention ended up contributing, for the person about to pay. */
export interface CastContribution {
    kind: CastKind;
    name: string;
    contribution: 'image' | 'text' | 'name-only';
}

/**
 * What a mention of each species is *for*, when nobody has said otherwise.
 *
 * A place mentioned in a portrait is the room behind the subject, not a second
 * subject; an artefact is a shape and a material. Getting this wrong is not a
 * detail — tagging a room `subject_identity` spends one of the five likeness
 * slots on a wall.
 *
 * It is a **fallback**, not the answer. A picture carries its own tags, saved on
 * the sheet, and those win: this used to be applied unconditionally, so a scene
 * asked its cast's portraits for `subject_identity` alone however carefully the
 * table had tagged them, and the reference had no standing to defend a hair
 * colour or an outfit it was never allowed to claim.
 */
const ROLES_BY_KIND: Record<CastKind, ReferenceRole[]> = {
    character: ['subject_identity'],
    npc: ['subject_identity'],
    monster: ['subject_identity'],
    location: ['background'],
    artifact: ['form', 'materials'],
    faction: ['clothing', 'armor_equipment'],
};

/** Species that can carry a gallery, and how `entity_media` addresses them. */
const MEDIA_KIND: Partial<Record<MentionKind, EntityMediaType>> = {
    character: 'character',
    npc: 'npc',
    location: 'location',
    artifact: 'artifact',
    monster: 'monster',
};

/**
 * How `entity_media` and `entity_profile` address this species, or null when
 * they have never heard of it — which is now only the faction, whose likeness
 * is a livery filed under the faction itself.
 *
 * It is what decides whether a mention can be analysed before drawing: asking
 * for the appearance of something no dossier can hold would spend money on a
 * row nothing could store.
 */
export function mediaTypeOf(kind: CastKind): EntityMediaType | null {
    return MEDIA_KIND[kind] ?? null;
}

export const MAX_MENTIONS = 8;

export class MentionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'MentionError';
    }
}

/**
 * Expands and resolves what was mentioned.
 *
 * `party` is expanded here rather than in the interface so that one word in a
 * prompt stays one word: the table writes «@party», and whether that is four
 * player characters or six is a fact about the campaign on the day it is drawn.
 */
export function resolveCast(campaignId: number, mentions: PromptMention[]): ResolvedCast {
    if (mentions.length > MAX_MENTIONS) {
        throw new MentionError(`At most ${MAX_MENTIONS} mentions may be used in one prompt`);
    }

    const members: CastMember[] = [];
    const replacements: Replacement[] = [];
    const seen = new Set<string>();

    for (const mention of mentions) {
        const expanded = expand(campaignId, mention);
        // What `@party` reads as is the roster on the day it is drawn, spelled
        // out: a model handed the literal word «party» invents a number of
        // people, and the number it invents is never the table's.
        replacements.push({
            display: mention.display,
            text: expanded.length > 0 ? nameList(expanded) : mention.display,
        });

        for (const resolved of expanded) {
            const identity = `${resolved.kind}:${resolved.key}`;
            // The same character reachable twice — named, and inside the party —
            // must not occupy two reference slots with the same face.
            if (seen.has(identity)) continue;
            seen.add(identity);
            members.push(withoutBorrowedFrame(resolved));
        }
    }
    return { members, replacements };
}

/**
 * What «this is what the subject looks like» can mean for something with no face.
 *
 * `subject_identity` and `whole_image` are the two tags that claim a whole input,
 * and on a portrait that is exactly right: a face is a likeness and nothing about
 * the photograph of it is. On a picture of a place they claim the frame as well —
 * the camera, the crop, the composition — and a model handed a 16:9 view of a room
 * and told to preserve its appearance does the cheapest thing that satisfies it and
 * edits that very image. Measured in production: a scene of three NPCs in an
 * established location came back as the location's own reference with the three
 * portraits composited on top, each at the scale of its own file.
 *
 * So for a place and for an object the claim is translated into what their likeness
 * actually is — the forms, the materials, the terrain, the wear — none of which is
 * the frame it was drawn in. The tags a table set by hand beyond those survive untouched, and
 * a person's are not touched at all.
 */
const IDENTITY_MEANS: Partial<Record<CastKind, ReferenceRole[]>> = {
    location: ['architecture', 'materials', 'landscape'],
    artifact: ['form', 'materials', 'ornament', 'wear'],
};

/** The two tags that claim an input whole, frame included. */
const WHOLE_INPUT_ROLES: ReferenceRole[] = ['subject_identity', 'whole_image'];

function withoutBorrowedFrame(memberOfCast: CastMember): CastMember {
    const meaning = IDENTITY_MEANS[memberOfCast.kind];
    if (!meaning) return memberOfCast;

    return {
        ...memberOfCast,
        pictures: memberOfCast.pictures.map(picture => {
            if (!picture.roles.some(role => WHOLE_INPUT_ROLES.includes(role))) return picture;
            const kept = picture.roles.filter(role => !WHOLE_INPUT_ROLES.includes(role));
            return { ...picture, roles: [...new Set([...meaning, ...kept])] };
        }),
    };
}

export interface Replacement {
    /** The word after the `@`, as typed. */
    display: string;
    /** What it reads as once the campaign's own names are put in. */
    text: string;
}

export interface ResolvedCast {
    members: CastMember[];
    replacements: Replacement[];
}

function nameList(members: CastMember[]): string {
    const names = members.map(entry => entry.name);
    if (names.length <= 1) return names[0] ?? '';
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function expand(campaignId: number, mention: PromptMention): CastMember[] {
    if (mention.kind === 'party') {
        // The roster deliberately carries the DM — it is the campaign's list of
        // people, and the party page shows them. A picture of the party is not
        // a picture of whoever is running it.
        return characterRepository.getPartyRoster(campaignId)
            .filter(row => row.character_name?.trim() && row.short_id && !isDungeonMaster(row))
            .map(row => member(campaignId, {
                kind: 'character',
                // The character's public id, the same one a `@Name` mention
                // carries. This used to be the player's Discord id, so the two
                // routes produced two keys for one character and the dedupe at
                // `${kind}:${key}` could not see they were the same person —
                // which spent two of a very small number of picture slots on it.
                key: row.short_id!,
                display: mention.display,
            }, row.character_name!.trim()));
    }

    if (mention.kind === 'look') {
        const look = referencePresetRepository.getById(campaignId, mention.key);
        if (!look?.entity_type || !look.entity_key) return [];
        const subject = member(
            campaignId,
            { kind: look.entity_type, key: look.entity_key, display: mention.display },
            subjectFacts(campaignId, look.entity_type, look.entity_key)?.name ?? look.name,
        );
        // The look replaces what the sheet would have handed over. That is the
        // whole point of it: «Astrid in her pyjamas» must not also carry the
        // portrait of Astrid in her armour, or the model averages the two.
        return [{
            ...subject,
            pictures: picturesOf(look.entries_json).map(picture => ({
                ...picture,
                roles: canonicalEntityReferenceRoles(SUBJECT_KIND[look.entity_type!], picture.roles),
            })),
        }];
    }

    const option = findMentionOption(campaignId, mention.kind, mention.key);
    // A mention of something deleted since it was typed is not worth failing a
    // paid request over: it stops being a mention and stays a word.
    if (!option) return [];
    return [member(
        campaignId,
        { kind: mention.kind as CastKind, key: mention.key, display: mention.display },
        option.name,
    )];
}

function picturesOf(entriesJson: string): CastMember['pictures'] {
    try {
        const parsed = JSON.parse(entriesJson) as Array<{
            id?: unknown;
            roles?: unknown;
            instruction?: unknown;
        }>;
        return parsed
            .filter(entry => typeof entry?.id === 'string')
            .map(entry => ({
                id: entry.id as string,
                roles: Array.isArray(entry.roles) ? entry.roles as ReferenceRole[] : ['whole_image'],
                instruction: typeof entry.instruction === 'string' ? entry.instruction : null,
            }));
    } catch {
        return [];
    }
}

/**
 * Names for the pictures, when a reference carries no label of its own.
 *
 * Spelled out rather than digits, for the reason above. Beyond the tenth the plain
 * form returns, because a prompt naming eleven pictures has a different problem.
 */
const ORDINALS = [
    'the first input picture', 'the second input picture', 'the third input picture',
    'the fourth input picture', 'the fifth input picture', 'the sixth input picture',
    'the seventh input picture', 'the eighth input picture', 'the ninth input picture',
    'the tenth input picture',
];

function member(
    campaignId: number,
    mention: { kind: CastKind | 'party'; key: string; display: string },
    name: string,
): CastMember {
    const kind: CastKind = mention.kind === 'party' ? 'character' : mention.kind;
    const mediaType = MEDIA_KIND[kind];

    const dossier = mediaType
        ? describeFromDossier(campaignId, mediaType, mention.key)
        : null;

    return {
        kind,
        key: mention.key,
        name,
        display: mention.display,
        dossier,
        pictures: pictureOf(campaignId, kind, mention.key),
        needsAppearance: mediaType !== undefined && dossier === null,
        height: mediaType ? subjectHeight(campaignId, mediaType, mention.key) : null,
    };
}

/**
 * The one picture that stands for this subject, with the tags it carries.
 *
 * For an entity it is its reference sheet if it has one, and otherwise the
 * picture its own card shows — the accepted one, not the newest. For a faction
 * there is no card, so it is the first reference catalogued under it, which is
 * where a livery is filed.
 *
 * The tags come from the picture itself and fall back to the species default
 * only when nobody has set any. That is the whole point: what a table saved on
 * the sheet is what the scene asks the picture for.
 */
function pictureOf(
    campaignId: number,
    kind: CastKind,
    key: string,
): Array<{ id: string; roles: ReferenceRole[]; instruction: string | null }> {
    if (kind === 'faction') {
        const [livery] = referenceImageRepository.listForScope(campaignId, 'faction', key);
        return livery ? [{
            id: `reference:${livery.id}`,
            roles: parseStoredReferenceRoles(livery.roles_json, ROLES_BY_KIND.faction),
            instruction: livery.instruction ?? null,
        }] : [];
    }

    const mediaType = MEDIA_KIND[kind];
    if (!mediaType) return [];

    // `entity_media` is keyed by the internal row id for three species out of
    // four, so the public key cannot be used directly.
    const mediaKey = mediaKeyFor(campaignId, mediaType, key);
    if (!mediaKey) return [];

    // A sheet before the card's own portrait, when the subject has one. The
    // card keeps showing the portrait — this is the only caller that asks for
    // the other one, because this is the only place where a picture is being
    // handed to a model to draw the subject again from.
    const picture = entityMediaRepository.getForEntity(campaignId, mediaType, mediaKey, {
        preferSheet: true,
    });
    return picture ? [{
        id: `media:${picture.id}`,
        roles: canonicalEntityReferenceRoles(
            SUBJECT_KIND[mediaType],
            parseStoredReferenceRoles(picture.reference_roles_json, ROLES_BY_KIND[kind]),
        ),
        instruction: picture.reference_instruction ?? null,
    }] : [];
}

function mediaKeyFor(
    campaignId: number,
    mediaType: EntityMediaType,
    publicKey: string,
): string | null {
    const row = rowIdFor(campaignId, mediaType, publicKey);
    return row === null ? null : String(row);
}

function rowIdFor(campaignId: number, mediaType: EntityMediaType, shortId: string): number | null {
    if (mediaType === 'character') {
        return characterRepository.getCharacterByShortId(campaignId, shortId)?.id ?? null;
    }
    if (mediaType === 'npc') {
        return npcRepository.getNpcByShortId(campaignId, shortId)?.id ?? null;
    }
    if (mediaType === 'location') {
        return locationRepository.getAtlasEntryByShortId(campaignId, shortId)?.id ?? null;
    }
    if (mediaType === 'monster') {
        return bestiaryRepository.getMonsterByShortId(campaignId, shortId)?.id ?? null;
    }
    return artifactRepository.getArtifactByShortId(campaignId, shortId)?.id ?? null;
}

/**
 * Hands out the picture slots.
 *
 * `manual` are the references a person ticked in the panel: they are not
 * competing with the cast, they are ahead of it, and they keep their own
 * priorities. Everything the cast adds is appended after them.
 */
export function allocateCastReferences(
    cast: CastMember[],
    capabilities: ImageModelCapabilities,
    manual: ReferenceManifestEntry[],
): { references: ReferenceManifestEntry[]; contributions: CastContribution[] } {
    const chosen = [...manual];
    const taken = new Set(manual.map(entry => entry.id));
    const contributions: CastContribution[] = [];

    const identityBudget = capabilities.maxIdentityReferences;
    const objectBudget = capabilities.maxObjectReferences;
    let identityUsed = manual.filter(entry => entry.roles.some(isPersonIdentity)).length;
    let objectUsed = manual.filter(entry => entry.roles.some(isObjectIdentity)).length;

    for (const memberOfCast of order(cast)) {
        const wanted = memberOfCast.pictures.filter(picture => !taken.has(picture.id));
        const persons = wanted.filter(picture => picture.roles.some(isPersonIdentity)).length;
        const objects = wanted.filter(picture => picture.roles.some(isObjectIdentity)).length;

        // All of a look's pictures or none of them: half a look is a request
        // nobody made — the face without the costume, or the other way round.
        const room = capabilities.supportsReferences
            && wanted.length > 0
            && chosen.length + wanted.length <= capabilities.maxReferences
            && (identityBudget === null || identityUsed + persons <= identityBudget)
            && (objectBudget === null || objectUsed + objects <= objectBudget);

        if (room) {
            for (const picture of wanted) {
                taken.add(picture.id);
                chosen.push({
                    id: picture.id,
                    scope: memberOfCast.kind === 'faction' ? 'faction' : 'entity',
                    // The name is the whole point: an input the prompt can refer
                    // to by the same word the person wrote.
                    label: memberOfCast.name,
                    roles: picture.roles,
                    instruction: picture.instruction,
                    priority: chosen.length + 1,
                });
            }
            identityUsed += persons;
            objectUsed += objects;
            contributions.push({ kind: memberOfCast.kind, name: memberOfCast.name, contribution: 'image' });
            continue;
        }

        contributions.push({
            kind: memberOfCast.kind,
            name: memberOfCast.name,
            contribution: memberOfCast.dossier ? 'text' : 'name-only',
        });
    }

    return { references: chosen, contributions };
}

/** People, then objects, then places, then liveries. Stable within each group. */
function order(cast: CastMember[]): CastMember[] {
    const rank: Record<string, number> = { character: 0, npc: 0, monster: 0, artifact: 1, location: 2, faction: 3 };
    return [...cast]
        .map((member, index) => ({ member, index }))
        .sort((a, b) => (rank[a.member.kind] ?? 9) - (rank[b.member.kind] ?? 9) || a.index - b.index)
        .map(entry => entry.member);
}

const PERSON_IDENTITY_ROLES = new Set<ReferenceRole>([
    'whole_image', 'subject_identity', 'face', 'body', 'hair',
]);
const OBJECT_IDENTITY_ROLES = new Set<ReferenceRole>(['architecture', 'form']);

const isPersonIdentity = (role: ReferenceRole) => PERSON_IDENTITY_ROLES.has(role);
const isObjectIdentity = (role: ReferenceRole) => OBJECT_IDENTITY_ROLES.has(role);

/**
 * The prompt as the model reads it, and the cast block that binds each name to
 * its input picture.
 *
 * Naming the input is the difference between a scene that holds and one that
 * paints the wrong face on the wrong body: the reference contract already
 * numbers the pictures, and this is what says which number is whom.
 */
/**
 * Where each of them stands relative to the camera.
 *
 * Telling a model that a picture holds five equal subjects is telling it to draw a
 * row, and it did: five figures side by side on one plane, evenly spaced, the same
 * size, like a fighting game's roster. Saying so in general — «one near and large,
 * others further back» — broke the row but left the model to guess who was who.
 * Naming a distance for each subject is what produced the only staging worth
 * keeping: somebody huge and cut by the frame, somebody small between far columns,
 * somebody half-hidden behind what stands in the room.
 *
 * The centre goes to whoever the moment is about — the recorded staging names
 * them, and failing that it is whoever is not a player character, which in a scene
 * built from a confrontation is the one being confronted. Everyone else takes the
 * remaining distances in the order they were mentioned, so the same scene always
 * composes the same way.
 *
 * And when that staging names two of them, none of this runs: see below.
 */
function placements(
    cast: CastMember[],
    staging: string | null,
    requestedFrame: string | null = null,
    wideShot = false,
): Map<string, string> {
    // Only the figures. A place is the frame these distances are measured in, and
    // an object is not at a distance of its own: it is where the moment puts it —
    // on a table, on a belt, in a fist — which its own line already says. Handing
    // it a band made a bone flute «stand at the centre of the picture, beyond the
    // others and larger than them», which is a flute the size of a person.
    const people = cast.filter(member => member.kind !== 'location' && member.kind !== 'artifact');
    if (people.length < 2) return new Map();

    const named = staging?.toLowerCase() ?? '';
    // A recorded sentence that names two of them has already composed the picture,
    // and it did so from the transcript rather than from a template. These bands
    // cannot help it and can contradict it: the scene that exposed this asked for a
    // lantern landing on an arm, and the bands put the two subjects in different
    // depths — one at the centre «beyond the others», the other «nearest the camera,
    // turned away from us» — which is a pair that cannot touch. Same rule the shot
    // controls already follow: a record outranks a generic control.
    const inStaging = people.filter(member => named.includes(member.name.toLowerCase()));
    if (inStaging.length >= 2) return new Map();

    // The same for a request that composed the picture itself. Naming people is
    // not composing — every scene description names its cast — so this asks for
    // camera words as well: measured on a request that put the camera behind one
    // fighter with the other facing them, answered with bands that placed one «at
    // the centre, beyond the others» and the other «nearest the camera, turned
    // away from us», which is a pair that cannot touch while a blow lands.
    // ponytail: a word list, not a parse. It errs toward leaving the request
    // alone, which is the side the prompt already says is binding.
    const asked = requestedFrame?.toLowerCase() ?? '';
    const composes = /\b(camera|foreground|background|behind|in front of|nearest|closest|over the shoulder|frame)\b/
        .test(asked)
        && people.filter(member => asked.includes(member.name.toLowerCase())).length >= 2;
    if (composes) return new Map();

    const centre = inStaging[0]
        ?? people.find(member => member.kind !== 'character')
        ?? people[0];

    // Every one of these was named by a person who wants to see them in the picture,
    // so depth arranges them and never hides them. The first form of this list ended
    // in «half-hidden behind something, only part of it in view», and with five
    // subjects and four bands somebody always drew it — the last one mentioned. Twice
    // running that was the same player character, once tucked behind an altar at the
    // far end and once too small to recognise. A composition instruction had quietly
    // become an instruction to leave somebody out.
    //
    // Two things changed here after the wide-shot scenes came back as close-ups
    // with heads outside the frame. The first sentence used to end «cut by its
    // edge» unconditionally: asking for a crop is asking for a crop, and it was
    // being asked for even when the person had chosen a wide shot. And the last
    // band said «to one side», which is not a place — two subjects that both got
    // it had nowhere to be kept apart, which is where one subject's antlers end
    // up on another. Each band now names a side of its own.
    //
    // What is deliberately NOT here is a clause saying everybody must be visible
    // and recognisable. That was tried (`docs/scene-2k/README.md`): it brought a
    // lost subject back and made the action evaporate, because it argued with
    // «large and cut by the edge» instead of removing it. Remove the
    // contradiction, do not stack a rule on top of it.
    const around = [
        wideShot
            ? 'It stands nearest the camera, the largest of them in the frame and whole within it, turned away from us.'
            : 'It stands nearest the camera, large in the frame and cut by its edge, turned away from us.',
        'It stands in the middle distance to the left of the centre, nearer than it, partly crossed by what is in front of it.',
        'It stands further back than the centre and to its right, smaller in the frame but whole and unobstructed.',
        'It stands at the far left of the frame, at its own distance, clear of the others.',
    ];

    const placed = new Map<string, string>([[
        centre.name,
        'It stands at the centre of the picture, beyond the others and larger than them.',
    ]]);
    let at = 0;
    for (const member of people) {
        if (member.name === centre.name) continue;
        placed.set(member.name, around[at % around.length]);
        at += 1;
    }
    return placed;
}

/**
 * What the input picture of this subject is *for*, which is not the same question
 * for a person, a room and a sword.
 *
 * A portrait is a likeness and nothing else: the words below leave the staging to
 * the rest of the prompt, which is what they have always done. A picture of a place
 * is a likeness *and* a completed shot — somebody already chose its camera, its
 * crop and where the light falls — and saying only «this is what it looks like»
 * hands all three over with it. An object's plate is worse: it is the thing alone,
 * centred on nothing, at a size that means nothing, and a scene wants it where the
 * moment puts it — set down in the room, worn, or held in a fist mid-swing.
 *
 * So each gets its own sentence. They are the narrow half of the same rule the
 * visual reference contract states once for every input: take what the subject *is*
 * from its picture, never how that picture was framed.
 */
function pictureClause(kind: CastKind, slots: string): string {
    if (kind === 'location') {
        return `This place is shown in ${slots}. Take its architecture, materials, colours`
            + ' and the quality of its light from there, and out of them build the viewpoint'
            + ' this shot needs. It is the setting, not the frame: do not reproduce its camera,'
            + ' its crop or its composition, and do not arrange the figures on top of it as if'
            + ' it were a backdrop — they stand inside it, at the scale its architecture gives them.';
    }
    if (kind === 'artifact') {
        return `This object is shown in ${slots}, alone and presented like a museum plate.`
            + ' Take its shape, materials, ornament and wear from there, then draw it where this'
            + ' moment puts it — set down in the place, worn, carried or held — at the size and'
            + ' angle that position gives it, lit by the light of the scene. Never paste the plate'
            + ' into the picture.';
    }
    return `Its likeness is ${slots}.`;
}

export function castSection(
    cast: CastMember[],
    references: Array<Partial<Pick<ReferenceManifestEntry, 'id' | 'priority' | 'label'>>>,
    /**
     * What each of them was doing in this moment, keyed by name.
     *
     * It belongs here and not in a section of its own: «covered in blood» has to
     * sit next to the picture that says whose blood-covered face it is, or the
     * model is free to give it to somebody else in the frame.
     */
    moments: Map<string, string> = new Map(),
    /**
     * The recorded staging, when there is one, so whoever it is about takes the
     * centre — and so that a staging naming two of them can call the whole depth
     * template off. Only its words are used: no fact of it reaches the picture
     * from here, and an empty one leaves the choice to the fallback below.
     */
    staging: string | null = null,
    /**
     * What the person asked for, which is the other thing that can already have
     * composed the picture — and the one this block may never contradict.
     */
    requestedFrame: string | null = null,
    /**
     * Whether the person asked for a wide shot, which changes two things that
     * would otherwise pull the picture back into a close-up: the foreground band
     * stops asking to be cut by the frame, and the scale is anchored to the
     * picture rather than to its edges.
     */
    wideShot = false,
): string {
    if (cast.length === 0) return '';

    // How each picture is named here, derived from the same list the reference
    // contract names them by: if the two ever disagreed, the block would point a
    // name at somebody else's picture, which is worse than pointing at none.
    //
    // By label first, and that is the point rather than a nicety. This used to say
    // «See input image 1 for it», and a model handed a bare numeral beside a name
    // does what a numeral beside a name means — it drew the digits «1» and «2» into
    // the picture, next to the two subjects that had one. `NO_TEXT_RULE` already
    // forbids rendering numbers and was in the same prompt: we were handing over the
    // numeral and forbidding it in one breath, and another rule would not have
    // helped. A word cannot be mistaken for a caption the way a digit can.
    const slotOf = new Map(
        [...references]
            .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
            .map((entry, index) => [
                entry.id,
                entry.label?.trim()
                    ? `the input picture for ${entry.label.trim()}`
                    : ORDINALS[index] ?? `input picture ${index + 1}`,
            ] as const),
    );

    const placement = placements(cast, staging, requestedFrame, wideShot);
    const anyPicture = cast.some(memberOfCast => memberOfCast.pictures
        .some(picture => slotOf.has(picture.id)));

    const lines = cast.map(memberOfCast => {
        const slots = memberOfCast.pictures
            .map(picture => slotOf.get(picture.id))
            .filter((slot): slot is string => slot !== undefined);
        // The words stay, even beside a picture of the same subject.
        //
        // A portrait drops them — there the dossier and the input describe one
        // face at the same salience, and the model averages two designs of it.
        // A scene is the opposite case and was measured as one: several subjects,
        // several attachments, and nothing in the text to catch a subject whose
        // input was read loosely. With the words removed, a grey-furred minotaur
        // came back as a horned human in the same purple robe and glasses, and a
        // mycotic beast in keratin plates as a smooth black humanoid — both
        // species named in the dossier, and in nothing else the model was given.
        const words = memberOfCast.dossier
            ?? (slots.length > 0 ? '' : 'The records describe nothing of its appearance.');
        const moment = moments.get(memberOfCast.name);
        const picture = slots.length === 0
            ? 'There is no reference image for it: it must be built from these words alone.'
            // What this subject is *doing* comes first, and the picture clause is
            // told it does not govern the pose. Measured on the scene that exposed
            // it: the antagonist's own portrait shows him back-turned with a lantern
            // hanging still on its chain, the records said he was swinging it into
            // somebody's arm, and the picture came back as the portrait's pose —
            // the action was on the line, but after the input, and the input won.
            : `${pictureClause(memberOfCast.kind, slots.join(' and '))}${moment
                ? ' That picture is not this moment: it is a separate occasion, and'
                    + ' its pose, gesture and expression are none of this scene\'s business.'
                    + ' Draw this subject doing what its line says here, however differently'
                    + ' its own picture has it standing.'
                : ''}`;
        const placed = placement.get(memberOfCast.name);
        return `${memberOfCast.name} — ${words}${words && moment ? ' ' : ''}${moment ?? ''}`
            + `${words || moment ? ' ' : ''}${picture}`
            + `${placed ? ` ${placed}` : ''}`;
    });

    return [
        'CAST',
        'These are named in the description above. Each one is a distinct subject:'
            + ' do not merge two of them, and do not carry a feature from one onto another.',
        // The line the scene path was missing, and the reason three player characters
        // came back as strangers. A scene IS composed — the moment was never
        // photographed, so the staging has to be built — which is why the portrait
        // path's blanket «invent nothing» is deliberately absent here. But that
        // licence was reaching the people too: a subject with neither picture nor
        // record was handed a name and an empty description, and the model filled it
        // in, because nothing said the two halves were governed differently.
        //
        // The restraint has to end where a picture begins, and in its first form it
        // did not. An NPC whose card holds six words and whose portrait is attached
        // was told, by this very sentence, to stay plain — so the sentence argued
        // against the input beside it and the antagonist of the scene came back
        // barely drawn, while the party, whose cards are full, held. A thin line is
        // a reason to lean on the picture, never a reason to draw less.
        'The moment may be composed. The people and places named here may not:'
            + ' give each of them what is written on its line and nothing further.'
            + ' Where a line says little and names no input picture, keep that subject'
            + ' plain rather than inventing a look for it. Where a line does name an'
            + ' input picture, that picture carries the rest of that subject: draw it'
            + ' fully from there, however few words the line has. What it carries is what'
            + ' that subject is, never how its own picture happened to be framed.',
        // What «carries the rest of that subject» leaves open, and a model reads
        // as licence. Measured on a scene of two: a grey-furred minotaur with a
        // muzzle came back as a horned human wearing the same robe and glasses,
        // and a mycotic beast in keratin plates as a smooth black humanoid —
        // both drawn loosely enough to be another species, from inputs that show
        // exactly which one. Naming what a moment may and may not change is what
        // stopped it; the same request with this line drew both as themselves.
        ...(anyPicture ? ['Each subject keeps the exact anatomy of its own input picture:'
            + ' species, head shape, muzzle or face, horns, ears, fur or skin texture and'
            + ' colour, hair, eyes, markings, jewellery and garments are copied from that'
            + ' input and may not be redesigned, humanised or simplified. The moment'
            + ' changes only pose, expression, viewing angle, lighting and visible injury'
            + ' — nothing else about how a subject looks.'] : []),
        // A recorded action and a requested one describe the same instant in two
        // sets of words, and the record is the looser of the two: «tries to dodge,
        // putting the arm forward» against a request for that arm crushed flat
        // against the ribs. Without this the body follows the record and the blow
        // never lands.
        ...(moments.size > 0 ? ['Where the requested frame says what a subject is doing'
            + ' with its body, that is what it is doing: a recorded action on a line below'
            + ' describes the same instant in other words and never overrides the pose,'
            + ' contact or injury the request names.'] : []),
        ...scaleLine(cast, wideShot),
        ...lines,
    ].join('\n');
}

/**
 * How tall they are next to each other, said once, in figures.
 *
 * Every dossier already carries a height, and it reaches the model buried in a
 * clause about build — «Subject: 30, muscolosa, 2 metro, pelo grigio skin» — where
 * it reads as one adjective among four. Measured: a two-metre monk and a
 * three-metre beast came back the same size as each other and as the mushrooms
 * behind them, with both numbers in the prompt.
 *
 * Only when two of them have one, because a single height compares with nothing
 * and a scene has no ruler in it. The setting is named alongside them for the same
 * reason the numbers are: the figures were drawn at the scale of their own portrait
 * files, not at the scale of the room they stand in.
 */
function scaleLine(cast: CastMember[], wideShot: boolean): string[] {
    const measured = cast.filter(member => member.height?.trim());
    if (measured.length < 2) return [];
    const pairs = measured.map(member => `${member.name} ${member.height!.trim()}`);
    return [`Heights, to scale: ${pairs.join(', ')}. Draw them in that proportion to`
        + ' each other and to the setting around them, whatever size each one happens'
        + ' to fill in its own input picture.',
    ...heightAnchor(measured, wideShot)];
}

/**
 * The same difference again, in the one form the model actually draws.
 *
 * The figures alone do not render: «3 metres against 2» came back as two
 * subjects the same size as each other and as the mushrooms behind them, with
 * both numbers in the prompt. What renders is the ratio, and an anchor — the
 * difference measured against something already in the picture.
 *
 * And the anchor has to be two different things, which is the part that cost a
 * scene. Tying a height to the edges of the frame — «the antlers run off the top
 * edge, the other's horns reach his collarbone» — is what finally drew the duel,
 * and it *imposes a tight shot*, because it only means anything when the bodies
 * fill the frame. Asked of a wide shot it kept producing close-ups, which is the
 * opposite of what was requested. So a wide shot gets the ratio against the
 * picture instead, and the camera pushed back.
 *
 * The figures above stay: a ratio says one subject is half again the other and
 * nothing about whether both are giants, and it is the absolute size that places
 * them against a door.
 */
function heightAnchor(measured: CastMember[], wideShot: boolean): string[] {
    const metres = measured
        .map(member => ({ name: member.name, value: metresIn(member.height) }))
        .filter((entry): entry is { name: string; value: number } => entry.value !== null)
        .sort((a, b) => b.value - a.value);
    if (metres.length < 2) return [];

    const tallest = metres[0];
    const shortest = metres[metres.length - 1];
    const ratio = tallest.value / shortest.value;
    // Below this the difference is not a difference, and a sentence spent saying
    // so is a sentence taken off everything after it.
    if (ratio < 1.05) return [];
    const times = ratio.toFixed(1).replace(/\.0$/, '');

    return [wideShot
        ? `${tallest.name} is ${times} times ${shortest.name}'s height, and each of`
            + ' them stands at that size against the place around them. No figure is'
            + ' taller than a fifth of the picture, and the camera is back far enough'
            + ' to hold the whole setting.'
        : `${tallest.name} is ${times} times ${shortest.name}'s height, and the frame`
            + ` shows it: ${tallest.name} runs off the top edge, and the top of`
            + ` ${shortest.name}'s head reaches no higher than ${tallest.name}'s chest.`];
}

/** The first number in a height written by whoever runs the table, in their own language. */
function metresIn(height: string | null | undefined): number | null {
    const match = /(\d+(?:[.,]\d+)?)/.exec(height ?? '');
    if (!match) return null;
    const value = Number(match[1].replace(',', '.'));
    return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Replaces every `@display` with what the campaign calls it.
 *
 * Longest display first, so `@Kishot il Vecchio` is not eaten by `@Kishot`.
 */
export function applyMentions(text: string, replacements: Replacement[]): string {
    return [...replacements]
        .sort((a, b) => b.display.length - a.display.length)
        .reduce((out, replacement) => {
            const escaped = replacement.display.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return out.replace(new RegExp(`@${escaped}`, 'g'), replacement.text);
        }, text);
}
