import type { AIProvider } from '../config';
import type { SubjectKind } from './entityFacts';

/**
 * The visual facts one reference is allowed to contribute.
 *
 * These names are deliberately provider-neutral. Gemini and OpenAI receive the
 * same semantic contract; only the binary transport differs in their adapters.
 */
export const REFERENCE_ROLES = [
    'whole_image',
    'subject_identity',
    'face',
    'body',
    'hair',
    'clothing',
    'armor_equipment',
    'architecture',
    'landscape',
    'materials',
    'form',
    'ornament',
    'wear',
    'pose_composition',
    'background',
    'style',
    'palette',
] as const;

export type ReferenceRole = (typeof REFERENCE_ROLES)[number];

/**
 * The intrinsic visual identity an entity picture always carries.
 *
 * These roles are product policy, not a form somebody has to reconstruct.  A
 * gallery picture remains a complete record of its subject even when it was
 * uploaded before this policy existed with only `subject_identity` stored on
 * it.  Extra historical roles survive, except for `whole_image`: that tag also
 * claims pose and framing, which are deliberately not part of an entity's
 * identity in a new scene.
 */
export const ENTITY_REFERENCE_ROLES: Record<SubjectKind, readonly ReferenceRole[]> = {
    person: [
        'subject_identity', 'face', 'body', 'hair', 'clothing', 'armor_equipment',
    ],
    place: [
        'subject_identity', 'architecture', 'materials', 'landscape',
    ],
    object: [
        'subject_identity', 'form', 'materials', 'ornament', 'wear',
    ],
};

export function canonicalEntityReferenceRoles(
    kind: SubjectKind,
    stored: readonly ReferenceRole[] = [],
): ReferenceRole[] {
    return [...new Set([
        ...ENTITY_REFERENCE_ROLES[kind],
        ...stored.filter(role => role !== 'whole_image'),
    ])];
}

/**
 * Which tags mean something for which kind of subject.
 *
 * A ruin has no hair and a sword has no armour, the same reason
 * `APPEARANCE_FIELDS` is split by kind: offering a tag that cannot apply
 * invites a contract the model can only ignore. This is the *offer*, not a
 * validation rule — a tag already saved on a picture keeps working, because
 * the entity it hangs on can be recatalogued and its contract must survive.
 */
export const REFERENCE_ROLES_BY_KIND: Record<SubjectKind, readonly ReferenceRole[]> = {
    person: [
        'whole_image', 'subject_identity', 'face', 'body', 'hair', 'clothing',
        'armor_equipment', 'pose_composition', 'background', 'style', 'palette',
    ],
    place: [
        'whole_image', 'subject_identity', 'architecture', 'materials', 'landscape',
        'pose_composition', 'style', 'palette',
    ],
    object: [
        'whole_image', 'subject_identity', 'form', 'materials', 'ornament', 'wear',
        'pose_composition', 'background', 'style', 'palette',
    ],
};

export const MAX_REFERENCE_INSTRUCTION_CHARS = 300;

/** The note that tells a person which picture this is, in a list of six. */
export const MAX_REFERENCE_LABEL_CHARS = 120;

/**
 * What a model with no documented figure is assumed to take.
 *
 * It used to be the product ceiling for everybody, and that was a number of
 * ours mistaken for a number of theirs: `gpt-image-*` accepts 16 input images
 * and `gemini-3-pro-image` 14, so six was throwing away eight slots on the two
 * models most tables use. It bit exactly where it hurt — a party of five plus
 * the artefact plus the room is seven — so the real limits now live in
 * `imageModelCapabilities` and this is only the conservative answer for a model
 * whose limit nobody has published.
 */
export const MAX_REFERENCE_IMAGES = 6;

/**
 * The highest any supported model takes, and therefore the only cap the shape
 * validator can apply before the model is known.
 *
 * `normalizeReferenceSelections` runs at the HTTP boundary, where the campaign's
 * configured image model has not been resolved yet; refusing there at six would
 * refuse a request `gpt-image-2` would have honoured. The per-model refusal is
 * `validateReferenceCapabilities`, which already runs in the estimate, the
 * enqueue and the run — so nothing reaches a paid call unchecked.
 */
export const MAX_REFERENCE_IMAGES_CEILING = 16;

/** What `images.edit` documents for the GPT image family, and our ceiling. */
const OPENAI_MAX_INPUT_IMAGES = 16;

export interface ReferenceSelection {
    id: string;
    roles: ReferenceRole[];
    instruction: string | null;
    priority: number;
}

/** The immutable, auditable description frozen into a generation job. */
export interface ReferenceManifestEntry extends ReferenceSelection {
    label: string | null;
    scope: 'campaign' | 'faction' | 'entity' | 'scratch';
}

export class ReferenceContractError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ReferenceContractError';
    }
}

const ROLE_INSTRUCTIONS: Record<ReferenceRole, string> = {
    whole_image: 'Use the complete visual design of this image, except for transformations stated explicitly below.',
    subject_identity: 'Preserve the identity and recognisable physical appearance of the subject.',
    face: 'Preserve the facial structure, proportions, features and distinguishing marks.',
    body: 'Preserve the build, proportions, limbs and other visible body characteristics.',
    hair: 'Preserve the hair colour, length, texture and style.',
    clothing: 'Preserve the garment design, cut, layers, materials and visible details.',
    armor_equipment: 'Preserve the armour, weapons, equipment, insignia and their design language.',
    architecture: 'Preserve the architectural forms, structures, layout and skyline of the place.',
    landscape: 'Use the terrain, vegetation, sky and surrounding environment.',
    materials: 'Preserve what the subject is physically made of: its materials, surfaces and textures — not the medium the reference was drawn in.',
    form: 'Preserve the silhouette, shape and proportions of the object.',
    ornament: 'Preserve the decoration, engraving, inlay, markings and other applied detail.',
    wear: 'Preserve the age, damage, patina and signs of use.',
    pose_composition: 'Use the pose, camera angle, framing and composition.',
    background: 'Use the environment, architecture and background arrangement.',
    style: 'Use the artistic medium, rendering technique, texture and visual style.',
    palette: 'Use the colour relationships and palette.',
};

/** Defaults derived from where a picture is catalogued, never from AI analysis. */
export function defaultReferenceRoles(
    scope: 'campaign' | 'faction' | 'entity' | 'scratch',
): ReferenceRole[] {
    if (scope === 'campaign') return ['style'];
    if (scope === 'faction') return ['clothing', 'armor_equipment'];
    return ['subject_identity'];
}

export function parseStoredReferenceRoles(
    raw: string | null | undefined,
    fallback: ReferenceRole[],
): ReferenceRole[] {
    if (!raw) return [...fallback];
    try {
        return normalizeReferenceRoles(JSON.parse(raw));
    } catch {
        return [...fallback];
    }
}

export function normalizeReferenceRoles(raw: unknown): ReferenceRole[] {
    if (!Array.isArray(raw)) {
        throw new ReferenceContractError('Every selected reference needs at least one tag');
    }
    const roles = [...new Set(raw.map(value => {
        if (typeof value !== 'string' || !REFERENCE_ROLES.includes(value as ReferenceRole)) {
            throw new ReferenceContractError(`Unknown reference tag: ${String(value)}`);
        }
        return value as ReferenceRole;
    }))];
    if (roles.length === 0) {
        throw new ReferenceContractError('Every selected reference needs at least one tag');
    }
    if (roles.includes('whole_image') && roles.length > 1) {
        throw new ReferenceContractError('whole_image cannot be combined with other reference tags');
    }
    return roles;
}

/** Same rule whether the note arrives with the upload or is corrected later. */
export function normalizeReferenceLabel(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
        throw new ReferenceContractError('A reference note must be text');
    }
    const value = raw.trim();
    if (value.length > MAX_REFERENCE_LABEL_CHARS) {
        throw new ReferenceContractError(
            `A reference note must not exceed ${MAX_REFERENCE_LABEL_CHARS} characters`,
        );
    }
    return value || null;
}

export function normalizeReferenceInstruction(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
        throw new ReferenceContractError('Reference instructions must be text');
    }
    const value = raw.trim();
    if (value.length > MAX_REFERENCE_INSTRUCTION_CHARS) {
        throw new ReferenceContractError(
            `Reference instructions must not exceed ${MAX_REFERENCE_INSTRUCTION_CHARS} characters`,
        );
    }
    return value || null;
}

/**
 * Validates and canonicalises a client manifest.
 *
 * Priority is explicit at the API boundary, then converted into a dense 1..N
 * order. This keeps old clients (which only send ids) deterministic and stops
 * duplicate priorities from becoming an undocumented tie-breaker.
 */
export function normalizeReferenceSelections(
    raw: unknown,
    legacyIds: unknown,
): Array<Pick<ReferenceSelection, 'id'> & Partial<Omit<ReferenceSelection, 'id'>>> {
    const legacy = Array.isArray(legacyIds)
        ? legacyIds.map((id, index) => ({ id, priority: index + 1 }))
        : [];
    const source = raw === undefined ? legacy : raw;
    if (!Array.isArray(source)) {
        throw new ReferenceContractError('references must be an array');
    }
    if (source.length > MAX_REFERENCE_IMAGES_CEILING) {
        throw new ReferenceContractError(
            `At most ${MAX_REFERENCE_IMAGES_CEILING} reference images may be selected`,
        );
    }

    const seenIds = new Set<string>();
    const seenPriorities = new Set<number>();
    const parsed = source.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
            throw new ReferenceContractError('Every reference must be an object');
        }
        const record = entry as Record<string, unknown>;
        const id = typeof record.id === 'string' ? record.id.trim() : '';
        if (!id) throw new ReferenceContractError('Every reference needs an id');
        if (seenIds.has(id)) throw new ReferenceContractError(`Reference ${id} was selected twice`);
        seenIds.add(id);

        const priority = record.priority === undefined ? index + 1 : Number(record.priority);
        if (!Number.isInteger(priority) || priority < 1 || priority > MAX_REFERENCE_IMAGES_CEILING) {
            throw new ReferenceContractError(
                `Reference priority must be between 1 and ${MAX_REFERENCE_IMAGES_CEILING}`,
            );
        }
        if (seenPriorities.has(priority)) {
            throw new ReferenceContractError('Reference priorities must be unique');
        }
        seenPriorities.add(priority);

        return {
            id,
            roles: record.roles === undefined ? undefined : normalizeReferenceRoles(record.roles),
            instruction: record.instruction === undefined
                ? undefined
                : normalizeReferenceInstruction(record.instruction),
            priority,
        };
    });

    return parsed
        .sort((a, b) => a.priority - b.priority)
        .map((entry, index) => ({ ...entry, priority: index + 1 }));
}

/**
 * The words that travel *with* one picture, in the part right before it.
 *
 * The contract below binds a number to a name, but it sits at the end of the
 * prompt — after the style, the moment and every line of the cast. The part
 * beside the picture itself said only «Input image 1 follows», so the one place
 * where a model is looking straight at a face carried no clue whose face it was,
 * and the binding had to survive a few thousand tokens of prose to be made at
 * all. Measured on production: five portraits attached, five subjects named, and
 * not one likeness followed.
 *
 * Naming it here costs a handful of tokens and repeats the contract on purpose:
 * the two say the same thing, in the two places it has to be true.
 */
export function referenceLeadIn(
    reference: { label?: string | null; roles: ReferenceRole[]; instruction?: string | null },
    index: number,
): string {
    const name = reference.label?.trim();
    const subject = name ? ` for ${name}` : '';
    return [
        name ? `Input image ${index + 1} follows: ${name}.` : `Input image ${index + 1} follows.`,
        `Allowed roles${subject}: ${reference.roles.join(', ')}.`,
        reference.instruction ? `Specific instruction: ${reference.instruction}` : '',
    ].filter(Boolean).join(' ');
}

export function buildVisualReferenceContract(references: ReferenceManifestEntry[]): string {
    if (references.length === 0) return '';

    const entries = [...references]
        .sort((a, b) => a.priority - b.priority)
        .map((reference, index) => {
            const name = reference.label?.trim() || reference.scope;
            const defaults = reference.roles.map(role => ROLE_INSTRUCTIONS[role]).join(' ');
            const specific = reference.instruction
                ? `Specific instruction (highest priority): ${reference.instruction}`
                : 'No additional transformation instruction.';
            // Whose properties these roles are about. Without it a `face` is a
            // face in the abstract, and three inputs of three different people
            // read as three claims on one face.
            const subject = reference.label?.trim() ? ` for ${name}` : '';
            return [
                `Input image ${index + 1} (${name}).`,
                `Allowed roles${subject}: ${reference.roles.join(', ')}.`,
                defaults,
                specific,
                'Do not copy visual properties from this input that are not named by its allowed roles.',
                `Take every property its allowed roles do name from this input${subject}, even where the description reads otherwise.`,
            ].join(' ');
        });

    return [
        'VISUAL REFERENCE CONTRACT',
        'The attached input images are numbered in the order below.',
        // A role is a saved, per-picture decision; a description is typed once,
        // for one run. Ranking the description above the roles is what let the
        // sentence «she has long loose hair» replace a reference the table had
        // deliberately tagged — measured, on a scene where three subjects lost
        // their faces at once while the very images of them were attached.
        // The escape hatch is the reference's own instruction, which still wins
        // over everything: that is where «keep the design, make it white» goes.
        'Resolve conflicts in this exact order: a reference-specific instruction; then the roles an input names, for the properties they name; then the user description and shot controls; then the campaign appearance dossier.',
        // Roles are scoped to the subject their input is labelled with, and the
        // tie-break with them. Stated globally, a scene of three subjects made
        // one `subject_identity` out of three: measured on a scene where the
        // artefact, third in priority, was drawn as a generic version of itself
        // because the two portraits ahead of it claimed the same tag.
        'Each input names its subject, and its roles govern that subject only. Two inputs of different subjects never conflict, however many roles they share.',
        'A property of a subject that no input of that subject claims through its allowed roles is governed by the description.',
        'A higher-priority input appears earlier. When two inputs of the same subject claim the same role and their instructions do not resolve the conflict, follow the earlier input.',
        // Scoping the roles to a subject left rendering unowned: per subject it
        // falls to a description that never mentions a medium, and the pixels of
        // that subject's own reference win. Measured — a plush drawn with the
        // clean line and flat shading of its reference sheet, standing inside a
        // matte painting where the two people beside it kept the brushwork.
        //
        // Both sentences are narrower than they look, because the first draft
        // was not and cost a whole generation: it named `level of detail` as
        // part of style and said to *redraw* every subject, which the model took
        // as leave to reinterpret them — and an artefact whose identity is
        // almost entirely applied detail (a stitched eye, a patch, a collar)
        // came back as a plain poppet again. Style is the hand, nothing else.
        'Rendering style — the medium, brushwork, line quality, grain and finish — belongs to the whole picture, never to a subject. Take it only from an input whose allowed roles name style, and otherwise from the description alone.',
        'Paint every subject with that one technique, including subjects whose input is drawn, rendered or photographed in another. This governs how a subject is painted and never what it is: its shapes, markings, colours and small details still come from its own inputs, at full fidelity and in full, however differently those inputs were drawn.',
        // The other half of the same distinction, and the one that was missing.
        // An input is a record of a subject and also a finished picture of it —
        // somebody chose its camera, its crop and how much of the frame the
        // subject fills — and nothing here said the second half was not on offer.
        // Measured in production: a scene whose setting carried an input at the
        // exact aspect of the output came back as that input with the cast
        // composited onto it, each figure at the scale of its own portrait file.
        // Deliberately narrower than «redraw every subject», which this file has
        // already paid to learn is read as leave to reinterpret them: what is
        // drawn again is the viewpoint, the pose and the size — never the subject.
        'Every subject is drawn again for this picture: its own viewpoint, its own pose, and a size that agrees with the scene\'s perspective and with the other subjects. Never reproduce an input\'s framing, crop, margins or background, and never place a subject at the size it happens to have in its own input. What an input gives is what its subject is — shapes, markings, colours and detail, at full fidelity — never how that input was framed.',
        ...entries,
    ].join('\n');
}

export interface ImageModelCapabilities {
    supportsReferences: boolean;
    maxReferences: number;
    supportsIdentityReferences: boolean;
    /** People whose likeness is preserved. `null` when the model states no figure. */
    maxIdentityReferences: number | null;
    /** Things drawn at high fidelity — a building, a weapon. `null` when unstated. */
    maxObjectReferences: number | null;
    maxStyleReferences: number | null;
    inputFidelity: 'automatic-high' | 'configurable' | 'unsupported';
}

const NO_REFERENCES: ImageModelCapabilities = {
    supportsReferences: false,
    maxReferences: 0,
    supportsIdentityReferences: false,
    maxIdentityReferences: 0,
    maxObjectReferences: 0,
    maxStyleReferences: 0,
    inputFidelity: 'unsupported',
};

/**
 * One capability matrix for HTTP validation, estimates and the runner.
 * Unknown model ids are intentionally conservative: a paid request must not be
 * the experiment that discovers whether its selected references were ignored.
 */
export function imageModelCapabilities(
    provider: AIProvider,
    model: string,
): ImageModelCapabilities {
    if (provider === 'openai') {
        // 2 and 2.5 alike, including the dated and named builds — `sunburst` and
        // `flare` are two of them. Measured against the API on 2026-09-11:
        // `gpt-image-2.5-sunburst` takes two reference images and answers 400
        // `invalid_input_fidelity_model` to `input_fidelity`, which is exactly
        // what `automatic-high` means here. Without this they fell through to
        // NO_REFERENCES, so choosing the newest OpenAI model silently dropped
        // every picture the table had ticked.
        if (model === 'gpt-image-2' || /^gpt-image-2(\.\d+)?[-.]/.test(model)) {
            return {
                supportsReferences: true,
                // What `images.edit` documents for the GPT image family.
                maxReferences: OPENAI_MAX_INPUT_IMAGES,
                supportsIdentityReferences: true,
                maxIdentityReferences: null,
                maxObjectReferences: null,
                maxStyleReferences: null,
                inputFidelity: 'automatic-high',
            };
        }
        if (model === 'gpt-image-1' || model === 'gpt-image-1.5') {
            return {
                supportsReferences: true,
                maxReferences: OPENAI_MAX_INPUT_IMAGES,
                supportsIdentityReferences: true,
                maxIdentityReferences: null,
                maxObjectReferences: null,
                maxStyleReferences: null,
                inputFidelity: 'configurable',
            };
        }
        if (model === 'gpt-image-1-mini') {
            return {
                supportsReferences: true,
                maxReferences: OPENAI_MAX_INPUT_IMAGES,
                supportsIdentityReferences: true,
                maxIdentityReferences: null,
                maxObjectReferences: null,
                maxStyleReferences: null,
                inputFidelity: 'unsupported',
            };
        }
        return NO_REFERENCES;
    }

    if (provider === 'gemini') {
        if (model === 'gemini-3-pro-image' || model.startsWith('gemini-3-pro-image-')) {
            return {
                supportsReferences: true,
                // Google publishes this one: fourteen inputs blended, of which at
                // most five may carry a person's identity.
                maxReferences: 14,
                supportsIdentityReferences: true,
                maxIdentityReferences: 5,
                maxObjectReferences: 6,
                maxStyleReferences: 3,
                inputFidelity: 'automatic-high',
            };
        }
        if (model === 'gemini-3.1-flash-image' || model.startsWith('gemini-3.1-flash-image-')) {
            return {
                supportsReferences: true,
                maxReferences: MAX_REFERENCE_IMAGES,
                supportsIdentityReferences: true,
                maxIdentityReferences: 4,
                maxObjectReferences: null,
                maxStyleReferences: null,
                inputFidelity: 'automatic-high',
            };
        }
        if (model === 'gemini-2.5-flash-image' || model.startsWith('gemini-2.5-flash-image-')) {
            return {
                supportsReferences: true,
                maxReferences: 3,
                supportsIdentityReferences: true,
                maxIdentityReferences: 3,
                maxObjectReferences: null,
                maxStyleReferences: null,
                inputFidelity: 'automatic-high',
            };
        }
        if (model === 'gemini-3.1-flash-lite-image' || model.startsWith('gemini-3.1-flash-lite-image-')) {
            return {
                supportsReferences: true,
                maxReferences: MAX_REFERENCE_IMAGES,
                supportsIdentityReferences: false,
                maxIdentityReferences: 0,
                maxObjectReferences: 0,
                maxStyleReferences: null,
                inputFidelity: 'automatic-high',
            };
        }
        // Imagen has no reference-image input in the adapter used by this app.
        return NO_REFERENCES;
    }

    return NO_REFERENCES;
}

/*
 * Tags that say "this is the same subject", and therefore ask the model for the
 * fidelity a likeness needs. A building's architecture and an artifact's
 * silhouette are their likeness, exactly as a face is a person's.
 */
const IDENTITY_ROLES = new Set<ReferenceRole>([
    'whole_image', 'subject_identity', 'face', 'body', 'hair', 'architecture', 'form',
]);

/*
 * The half of those that can only be a thing.
 *
 * The providers do not budget likeness as one pool: Google's figure is five
 * *people* alongside six *objects*, and counting a room and a sword against the
 * party's five was our own arithmetic refusing a scene the model would have
 * drawn. Only these two tags are unambiguous, so the other five stay on the
 * person budget — a `subject_identity` on a sword costs a slot it did not need,
 * which is the safe direction to be wrong in.
 */
const OBJECT_IDENTITY_ROLES = new Set<ReferenceRole>(['architecture', 'form']);

const carriesRole = (
    reference: Pick<ReferenceManifestEntry, 'roles'>,
    roles: Set<ReferenceRole>,
): boolean => reference.roles.some(role => roles.has(role));

export function validateReferenceCapabilities(
    provider: AIProvider,
    model: string,
    references: Array<Pick<ReferenceManifestEntry, 'roles'>>,
): ImageModelCapabilities {
    const capabilities = imageModelCapabilities(provider, model);
    if (references.length === 0) return capabilities;
    if (!capabilities.supportsReferences) {
        throw new ReferenceContractError(`${model} cannot use reference images`);
    }
    if (references.length > capabilities.maxReferences) {
        throw new ReferenceContractError(
            `${model} accepts at most ${capabilities.maxReferences} reference images in this application`,
        );
    }

    const identity = references.filter(reference => carriesRole(reference, IDENTITY_ROLES));
    if (identity.length > 0 && !capabilities.supportsIdentityReferences) {
        throw new ReferenceContractError(`${model} cannot preserve subject identity from a reference image`);
    }
    const objectCount = identity.filter(reference =>
        carriesRole(reference, OBJECT_IDENTITY_ROLES)).length;
    const personCount = identity.length - objectCount;
    if (capabilities.maxIdentityReferences !== null && personCount > capabilities.maxIdentityReferences) {
        throw new ReferenceContractError(
            `${model} accepts at most ${capabilities.maxIdentityReferences} identity references`,
        );
    }
    if (capabilities.maxObjectReferences !== null && objectCount > capabilities.maxObjectReferences) {
        throw new ReferenceContractError(
            `${model} accepts at most ${capabilities.maxObjectReferences} object references`,
        );
    }

    const styleCount = references.filter(reference => reference.roles.includes('style')).length;
    if (capabilities.maxStyleReferences !== null && styleCount > capabilities.maxStyleReferences) {
        throw new ReferenceContractError(
            `${model} accepts at most ${capabilities.maxStyleReferences} style references`,
        );
    }
    return capabilities;
}

export function needsHighInputFidelity(references: Array<Pick<ReferenceManifestEntry, 'roles'>>): boolean {
    return references.some(reference => reference.roles.some(role => IDENTITY_ROLES.has(role)));
}

/**
 * How many faces have to share the canvas.
 *
 * The same count `validateReferenceCapabilities` budgets against the model's
 * ceiling, asked for a different reason: it also decides how much canvas the
 * picture needs. One subject fills a frame at any size — which is why every
 * portrait this product has drawn at 1K has been fine — while five share it, and
 * at 1376x768 a face is a few dozen pixels wide, less than a face needs to be
 * anybody. A room and a sword do not compete for that space the way a face does,
 * so they are not counted.
 */
export function personIdentityCount(references: Array<Pick<ReferenceManifestEntry, 'roles'>>): number {
    const identity = references.filter(reference => carriesRole(reference, IDENTITY_ROLES));
    return identity.length - identity.filter(reference =>
        carriesRole(reference, OBJECT_IDENTITY_ROLES)).length;
}
