/**
 * What actually happened, for a picture of a moment that really occurred.
 *
 * A scene used to be drawn from two things: the words somebody typed, and the
 * *identity* of whoever they named — the appearance dossier and the reference
 * portrait. Nobody ever asked the campaign how the moment went. So «the meeting
 * of Sephirot and the Retore delle Spore at the Nosocomio» came out as three
 * correct people in an invented room, while the table's own recordings held the
 * light, the doorway, the face and the words.
 *
 * This is the retrieval half. It is `entityAppearance.ts` pointed at a moment
 * instead of a subject, and it keeps that file's one real idea: a claim exists
 * only as a `{ field, value, evidence }` triple, and `normalizeSceneBrief`
 * discards anything unquoted, off-vocabulary, or about somebody who is not in
 * the picture. Telling a model not to invent is a wish; giving it nowhere to put
 * an invention is a design.
 *
 * What it deliberately does **not** do is write the prompt. The values are the
 * model's words, the sentences are ours (`renderSceneMoment`) — the same split
 * as `renderAppearanceText`, and for the same reason: a second generative pass
 * to «say it better» is a second chance to say something that was never there.
 */

import type { AIProvider } from '../../config';
import { getAnalystClient } from '../config';
import { scopeForCampaign } from '../ai/scope';
import { aiOutputDirective, getCampaignLocale } from '../../i18n';
import { SCENE_BRIEF_OUTPUT_SCHEMA } from './outputSchemas';
import { AgentTool, runAgent } from './runtime';
import { entityProfileRepository } from '../../db/repositories/EntityProfileRepository';
import { locationRepository } from '../../db/repositories/LocationRepository';
import { recordingRepository } from '../../db/repositories/RecordingRepository';
import { db } from '../../db/client';
import { createAppearanceTools, createBardoTools, createTranscriptReadingTools } from './tools';
import type { TraitConfidence, TraitSource } from '../../db/types';

export const SCENE_BRIEF_MAX_TURNS = 6;
export const SCENE_BRIEF_MAX_TOOL_CALLS = 8;
/** What one tool answer typically weighs, for the price quote. Same as the appearance analysis. */
export const SCENE_BRIEF_EXPECTED_TOOL_RESULT_CHARS = 8000;

/**
 * What can be said about the moment itself.
 *
 * Closed, like `APPEARANCE_FIELDS`, and for the same two reasons: the sentence
 * downstream has one place for each field, and a closed list is the filter that
 * turns «whatever the model felt like naming» into something the composer can
 * rely on. Nothing here is about plot: a picture cannot show a motive.
 */
export const SCENE_FIELDS = [
    'setting', 'light', 'weather', 'time_of_day', 'staging', 'mood', 'focal_moment',
] as const;

/**
 * What can be said about one person in it.
 *
 * `state`, `wearing` and `carrying` are the whole point of the split: they are
 * how the subject was *that evening* — covered in blood, in a nightshirt, rain
 * still on them — while who they are stays with the sheet and the reference
 * portrait. An identity trait (hair, build, face) has no field here on purpose.
 */
export const SUBJECT_FIELDS = [
    'action', 'pose', 'expression', 'state', 'wearing', 'carrying',
] as const;

export type SceneField = typeof SCENE_FIELDS[number];
export type SubjectField = typeof SUBJECT_FIELDS[number];

export interface SceneBriefInput {
    campaignId: number;
    /** The words the person wrote, with every `@name` already put back as the real name. */
    request: string;
    /** Who the description named. Only these may be described. */
    cast: Array<{ name: string; kind: string }>;
}

export interface SceneBriefLine {
    field: string;
    value: string;
    evidence: string;
    source: TraitSource;
    session: string | null;
    confidence: TraitConfidence;
}

export interface SceneSubjectLine extends SceneBriefLine {
    /** Exactly one of the cast's names. Anything else is discarded. */
    name: string;
}

export interface SceneBrief {
    /** The records hold this moment. False means nothing survived the filter. */
    found: boolean;
    scene: SceneBriefLine[];
    subjects: SceneSubjectLine[];
    /**
     * Who was speaking, and what they said.
     *
     * Kept for the record, never for the picture: `NO_TEXT_RULE` forbids text in
     * the image, and a quoted line in a prompt is an invitation to draw a speech
     * bubble. Only the *names* reach the prompt, as «mid-sentence».
     */
    dialogue: Array<{ speaker: string; line: string; session: string | null }>;
    /** What was looked for and is genuinely not in the records. */
    notRecorded: string[];
}

export interface SceneBriefResult extends SceneBrief {
    /**
     * The agent produced an answer at all.
     *
     * Not the same as `found`, and the difference costs money to confuse. `found:
     * false` means «I read the records and they hold nothing about this moment» —
     * a real answer, worth keeping. `answered: false` means the run ended with
     * nothing: turns exhausted, or every call refused by an overloaded provider.
     * Both arrive here as an empty brief, and only the first one may be believed.
     */
    answered: boolean;
    /**
     * Evidence sources that failed during the run, by tool name.
     *
     * A third state beside the two above, and it looks exactly like `found: false`
     * from the outside: the agent answered, and answered «nothing is recorded»,
     * because the source that would have said otherwise was broken. Measured — a 429
     * on the embedding quota made `search_historical_rag` return an empty list, and a
     * fight the campaign plainly played came back as thirty-eight unrecorded fields.
     */
    toolFailures: string[];
    tokens: { input: number; output: number; inputChars: number; outputChars: number; cached?: number };
    provider: AIProvider;
    model: string;
}

export const SCENE_BRIEF_SYSTEM_PROMPT = [
    'You establish what happened in one moment of a tabletop campaign, strictly from that campaign\'s own records.',
    'You are a reporter of those records, not an illustrator and not a storyteller.',
    'Every claim you make must quote the material it came from. A claim you cannot quote is one you must not make.',
    'A claim the records do not hold is a claim you must report as absent, not one you may reconstruct — and reporting one claim absent never excuses you from reporting the ones beside it that the records do hold.',
].join(' ');

export interface SceneBriefPreparation {
    tools: AgentTool[];
    systemPrompt: string;
    userPrompt: string;
}

/**
 * Everything the run needs, built without a provider client.
 *
 * Pure, exactly like `prepareAppearanceAnalysis`: the estimate endpoint sizes
 * this call while holding no credential, and the rules stay testable without
 * mocking an SDK.
 */
export function prepareSceneBrief(input: SceneBriefInput): SceneBriefPreparation {
    const names = input.cast.map(member => member.name);
    const place = establishedPlaceBlock(input.campaignId, names);

    const userPrompt = `Establish how this moment actually went, using ONLY this campaign's records.

## THE MOMENT SOMEBODY ASKED FOR
${input.request}

## WHO IS IN IT — use these exact names in "name", and no others
${names.length > 0 ? names.join(', ') : '(nobody was named)'}
${place}

## FIELD VOCABULARY — use these exact names in "field", and no others
For "scene": ${SCENE_FIELDS.join(', ')}
For "subjects": ${SUBJECT_FIELDS.join(', ')}

## BINDING RULES
1. Every line needs "evidence": the words from the material that say it, quoted as closely as you can.
2. The "value" may never say more than its "evidence" says. Keep every hedge and every qualifier the material used — "as if", "it seems", "although", "but the legs disperse" — because that is usually where the whole visible meaning is. A creature that GREW OUT OF a corpse and one SITTING ON a corpse can be quoted from the same sentence and are two different pictures. A value that drops the qualifier is an invention wearing a real quote, and the evidence check cannot catch it.
3. Where it happened is given to you above when the records know it: do not spend a search establishing it, and use it for "setting". Call search_transcripts for each name above — then, and this is the half that decides whether the picture has a scene in it at all, for the WORDS of the moment itself: the objects, the room, what was done. Names find who was talked about; a master describing a scene says «vedete», «il corpo», «l'altare» and names nobody, so the staging is usually found by its own words and by nothing else. Use read_transcript_around to read more of a passage worth reading, and search_historical_rag for what earlier sessions concluded.
4. A request is several claims, not one. Report each separately: every claim you can quote goes in "scene" or "subjects" with its evidence, every claim you cannot goes in "not_recorded". The meeting can be recorded while the exact gesture asked for is not, and then you report the meeting and list the gesture as absent. Never reconstruct a claim you could not find — and never discard one you could, because another claim in the same sentence was invented.
4b. The requested moment is an exact temporal frame. Report only facts that are simultaneously visible in that frame. Do not replace it with setup from immediately before or consequences from immediately after — falling, collapsing, death or aftermath belong only when the request explicitly asks for that state.
5. Only what a picture can show: where people stand, what they do with their hands and faces, the light, the weather, the state of the room. Motives, plot and rules are not visible.
6. "subjects" is for how somebody was **in that moment** — an action, a pose, an expression, blood or rain on them, what they wore and carried that evening. Never their permanent looks: their face, build and hair are already known and must not be restated here.
7. "dialogue" holds what was actually said, and it is evidence for a face, not a caption. It will never be written in the picture.
7b. Never write a name that is not in "WHO IS IN IT" above — not in a value, not in "staging", not anywhere. A master describing a scene addresses the players by their own names ("vedi Canui che è a terra davanti a te"), and those names are people at the table, not figures in the room. Rewrite such a sentence from the room's point of view, or leave that half of it out.
8. "confidence" is HIGH only for a plain, explicit statement about this moment. A simile, a hedge or anything you had to infer is MEDIUM at most, however clearly the sentence reads. LOW for a single vague mention.
9. One "setting", one place. A session describes rooms one after another, and a passage about the room somebody looks INTO is not about the room they stand in. When two passages describe different places, take the one where this moment happens and leave the other out; never merge them into a room that never existed.
10. Prefer the most recent and most specific passage when two disagree.
11. Return only JSON matching the schema. No commentary.

Empty lists are the right answer only when the records hold nothing at all about these people in this place. A moment the records hold in part is reported in part, never thrown away whole.`;

    return {
        tools: [
            ...createBardoTools(input.campaignId),
            ...createAppearanceTools(input.campaignId),
            ...createTranscriptReadingTools(input.campaignId),
        ],
        systemPrompt: SCENE_BRIEF_SYSTEM_PROMPT,
        // Same rule as the appearance dossier: the values are the campaign's words,
        // quoted from its own records, and `renderSceneMoment` puts them into our
        // English sentences. Only the language of the values is declared here.
        userPrompt: userPrompt + aiOutputDirective(getCampaignLocale(input.campaignId)),
    };
}

/**
 * The place these people were in, handed over instead of searched for.
 *
 * Every recording carries the location the table was in, and the atlas carries what
 * that place looks like — both already written, both free. The agent was spending
 * tool calls to rediscover them and running out: on the five-subject scene that
 * prompted this, the names alone consumed the whole budget of eight and all seven
 * scene fields came back «not recorded», so the composed prompt had no setting in it
 * and the model invented a corridor. Meanwhile the atlas entry for that very evening
 * read «camera rituale dove i quattro pilastri di corpi pietrificati sono ormai
 * crollati. Il cerchio magico…» — the columns and the circle, on file, unread.
 *
 * Empty when the recordings do not say, which is the honest answer and leaves the
 * agent exactly where it was.
 */
export function establishedPlace(campaignId: number, names: string[]): {
    where: string;
    description: string;
} | null {
    const setting = recordingRepository.sceneSetting(campaignId, names);
    if (!setting?.micro_location) return null;

    const atlas = locationRepository.findAtlasEntryByName(
        campaignId,
        setting.macro_location ?? '',
        setting.micro_location,
    );
    const profile = atlas
        ? entityProfileRepository.getForEntity(campaignId, 'location', String(atlas.short_id ?? ''))
        : null;

    return {
        where: [setting.macro_location, setting.micro_location].filter(Boolean).join(' — ')
            + (setting.session_number ? ` (session ${setting.session_number})` : ''),
        description: [
            placeAsItWas(campaignId, setting) ?? atlas?.description?.trim(),
            profile?.appearance_text?.trim(),
        ].filter(Boolean).join(' '),
    };
}

/**
 * The room as it stood at that moment, not as it was left.
 *
 * `location_atlas.description` is the place's **current** state — everything that
 * has ever happened there, summed. For the room this fight is in it reads «i
 * quattro pilastri sono ormai crollati», «il cerchio magico è stato
 * permanentemente disattivato», «dopo la caduta della Dama Bianca»: the rubble,
 * offered as the backdrop for drawing the fight that made it. The model did as it
 * was told and left out the standing pillars and the lit circle.
 *
 * `atlas_history` keeps its entries against the session that produced them, so the
 * place can be read as of the evening the moment belongs to. What that history
 * holds is two different kinds of row, and telling them apart is the whole trick:
 * some **describe** the place — «camera rituale con terrazzamenti, quattro
 * pilastri formati da corpi pietrificati e un altare luminescente» — and some
 * record only what **changed** — «i quattro pilastri sono crollati». A session
 * usually leaves both, and the change is by definition the outcome of the very
 * moment being drawn.
 *
 * So: everything up to and including that evening, and of those the fullest, which
 * is the description rather than the delta. Length as the proxy for «there is a
 * room in here» is the same call `transcriptSessionAround` already makes for the
 * same reason. Null when the history says nothing, and the caller keeps today's row.
 */
function placeAsItWas(
    campaignId: number,
    setting: { macro_location: string | null; micro_location: string | null; session_number: number | null },
): string | null {
    if (setting.session_number === null || !setting.micro_location) return null;

    // The recording froze the place's names; the atlas answers by its id.
    const place = locationRepository.findAtlasEntryByName(campaignId, setting.macro_location ?? '', setting.micro_location);
    const known = (place ? locationRepository.getAtlasHistory(place.id) : [])
        .map(entry => ({
            description: entry.description?.trim() ?? '',
            session: sessionNumberOf(entry.session_id),
        }))
        .filter(entry => entry.description !== ''
            && entry.session !== null
            && entry.session <= setting.session_number!);

    return known.sort((a, b) => b.description.length - a.description.length)[0]?.description ?? null;
}

/** Which evening a history row belongs to, or null for one that names no session. */
function sessionNumberOf(sessionId: string | null): number | null {
    if (!sessionId) return null;
    const row = db.prepare('SELECT session_number FROM sessions WHERE session_id = ?')
        .get(sessionId) as { session_number: number | null } | undefined;
    return row?.session_number ?? null;
}

/** The same place, as the block the agent reads. */
function establishedPlaceBlock(campaignId: number, names: string[]): string {
    const place = establishedPlace(campaignId, names);
    if (!place) return '';
    return [
        '',
        '## WHERE THIS HAPPENED — established from the recordings themselves, no search needed',
        place.where,
        place.description,
    ].filter(Boolean).join('\n');
}

/**
 * Turns the model's lists into a brief, dropping what it may not claim.
 *
 * This is where the guarantee lives — not in the prompt above. A line without
 * evidence, with a field outside the vocabulary, or about somebody who is not in
 * the picture never reaches the composer, and if nothing survives, `found`
 * becomes false however confidently the model set it.
 */
export function normalizeSceneBrief(
    cast: Array<{ name: string }>,
    output: any,
): SceneBrief {
    const sceneVocabulary = new Set<string>(SCENE_FIELDS);
    const subjectVocabulary = new Set<string>(SUBJECT_FIELDS);
    // Matched on the resolved name, never on the `@token`: the token is how it
    // was typed, the name is what the campaign calls it.
    const known = new Map(cast.map(member => [member.name.toLowerCase(), member.name]));

    const scene: SceneBriefLine[] = [];
    for (const row of asRows(output?.scene)) {
        const line = asLine(row, sceneVocabulary);
        if (line) scene.push(line);
    }

    const subjects: SceneSubjectLine[] = [];
    for (const row of asRows(output?.subjects)) {
        const name = known.get(text(row?.name).toLowerCase());
        if (!name) continue;
        const line = asLine(row, subjectVocabulary);
        if (line) subjects.push({ ...line, name });
    }

    const dialogue: SceneBrief['dialogue'] = [];
    for (const row of asRows(output?.dialogue)) {
        const speaker = known.get(text(row?.speaker).toLowerCase());
        const line = text(row?.line);
        // A line with no words, or spoken by somebody who is not in the picture,
        // says nothing about a face we are about to draw.
        if (!speaker || !line || !text(row?.evidence)) continue;
        dialogue.push({ speaker, line, session: text(row?.session) || null });
    }

    const notRecorded = asRows(output?.not_recorded)
        .map(entry => (typeof entry === 'string' ? entry.trim() : ''))
        .filter(entry => entry !== '');

    const found = scene.length > 0 || subjects.length > 0;
    return { found, scene, subjects, dialogue, notRecorded };
}

function asRows(value: unknown): any[] {
    return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/** One line, or nothing: the three checks that decide whether a claim exists. */
function asLine(row: any, vocabulary: Set<string>): SceneBriefLine | null {
    const field = text(row?.field);
    const value = text(row?.value);
    const evidence = text(row?.evidence);
    if (!vocabulary.has(field) || value === '' || evidence === '') return null;

    return {
        field,
        value,
        evidence,
        source: asSource(row?.source),
        session: text(row?.session) || null,
        confidence: asConfidence(row?.confidence),
    };
}

const SOURCES: TraitSource[] = ['sheet', 'history', 'faction', 'transcript', 'rag'];

function asSource(value: unknown): TraitSource {
    return SOURCES.includes(value as TraitSource) ? value as TraitSource : 'rag';
}

function asConfidence(value: unknown): TraitConfidence {
    return value === 'HIGH' || value === 'MEDIUM' || value === 'LOW' ? value : 'LOW';
}

/**
 * The moment, as the image model reads it.
 *
 * Composed here rather than asked of the model, exactly like
 * `renderAppearanceText`: the values are its words, the sentences are ours. That
 * is what keeps «the room was dark» from becoming a paragraph about atmosphere
 * on the way to the picture.
 *
 * Subject lines are **not** here: they belong on that subject's line in the CAST
 * block, next to the reference picture that says who they are.
 */
export function renderSceneMoment(
    brief: SceneBrief | null | undefined,
    establishedSetting: string | null = null,
    options: {
        /**
         * Everyone the picture may contain, so the block can say so out loud.
         *
         * A `staging` line is the master's own sentence and it is addressed to
         * the table: «Frattura colpisce Kanuii, che si piega a terra ed è
         * visibile a **Tommy** accasciata davanti a lui». Tommy is a player, not
         * a character — no sheet, no portrait, not in the cast — and the model
         * drew him, because a name in a sentence about a room is a person in
         * that room unless something says otherwise. This is that something.
         */
        cast?: string[];
        /**
         * The description named a place, so the records' own `setting` stays out.
         *
         * The two are rarely the same room and the prompt can only draw one:
         * this very scene carried the Nosocomio in the MOMENT and the Caverna in
         * the CAST, and the giant mushrooms it came back with are written in the
         * first of those. Somebody who typed `@place` has chosen; what the
         * records say instead is reported to them, not painted over them.
         */
        suppressSetting?: boolean;
    } = {},
): string | null {
    const said = (field: SceneField) => (brief?.found
        ? brief.scene.find(line => line.field === field)?.value ?? null
        : null);
    if (!brief?.found && !establishedSetting) return null;

    const setting = options.suppressSetting ? null : said('setting') ?? establishedSetting;
    const sentences = [
        setting,
        said('time_of_day'),
        said('light'),
        said('weather'),
        said('staging'),
        said('focal_moment'),
        said('mood'),
    ].filter((value): value is string => value !== null && value.trim() !== '');

    if (sentences.length === 0) return null;

    const body = sentences.map(sentence => sentence.replace(/\s*[.;]\s*$/, '')).join('. ');
    const named = (options.cast ?? []).filter(name => name.trim() !== '');
    // The cap applies to what the agent produced, never to the containment line
    // below it: a long moment must not be able to truncate the one sentence that
    // keeps a player's name out of the picture.
    return [
        [
            'MOMENT',
            'This happened at the table: draw this moment, not an interpretation of it.',
            `${body}.`,
        ].join('\n').slice(0, MAX_MOMENT_CHARS),
        ...(named.length > 0
            ? [`The only people in this picture are ${named.join(', ')}. Any other name above`
                + ' belongs to somebody who was at the table, not in the room: draw no figure'
                + ' for it.']
            : []),
    ].join('\n');
}

/**
 * How much of the moment may reach the prompt.
 *
 * Its own ceiling, separate from `MAX_USER_PROMPT_CHARS`: that one bounds what a
 * person typed, this one bounds what we assembled, and letting the two share a
 * budget would make a long question eat the evidence.
 */
export const MAX_MOMENT_CHARS = 1500;

/**
 * What each person was doing, keyed by name, for the CAST block.
 *
 * One sentence per subject, in a fixed order so the same brief always reads the
 * same way. Whoever spoke is marked as mid-sentence — the words themselves stay
 * out, because the picture may not contain text.
 */
export function subjectMoments(brief: SceneBrief | null | undefined): Map<string, string> {
    const moments = new Map<string, string>();
    if (!brief?.found) return moments;

    const speakers = new Set(brief.dialogue.map(entry => entry.speaker));

    for (const name of new Set(brief.subjects.map(line => line.name))) {
        const of = (field: SubjectField) => brief.subjects
            .filter(line => line.name === name && line.field === field)
            // The values are whole sentences and already end in one. Joining them
            // as they came produced «…un attacco violentissimo.. in this moment:
            // Una lanterna..», which is what a model is handed and has to read.
            .map(line => line.value.trim().replace(/\s*[.;]+\s*$/, ''))
            .filter(value => value !== '');

        const doing = [...of('action'), ...of('pose'), ...of('expression')];
        const looking = [...of('state'), ...of('wearing'), ...of('carrying')];
        const parts: string[] = [];
        if (doing.length > 0) parts.push(doing.join('; '));
        // Somebody the records describe as dying or senseless is not mid-sentence,
        // whatever they managed to say. Kanuii's last words are in the transcript
        // and this line put «mid-sentence, speaking» next to «morente» in the same
        // paragraph, which is two instructions for one face.
        if (speakers.has(name) && !SENSELESS.test(looking.join(' '))) {
            parts.push('mid-sentence, speaking');
        }
        if (looking.length > 0) parts.push(`in this moment: ${looking.join(', ')}`);
        if (parts.length > 0) moments.set(name, `${parts.join('. ')}.`);
    }
    return moments;
}

/**
 * States in which a face is not talking, in the two languages a brief is written in.
 *
 * ponytail: a word list over the records' own prose; a structured
 * `consciousness` field on the brief if this starts missing cases.
 */
const SENSELESS = /\b(morente|moribond|priva? di sensi|svenut|incoscien|agonizzante|dying|unconscious|senseless|barely conscious)/i;

/**
 * Runs the retrieval on the **analyst** phase.
 *
 * The same choice `runEntityAppearanceAgent` makes, for the same reason: this
 * pass has to read several recordings, weigh two accounts of one evening and
 * decide it found nothing rather than fill the gap. That is not work for the
 * cheapest configured model.
 */
export async function runSceneBriefAgent(input: SceneBriefInput): Promise<SceneBriefResult> {
    const prepared = prepareSceneBrief(input);
    const {
        client, model, provider, creds, scope,
        reasoningEffort: chosenEffort, temperature, contextTokens,
    } = await getAnalystClient(scopeForCampaign(input.campaignId));

    const result = await runAgent({
        name: 'Analista:scene',
        client,
        model,
        provider,
        creds,
        scope,
        temperature,
        contextTokens,
        maxTurns: SCENE_BRIEF_MAX_TURNS,
        jsonMode: true,
        outputSchema: SCENE_BRIEF_OUTPUT_SCHEMA,
        reasoningEffort: chosenEffort ?? 'medium',
        tools: prepared.tools,
        requireToolUse: true,
        requiredTools: ['search_transcripts'],
        maxToolCalls: SCENE_BRIEF_MAX_TOOL_CALLS,
        systemPrompt: prepared.systemPrompt,
        userPrompt: prepared.userPrompt,
    });

    return {
        ...normalizeSceneBrief(input.cast, result.output),
        // `runAgent` answers with `output: null` when it ran out of turns — which
        // is what an overloaded provider looks like from in here.
        answered: result.output !== null && result.output !== undefined,
        toolFailures: result.toolFailures ?? [],
        tokens: result.usage,
        provider,
        model,
    };
}
