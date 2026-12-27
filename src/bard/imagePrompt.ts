/**
 * Turning an entity into something an image model can draw.
 *
 * The prompt is **assembled**, not written. When the subject has an appearance
 * dossier (`entity_profile`), each recorded trait goes into a fixed slot of a
 * fixed sentence and nothing else is added. There is no generative step between
 * the record and the picture, which is the whole point: the previous version
 * asked a cheap model for one flowing paragraph, and a paragraph writer drops
 * «white hair» for rhythm and fills a silent field with something plausible.
 * Assembly cannot do either — and it makes the same dossier produce the same
 * prompt every time, so a regeneration is a regeneration and not a re-roll.
 *
 * The three modes are three answers to one question — *where do the words come
 * from* — and they share everything after it:
 *
 *  - **auto** — the campaign's analysed appearance dossier, or, when there is
 *    none, the pictures of the subject that were ticked for this run. With
 *    neither, generation stops before a provider is called: a sheet summary is
 *    not an identity record and must not silently stand in for one.
 *  - **prompt** — the person's words, and only those. No text call at all:
 *    someone who wrote what they want has already done the work, and paying a
 *    model to reword them would be charging for the privilege.
 *  - **mixed** — both, with the person's words binding. When the record says
 *    grey-haired and the request says young, the request wins; the material is
 *    there to fill silence, not to argue.
 *
 * The instruction language is English, like every other prompt in the repo. It
 * takes no `aiOutputDirective`: the output is a picture, and a picture has no
 * language.
 */

import type { ImageShape } from './llm/image';
import { SUBJECT_KIND, describeFromDossier, type SubjectKind } from './entityFacts';

// Where it used to live, and where three other modules still import it from.
export { describeFromDossier } from './entityFacts';
import { shotLines, type ImageShot } from './imageShot';
import {
    applyMentions,
    castSection,
    type CastMember,
    type Replacement,
} from './promptCast';
import { establishedPlace, renderSceneMoment, subjectMoments, type SceneBrief } from './agent/sceneBrief';
import { needsHighInputFidelity, type ReferenceManifestEntry } from './imageReferences';
import { campaignRepository } from '../db/repositories/CampaignRepository';
import type {
    EntityAppearance,
    EntityMediaType,
    ImageGenerationMode,
} from '../db/types';

/** The user's own text: long enough for a real description, short of an essay. */
export const MAX_USER_PROMPT_CHARS = 1000;

/**
 * The framing each kind of card displays its picture in.
 *
 * From `docs/ENTITY-MEDIA-AND-INVENTORY-DESIGN.md`, which decided the slots
 * before any of this existed: generating a square for a slot rendered 4:5 would
 * crop a face in half.
 */
const SHAPE_BY_ENTITY: Record<EntityMediaType, ImageShape> = {
    npc: 'portrait',
    monster: 'portrait',
    character: 'portrait',
    location: 'landscape',
    artifact: 'square',
};

export function shapeFor(entityType: EntityMediaType): ImageShape {
    return SHAPE_BY_ENTITY[entityType];
}

/**
 * The default house style, used when a campaign has not set its own.
 *
 * Not decoration: without it one table's gallery becomes a photograph next to
 * an anime cel next to an oil painting, and the sheets stop looking like they
 * belong to the same world.
 */
const DEFAULT_SCENE_STYLE = 'A scene from a fantasy tabletop campaign: painterly digital illustration, several figures in one frame.';

/**
 * That this is a moment and not a group portrait.
 *
 * A campaign's house style is written for its gallery — for a subject standing
 * still, alone, looking at the viewer — and it is applied unchanged to a scene.
 * This table's own says «soft diffuse light, quiet composure», which is exactly
 * right for a portrait and is an instruction not to be dramatic when the moment
 * is a fight. Nothing anywhere told the model otherwise, and it did as it was
 * told: five figures in a line on a plain ground, evenly lit, facing front.
 *
 * So the medium and the palette stay the campaign's, and this says the rest —
 * the part a portrait never needed. Written from what was measured against the
 * live model rather than reasoned: naming the instant of action, refusing the
 * line-up, and asking for depth were each worth a visible difference on the same
 * prompt and the same references. The negatives earn their place too — «not a
 * row», «not evenly spaced» moved the composition where the positive form of the
 * same request had not.
 */
function sceneDirection(wideShot: boolean): string {
    return [
    'This is one moment of something happening, not a group portrait: stage it like a film still.',
    'Catch the subjects mid-action, weight off centre, at the instant of the blow or the word — never posed, never facing the viewer in a line.',
    // The depth sentence is the reason a wide shot came back as a close-up.
    // «Overlap each other» and «NOT all the same size» are instructions to
    // compose tight, and they were issued whatever the person had chosen; with
    // the cast block also asking for a foreground subject cut by the frame,
    // nothing in the prompt was on the side of the shot that had been requested.
    // What survives into the wide form is the pair that was measured to work:
    // «not a row», «not evenly spaced».
    wideShot
        ? 'Where the requested frame leaves composition open, set the subjects at different distances within the place, each at its true size against it. They are NOT in a row and NOT evenly spaced, and the camera is far enough back that every one of them stands whole inside the frame, with room above the tallest.'
        : 'Where the requested frame leaves composition open, arrange subjects at different distances from the camera so they overlap each other and the setting. They are NOT in a row, NOT evenly spaced and NOT all the same size.',
    'Strong perspective and deep shadow; let the light come from somewhere in the scene and fall hard.',
    // The house style cannot know what a scene is: it was written once, for a gallery
    // of subjects standing still. Left to argue with this paragraph it wins by being
    // first, and this table's asks in so many words for «soft diffuse light, quiet
    // composure» — which is a fight drawn as a group photograph. Saying which governs
    // what costs one sentence and needs nobody to rewrite a setting they were happy with.
    'The style above governs the medium and the palette only. Where it asks for stillness,'
        + ' softness or composure, this paragraph governs instead: it describes what is'
        + ' happening, and a moment is not composed.',
    ].join(' ');
}

const DEFAULT_STYLE: Record<SubjectKind, string> = {
    person: 'A character portrait for a fantasy tabletop campaign: painterly digital illustration.',
    place: 'A view of a place in a fantasy tabletop campaign: painterly digital illustration, no people in the foreground.',
    object: 'A single object from a fantasy tabletop campaign, presented like a museum plate: painterly digital illustration, centred.',
};

/**
 * The instruction against lettering.
 *
 * Image models like to write, and a portrait captioned in invented runes is
 * worse than one with no caption at all.
 */
const NO_TEXT_RULE = 'Do not render any text, letters, numbers, watermarks or signatures anywhere in the image.';

/**
 * Said out loud to the model, because a dossier is deliberately incomplete.
 *
 * Without it a model treats a short brief as an invitation to furnish the rest,
 * and the missing half comes back as invention — which is exactly the failure
 * the dossier exists to end. Better a plain background than a fabricated one.
 */
const NO_INVENTION_RULE = 'Depict only what is described above. Where a detail is not given, keep it plain and unremarkable rather than inventing something distinctive.';

/**
 * What stands in for the dossier when the likeness arrives as a picture.
 *
 * Deliberately says nothing about the subject: everything it looks like is in
 * the attached inputs, and each of those is already governed, one by one, by the
 * visual reference contract `generateImage` appends. Saying more here would be
 * describing a subject we have not read a description of — the invention this
 * whole file exists to prevent.
 */
const LIKENESS_FROM_REFERENCES = 'The subject of this picture is the one shown in the attached input images. Take their appearance from those inputs, exactly as the visual reference contract below allows, and add nothing that is not visible in them.';

export interface PortraitPromptRequest {
    campaignId: number;
    entityType: EntityMediaType;
    /**
     * The entity's **public** identifier, as it appears in the URL: the short id
     * for npc/location/artifact, and for a character too since they gained one.
     *
     * Deliberately not `ResolvedMediaEntity.entityKey`, which is the internal row
     * id for three of the four types. Passing that here looked right and found
     * nothing — every lookup below is by short id — so the whole feature threw on
     * its first real request while the tests, which stubbed these very
     * repositories, stayed green.
     */
    entityId: string;
    mode: ImageGenerationMode;
    /** The person's own words. Required for `prompt` and `mixed`. */
    userPrompt?: string | null;
    /**
     * How the picture should be taken: how close, from where, in what light.
     *
     * Separate from the description because it is a different question. The
     * dossier says what the subject looks like; this says whether we are seeing
     * their face or their boots — and without it every portrait came out the
     * same bust, however much the campaign had established about the rest.
     */
    shot?: ImageShot | null;
    /**
     * Who else the person named in their own words, already resolved.
     *
     * The prompt they typed says `@Kishot`; what reaches the model is the
     * campaign's name for him, his recorded appearance, and — when a slot was
     * available — the number of the input picture that is him. Resolution
     * happens in the service, not here, because the same answer has to price the
     * request before anybody pays for it.
     */
    cast?: CastMember[];
    mentionReplacements?: Replacement[];
    /**
     * What the picture is allowed to look at. The pictures themselves, and the
     * contract that governs them, are attached by `generateImage`; what is read
     * here is the roles, and — since the cast block has to say *which* input is
     * whom — each entry's id and place in the order.
     *
     * They are here because a reference tagged for identity is a record of what
     * the subject looks like — a truer one than a paragraph — and a campaign-based
     * mode that refused to draw a subject somebody had just handed a photograph
     * of was refusing on a technicality.
     */
    references?: Array<
        Pick<ReferenceManifestEntry, 'roles'>
        & Partial<Pick<ReferenceManifestEntry, 'id' | 'priority'>>
    >;
    /** Only inputs that describe the portrait owner, never a mentioned cast member. */
    subjectReferences?: Array<Pick<ReferenceManifestEntry, 'roles'>>;
}

/**
 * There is nothing in this campaign to draw.
 *
 * Typed so the API can answer 404 instead of 500: an entity that does not exist,
 * or one with nothing written about it yet, is a fact about the request — not a
 * failure of the server.
 */
export class NothingToDrawError extends Error {
    readonly code: string = 'NOTHING_TO_DRAW';

    constructor(message: string) {
        super(message);
        this.name = 'NothingToDrawError';
    }
}

/** Auto and mixed generation need a record of the subject: the analysed
 * appearance, or a reference picture tagged as being of the subject. */
export class AppearanceDossierRequiredError extends NothingToDrawError {
    readonly code = 'APPEARANCE_DOSSIER_REQUIRED';

    constructor() {
        super('Analyse this subject\'s appearance, or tick a picture of the subject to draw from, before using campaign-based image generation');
        this.name = 'AppearanceDossierRequiredError';
    }
}

export interface PortraitPrompt {
    /** What will be sent to the image model. */
    prompt: string;
    /** Which ingredients actually contributed — for the UI, and for the record. */
    sources: Array<'dossier' | 'reference' | 'sheet' | 'rag' | 'user' | 'cast' | 'records'>;
    shape: ImageShape;
    /** True when a text model was called to write the brief; the estimate needs it. */
    usedTextCall: boolean;
    /** Tokens that text call consumed, so the real cost can be logged. */
    textUsage: { input: number; output: number; cached: number } | null;
}

/**
 * Builds the prompt for one portrait.
 *
 * Campaign-based modes have no fallback text call: with neither a dossier nor a
 * picture of the subject to look at, they stop before a provider is reached.
 * Prompt-only mode stays local as well.
 */
export async function buildPortraitPrompt(request: PortraitPromptRequest): Promise<PortraitPrompt> {
    const { campaignId, entityType, entityId, mode } = request;
    // A reference sheet holds three views side by side, so it is landscape
    // whatever shape that subject's card is: a three-view sheet squeezed into a
    // 4:5 portrait slot gives each view a third of the pixels it needs.
    const shape = request.shot?.framing === 'sheet' ? 'landscape' : shapeFor(entityType);
    const kind = SUBJECT_KIND[entityType];
    const style = artDirection(campaignId, kind);
    // The cap counts the words the model reads, not the shorthand that was
    // typed: `@Nosocomio` is nine characters standing in for a name that may be
    // forty, and charging the person for the difference would be arbitrary.
    const userPrompt = applyMentions(
        (request.userPrompt ?? '').trim(),
        request.mentionReplacements ?? [],
    ).slice(0, MAX_USER_PROMPT_CHARS);

    const cast = request.cast ?? [];
    const castBlock = castSection(cast, request.references ?? []);
    const shot = shotLines(kind, request.shot).join(' ');

    if (mode === 'prompt') {
        if (!userPrompt) throw new NothingToDrawError('This mode needs a description to work from');
        return {
            prompt: [style, userPrompt, castBlock, shot, NO_TEXT_RULE].filter(Boolean).join('\n\n'),
            sources: cast.length > 0 ? ['user', 'cast'] : ['user'],
            shape,
            usedTextCall: false,
            textUsage: null,
        };
    }

    const dossier = describeFromDossier(campaignId, entityType, entityId);
    const subjectReferences = request.subjectReferences ?? request.references ?? [];
    // A picture of the subject is a record of the subject. When there is no
    // dossier but one of the chosen inputs is tagged for identity, the likeness
    // comes from there instead — the assembly rule is unchanged, only the
    // material is: still no model between the record and the picture, and still
    // nothing drawn that nobody put on file.
    const source: 'dossier' | 'reference' | null = needsHighInputFidelity(subjectReferences)
        ? 'reference'
        : dossier ? 'dossier' : null;

    if (source) {
        const sections = [style, source === 'reference' ? LIKENESS_FROM_REFERENCES : dossier!];
        if (mode === 'mixed' && userPrompt) {
            // Against a picture the instruction has to name what it does *not*
            // touch, or «override anything that contradicts this» reads as
            // licence to redraw the subject. Against words there is nothing to
            // preserve but the words themselves.
            sections.push(source === 'reference'
                ? 'Apply these explicit requested changes to the reference identity;'
                    + ` preserve every visual property they do not name: ${userPrompt}`
                : 'The person asking adds this, and it overrides anything above'
                    + ` that contradicts it: ${userPrompt}`);
        }
        sections.push(castBlock, shot, NO_INVENTION_RULE, NO_TEXT_RULE);

        return {
            prompt: sections.filter(Boolean).join('\n\n'),
            sources: [
                source,
                ...(mode === 'mixed' && userPrompt ? ['user' as const] : []),
                ...(cast.length > 0 ? ['cast' as const] : []),
            ],
            shape,
            usedTextCall: false,
            textUsage: null,
        };
    }

    throw new AppearanceDossierRequiredError();
}

/**
 * A picture of the campaign that belongs to no one entity.
 *
 * The difference from a portrait is what is missing rather than what is added:
 * there is no subject, so there is no dossier and no `NO_INVENTION_RULE`. A
 * scene is invention — «Remi finds Kishot in the Nosocomio» is a moment nobody
 * photographed — and the only things that must survive it are the people and
 * places it names, which arrive through the same cast block a portrait uses.
 *
 * So it needs the person's words and refuses without them. Everything else it
 * shares: the campaign's art direction first, the cast bound to its input
 * pictures, the shot, and no lettering.
 */
export function buildScenePrompt(request: {
    campaignId: number;
    userPrompt: string;
    shape: ImageShape;
    shot?: ImageShot | null;
    cast?: CastMember[];
    mentionReplacements?: Replacement[];
    references?: Array<Partial<Pick<ReferenceManifestEntry, 'id' | 'priority'>>>;
    /**
     * What the campaign's own records say about this moment, when it is one that
     * happened. Absent — or found to hold nothing — and this builds exactly the
     * string it built before the brief existed, which is what makes a run with
     * and a run without comparable.
     */
    brief?: SceneBrief | null;
}): PortraitPrompt {
    const userPrompt = applyMentions(
        (request.userPrompt ?? '').trim(),
        request.mentionReplacements ?? [],
    ).slice(0, MAX_USER_PROMPT_CHARS);
    if (!userPrompt) throw new NothingToDrawError('A scene needs a description to work from');

    const own = campaignRepository.getCampaignById(request.campaignId)?.art_direction;
    const style = own?.trim() ? own.trim() : DEFAULT_SCENE_STYLE;
    const cast = request.cast ?? [];

    // The place, from the records rather than from the agent's discretion. It is
    // established deterministically — every recording carries the location, the atlas
    // describes it — and handing it to the reading agent is not the same as putting it
    // in the picture: the agent decides what to report, and measured over two runs of
    // the same request it returned the whole setting once and a single clause the next.
    // A room nobody has to rediscover should not be re-lost to a coin toss, so the
    // composer takes it directly, and the brief's own `setting` still wins when it has
    // one — that one was read out of the moment itself.
    //
    // A place the description itself named ends that discussion. The records may
    // well disagree — this scene was asked for in the Caverna and the reading put
    // the Nosocomio in `setting`, giant mushrooms and all — and both descriptions
    // reached one prompt, which can only draw one room. Whoever typed `@place`
    // has chosen; what the records say instead belongs in `notRecorded`, where
    // the person can read it, not in the picture on top of their choice.
    const mentionedPlace = cast.some(member => member.kind === 'location');
    const place = mentionedPlace
        || (request.brief?.scene ?? []).some(fact => fact.field === 'setting')
        ? null
        : establishedPlace(request.campaignId, cast.map(member => member.name));
    const moment = renderSceneMoment(request.brief, place?.description ?? null, {
        // Only the figures. A room is not somebody who can be in the picture, and
        // listing it among «the only people here» makes the one sentence that has
        // to be read literally read as nonsense.
        cast: cast
            .filter(member => member.kind !== 'location' && member.kind !== 'artifact')
            .map(member => member.name),
        suppressSetting: mentionedPlace,
    });
    const wideShot = request.shot?.framing === 'wide';
    const explicitShot = shotLines('place', request.shot ?? null, {
        onlyExplicitLightAndBackground: true,
        onlyExplicitFraming: true,
    }).join(' ');
    const drawsFromPictures = (request.references ?? []).length > 0;
    const exactFrame = [
        'EXACT FRAME TO DRAW',
        'The request below is binding. It chooses the exact instant, action, pose, camera and visible outcome. Campaign records above may fill only details it leaves unstated; they must never replace it with what happened immediately before or after.',
        userPrompt,
        explicitShot,
        // Stated here, inside the binding block, and not only above it.
        //
        // Above it, «the request below is binding» is read as licence to redesign
        // the bodies the request describes: measured twice on the same scene, a
        // request for one subject's back in the foreground produced a back the
        // model invented — once smooth and green-veined, once a suit of plate
        // armour — while the same prompt with this sentence kept the subject.
        // The frame has to say what it is *not* choosing.
        drawsFromPictures
            ? 'This frame chooses the instant, the camera, the composition and what each'
                + ' body is doing. It does not choose what anybody looks like: every'
                + ' subject\'s species, anatomy, head, skin or fur, markings, hair, clothing'
                + ' and equipment come from that subject\'s own input picture and its line in'
                + ' CAST above, whatever part of it this frame happens to put towards the camera.'
            : '',
    ].filter(Boolean).join('\n');

    return {
        prompt: [
            // The operation, and what the attached pictures are for, before
            // anything else. Google's own guidance for this model puts the
            // relationship instruction next to the references and ahead of the
            // scenario; ours sat at the very end, after every line of style,
            // moment and cast. Opening with it is what let a close shot of a
            // subject's back stay that subject.
            // https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana
            drawsFromPictures
                ? 'Draw one new illustration of a single moment. The attached pictures are'
                    + ' the exact appearance of the characters they name: take each subject\'s'
                    + ' species, anatomy, head, skin or fur, markings, hair, clothing and'
                    + ' equipment from that subject\'s own picture, and take the pose, the'
                    + ' camera, the setting and everything else from the description below.'
                : '',
            style,
            sceneDirection(wideShot),
            moment,
            castSection(
                cast,
                request.references ?? [],
                subjectMoments(request.brief),
                // Both recorded fields, because both name people and both
                // compose: the focal moment is often absent, and when it is, the
                // depth template used to run over a staging sentence that had
                // already put two subjects in contact. The request goes in as
                // well, for the same reason and with a stricter test: it is the
                // binding half of this prompt and a template may not overrule it.
                (request.brief?.scene ?? [])
                    .filter(fact => fact.field === 'focal_moment' || fact.field === 'staging')
                    .map(fact => fact.value)
                    .join(' ') || null,
                userPrompt || null,
                wideShot,
            ),
            exactFrame,
            NO_TEXT_RULE,
        ].filter(Boolean).join('\n\n'),
        sources: [
            'user' as const,
            ...(cast.length > 0 ? ['cast' as const] : []),
            ...(moment ? ['records' as const] : []),
        ],
        shape: request.shape,
        usedTextCall: false,
        textUsage: null,
    };
}


/** A correction is short by nature: a sentence or two about what is wrong. */
export const MAX_CORRECTION_CHARS = 500;

/**
 * The same picture again, with one thing changed.
 *
 * Deliberately almost nothing. A scene prompt is long because a scene has to be
 * *built* — the direction that says it is a moment and not a group portrait, the
 * cast bound to its inputs, the records of the evening, the depth bands — and
 * none of that applies to a picture that already exists. Every one of those
 * sentences would be a second opinion about a composition the person has
 * already looked at and mostly accepted, and a model handed both will redraw
 * rather than correct.
 *
 * So the only inputs are the previous attempt and the correction, and the only
 * instruction is: this, except that. The house style stays because a correction
 * must not change the medium; everything else the picture carries is in the
 * picture.
 */
export function buildSceneCorrectionPrompt(request: {
    campaignId: number;
    shape: ImageShape;
    correction: string;
}): PortraitPrompt {
    const correction = request.correction.trim().slice(0, MAX_CORRECTION_CHARS);
    if (!correction) throw new NothingToDrawError('A correction needs to say what to change');

    const own = campaignRepository.getCampaignById(request.campaignId)?.art_direction;
    const style = own?.trim() ? own.trim() : DEFAULT_SCENE_STYLE;

    return {
        prompt: [
            style,
            'The attached input image is a picture that is almost right. Redraw it with'
                + ' one change and no others.',
            `The change: ${correction}`,
            'Everything else is already correct and must come back unchanged — the same'
                + ' composition and camera, the same subjects with the same faces, clothing'
                + ' and proportions, the same setting, the same light, the same brushwork.'
                + ' Do not restage the moment, do not add or remove anybody the change does'
                + ' not mention, and do not reinterpret anything the change does not name.'
                + ' Where the change makes something else physically impossible — a limb'
                + ' that has to move for a blow to land, a shadow that has to fall'
                + ' elsewhere — follow the change and adjust only what it forces.',
            NO_TEXT_RULE,
        ].join('\n\n'),
        // The words are the person's own and the picture is the reference. No
        // dossier was read and no records were bought: this is the whole cost.
        sources: ['user', 'reference'],
        shape: request.shape,
        usedTextCall: false,
        textUsage: null,
    };
}

/** The campaign's own house style, or the built-in one. */
function artDirection(campaignId: number, kind: SubjectKind): string {
    const own = campaignRepository.getCampaignById(campaignId)?.art_direction;
    return own?.trim() ? own.trim() : DEFAULT_STYLE[kind];
}

export type { EntityAppearance };
