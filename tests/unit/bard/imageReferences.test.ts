import {
    MAX_REFERENCE_LABEL_CHARS,
    REFERENCE_ROLES,
    REFERENCE_ROLES_BY_KIND,
    ReferenceContractError,
    buildVisualReferenceContract,
    personIdentityCount,
    referenceLeadIn,
    imageModelCapabilities,
    normalizeReferenceLabel,
    normalizeReferenceRoles,
    normalizeReferenceSelections,
    validateReferenceCapabilities,
    type ReferenceManifestEntry,
} from '../../../src/bard/imageReferences';

const manifest = (roles: ReferenceManifestEntry['roles'], priority = 1): ReferenceManifestEntry => ({
    id: `media:${priority}`,
    scope: 'entity',
    label: `reference ${priority}`,
    roles,
    instruction: priority === 1 ? 'Keep the clothes, but make them white.' : null,
    priority,
});

describe('provider-neutral visual reference contract', () => {
    test('one image can carry several independent tags', () => {
        expect(normalizeReferenceRoles(['face', 'hair', 'clothing', 'face']))
            .toEqual(['face', 'hair', 'clothing']);
    });

    test('whole_image is deliberately exclusive', () => {
        expect(() => normalizeReferenceRoles(['whole_image', 'face']))
            .toThrow(ReferenceContractError);
    });

    test('freezes a dense, explicit priority order and rejects duplicates', () => {
        expect(normalizeReferenceSelections([
            { id: 'media:b', roles: ['style'], priority: 2 },
            { id: 'media:a', roles: ['face'], priority: 1 },
        ], undefined)).toEqual([
            { id: 'media:a', roles: ['face'], instruction: undefined, priority: 1 },
            { id: 'media:b', roles: ['style'], instruction: undefined, priority: 2 },
        ]);
        expect(() => normalizeReferenceSelections([
            { id: 'media:a', roles: ['face'], priority: 1 },
            { id: 'media:a', roles: ['style'], priority: 2 },
        ], undefined)).toThrow(/selected twice/);
    });

    test('states the required precedence and the per-image instruction', () => {
        const contract = buildVisualReferenceContract([
            manifest(['clothing', 'palette']),
            manifest(['subject_identity', 'face'], 2),
        ]);
        // A tag is a saved decision about one picture; a description is typed
        // once, for one run. With the description ranked first, «she has long
        // loose hair» quietly replaced a reference the table had tagged, and
        // three subjects lost their faces with their own portraits attached.
        expect(contract).toContain('reference-specific instruction; then the roles an input names, for the properties they name; then the user description and shot controls; then the campaign appearance dossier');
        expect(contract).toContain('Take every property its allowed roles do name from this input for reference 1, even where the description reads otherwise.');
        // The other half stays: an untagged property is still the description's.
        expect(contract).toContain('A property of a subject that no input of that subject claims through its allowed roles is governed by the description.');
        expect(contract).toContain('Do not copy visual properties from this input that are not named by its allowed roles.');
        expect(contract).toContain('Keep the clothes, but make them white.');
        expect(contract).toContain('Allowed roles for reference 1: clothing, palette');
    });

    test('a role belongs to the subject its input names, not to the generation', () => {
        // Three subjects, one tag each, all of them `subject_identity`. Read
        // globally that is a three-way conflict the earliest input wins, and the
        // artefact drawn third came back as a generic version of itself.
        const contract = buildVisualReferenceContract([
            { ...manifest(['subject_identity'], 1), label: 'Tabita', instruction: null },
            { ...manifest(['subject_identity'], 2), label: 'Remì' },
            { ...manifest(['subject_identity', 'form'], 3), label: 'Kishot' },
        ]);
        expect(contract).toContain('Each input names its subject, and its roles govern that subject only.'
            + ' Two inputs of different subjects never conflict, however many roles they share.');
        expect(contract).toContain('When two inputs of the same subject claim the same role');
        expect(contract).toContain('Allowed roles for Kishot: subject_identity, form.');
    });

    test('the part beside a picture names whose picture it is', () => {
        // The contract binds a number to a name, but it sits after the style, the
        // moment and every line of the cast. Beside the picture itself the model
        // used to read «Input image 1 follows» and nothing more, so the one place
        // it is looking straight at a face said nothing about whose face it was.
        // Measured: five portraits attached, five subjects named, no likeness kept.
        const beside = referenceLeadIn(
            { label: 'Kishot', roles: ['subject_identity', 'face'], instruction: 'Keep the eye patch.' },
            0,
        );

        expect(beside).toBe('Input image 1 follows: Kishot.'
            + ' Allowed roles for Kishot: subject_identity, face.'
            + ' Specific instruction: Keep the eye patch.');
    });

    test('counts how many faces have to share the canvas', () => {
        // This is what chooses the resolution, and nothing was choosing it: every
        // picture was drawn at 1K, so a five-subject battle came back 1376x768 with
        // each face a few dozen pixels wide and no likeness intact. The identical
        // request at 2K, changing nothing else, kept all five. A room and a sword do
        // not compete for that space the way a face does, so they do not count.
        expect(personIdentityCount([
            { roles: ['subject_identity', 'face'] },
            { roles: ['subject_identity'] },
            { roles: ['architecture'] },
            { roles: ['form', 'materials'] },
            { roles: ['style'] },
            { roles: ['palette'] },
        ])).toBe(2);
    });

    test('a lone subject is not a crowd: one face already has room', () => {
        expect(personIdentityCount([{ roles: ['subject_identity', 'face', 'hair'] }])).toBe(1);
        expect(personIdentityCount([{ roles: ['style'] }])).toBe(0);
        expect(personIdentityCount([])).toBe(0);
    });

    test('an unlabelled picture still says which number it is', () => {
        expect(referenceLeadIn({ label: null, roles: ['style'], instruction: null }, 2))
            .toBe('Input image 3 follows. Allowed roles: style.');
    });

    test('an input says what its subject looks like, never how the picture is made', () => {
        // Scoping roles to a subject left rendering unowned, and a plush came
        // back drawn with the clean line of its own reference sheet inside a
        // painting whose people had kept the brushwork.
        const contract = buildVisualReferenceContract([manifest(['form', 'materials'])]);
        expect(contract).toContain('Rendering style — the medium, brushwork, line quality, grain and finish'
            + ' — belongs to the whole picture, never to a subject.');
        expect(contract).toContain('Paint every subject with that one technique');
        // The first draft claimed the detail level too, and «redraw» read as
        // leave to reinterpret: the artefact lost its markings a second time.
        expect(contract).not.toContain('level of detail');
        expect(contract).not.toContain('Redraw every subject');
        expect(contract).toContain('its shapes, markings, colours and small details still come from its own inputs');
        // `finish` used to sit in this role, and was read as the drawing's.
        expect(contract).toContain('not the medium the reference was drawn in');
    });

    test('a reference with no subject of its own claims no subject', () => {
        // A campaign style sheet is not somebody: scoping its roles to a name
        // it does not have would invent one.
        const contract = buildVisualReferenceContract([
            { id: 'reference:1', scope: 'campaign', label: null, roles: ['style'], instruction: null, priority: 1 },
        ]);
        expect(contract).toContain('Allowed roles: style.');
        expect(contract).not.toContain('for campaign');
    });

    test('holds the note to one rule, whether it arrives with the upload or later', () => {
        expect(normalizeReferenceLabel('  the iron dames livery  ')).toBe('the iron dames livery');
        expect(normalizeReferenceLabel('   ')).toBeNull();
        expect(normalizeReferenceLabel(null)).toBeNull();
        expect(() => normalizeReferenceLabel('x'.repeat(MAX_REFERENCE_LABEL_CHARS + 1)))
            .toThrow(ReferenceContractError);
        expect(() => normalizeReferenceLabel(42)).toThrow(ReferenceContractError);
    });

    test('offers each kind of subject only the tags that can mean something', () => {
        for (const roles of Object.values(REFERENCE_ROLES_BY_KIND)) {
            expect(roles.every(role => REFERENCE_ROLES.includes(role))).toBe(true);
            // Without one of these a picture cannot be tagged at all.
            expect(roles).toEqual(expect.arrayContaining(['whole_image', 'subject_identity', 'style']));
        }
        expect(REFERENCE_ROLES_BY_KIND.place).not.toEqual(expect.arrayContaining(['hair', 'clothing']));
        expect(REFERENCE_ROLES_BY_KIND.place).toEqual(expect.arrayContaining(['architecture', 'landscape']));
        expect(REFERENCE_ROLES_BY_KIND.object).not.toEqual(expect.arrayContaining(['face', 'armor_equipment']));
        expect(REFERENCE_ROLES_BY_KIND.object).toEqual(expect.arrayContaining(['form', 'ornament', 'wear']));
    });

    test('a building and an artifact are named by their likeness, as a person is', () => {
        // Identity references are the ones asking for high input fidelity, and
        // a model that cannot preserve identity must refuse them all the same.
        for (const role of ['architecture', 'form'] as const) {
            expect(() => validateReferenceCapabilities(
                'gemini',
                'gemini-3.1-flash-lite-image',
                [manifest([role])],
            )).toThrow(/cannot preserve subject identity/);
        }
    });

    test('keeps provider limits in one conservative capability matrix', () => {
        expect(imageModelCapabilities('openai', 'gpt-image-2').inputFidelity).toBe('automatic-high');
        // The whole 2.x family, dated and named builds included. Checked against
        // the API: gpt-image-2.5-sunburst takes reference images and refuses
        // input_fidelity. Unknown to the matrix they fell through to «no
        // references», which drops every picture the table ticked.
        for (const model of ['gpt-image-2-2026-04-21', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare-2026-09-08']) {
            expect(imageModelCapabilities('openai', model)).toMatchObject({
                supportsReferences: true,
                supportsIdentityReferences: true,
                inputFidelity: 'automatic-high',
            });
        }
        // Still conservative for anything genuinely unknown.
        expect(imageModelCapabilities('openai', 'chatgpt-image-latest').supportsReferences).toBe(false);
        expect(imageModelCapabilities('gemini', 'gemini-2.5-flash-image').maxReferences).toBe(3);
        expect(() => validateReferenceCapabilities(
            'gemini',
            'gemini-2.5-flash-image',
            [manifest(['face'], 1), manifest(['face'], 2), manifest(['face'], 3), manifest(['style'], 4)],
        )).toThrow(/at most 3/);
        expect(() => validateReferenceCapabilities(
            'gemini',
            'imagen-4.0-generate-001',
            [manifest(['style'])],
        )).toThrow(/cannot use reference images/);
    });
});
