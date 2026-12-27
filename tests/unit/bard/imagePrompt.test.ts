/**
 * Where the words for a portrait come from.
 *
 * The three modes differ in exactly one thing — the material — and the tests are
 * mostly about what each one is allowed to spend. `prompt` must not call a text
 * model at all: someone who wrote what they want has done the work, and billing
 * them to be paraphrased would be charging for nothing.
 */

const mockGenerateText: any = jest.fn();
jest.mock('../../../src/bard/llm/generate', () => ({
    generateText: (...args: unknown[]) => mockGenerateText(...args),
}));

const mockGetMetadataClient: any = jest.fn();
jest.mock('../../../src/bard/config', () => ({
    getMetadataClient: (...args: unknown[]) => mockGetMetadataClient(...args),
}));

const mockSearchKnowledge: any = jest.fn();
jest.mock('../../../src/bard/rag/search', () => ({
    searchKnowledge: (...args: unknown[]) => mockSearchKnowledge(...args),
}));

const mockGetNpc: any = jest.fn();
jest.mock('../../../src/db/repositories/NpcRepository', () => ({
    npcRepository: { getNpcByShortId: (...a: unknown[]) => mockGetNpc(...a) },
}));

const mockGetLocation: any = jest.fn();
jest.mock('../../../src/db/repositories/LocationRepository', () => ({
    locationRepository: { getAtlasEntryByShortId: (...a: unknown[]) => mockGetLocation(...a) },
}));

jest.mock('../../../src/db/repositories/ArtifactRepository', () => ({
    artifactRepository: { getArtifactByShortId: () => null },
}));

jest.mock('../../../src/db/repositories/CharacterRepository', () => ({
    characterRepository: {
        getUserProfile: () => ({ character_name: null }),
        getCharacterRowId: () => null,
    },
}));

jest.mock('../../../src/db/repositories/FactionRepository', () => ({
    factionRepository: { getEntityFactions: () => [] },
}));

const mockGetCampaign: any = jest.fn();
jest.mock('../../../src/db/repositories/CampaignRepository', () => ({
    campaignRepository: { getCampaignById: (...args: unknown[]) => mockGetCampaign(...args) },
}));

const mockGetProfile: any = jest.fn();
jest.mock('../../../src/db/repositories/EntityProfileRepository', () => {
    const actual = jest.requireActual('../../../src/db/repositories/EntityProfileRepository');
    return {
        // The parsers are pure and are part of what these tests exercise: a
        // stubbed parser would leave the assembly untested.
        parseAppearance: actual.parseAppearance,
        parsePersonality: actual.parsePersonality,
        entityProfileRepository: { getForEntity: (...args: unknown[]) => mockGetProfile(...args) },
    };
});

// The scope resolves the campaign's guild from the database. Nothing here is
// testing that lookup, and a real one would need a schema this suite has no use for.
jest.mock('../../../src/bard/ai/scope', () => ({
    scopeForCampaign: (campaignId: number) => ({ guildId: 'g1', campaignId }),
}));

import {
    AppearanceDossierRequiredError,
    NothingToDrawError,
    buildPortraitPrompt,
    buildSceneCorrectionPrompt,
    buildScenePrompt,
    shapeFor,
} from '../../../src/bard/imagePrompt';

const PRINCE = {
    name: 'Principe Belgarde',
    role: 'Heir to the throne',
    status: 'ALIVE',
    description: 'A haughty young noble.',
    manual_description: null,
    aliases: 'The Pale Prince',
    last_seen_location: 'The Winter Court',
};

beforeEach(() => {
    jest.clearAllMocks();
    mockGetMetadataClient.mockResolvedValue({ model: 'gemini-3-flash-preview', provider: 'gemini' });
    mockGenerateText.mockResolvedValue({
        content: 'A pale young man in a fur-lined cloak.',
        usage: { input: 400, output: 90, cached: 0 },
    });
    mockGetNpc.mockReturnValue(PRINCE);
    mockSearchKnowledge.mockResolvedValue(['He never takes off his gloves.']);
    mockGetCampaign.mockReturnValue({ id: 1, name: 'Tavolo', art_direction: null });
    // No dossier by default: these suites cover the fallback path, and the
    // assembled one has its own below.
    mockGetProfile.mockReturnValue(null);
});

/** A dossier row as the repository returns it. */
function dossier(appearance: unknown, personality?: unknown) {
    return {
        appearance_json: JSON.stringify(appearance),
        personality_text: personality ? JSON.stringify(personality) : null,
        evidence_json: '[]',
    };
}

describe('the shape a portrait is generated in', () => {
    it('follows the slot each card actually renders', () => {
        // Generating a square for a slot displayed 4:5 crops a face in half.
        expect(shapeFor('npc')).toBe('portrait');
        expect(shapeFor('character')).toBe('portrait');
        expect(shapeFor('location')).toBe('landscape');
        expect(shapeFor('artifact')).toBe('square');
    });
});

describe('drawing from the appearance dossier', () => {
    const ASTRID = {
        age_band: 'young adult',
        hair: { colour: 'white', length: 'short', style: 'swept back' },
        eyes: 'amber',
        armour: { type: 'plate cuirass', material: 'steel', finish: 'polished' },
        garments: ['a long grey gown'],
        insignia: 'the mark of the Vergini di Ferro',
        weapons: ['longsword'],
    };

    it('puts every recorded trait in the prompt, and calls no model to do it', async () => {
        mockGetProfile.mockReturnValue(dossier(ASTRID));

        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });

        // The failure this whole feature exists to end: a paragraph writer drops
        // "white" for rhythm, or supplies an eye colour nobody ever recorded.
        expect(result.prompt).toContain('white');
        expect(result.prompt).toContain('swept back');
        expect(result.prompt).toContain('amber');
        expect(result.prompt).toContain('plate cuirass');
        expect(result.prompt).toContain('the mark of the Vergini di Ferro');
        expect(result.prompt).toContain('longsword');

        expect(result.sources).toEqual(['dossier']);
        expect(result.usedTextCall).toBe(false);
        expect(mockGenerateText).not.toHaveBeenCalled();
        expect(mockSearchKnowledge).not.toHaveBeenCalled();
    });

    it('produces the same prompt twice, so a regeneration is not a re-roll', async () => {
        mockGetProfile.mockReturnValue(dossier(ASTRID));

        const first = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });
        const second = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });

        expect(second.prompt).toBe(first.prompt);
    });

    it('says nothing about a trait the campaign never recorded', async () => {
        mockGetProfile.mockReturnValue(dossier({ hair: { colour: 'white' } }));

        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });

        expect(result.prompt).toContain('white');
        expect(result.prompt).not.toMatch(/Eyes:/);
        expect(result.prompt).not.toMatch(/Carrying:/);
        // And it tells the model to leave the gap plain rather than fill it,
        // which is where an unprompted tiefling comes from.
        expect(result.prompt).toMatch(/rather than inventing/i);
    });

    it('keeps the person\'s words binding on top of the record', async () => {
        mockGetProfile.mockReturnValue(dossier(ASTRID));

        const result = await buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'astr1',
            mode: 'mixed',
            userPrompt: 'show her helmed',
        });

        expect(result.sources).toEqual(['dossier', 'user']);
        expect(result.prompt).toContain('show her helmed');
        expect(result.prompt).toContain('overrides anything above');
        expect(result.prompt.indexOf('show her helmed')).toBeGreaterThan(result.prompt.indexOf('white'));
    });

    it('shows a manner but not a whole temperament: a portrait is not a biography', async () => {
        mockGetProfile.mockReturnValue(dossier(ASTRID, {
            manner: 'stiff and formal',
            temperament: 'ruthless towards deserters',
        }));

        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });

        expect(result.prompt).toContain('stiff and formal');
        expect(result.prompt).not.toContain('deserters');
    });

    it('refuses an empty dossier instead of silently replacing identity with a sheet summary', async () => {
        mockGetProfile.mockReturnValue(dossier({}));

        await expect(buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        })).rejects.toBeInstanceOf(AppearanceDossierRequiredError);
        expect(mockGenerateText).not.toHaveBeenCalled();
    });

    it('assembles a place and an object from their own vocabulary', async () => {
        mockGetProfile.mockReturnValue(dossier({
            architecture: 'squat granite towers',
            light: 'overcast',
            notable_features: ['a frozen fountain'],
        }));

        const place = await buildPortraitPrompt({
            campaignId: 1, entityType: 'location', entityId: 'cwxpj', mode: 'auto',
        });

        expect(place.prompt).toContain('squat granite towers');
        expect(place.prompt).toContain('a frozen fountain');
        expect(place.prompt).toContain('wide shot');
    });
});

describe('the campaign\'s own art direction', () => {
    it('replaces the built-in style when the table has written one', async () => {
        mockGetCampaign.mockReturnValue({
            id: 1,
            art_direction: 'Grim charcoal sketches, heavy hatching, no colour.',
        });
        mockGetProfile.mockReturnValue(dossier({ hair: { colour: 'white' } }));

        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });

        expect(result.prompt).toContain('Grim charcoal sketches');
        expect(result.prompt).not.toContain('painterly digital illustration');
    });

    it('treats a cleared field as no preference, not as an empty instruction', async () => {
        mockGetCampaign.mockReturnValue({ id: 1, art_direction: '   ' });

        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'prompt', userPrompt: 'a knight',
        });

        expect(result.prompt).toContain('painterly digital illustration');
    });
});

describe('mode: prompt', () => {
    it('uses the person\'s words and spends nothing on rewording them', async () => {
        const result = await buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'prompt',
            userPrompt: 'an old woman with a raven on her shoulder',
        });

        expect(result.prompt).toContain('an old woman with a raven on her shoulder');
        expect(result.sources).toEqual(['user']);
        expect(result.usedTextCall).toBe(false);
        expect(result.textUsage).toBeNull();
        expect(mockGenerateText).not.toHaveBeenCalled();
        // Nor does it read the campaign, which would be work for nothing.
        expect(mockSearchKnowledge).not.toHaveBeenCalled();
    });

    it('refuses when there is nothing to work from', async () => {
        await expect(buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'prompt',
            userPrompt: '   ',
        })).rejects.toThrow();
    });
});

describe('the reference sheet', () => {
    it('is landscape whatever shape that subject\'s card is', async () => {
        // Three views side by side in a 4:5 portrait slot leaves each of them a
        // third of the pixels a face needs, which is the defect the sheet exists
        // to fix arriving by another door.
        const result = await buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'prompt',
            userPrompt: 'the fungal beast',
            shot: { framing: 'sheet' },
        });

        expect(shapeFor('npc')).toBe('portrait');
        expect(result.shape).toBe('landscape');
        expect(result.prompt).toContain('character reference sheet');
    });
});

describe('mode: auto', () => {
    it('requires an appearance dossier before any provider is called', async () => {
        await expect(buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'auto',
        })).rejects.toBeInstanceOf(AppearanceDossierRequiredError);
        expect(mockGenerateText).not.toHaveBeenCalled();
        expect(mockSearchKnowledge).not.toHaveBeenCalled();
    });

    it('assembles a dossier locally without a text-model charge', async () => {
        mockGetProfile.mockReturnValue(dossier({
            hair: { colour: 'white' },
            eyes: 'amber',
        }));
        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'auto',
        });

        expect(result.sources).toEqual(['dossier']);
        expect(result.prompt).toContain('white');
        expect(result.textUsage).toBeNull();
        expect(mockGetMetadataClient).not.toHaveBeenCalled();
        expect(mockGenerateText).not.toHaveBeenCalled();
    });
});

/**
 * A picture of the subject is a record of the subject.
 *
 * The gate used to be the dossier alone, so a table that had just handed the
 * generator two photographs of the subject — the only material anyone had for a
 * newly met NPC — got a button that would not press and no way to make it.
 */
describe('drawing from the pictures the subject was ticked in', () => {
    const IDENTITY = [{ roles: ['subject_identity' as const] }];
    const STYLE_ONLY = [{ roles: ['style' as const] }];

    it('draws when the likeness is in the inputs, without inventing a description of it', async () => {
        const result = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'auto', references: IDENTITY,
        });

        expect(result.sources).toEqual(['reference']);
        expect(result.prompt).toContain('attached input images');
        expect(result.prompt).toMatch(/rather than inventing/i);
        // Nothing about the subject is asserted here: everything it looks like
        // is in the pictures, under the contract generateImage appends.
        expect(result.usedTextCall).toBe(false);
        expect(mockGenerateText).not.toHaveBeenCalled();
        expect(mockSearchKnowledge).not.toHaveBeenCalled();
    });

    /**
     * A portrait of Astrid that mentions Dorn carries Dorn's picture too, and
     * Dorn's face is not Astrid's. Only what was ticked *for this subject*
     * settles whether its likeness is on file.
     */
    it('does not take a mentioned character\'s picture for the subject\'s own', async () => {
        await expect(buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'auto',
            references: IDENTITY,
            subjectReferences: [],
        })).rejects.toBeInstanceOf(AppearanceDossierRequiredError);
    });

    it('still refuses when the inputs say nothing about who the subject is', async () => {
        // A palette and an art style are not a likeness.
        await expect(buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'auto', references: STYLE_ONLY,
        })).rejects.toBeInstanceOf(AppearanceDossierRequiredError);
    });

    it('keeps the person\'s words binding over the inputs too', async () => {
        const result = await buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'mixed',
            userPrompt: 'show him older',
            references: IDENTITY,
        });

        expect(result.sources).toEqual(['reference', 'user']);
        // Against a picture the words are a list of changes, not a licence to
        // redraw: everything they do not name stays as the input has it.
        expect(result.prompt).toContain('preserve every visual property they do not name: show him older');
    });

    /**
     * A picture of the subject and a written description of the subject are two
     * independently phrased designs for one face, and a model handed both draws
     * the average. The picture wins: it is the thing the table actually chose.
     */
    it('drops the written dossier when a picture of the subject is attached', async () => {
        mockGetProfile.mockReturnValue(dossier({ hair: { colour: 'white' }, eyes: 'amber' }));

        const withoutReferences = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto',
        });
        const withReferences = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'astr1', mode: 'auto', references: IDENTITY,
        });

        expect(withoutReferences.sources).toEqual(['dossier']);
        expect(withoutReferences.prompt).toContain('Hair: white');
        expect(withoutReferences.prompt).not.toContain('attached input images');

        expect(withReferences.sources).toEqual(['reference']);
        expect(withReferences.prompt).toContain('attached input images');
        expect(withReferences.prompt).not.toContain('Hair: white');
    });
});

describe('mode: mixed', () => {
    it('states the person\'s words as binding over the material', async () => {
        mockGetProfile.mockReturnValue(dossier({ hair: { colour: 'white' } }));
        const result = await buildPortraitPrompt({
            campaignId: 1,
            entityType: 'npc',
            entityId: 'wkgkd',
            mode: 'mixed',
            userPrompt: 'make him much older',
        });

        expect(result.sources).toEqual(['dossier', 'user']);
        expect(result.prompt).toContain('make him much older');
        expect(result.prompt).toContain('overrides anything above');
        // Last, so the instruction it carries is the one still in view.
        expect(result.prompt.indexOf('make him much older')).toBeGreaterThan(
            result.prompt.indexOf('white'),
        );
    });
});

describe('the house style', () => {
    it('frames a place differently from a face', async () => {
        mockGetLocation.mockReturnValue({
            micro_location: 'Moonlit Library',
            macro_location: 'Winterhold',
            description: 'Shelves to the ceiling.',
            manual_description: null,
        });

        mockGetProfile.mockReturnValueOnce(dossier({ architecture: 'tower', light: 'moonlit' }));
        const place = await buildPortraitPrompt({
            campaignId: 1, entityType: 'location', entityId: 'cwxpj', mode: 'auto',
        });
        mockGetProfile.mockReturnValueOnce(dossier({ hair: { colour: 'white' } }));
        const face = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'auto',
        });

        expect(place.prompt).toContain('wide shot');
        expect(face.prompt).toContain('head and shoulders');
    });

    it('tells the model not to write on the picture, in every mode', async () => {
        // Image models like to letter things, and a portrait captioned in
        // invented runes is worse than one with no caption.
        const written = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'prompt', userPrompt: 'a knight',
        });
        mockGetProfile.mockReturnValue(dossier({ hair: { colour: 'white' } }));
        const derived = await buildPortraitPrompt({
            campaignId: 1, entityType: 'npc', entityId: 'wkgkd', mode: 'auto',
        });

        expect(written.prompt).toContain('Do not render any text');
        expect(derived.prompt).toContain('Do not render any text');
    });
});

/**
 * A picture of the campaign that belongs to no one entity.
 *
 * The difference from a portrait is what is missing: no subject, so no dossier
 * and no rule against invention. A scene *is* invention — nobody photographed
 * the moment — and the only things that must survive it are the names it points
 * at, which is why it refuses to work from nothing at all.
 */
/** Two figures with a picture each: the shape a scene of a fight actually has. */
const CAST_ASTRID = {
    kind: 'character' as const,
    key: 'astr1',
    name: 'Astrid',
    display: 'Astrid',
    dossier: 'Subject: tall.',
    pictures: [{ id: 'media:a', roles: ['subject_identity' as const], instruction: null }],
    needsAppearance: false,
};

const CAST_BRAM = {
    kind: 'npc' as const,
    key: 'bram1',
    name: 'Bram',
    display: 'Bram',
    dossier: 'Subject: a brute.',
    pictures: [{ id: 'media:b', roles: ['subject_identity' as const], instruction: null }],
    needsAppearance: false,
};

describe('buildScenePrompt', () => {
    beforeEach(() => {
        mockGetCampaign.mockReturnValue({ art_direction: null });
    });

    it('says it is a moment and not a group portrait', () => {
        // The campaign's house style is written for its gallery — this table's says
        // «soft diffuse light, quiet composure» — and it was the whole of what a scene
        // was told. Applied to a fight it is an instruction not to be dramatic, and the
        // model obeyed: five figures in a line, evenly lit, facing front.
        const prompt = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'the party fights the Pale Lady',
            shape: 'landscape',
        } as never).prompt;

        expect(prompt).toContain('stage it like a film still');
        expect(prompt).toContain('at the instant of the blow');
        // The negatives, which moved the composition where the positive form of the
        // same request had not.
        expect(prompt).toContain('NOT in a row');
    });

    it('refuses a scene with no description', () => {
        expect(() => buildScenePrompt({
            campaignId: 1,
            userPrompt: '   ',
            shape: 'landscape',
        })).toThrow(NothingToDrawError);
    });

    it('puts the campaign\'s art direction first, and never a dossier', () => {
        mockGetCampaign.mockReturnValue({ art_direction: 'Ink and wash.' });

        const brief = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'a corridor at dusk',
            shape: 'landscape',
        });

        expect(brief.prompt.startsWith('Ink and wash.')).toBe(true);
        expect(brief.prompt).toContain('a corridor at dusk');
        // No subject means nothing to be faithful to, so the rule that exists to
        // stop a model furnishing a half-described face has nothing to guard.
        expect(brief.prompt).not.toContain('Depict only what is described above');
        expect(brief.sources).toEqual(['user']);
    });

    it('keeps the shape it was asked for, rather than deriving one from a subject', () => {
        expect(buildScenePrompt({
            campaignId: 1,
            userPrompt: 'a portrait of the whole table',
            shape: 'portrait',
        }).shape).toBe('portrait');
    });

    it('calls no text model: a scene is assembled, not written', () => {
        buildScenePrompt({ campaignId: 1, userPrompt: 'a duel', shape: 'square' });
        expect(mockGenerateText).not.toHaveBeenCalled();
    });

    /*
     * The moment, when the picture is of one that happened.
     *
     * The guarantee worth pinning is the *absence*: a scene with no brief, or
     * with one that found nothing, has to build the string it built before any
     * of this existed. It is what makes a run with the records and a run without
     * comparable, and a comparison is the only way to know the reading is worth
     * what it costs.
     */
    const CAST = [{
        kind: 'npc' as const,
        key: 'astr1',
        name: 'Astrid',
        display: 'Astrid',
        dossier: 'Subject: tall.',
        pictures: [{ id: 'media:1', roles: ['subject_identity' as const], instruction: null }],
        needsAppearance: false,
    }];

    it('builds exactly the same prompt when the records were not read', () => {
        const options = {
            campaignId: 1,
            userPrompt: 'Astrid at the gate',
            shape: 'landscape' as const,
            cast: CAST,
            references: [{ id: 'media:1', priority: 1 }],
        };

        const without = buildScenePrompt(options);
        const empty = buildScenePrompt({
            ...options,
            brief: { found: false, scene: [], subjects: [], dialogue: [], notRecorded: [] },
        });

        expect(empty.prompt).toBe(without.prompt);
        expect(empty.sources).toEqual(['user', 'cast']);
    });

    it('puts the moment above the cast, and the subject\'s state on their own line', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid at the gate',
            shape: 'landscape',
            cast: CAST,
            references: [{ id: 'media:1', priority: 1 }],
            brief: {
                found: true,
                scene: [{
                    field: 'light', value: 'one lantern', evidence: 'there was one lantern',
                    source: 'transcript', session: '12', confidence: 'HIGH',
                }],
                subjects: [{
                    name: 'Astrid', field: 'state', value: 'covered in blood',
                    evidence: 'she was covered in blood', source: 'transcript',
                    session: '12', confidence: 'HIGH',
                }],
                dialogue: [],
                notRecorded: [],
            },
        });

        expect(built.prompt.indexOf('MOMENT')).toBeLessThan(built.prompt.indexOf('CAST'));
        // What was asked for is last and binding: the records above may fill in
        // what it leaves unsaid, never replace the instant it chose.
        expect(built.prompt.indexOf('CAST'))
            .toBeLessThan(built.prompt.indexOf('EXACT FRAME TO DRAW'));
        expect(built.prompt).toContain('one lantern');
        // On the subject's line, beside the picture that says whose face it is —
        // not in a section of its own, where the model could give the blood to
        // somebody else in the frame. And *before* the picture clause: an input is
        // a separate occasion, and a portrait's own pose used to arrive last and win.
        expect(built.prompt).toContain('Astrid — Subject: tall. in this moment: covered in blood.'
            + ' Its likeness is the first input picture. That picture is not this moment:');
        expect(built.sources).toEqual(['user', 'cast', 'records']);
    });

    /*
     * Three things the picture that prompted all this got wrong, each now a line
     * in the prompt rather than a hope about it.
     */
    it('keeps a name that is nobody in the cast out of the picture', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid is struck down',
            shape: 'landscape',
            cast: [CAST_ASTRID],
            brief: {
                found: true,
                // The master's own sentence, addressed to a player at the table.
                // «Tommy» has no sheet, no portrait and no line in the cast, and
                // the model drew him a figure of his own.
                scene: [{
                    field: 'staging', value: 'Astrid falls, in view of Tommy',
                    evidence: 'vedi Astrid che è a terra davanti a te',
                    source: 'transcript', session: '20', confidence: 'HIGH',
                }],
                subjects: [],
                dialogue: [],
                notRecorded: [],
            },
        });

        expect(built.prompt).toContain('The only people in this picture are Astrid.');
    });

    it('leaves the composition to a recorded staging that names two subjects', () => {
        const staged = (staging: string) => buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram',
            shape: 'landscape',
            cast: [CAST_ASTRID, CAST_BRAM],
            brief: {
                found: true,
                scene: [{
                    field: 'staging', value: staging, evidence: staging,
                    source: 'transcript', session: '20', confidence: 'HIGH',
                }],
                subjects: [],
                dialogue: [],
                notRecorded: [],
            },
        });

        // Two named: the transcript has already put them where they are, and the
        // depth bands would put them at distances that cannot touch.
        expect(staged('Bram strikes Astrid').prompt)
            .not.toContain('It stands nearest the camera');
        // One named: nothing composed anything, so the template still does.
        expect(staged('Bram raises a lantern').prompt)
            .toContain('It stands nearest the camera');
    });

    /**
     * The same rule for the request, which composes more often than any record.
     *
     * Measured: a description that put the camera behind one fighter with the
     * other facing them came back with bands placing one «at the centre, beyond
     * the others» and the other «nearest the camera, turned away from us» — a
     * pair that cannot touch, in a prompt about a blow landing.
     */
    /**
     * Measured twice on one production scene: a request for a subject's back in
     * the foreground came back as a back the model invented, once smooth and
     * green-veined and once a suit of plate armour, while the same prompt with
     * these two sentences kept the subject. The binding block has to say what it
     * is not choosing, and the operation has to be stated before the scenario —
     * which is also what Google's guidance for this model asks for.
     */
    it('says up front what the attached pictures are for, and again where it binds', () => {
        const withPictures = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid at the gate',
            shape: 'landscape',
            cast: CAST,
            references: [{ id: 'media:1', priority: 1 }],
        });

        expect(withPictures.prompt.startsWith('Draw one new illustration')).toBe(true);
        expect(withPictures.prompt).toContain('It does not choose what anybody looks like');
        // And after the request, so the last word on identity is not the request.
        expect(withPictures.prompt.indexOf('It does not choose what anybody looks like'))
            .toBeGreaterThan(withPictures.prompt.indexOf('Astrid at the gate'));

        // Nothing attached: there is no picture for either sentence to point at.
        const wordsOnly = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid at the gate',
            shape: 'landscape',
            cast: CAST,
        });
        expect(wordsOnly.prompt).not.toContain('Draw one new illustration');
        expect(wordsOnly.prompt).not.toContain('It does not choose what anybody looks like');
    });

    it('leaves the composition to a request that framed it', () => {
        const composed = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Camera behind Bram, whose back fills the foreground. Astrid faces him.',
            shape: 'landscape',
            cast: [CAST_ASTRID, CAST_BRAM],
        });
        expect(composed.prompt).not.toContain('It stands nearest the camera');

        // Naming them is not composing: every scene description names its cast.
        const listed = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram at the gate',
            shape: 'landscape',
            cast: [CAST_ASTRID, CAST_BRAM],
        });
        expect(listed.prompt).toContain('It stands nearest the camera');
    });

    it('says how tall they are next to each other when the records know', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram',
            shape: 'landscape',
            cast: [
                { ...CAST_ASTRID, height: '2 m' },
                { ...CAST_BRAM, height: '3 m' },
            ],
        });

        expect(built.prompt).toContain('Heights, to scale: Astrid 2 m, Bram 3 m.');
        // The figures alone did not render — two subjects came back the same size
        // as each other with both numbers in the prompt. The ratio does, and it
        // needs something already in the picture to be measured against.
        expect(built.prompt).toContain("Bram is 1.5 times Astrid's height");
    });

    it('anchors that difference to the frame when the shot is close, and to the picture when it is wide', () => {
        const cast = [{ ...CAST_ASTRID, height: '2 m' }, { ...CAST_BRAM, height: '3 m' }];

        const close = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram',
            shape: 'landscape',
            cast,
        });
        expect(close.prompt).toContain('runs off the top edge');

        // Tying a height to the edges of the frame is what drew the duel, and it
        // imposes a tight shot: asked of a wide one it kept answering with
        // close-ups, which is the opposite of what was requested.
        const wide = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram',
            shape: 'landscape',
            shot: { framing: 'wide' },
            cast,
        });
        expect(wide.prompt).not.toContain('runs off the top edge');
        expect(wide.prompt).toContain('taller than a fifth of the picture');
    });

    it('stops asking for a cropped foreground when a wide shot was chosen', () => {
        const cast = [CAST_ASTRID, CAST_BRAM];

        const close = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram at the gate',
            shape: 'landscape',
            cast,
        });
        expect(close.prompt).toContain('cut by its edge');
        expect(close.prompt).toContain('NOT all the same size');

        // Both of those are instructions to compose tight, and they were being
        // issued whatever the person had chosen. Nothing in the prompt was on the
        // side of the shot that had actually been asked for.
        const wide = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid and Bram at the gate',
            shape: 'landscape',
            shot: { framing: 'wide' },
            cast,
        });
        expect(wide.prompt).not.toContain('cut by its edge');
        expect(wide.prompt).not.toContain('NOT all the same size');
        expect(wide.prompt).toContain('stands whole inside the frame');
        // The pair that was measured to work survives into the wide form.
        expect(wide.prompt).toContain('NOT in a row');
    });

    it('draws one room, and it is the one the description pointed at', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid in the cavern',
            shape: 'landscape',
            cast: [CAST_ASTRID, {
                kind: 'location' as const,
                key: 'cave1',
                name: 'The cavern',
                display: 'The_cavern',
                dossier: 'Place: an underground river.',
                pictures: [],
                needsAppearance: false,
            }],
            brief: {
                found: true,
                // The reading found the moment in a different building, and both
                // descriptions used to reach one prompt. The giant mushrooms of the
                // scene that exposed this are written in this very sentence.
                scene: [{
                    field: 'setting',
                    value: 'A hospital with giant mushrooms erupting from a central pit',
                    evidence: 'un complesso ospedaliero',
                    source: 'history', session: '20', confidence: 'HIGH',
                }],
                subjects: [],
                dialogue: [],
                notRecorded: ['This did not happen in the cavern but at the hospital.'],
            },
        });

        expect(built.prompt).not.toContain('giant mushrooms');
        expect(built.prompt).toContain('an underground river');
    });

    it('never invents scene lighting or background when those controls were left empty', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid in an operating room lit by blue spores',
            shape: 'landscape',
        });

        expect(built.prompt).not.toContain('Framing:');
        expect(built.prompt).not.toContain('Lighting: open daylight');
        expect(built.prompt).not.toContain('Background: the place this belongs to');
    });

    it('keeps scene lighting and background when the person selected them', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid at the gate',
            shape: 'landscape',
            shot: { light: 'night', background: 'dark' },
        });

        expect(built.prompt).toContain('Lighting: night');
        expect(built.prompt).toContain('Background: a plain dark ground');
    });

    it('keeps a light the person chose even when the records describe another', () => {
        const built = buildScenePrompt({
            campaignId: 1,
            userPrompt: 'Astrid in the hospital',
            shape: 'landscape',
            shot: { framing: 'detail', light: 'daylight', background: 'light' },
            cast: [{
                kind: 'location',
                key: 'hospital',
                name: 'The hospital',
                display: 'The_hospital',
                dossier: 'Place: sterile operating room. Light and weather: blue luminescence.',
                pictures: [],
                needsAppearance: false,
            }],
            brief: {
                found: true,
                scene: [{
                    field: 'setting', value: 'a sterile operating room', evidence: 'operating room',
                    source: 'transcript', session: '18', confidence: 'HIGH',
                }],
                subjects: [], dialogue: [], notRecorded: [],
            },
        });

        // The records still reach the model on the location's own line, but a
        // control the person selected is part of the frame they asked for, and
        // the frame they asked for is the binding half of the prompt.
        expect(built.prompt).toContain('Light and weather: blue luminescence');
        expect(built.prompt).toContain('Framing: a close view');
        expect(built.prompt).toContain('Lighting: open daylight');
        expect(built.prompt.indexOf('Lighting: open daylight'))
            .toBeGreaterThan(built.prompt.indexOf('EXACT FRAME TO DRAW'));
    });
});

/**
 * «This, except that.»
 *
 * A scene prompt is long because a scene has to be built from nothing. A picture
 * that already exists needs none of it, and every one of those sentences would be
 * a second opinion about a composition the person has already accepted — which is
 * a redraw, not a correction.
 */
describe('buildSceneCorrectionPrompt', () => {
    beforeEach(() => {
        mockGetCampaign.mockReturnValue({ art_direction: null });
    });

    it('asks for one change and says nothing about how to build a scene', () => {
        const built = buildSceneCorrectionPrompt({
            campaignId: 1,
            shape: 'landscape',
            correction: 'the lantern must be striking her arm',
        });

        expect(built.prompt).toContain('the lantern must be striking her arm');
        expect(built.prompt).toContain('one change and no others');
        // None of the scene machinery: no direction, no cast, no moment.
        expect(built.prompt).not.toContain('stage it like a film still');
        expect(built.prompt).not.toContain('CAST');
        expect(built.prompt).not.toContain('MOMENT');
        expect(built.sources).toEqual(['user', 'reference']);
        expect(built.usedTextCall).toBe(false);
    });

    it('refuses a correction that says nothing', () => {
        expect(() => buildSceneCorrectionPrompt({
            campaignId: 1,
            shape: 'landscape',
            correction: '   ',
        })).toThrow(NothingToDrawError);
    });
});
