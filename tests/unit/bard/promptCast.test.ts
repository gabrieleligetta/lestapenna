/**
 * Who a description names, and which of them gets a picture.
 *
 * The interesting half of this feature is not resolving the names — that is a
 * lookup — it is the arithmetic afterwards. Every model has a ceiling on how
 * many inputs it takes and a lower one on how many may carry a likeness, and a
 * party of five plus the artefact plus the room is exactly the shape that runs
 * into both. What must never happen is a slot being dropped in silence: the
 * person is about to pay, and what reached the model as words rather than as a
 * picture is the difference they would otherwise only see in the result.
 */

jest.mock('../../../src/db/repositories/EntityMediaRepository', () => ({
    entityMediaRepository: {
        getForEntity: (_c: number, type: string, key: string) =>
            (HAS_PICTURE.has(`${type}:${key}`)
                ? {
                    id: `pic-${type}-${key}`,
                    reference_roles_json: SAVED_TAGS.get(`${type}:${key}`)?.roles ?? null,
                    reference_instruction: SAVED_TAGS.get(`${type}:${key}`)?.instruction ?? null,
                }
                : null),
        getForEntities: () => new Map(),
    },
}));

jest.mock('../../../src/db/repositories/ReferenceImageRepository', () => ({
    referenceImageRepository: {
        listForScope: (_c: number, scope: string, key: string) =>
            (scope === 'faction' && key === 'fac01' ? [{ id: 'livery-1' }] : []),
    },
}));

jest.mock('../../../src/db/repositories/CharacterRepository', () => ({
    characterRepository: {
        getPartyRoster: () => PARTY,
        getCampaignCharacters: () => PARTY,
        getCharacterByShortId: (_c: number, shortId: string) =>
            PARTY.find(member => member.short_id === shortId) ?? null,
    },
}));

jest.mock('../../../src/db/repositories/NpcRepository', () => ({
    npcRepository: {
        getNpcByShortId: (_c: number, shortId: string) => ({ id: 900, short_id: shortId }),
        listNpcs: () => [],
    },
}));

jest.mock('../../../src/db/repositories/LocationRepository', () => ({
    locationRepository: {
        getAtlasEntryByShortId: (_c: number, shortId: string) => ({ id: 700, short_id: shortId }),
        listAtlasEntries: () => [],
    },
}));

jest.mock('../../../src/db/repositories/ArtifactRepository', () => ({
    artifactRepository: {
        getArtifactByShortId: (_c: number, shortId: string) => ({ id: 500, short_id: shortId }),
        listArtifacts: () => [],
    },
}));

jest.mock('../../../src/db/repositories/FactionRepository', () => ({
    factionRepository: {
        getPartyFaction: () => ({ name: 'The Company', short_id: 'party1' }),
        listFactions: () => [],
    },
}));

jest.mock('../../../src/db/repositories/EntityProfileRepository', () => ({
    entityProfileRepository: { listAnalysed: () => new Map() },
}));

jest.mock('../../../src/db/repositories/ReferencePresetRepository', () => ({
    referencePresetRepository: {
        getById: (_c: number, id: string) => (LOOKS.get(id) ?? null),
        listForEntities: () => [...LOOKS.values()],
    },
}));

jest.mock('../../../src/bard/entityFacts', () => ({
    SUBJECT_KIND: {
        npc: 'person',
        character: 'person',
        location: 'place',
        artifact: 'object',
        monster: 'person',
    },
    describeFromDossier: (_c: number, type: string, key: string) =>
        (DOSSIERS.get(`${type}:${key}`) ?? null),
    subjectFacts: (_c: number, _type: string, key: string) =>
        ({ name: key === 'astr1' ? 'Astrid' : 'Someone', kind: 'person', facts: [], factions: [] }),
    subjectHeight: (_c: number, type: string, key: string) =>
        (HEIGHTS.get(`${type}:${key}`) ?? null),
}));

/** Recorded heights, keyed the way `entity_profile` addresses a subject. */
const HEIGHTS = new Map<string, string>();

const mockFindOption: any = jest.fn();
jest.mock('../../../src/bard/promptMentions', () => ({
    ...jest.requireActual('../../../src/bard/promptMentions'),
    findMentionOption: (...args: unknown[]) => mockFindOption(...args),
}));

import {
    allocateCastReferences,
    applyMentions,
    castSection,
    resolveCast,
    MentionError,
    type CastMember,
} from '../../../src/bard/promptCast';
import { imageModelCapabilities } from '../../../src/bard/imageReferences';

/**
 * A character carries two identifiers and they are not interchangeable: the
 * short id is public (the mention, the dossier, a saved look) and the row is
 * what the pictures are filed under. The fixtures below keep them different on
 * purpose — when they were the same string, a cast built from `@party` and one
 * built from `@Astrid` could disagree without any test noticing.
 */
const PARTY = [
    { id: 101, short_id: 'astr1', user_id: 'u1', character_name: 'Astrid', class: 'Ranger' },
    { id: 102, short_id: 'dorn1', user_id: 'u2', character_name: 'Dorn', class: 'Fighter' },
    { id: 103, short_id: 'ilka1', user_id: 'u3', character_name: 'Ilka', class: 'Wizard' },
    { id: 104, short_id: 'maro1', user_id: 'u4', character_name: 'Maro', class: 'Cleric' },
    { id: 105, short_id: 'vela1', user_id: 'u5', character_name: 'Vela', class: 'Rogue' },
    // The roster carries them — it is the campaign's list of people, and the
    // party page shows them — and a picture of the party is not one of them.
    { id: 109, short_id: 'gabr1', user_id: 'u9', character_name: 'Gabriele', class: 'Dungeon Master' },
];

/**
 * Tags a table saved on a picture's own sheet, keyed like `HAS_PICTURE`.
 *
 * Empty by default, so every other case here still exercises the species
 * fallback — which is what an untagged picture must keep getting.
 */
const SAVED_TAGS = new Map<string, { roles: string | null; instruction: string | null }>();

// Keyed by the media key — the row, for every species.
const HAS_PICTURE = new Set([
    'character:101', 'character:102', 'character:103', 'character:104', 'character:105',
    'artifact:500', 'location:700',
]);

/** One saved arrangement of pictures for Astrid: her, in different clothes. */
const LOOKS = new Map([['look-pj', {
    id: 'look-pj',
    name: 'in pigiama',
    entity_type: 'character',
    entity_key: 'astr1',
    entries_json: JSON.stringify([
        { id: 'reference:pj-face', roles: ['face'], instruction: null, priority: 1 },
        { id: 'reference:pj-cloth', roles: ['clothing'], instruction: 'striped', priority: 2 },
    ]),
}]]);

const DOSSIERS = new Map([
    ['character:astr1', 'Subject: tall.'],
    ['artifact:kish1', 'Object: a bone flute.'],
    ['location:nos01', 'Place: a ruined ward.'],
]);

beforeEach(() => {
    mockFindOption.mockImplementation((_c: number, kind: string, key: string) => ({
        kind,
        key,
        name: kind === 'artifact' ? 'Kishot' : kind === 'location' ? 'Nosocomio' : 'Someone',
        has_image: true,
        has_dossier: true,
    }));
});

const MENTIONS = [
    { kind: 'party' as const, key: '', display: 'party' },
    { kind: 'artifact' as const, key: 'kish1', display: 'Kishot' },
    { kind: 'location' as const, key: 'nos01', display: 'Nosocomio' },
];

describe('resolveCast', () => {
    it('expands the party into the people sitting at the table, not the one running it', () => {
        const { members } = resolveCast(1, MENTIONS);

        expect(members.filter(member => member.kind === 'character').map(m => m.name))
            .toEqual(['Astrid', 'Dorn', 'Ilka', 'Maro', 'Vela']);
        expect(members).toHaveLength(7);
    });

    it('reads @party back as the roster, not as the word', () => {
        const { replacements } = resolveCast(1, MENTIONS);
        const party = replacements.find(entry => entry.display === 'party');

        expect(party?.text).toBe('Astrid, Dorn, Ilka, Maro and Vela');
    });

    it('never seats the same character twice', () => {
        const { members } = resolveCast(1, [
            ...MENTIONS,
            { kind: 'character' as const, key: 'u1', display: 'Astrid' },
        ]);

        expect(members.filter(member => member.key === 'u1')).toHaveLength(1);
    });

    it('refuses a prompt that names more than it can carry', () => {
        const many = Array.from({ length: 9 }, (_, index) => ({
            kind: 'npc' as const, key: `n${index}`, display: `N${index}`,
        }));

        expect(() => resolveCast(1, many)).toThrow(MentionError);
    });

    it('drops a mention of something deleted since it was typed', () => {
        mockFindOption.mockReturnValue(null);

        expect(resolveCast(1, [{ kind: 'npc', key: 'gone', display: 'Gone' }]).members).toEqual([]);
    });

    /**
     * A room's likeness is what it is built of, never the frame it was drawn in.
     *
     * `subject_identity` is the default tag every entity picture is saved with,
     * and on a face it is right. On a 16:9 view of a place it claims the camera
     * and the crop too, and a model told to preserve the appearance of that input
     * edits the input: measured in production, a scene of three NPCs in an
     * established location came back as that location's own reference with the
     * three portraits composited onto it at the scale of their own files.
     */
    it('does not let a place or an object claim the whole frame of its own picture', () => {
        SAVED_TAGS.set('location:700', { roles: '["subject_identity"]', instruction: null });
        SAVED_TAGS.set('artifact:500', { roles: '["whole_image"]', instruction: null });
        try {
            const { members } = resolveCast(1, MENTIONS);
            const place = members.find(member => member.kind === 'location')!;
            const object = members.find(member => member.kind === 'artifact')!;

            expect(place.pictures[0].roles).toEqual(['architecture', 'materials', 'landscape']);
            expect(object.pictures[0].roles).toEqual(['form', 'materials', 'ornament', 'wear']);
        } finally {
            SAVED_TAGS.clear();
        }
    });

    it('gives every entity picture the whole identity of its kind, keeping extra saved tags', () => {
        SAVED_TAGS.set('character:101', { roles: '["subject_identity","hair"]', instruction: null });
        SAVED_TAGS.set('location:700', { roles: '["subject_identity","palette"]', instruction: null });
        try {
            const { members } = resolveCast(1, MENTIONS);

            expect(members.find(member => member.name === 'Astrid')!.pictures[0].roles)
                .toEqual(['subject_identity', 'face', 'body', 'hair', 'clothing', 'armor_equipment']);
            // A place keeps the palette the table added, and its identity is
            // still translated out of the frame it was photographed in.
            expect(members.find(member => member.kind === 'location')!.pictures[0].roles)
                .toEqual(['architecture', 'materials', 'landscape', 'palette']);
        } finally {
            SAVED_TAGS.clear();
        }
    });
});

describe('allocateCastReferences', () => {
    const cast = (): CastMember[] => resolveCast(1, MENTIONS).members;

    it('gives the whole cast a picture on a model that takes fourteen inputs', () => {
        const { references, contributions } = allocateCastReferences(
            cast(),
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        expect(references).toHaveLength(7);
        expect(contributions.every(entry => entry.contribution === 'image')).toBe(true);
        // Five likenesses and one object, which is exactly this model's budget,
        // and the room is a background rather than a sixth identity.
        expect(references.filter(entry => entry.roles.includes('subject_identity'))).toHaveLength(5);
    });

    it('asks a portrait for its subject\'s whole identity, and keeps the saved note', () => {
        // Measured on production: a scene attached the cast's own portraits and
        // still lost every face, because each one was asked for
        // `subject_identity` alone — so the contract forbade copying the hair
        // and the clothes, and a sentence in the description took both.
        SAVED_TAGS.set('character:101', {
            roles: JSON.stringify(['subject_identity', 'hair', 'clothing']),
            instruction: 'Keep the gold trim.',
        });
        try {
            const { references } = allocateCastReferences(
                cast(),
                imageModelCapabilities('gemini', 'gemini-3-pro-image'),
                [],
            );
            const astrid = references.find(entry => entry.id === 'media:pic-character-101')!;

            const identity = ['subject_identity', 'face', 'body', 'hair', 'clothing', 'armor_equipment'];

            expect(astrid.roles).toEqual(identity);
            expect(astrid.instruction).toBe('Keep the gold trim.');
            // An entity picture is a complete record of its subject, so an
            // untagged portrait carries exactly as much as a tagged one.
            expect(references.find(entry => entry.id === 'media:pic-character-102')!.roles)
                .toEqual(identity);
        } finally {
            SAVED_TAGS.clear();
        }
    });

    it('spends the slots on people first when the model has three', () => {
        const { references, contributions } = allocateCastReferences(
            cast(),
            imageModelCapabilities('gemini', 'gemini-2.5-flash-image'),
            [],
        );

        expect(references).toHaveLength(3);
        expect(contributions.filter(entry => entry.contribution === 'image').map(e => e.name))
            .toEqual(['Astrid', 'Dorn', 'Ilka']);
        // Nothing is dropped in silence: the four who missed out are reported,
        // and the artefact and the room still carry their recorded description.
        expect(contributions.filter(entry => entry.contribution !== 'image')).toHaveLength(4);
    });

    it('says name-only for a subject nobody has ever described', () => {
        const { contributions } = allocateCastReferences(
            cast(),
            imageModelCapabilities('gemini', 'gemini-2.5-flash-image'),
            [],
        );

        // Dorn has a picture but no dossier, and misses the slots: he reaches
        // the model as a name, which is the honest thing to say about him.
        const missed = contributions.filter(entry => entry.contribution === 'name-only');
        expect(missed.map(entry => entry.name)).toContain('Maro');
    });

    it('never evicts a reference a person ticked by hand', () => {
        const manual = [{
            id: 'media:chosen',
            scope: 'entity' as const,
            label: 'the accepted portrait',
            roles: ['subject_identity' as const],
            instruction: null,
            priority: 1,
        }];

        const { references } = allocateCastReferences(
            cast(),
            imageModelCapabilities('gemini', 'gemini-2.5-flash-image'),
            manual,
        );

        expect(references[0]?.id).toBe('media:chosen');
        expect(references).toHaveLength(3);
    });

    it('gives every input the name of who it is', () => {
        const { references } = allocateCastReferences(
            cast(),
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        expect(references.map(entry => entry.label)).toContain('Kishot');
        expect(references.map(entry => entry.label)).toContain('Nosocomio');
    });
});

describe('castSection', () => {
    it('points each name at the input picture that is it', () => {
        const members = resolveCast(1, MENTIONS).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        const block = castSection(members, references);
        const kishot = block.split('\n').find(line => line.startsWith('Kishot'));

        // Words and picture both, in a scene: the input carries the likeness and
        // the line names what the thing is, which is what stops a subject drawn
        // loosely from its input coming back as another species entirely.
        expect(kishot).toContain('Object: a bone flute.');
        // Named, never numbered: a bare digit beside a name is a caption, and the
        // model drew «1» and «2» into a production picture when it got one.
        expect(kishot).toContain('the input picture for Kishot');
        expect(kishot).not.toMatch(/input image \d/);
    });

    /**
     * Both lines were measured on one scene of two subjects: a grey-furred
     * minotaur drawn as a horned human in the same robe, and a request for an arm
     * crushed flat against the ribs answered with the recorded «tries to dodge,
     * arm forward». Each is stated only where it can bite.
     */
    it('says what a moment may change, and only where that means something', () => {
        const members = resolveCast(1, MENTIONS).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        const withPictures = castSection(members, references);
        expect(withPictures).toContain('keeps the exact anatomy of its own input picture');
        // No moment, so nothing can be competing with a requested one.
        expect(withPictures).not.toContain('never overrides the pose');

        const withMoment = castSection(
            members,
            references,
            new Map([['Astrid', 'in this moment: covered in blood.']]),
        );
        expect(withMoment).toContain('never overrides the pose');

        // No input at all: there is no anatomy to copy from.
        expect(castSection(members, [])).not.toContain('keeps the exact anatomy');
    });

    it('tells the model to draw from words alone when there is no picture', () => {
        const members = resolveCast(1, MENTIONS).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-2.5-flash-image'),
            [],
        );

        const block = castSection(members, references);
        expect(block).toContain('no reference image for it');
    });

    it('lets a picture answer for a subject whose record is thin', () => {
        // The restraint that keeps an undescribed subject plain has to end where a
        // picture begins. Measured on production: an NPC with six words on her card
        // and her portrait attached came back barely drawn, because this block told
        // the model to keep a thin line plain and said nothing about the input
        // sitting beside it. A short line is a reason to lean on the picture.
        const members = resolveCast(1, MENTIONS).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        const block = castSection(members, references);
        expect(block).toContain('says little and names no input picture');
        expect(block).toContain('that picture carries the rest of that subject');
    });

    it('gives each subject its own distance from the camera', () => {
        // Told it holds five equal subjects, the model draws a row — five figures
        // side by side on one plane, evenly spaced, the same size. Saying «one near,
        // others further back» broke the row but left it guessing who was who; a
        // distance named per subject is what produced the only staging worth keeping.
        const members = resolveCast(1, MENTIONS).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        const block = castSection(members, references, new Map(), null);
        const placed = [...block.matchAll(/It stands ([a-z]+)/g)].map(match => match[1]);

        // Figures only: a place is the frame, and an object is wherever the moment
        // puts it rather than in a depth band of its own.
        expect(placed.length).toBe(members.filter(m =>
            m.kind !== 'location' && m.kind !== 'artifact').length);
        expect(new Set(placed).size).toBeGreaterThan(1);
    });

    it('gives each of them a place of its own, not just a distance', () => {
        // «To one side of the centre» is not a place: two subjects that both got
        // it had nowhere to be kept apart, and that is where one subject's antlers
        // end up on another — the way scenes of more than two fail.
        const members = resolveCast(1, MENTIONS).members;
        const block = castSection(members, [], new Map(), null);
        const placed = [...block.matchAll(/It stands [^\n]+/g)].map(match => match[0]);

        expect(placed.length).toBeGreaterThan(2);
        expect(new Set(placed).size).toBe(placed.length);
    });

    it('stops asking for a foreground cropped by the frame when the shot is wide', () => {
        const members = resolveCast(1, MENTIONS).members;

        const close = castSection(members, [], new Map(), null, null, false);
        expect(close).toContain('cut by its edge');

        const wide = castSection(members, [], new Map(), null, null, true);
        expect(wide).not.toContain('cut by its edge');
        expect(wide).toContain('whole within it');
    });

    it('never places a named subject out of sight', () => {
        // Five subjects and four bands meant somebody always drew the one that said
        // «half-hidden, only part of it in view», and it was the last one mentioned:
        // twice running a player character ended up behind the scenery, once too small
        // to recognise. Somebody asked for each of these people by name.
        const members = resolveCast(1, MENTIONS).members;
        const block = castSection(members, [], new Map(), null);

        expect(block).not.toContain('half-hidden');
        expect(block).not.toContain('only part of it in view');
    });

    it('puts whoever the moment is about at the centre', () => {
        const members = resolveCast(1, MENTIONS).members;
        const subject = members.find(member => member.kind !== 'location')!;

        const block = castSection(members, [], new Map(), `${subject.name} solleva la spada`);
        const line = block.split('\n').find(row => row.startsWith(`${subject.name} —`))!;

        expect(line).toContain('at the centre of the picture');
    });

    it('is nothing at all when nobody was named', () => {
        expect(castSection([], [])).toBe('');
    });
});

describe('applyMentions', () => {
    it('puts the campaign\'s own names into the person\'s words', () => {
        const { replacements } = resolveCast(1, MENTIONS);

        expect(applyMentions('@party finds @Kishot in the @Nosocomio', replacements))
            .toBe('Astrid, Dorn, Ilka, Maro and Vela finds Kishot in the Nosocomio');
    });

    it('does not let a shorter name eat a longer one', () => {
        const replacements = [
            { display: 'Kishot', text: 'Kishot' },
            { display: 'Kishot il Vecchio', text: 'Kishot the Elder' },
        ];

        expect(applyMentions('@Kishot il Vecchio', replacements)).toBe('Kishot the Elder');
    });
});

/**
 * A look is the same subject wearing different pictures.
 *
 * It is what makes «Astrid» and «Astrid in her pyjamas» two requests rather than
 * one request with a sentence bolted on: the second must *not* also carry the
 * portrait from her sheet, or the model averages the two and paints neither.
 */
describe('looks', () => {
    const mention = { kind: 'look' as const, key: 'look-pj', display: 'Astrid_in_pigiama' };

    it('resolves to its subject, carrying the pictures the look catalogues', () => {
        const { members } = resolveCast(1, [mention]);

        expect(members).toHaveLength(1);
        expect(members[0].kind).toBe('character');
        expect(members[0].name).toBe('Astrid');
        expect(members[0].pictures.map(picture => picture.id))
            .toEqual(['reference:pj-face', 'reference:pj-cloth']);
    });

    it('replaces the subject\'s own portrait rather than adding to it', () => {
        const { members } = resolveCast(1, [mention]);

        expect(members[0].pictures.map(picture => picture.id))
            .not.toContain('media:pic-character-101');
    });

    it('keeps each picture\'s own job and note', () => {
        const { references } = allocateCastReferences(
            resolveCast(1, [mention]).members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        expect(references.map(entry => entry.roles)).toEqual([
            ['subject_identity', 'face', 'body', 'hair', 'clothing', 'armor_equipment'],
            ['subject_identity', 'face', 'body', 'hair', 'clothing', 'armor_equipment'],
        ]);
        expect(references[1].instruction).toBe('striped');
        // Both inputs answer to the same name, which is what lets the cast block
        // say «see input images 1 and 2 for her».
        expect(references.every(entry => entry.label === 'Astrid')).toBe(true);
    });

    it('takes all of a look or none of it', () => {
        // A model with room for one input cannot take a two-picture look: half a
        // look is a request nobody made.
        const { references, contributions } = allocateCastReferences(
            resolveCast(1, [mention]).members,
            { ...imageModelCapabilities('gemini', 'gemini-3-pro-image'), maxReferences: 1 },
            [],
        );

        expect(references).toHaveLength(0);
        expect(contributions[0].contribution).not.toBe('image');
    });

    it('points the cast block at both of its inputs', () => {
        const members = resolveCast(1, [mention]).members;
        const { references } = allocateCastReferences(
            members,
            imageModelCapabilities('gemini', 'gemini-3-pro-image'),
            [],
        );

        const block = castSection(members, references);
        expect(block).toContain('Its likeness is the');
        expect(block).not.toMatch(/input images \d/);
    });
});
