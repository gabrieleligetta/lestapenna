import { randomUUID } from 'crypto';
import {
    BadRequestException,
    Injectable,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/types';
import { canWriteCampaign } from '../../services/campaignAccess';
import { EntityMediaStorage, type EntityMediaReadResult } from '../../services/entityMediaStorage';
import { transformImageVariants } from '../../utils/imageTransform';
import { campaignRepository } from '../../db/repositories/CampaignRepository';
import { campaignMediaRepository } from '../../db/repositories/CampaignMediaRepository';
import { aiJobRepository, parseAiJobParams, type AiJobRow } from '../../db/repositories/AiJobRepository';
import { aiJobEvents } from '../../services/aiJobs/events';
import { AiJobFailure, type AiJobHandler, type AiJobOutcome } from '../../services/aiJobs/types';
import { buildSceneCorrectionPrompt, buildScenePrompt, NothingToDrawError } from '../../bard/imagePrompt';
import type { ImageShape } from '../../bard/llm/image';
import { phaseConfigFor } from '../../bard/config';
import { scopeForCampaign } from '../../bard/ai/scope';
import {
    estimateAgentCost,
    getUsdEurRate,
    usdToEur,
    UNAVAILABLE_EXCHANGE_RATE,
} from '../../services/aiCostTransparency';
import {
    costUsdFor,
    hasKnownPrice,
    imageCostUsdFor,
    resolvePricingFor,
} from '../../services/pricingSource';
import { exchangeRateDto } from './dto/cost.dto';
import {
    MAX_REFERENCE_LABEL_CHARS,
    ReferenceContractError,
    validateReferenceCapabilities,
} from '../../bard/imageReferences';
import { ImageGenerationService } from './imageGeneration.service';
import { AiJobsService } from './aiJobs.service';
import type { AiJobAcceptedDto } from './dto/aiJob.dto';
import {
    applyMentions,
    type CastContribution,
    type CastMember,
    type Replacement,
} from '../../bard/promptCast';
import {
    prepareSceneBrief,
    runSceneBriefAgent,
    SCENE_BRIEF_EXPECTED_TOOL_RESULT_CHARS,
    SCENE_BRIEF_MAX_TOOL_CALLS,
    SCENE_BRIEF_MAX_TURNS,
    type SceneBrief,
} from '../../bard/agent/sceneBrief';
import { recordAgentSpend } from '../../services/aiJobs/agentSpend';
import { recordingRepository } from '../../db/repositories/RecordingRepository';
import { npcRepository } from '../../db/repositories/NpcRepository';
import type { ReferenceManifestEntry } from '../../bard/imageReferences';
import type { GenerateSceneDto, SceneDto, SceneEstimateDto } from './dto/scene.dto';
import { logger } from '../../utils/logger';

const log = logger('Scenes');

/**
 * The words to look for in a recording, for one subject.
 *
 * Its name, and — for an NPC — the aliases the sheet records. The table calls
 * people by a nickname more often than by the name written down, and Whisper
 * spells proper nouns however it hears them, so a single exact string is a poor
 * question to ask of a transcript.
 */
/**
 * The sessions a scene was drawn from, out of the brief kept with it.
 *
 * Empty for a scene somebody imagined — which is most of them, and not a
 * shortcoming: the badge means «this happened», and it may only appear when
 * there are quotes behind it.
 */
function recordSessions(generationRequestJson: string | null): string[] {
    if (!generationRequestJson) return [];
    try {
        const brief = (JSON.parse(generationRequestJson) as { brief?: SceneBrief | null }).brief;
        if (!brief?.found) return [];
        const sessions = [...brief.scene, ...brief.subjects]
            .map(line => line.session)
            .filter((session): session is string => typeof session === 'string' && session.trim() !== '');
        return [...new Set(sessions)].sort();
    } catch {
        // A request nobody can parse is a scene with no provenance, not an error.
        return [];
    }
}

function probeTerms(campaignId: number, member: CastMember): string[] {
    const terms = [member.name];
    if (member.kind === 'npc') {
        const aliases = npcRepository.getNpcByShortId(campaignId, member.key)?.aliases ?? '';
        for (const alias of aliases.split(',').map(entry => entry.trim())) {
            if (alias) terms.push(alias);
        }
    }
    return terms;
}

/**
 * What each name ended up giving, read back off a request already frozen.
 *
 * The live path asks `allocateCastReferences`, which decides it; here the
 * decision is history, so it is read from the manifest that was written down.
 */
function contributionsOf(params: SceneJobParams): CastContribution[] {
    const withPicture = new Set(params.references.map(reference => reference.id));
    return (params.cast ?? []).map(member => ({
        kind: member.kind,
        name: member.name,
        contribution: member.pictures.some(picture => withPicture.has(picture.id))
            ? 'image' as const
            : member.dossier ? 'text' as const : 'name-only' as const,
    }));
}

/** Same forecast the portrait estimate uses; one number, one meaning. */
const REFERENCE_INPUT_TOKEN_FORECAST = 1_500;

/** Everything a scene needs, written down while the request is still here. */
interface SceneJobParams {
    userPrompt: string;
    shape: ImageShape;
    shot: GenerateSceneDto['shot'];
    references: ReferenceManifestEntry[];
    cast: CastMember[];
    mentionReplacements: Replacement[];
    /** The person said this moment really happened, so the records get read. */
    fromRecords: boolean;
    /**
     * What to change about the picture this job is correcting.
     *
     * Present only on a job made by `refine`, and its presence is what makes the
     * run a correction: the references hold the previous attempt and nothing
     * else, so there is no cast to analyse and no records to read.
     */
    correction?: string | null;
    /**
     * What the reading found, written back once it is paid for.
     *
     * Absent on the first attempt and present on every one after it — including
     * a reading that found nothing, which is an answer worth not buying twice.
     */
    brief?: SceneBrief | null;
}

interface SceneJobResult {
    width: number;
    height: number;
    prompt: string;
    sources: string[];
    /** What the records gave, when they were read and held something. */
    brief?: SceneBrief | null;
    references: ReferenceManifestEntry[];
    shot: GenerateSceneDto['shot'];
    user_prompt: string | null;
    mode: 'prompt';
}

/**
 * Pictures of the campaign that belong to no one entity.
 *
 * A portrait has an owner and a slot on a sheet. A scene has neither: «Remi
 * finds Kishot in the Nosocomio» is not a picture *of* Remi, and filing it on
 * his sheet would make his gallery a scrapbook of everything he was ever in.
 *
 * So it is the same machinery pointed somewhere else. The brief is written by
 * `buildScenePrompt` instead of `buildPortraitPrompt`; everything after that —
 * the reference budget, the GPU lease, the cost row, the transcode, the bucket —
 * is `ImageGenerationService.drawAndStore`, because a second copy of the order
 * in which money is spent is how two money paths start to disagree.
 */
@Injectable()
export class ScenesService implements AiJobHandler {
    private readonly storage = new EntityMediaStorage();

    /**
     * A provider that was not there is waited out, not lost.
     *
     * The picture is the point of the job and it is the last thing bought: a
     * 5xx, an overload or a socket that died before it means the table has an
     * empty gallery and a failed row for something that never happened. The
     * first scene ever drawn from the records died exactly this way, on undici's
     * five-minute headers timeout, in the same quarter of an hour Gemini was
     * answering 503 to everything else.
     */
    readonly retryOnTransient = true;

    /**
     * And it resumes rather than restarts, which is what earns the retry.
     *
     * A scene spends in stages, so the register's `usage_run_id` cannot say
     * which of them was paid. Two things make the second attempt honest:
     * `analyseMissingCast` asks the database whether a dossier exists instead of
     * trusting the flag frozen in the request, and a brief already paid for is
     * written back into the job below. Without both, this flag would be a
     * licence to buy the same analysis twice.
     */
    readonly rerunsWithoutRepaying = true;

    constructor(
        private readonly images: ImageGenerationService,
        private readonly jobs: AiJobsService,
    ) {}

    /** The campaign's scenes, newest first, optionally only those showing one subject. */
    list(request: AuthenticatedRequest, filter?: { type: string; key: string }): SceneDto[] {
        const campaignId = request.campaignId!;
        const rows = campaignMediaRepository.list(
            campaignId,
            filter ? { entityType: filter.type, entityKey: filter.key } : undefined,
        );
        const subjects = campaignMediaRepository.subjectsOf(rows.map(row => row.id));

        return rows.map(row => ({
            id: row.id,
            title: row.title,
            prompt: row.prompt,
            width: row.width,
            height: row.height,
            imageUrl: `/api/v1/campaigns/${campaignId}/scenes/${row.id}/display`,
            subjects: (subjects.get(row.id) ?? []).map(subject => ({
                entity_type: subject.entity_type,
                entity_key: subject.entity_key,
                name: subject.name,
            })),
            record_sessions: recordSessions(row.generation_request_json),
            created_at: row.created_at,
        }));
    }

    /**
     * What it will cost, before anything is spent.
     *
     * Builds no client and reads no credential, like every other estimate here:
     * a table with no key configured still gets to see the price of the button.
     */
    async estimate(request: AuthenticatedRequest, body: GenerateSceneDto): Promise<SceneEstimateDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);

        const prompt = this.validatePrompt(body);
        const image = phaseConfigFor('image', scopeForCampaign(campaignId));
        const prepared = this.prepare(campaignId, body, image);

        const imagePricing = resolvePricingFor(image.provider, image.model, scopeForCampaign(campaignId));
        const imageCostUsd = imageCostUsdFor(imagePricing, image.model, 1);
        const referenceInputUsd = prepared.references.length === 0
            ? 0
            : costUsdFor(imagePricing, {
                input: prepared.references.length * REFERENCE_INPUT_TOKEN_FORECAST,
                output: 0,
                cached: 0,
            });
        const pendingAnalyses = prepared.cast.filter(member => member.needsAppearance);
        const analysisUsd = this.images.appearanceCostUsd(campaignId, pendingAnalyses);

        // A moment that really happened is read out of the recordings first —
        // but only if they hold anything about it, which costs nothing to ask.
        const wantsRecords = body?.from_records === true && prepared.cast.length > 0;
        const recordsFound = wantsRecords ? this.probeRecords(campaignId, prepared.cast) : 0;
        const quotedBrief = recordsFound > 0
            ? this.quoteBrief(campaignId, applyMentions(prompt, prepared.replacements), prepared.cast)
            : null;
        const briefUsd = quotedBrief ? quotedBrief.estimate.costUsd?.max ?? null : 0;

        const totalUsd = imageCostUsd === null || referenceInputUsd === null || analysisUsd === null
            || briefUsd === null
            ? null
            : imageCostUsd + referenceInputUsd + analysisUsd + briefUsd;
        const exchangeRate = totalUsd === null ? UNAVAILABLE_EXCHANGE_RATE : await getUsdEurRate();

        return {
            provider: image.provider,
            model: image.model,
            billable: true,
            pricing_available: totalUsd !== null && hasKnownPrice(imagePricing.source),
            estimated_cost_usd: totalUsd,
            estimated_cost_eur: totalUsd === null ? null : usdToEur(totalUsd, exchangeRate),
            reference_count: prepared.references.length,
            reference_input_cost_included: prepared.references.length === 0 || referenceInputUsd !== null,
            cast: prepared.contributions,
            appearance_analyses: pendingAnalyses.length,
            records_found: recordsFound,
            brief_provider: quotedBrief?.analyst.provider ?? null,
            brief_model: quotedBrief?.analyst.model ?? null,
            exchange_rate: exchangeRateDto(exchangeRate),
        };
    }

    /**
     * What a second attempt at the same scene costs.
     *
     * Less than the first, and the difference is the point of having its own
     * quote: the request is frozen in the job, so the appearance analyses are
     * already in the database and the reading of the records is already written
     * back into the params. What a redraw buys is the picture, and the input
     * tokens of the references it carries. Quoting it with `estimate()` would
     * charge the table, on paper, for two things it is not going to buy.
     */
    async redrawEstimate(request: AuthenticatedRequest, jobId: string): Promise<SceneEstimateDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        const params = this.decidableSceneParams(request, jobId);
        return this.quoteDraw(campaignId, params.references.length, contributionsOf(params));
    }

    /**
     * What correcting this picture costs.
     *
     * The same shape as a redraw and cheaper by two inputs: a correction sends
     * the attempt being corrected and nothing else — no portraits, no place —
     * because the identities and the setting are already drawn *in* that
     * attempt, and re-sending the pictures they came from is what invites the
     * model to compose the scene again instead of changing one thing in it.
     */
    async refineEstimate(request: AuthenticatedRequest, jobId: string): Promise<SceneEstimateDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        const params = this.decidableSceneParams(request, jobId);
        return this.quoteDraw(campaignId, 1, contributionsOf(params));
    }

    /** One picture, some number of inputs, nothing else bought. */
    private async quoteDraw(
        campaignId: number,
        referenceCount: number,
        cast: CastContribution[],
    ): Promise<SceneEstimateDto> {
        const image = phaseConfigFor('image', scopeForCampaign(campaignId));
        const imagePricing = resolvePricingFor(image.provider, image.model, scopeForCampaign(campaignId));
        const imageCostUsd = imageCostUsdFor(imagePricing, image.model, 1);
        const referenceInputUsd = referenceCount === 0
            ? 0
            : costUsdFor(imagePricing, {
                input: referenceCount * REFERENCE_INPUT_TOKEN_FORECAST,
                output: 0,
                cached: 0,
            });

        const totalUsd = imageCostUsd === null || referenceInputUsd === null
            ? null
            : imageCostUsd + referenceInputUsd;
        const exchangeRate = totalUsd === null ? UNAVAILABLE_EXCHANGE_RATE : await getUsdEurRate();

        return {
            provider: image.provider,
            model: image.model,
            billable: true,
            pricing_available: totalUsd !== null && hasKnownPrice(imagePricing.source),
            estimated_cost_usd: totalUsd,
            estimated_cost_eur: totalUsd === null ? null : usdToEur(totalUsd, exchangeRate),
            reference_count: referenceCount,
            reference_input_cost_included: referenceCount === 0 || referenceInputUsd !== null,
            cast,
            // Both already paid for by the attempt being replaced: the dossiers
            // are rows in `entity_profile` and the brief is in these very params.
            appearance_analyses: 0,
            records_found: 0,
            brief_provider: null,
            brief_model: null,
            exchange_rate: exchangeRateDto(exchangeRate),
        };
    }

    /**
     * The same request again, with the dice rolled a second time.
     *
     * A clone of the frozen params rather than a fresh reading of the form: the
     * description, the cast, the manifest and — above all — the brief travel
     * across unchanged, so what differs between the two pictures is the model's
     * answer and nothing else. Reading the records again would cost money *and*
     * change the question, since the analyst is free to report the setting in
     * full one run and in a clause the next.
     *
     * The refused attempt is discarded first, which is what makes this one
     * button rather than two: a table that wanted the old one kept would have
     * pressed the other one.
     */
    async redraw(request: AuthenticatedRequest, jobId: string): Promise<AiJobAcceptedDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Media storage is not configured');
        }
        const params = this.decidableSceneParams(request, jobId);
        // A one-time upload is released by the discard below, so the clone would
        // point at bytes that are gone. The scene composer never sends any —
        // a look belongs to a subject and a scene names its subjects — but the
        // failure would be a picture missing a face, not an error, so it is
        // refused here rather than discovered in the result.
        if (params.references.some(reference => reference.scope === 'scratch')) {
            throw new BadRequestException('A scene drawn from a one-time picture cannot be redrawn');
        }

        await this.images.discard(request, jobId);

        const job = aiJobRepository.enqueue({
            campaignId,
            kind: 'scene',
            targetType: 'campaign',
            targetKey: `scene:${randomUUID()}`,
            targetLabel: params.userPrompt.slice(0, 80),
            requestedBy: request.webSession.discordUserId,
            params,
        });
        aiJobEvents.emitEnqueued();
        return { job_id: job.id, status: job.status };
    }

    /**
     * This picture again, with one thing changed.
     *
     * The difference from a redraw is what is *not* sent. A redraw asks the same
     * question and hopes for a different answer; a correction says the answer was
     * nearly right, so the answer itself becomes the only input. The cast's
     * portraits and the place stay behind: their subjects are already drawn in the
     * attachment, at the sizes and in the poses the person has just looked at and
     * accepted, and re-sending the files they came from is exactly the arrangement
     * that made a scene come back as its own references composited together.
     *
     * The cast still travels — in the params, never into the prompt — because
     * `commit` files a scene under whom it shows, and that is a fact about the
     * picture rather than about how it was drawn.
     */
    async refine(
        request: AuthenticatedRequest,
        jobId: string,
        correction: string,
    ): Promise<AiJobAcceptedDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        // Before the storage check, deliberately: an empty correction is a bad
        // request whatever the bucket is doing, and answering 503 to it would
        // send somebody looking at their infrastructure over a blank textarea.
        const asked = correction.trim();
        if (!asked) throw new BadRequestException('A correction needs to say what to change');
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Media storage is not configured');
        }

        const job = this.jobs.requireDecidable(request, jobId);
        const params = this.decidableSceneParams(request, jobId);
        if (!job.result_original_key) {
            throw new NotFoundException('That picture is no longer waiting for a decision');
        }
        const drawn = await this.storage.getBuffer(job.result_original_key);
        if (!drawn) {
            throw new NotFoundException('That picture is no longer available — generate it again');
        }

        // Held before the refusal below, not after: `discard` deletes the job's
        // own bytes, and the whole point of this route is to keep them.
        const held = await this.images.holdResultAsScratch(
            campaignId,
            request.guildAccess!.guildId,
            request.webSession.discordUserId,
            drawn,
            params.userPrompt.slice(0, MAX_REFERENCE_LABEL_CHARS),
        );

        const references: ReferenceManifestEntry[] = [{
            id: held.id,
            scope: 'scratch',
            label: null,
            // The whole picture, frame included — the one case where that is the
            // request rather than the failure. Everywhere else `whole_image`
            // hands over a composition nobody asked to reuse; here the
            // composition is what must survive.
            roles: ['whole_image'],
            instruction: null,
            priority: 1,
        }];

        await this.images.discard(request, jobId);

        const enqueued = aiJobRepository.enqueue({
            campaignId,
            kind: 'scene',
            targetType: 'campaign',
            targetKey: `scene:${randomUUID()}`,
            targetLabel: params.userPrompt.slice(0, 80),
            requestedBy: request.webSession.discordUserId,
            params: {
                ...params,
                references,
                correction: asked,
                // Already read and already paid for by the attempt being
                // corrected; a correction reads nothing.
                fromRecords: false,
            } satisfies SceneJobParams,
        });
        try {
            this.images.attachScratchTo(campaignId, enqueued.id, references);
        } catch (error) {
            aiJobRepository.markFailed(enqueued.id, 'reference', (error as Error).message);
            throw new BadRequestException((error as Error).message);
        }
        aiJobEvents.emitEnqueued();
        return { job_id: enqueued.id, status: enqueued.status };
    }

    /** The frozen request of a scene still waiting for a decision. */
    private decidableSceneParams(request: AuthenticatedRequest, jobId: string): SceneJobParams {
        const job = this.jobs.requireDecidable(request, jobId);
        if (job.kind !== 'scene' || job.status !== 'awaiting_review') {
            throw new NotFoundException('That picture is no longer waiting for a decision');
        }
        const params = parseAiJobParams<SceneJobParams>(job);
        if (!params) throw new BadRequestException('This job has no readable request');
        return params;
    }

    enqueue(request: AuthenticatedRequest, body: GenerateSceneDto): AiJobAcceptedDto {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);
        if (!this.storage.isEnabled()) {
            throw new ServiceUnavailableException('Media storage is not configured');
        }

        const userPrompt = this.validatePrompt(body);
        const configured = phaseConfigFor('image', scopeForCampaign(campaignId));
        const prepared = this.prepare(campaignId, body, configured);

        const params: SceneJobParams = {
            userPrompt,
            shape: this.validateShape(body.shape),
            shot: body.shot ?? null,
            references: prepared.references,
            cast: prepared.cast,
            mentionReplacements: prepared.replacements,
            fromRecords: body?.from_records === true && prepared.cast.length > 0,
        };

        const job = aiJobRepository.enqueue({
            campaignId,
            kind: 'scene',
            targetType: 'campaign',
            // A fresh key per scene, deliberately: the one-active-job index is
            // there to stop two people redrawing the same portrait at once, and
            // a campaign's scenes are not one thing being redrawn.
            targetKey: `scene:${randomUUID()}`,
            targetLabel: userPrompt.slice(0, 80),
            requestedBy: request.webSession.discordUserId,
            params,
        });
        try {
            this.images.attachScratchTo(campaignId, job.id, prepared.references);
        } catch (error) {
            aiJobRepository.markFailed(job.id, 'reference', (error as Error).message);
            throw new BadRequestException((error as Error).message);
        }
        aiJobEvents.emitEnqueued();
        return { job_id: job.id, status: job.status };
    }

    async run(job: AiJobRow): Promise<AiJobOutcome> {
        const params = parseAiJobParams<SceneJobParams>(job);
        if (!params) throw new AiJobFailure('internal', 'This job has no readable request');

        const campaignId = job.campaign_id;
        if (params.correction?.trim()) {
            // Nothing to buy before the picture: the dossiers were read by the
            // attempt being corrected and the records were read before that. Both
            // are in these params already, and neither reaches the prompt.
            let correcting;
            try {
                correcting = buildSceneCorrectionPrompt({
                    campaignId,
                    shape: params.shape,
                    correction: params.correction,
                });
            } catch (error) {
                if (error instanceof NothingToDrawError) throw new AiJobFailure('refused', error.message);
                throw error;
            }
            return this.images.drawAndStore(job, campaignId, correcting, params.references, {
                mode: 'prompt',
                shot: params.shot ?? null,
                user_prompt: params.userPrompt,
                brief: params.brief ?? null,
            // A correction must come back no smaller than what it corrects, and a
            // scene is a crowd however few inputs its manifest happens to carry.
            }, { quality: 'high' });
        }

        const cast = await this.images.analyseMissingCast(job, campaignId, params.cast ?? []);
        const records = params.fromRecords
            ? await this.readRecords(job, campaignId, params, cast)
            : null;

        let brief;
        try {
            brief = buildScenePrompt({
                campaignId,
                userPrompt: params.userPrompt,
                shape: params.shape,
                shot: params.shot ?? null,
                references: params.references,
                cast,
                mentionReplacements: params.mentionReplacements ?? [],
                brief: records,
            });
        } catch (error) {
            if (error instanceof NothingToDrawError) throw new AiJobFailure('refused', error.message);
            throw error;
        }

        return this.images.drawAndStore(job, campaignId, brief, params.references, {
            mode: 'prompt',
            shot: params.shot ?? null,
            user_prompt: params.userPrompt,
            brief: records,
        });
    }

    /**
     * Reads the moment out of the campaign's own recordings.
     *
     * Runs inside the scene's own job and charges it, exactly as the appearance
     * analyses do and for the same reason (`entityProfile.service.ts`): `ai_job`
     * has no dependency between rows, and a second row would queue behind this
     * one under the one-active-job rule.
     *
     * A failure here is not a failed scene. The records are what make a picture
     * faithful; without them it is still a picture of what somebody asked for,
     * and losing the whole job over a search would be the worse answer.
     */
    private async readRecords(
        job: AiJobRow,
        campaignId: number,
        params: SceneJobParams,
        cast: CastMember[],
    ): Promise<SceneBrief | null> {
        if (cast.length === 0) return null;
        // Bought by an earlier attempt: reading the records again would be the
        // same question to the same recordings, at the same price.
        if (params.brief) return params.brief;

        try {
            const result = await runSceneBriefAgent({
                campaignId,
                request: applyMentions(params.userPrompt, params.mentionReplacements ?? []),
                cast: cast.map(member => ({ name: member.name, kind: member.kind })),
            });
            await recordAgentSpend(job, campaignId, 'scene', result.provider, result.model, result.tokens);

            /*
             * A run that produced nothing is not an answer, and must not be kept.
             *
             * The first scene to go through this came back empty while Gemini was
             * answering 503 to everything, and the recordings plainly held the
             * moment — the Retore introduces himself by name in session 18. An
             * agent that ran out of turns looks exactly like one that read
             * everything and found nothing, and writing the second into the job
             * would make this scene permanently blind to its own records.
             */
            if (!result.answered) {
                log.warn(`The reading for scene ${job.id} ended without an answer: drawing from the description, and not keeping it`);
                return null;
            }
            /*
             * The same rule, for the third state.
             *
             * A run whose evidence source broke answers «nothing is recorded» in a voice
             * indistinguishable from a run that read everything. It happened: a 429 on
             * the embedding quota made the campaign's memory return an empty list, and a
             * fight the table plainly played came back with thirty-eight fields listed as
             * unrecorded — then cached in this job's params, so a rate limit lasting one
             * minute would have decided that scene for ever.
             *
             * Only when nothing survived: a run that lost one source and still extracted
             * traits from the others has produced something real, and throwing it away
             * would cost more than it saves.
             */
            if (result.toolFailures.length > 0 && !result.found) {
                log.warn(`The reading for scene ${job.id} lost a source (${result.toolFailures.join(', ')}) and found nothing: not keeping it`);
                return null;
            }
            if (!result.found) {
                const passages = this.probeRecords(campaignId, cast);
                log.info(`The records hold nothing about scene ${job.id} (${passages} passage(s) mention its subjects)`);
            }

            // Kept with the request, not only with the result: it is what makes
            // a retry after a failed drawing free of a second reading.
            const brief: SceneBrief = {
                found: result.found,
                scene: result.scene,
                subjects: result.subjects,
                dialogue: result.dialogue,
                notRecorded: result.notRecorded,
            };
            aiJobRepository.rememberParams(job.id, { ...params, brief });
            return result.found ? brief : null;
        } catch (error) {
            log.warn(`Reading the records for scene ${job.id} failed: ${(error as Error).message}`);
            return null;
        }
    }

    /** Keeps a drawn scene in the campaign's gallery, with who it shows. */
    async commit(request: AuthenticatedRequest, jobId: string, title?: string | null): Promise<SceneDto> {
        const campaignId = request.campaignId!;
        this.assertCanWrite(request);

        const job = this.jobs.requireDecidable(request, jobId);
        if (job.kind !== 'scene' || job.status !== 'awaiting_review' || !job.result_original_key) {
            throw new NotFoundException('That picture is no longer waiting for a decision');
        }

        const original = await this.storage.getBuffer(job.result_original_key);
        if (!original) {
            throw new NotFoundException('That picture is no longer available — generate it again');
        }

        const params = parseAiJobParams<SceneJobParams>(job);
        const result = job.result_json ? (JSON.parse(job.result_json) as SceneJobResult) : null;
        const variants = await transformImageVariants(original, { aiGenerated: true });
        const guildId = campaignRepository.getCampaignById(campaignId)?.guild_id ?? 'unknown';
        const prefix = `scenes/${guildId}/${campaignId}/${randomUUID()}`;
        const displayKey = `${prefix}/display.webp`;
        const thumbnailKey = `${prefix}/thumbnail.webp`;

        await this.storage.put(displayKey, variants.display);
        await this.storage.put(thumbnailKey, variants.thumbnail);

        const saved = campaignMediaRepository.add({
            campaign_id: campaignId,
            title: title?.trim() || null,
            display_object_key: displayKey,
            thumbnail_object_key: thumbnailKey,
            width: variants.width,
            height: variants.height,
            size_bytes: variants.display.length,
            prompt: params?.userPrompt ?? null,
            generation_request_json: JSON.stringify({
                prompt: params?.userPrompt ?? null,
                shape: params?.shape ?? 'landscape',
                shot: params?.shot ?? null,
                references: result?.references ?? params?.references ?? [],
                expanded: result?.prompt ?? null,
                // Evidence included: this is what lets a scene say afterwards
                // which evening it is of, and it is the only place the quotes it
                // was drawn from survive.
                brief: result?.brief ?? null,
            }),
            created_by: request.webSession.discordUserId,
        // Who the scene shows comes from the names its description pointed at.
        // Nothing is inferred from the picture: a link nobody made is a link
        // nobody can explain.
        }, (params?.cast ?? []).map(member => ({
            entity_type: member.kind,
            entity_key: member.key,
            name: member.name,
        })));

        aiJobRepository.markSucceeded(job.id, { media_id: saved.id });
        await this.images.releaseScratchOf(job);
        await this.images.dropArtifacts(job).catch((reason: unknown) =>
            log.warn(`Could not drop artifacts of ${job.id}: ${(reason as Error).message}`));

        return this.list(request).find(scene => scene.id === saved.id)!;
    }

    rename(request: AuthenticatedRequest, id: string, title: string | null): SceneDto {
        this.assertCanWrite(request);
        const trimmed = title?.trim() || null;
        if (trimmed && trimmed.length > 160) {
            throw new BadRequestException('A title must not exceed 160 characters');
        }
        if (!campaignMediaRepository.rename(request.campaignId!, id, trimmed)) {
            throw new NotFoundException('No such scene');
        }
        return this.list(request).find(scene => scene.id === id)!;
    }

    async remove(request: AuthenticatedRequest, id: string): Promise<void> {
        this.assertCanWrite(request);
        const row = campaignMediaRepository.deleteById(request.campaignId!, id);
        if (!row) throw new NotFoundException('No such scene');
        // The row is gone either way: bytes left behind are an orphan nobody can
        // reach, which is worth a log line and not a failed delete.
        for (const key of [row.display_object_key, row.thumbnail_object_key]) {
            await this.storage.delete(key).catch(reason =>
                log.warn(`Could not delete ${key}: ${(reason as Error).message}`));
        }
    }

    /** Serves the bytes through the same private read path a portrait uses. */
    async display(request: AuthenticatedRequest, id: string): Promise<EntityMediaReadResult> {
        const row = campaignMediaRepository.getById(request.campaignId!, id);
        if (!row) throw new NotFoundException('No such scene');
        const found = await this.storage.read(row.display_object_key);
        if (!found) throw new NotFoundException('That picture is no longer available');
        return found;
    }

    /**
     * How much of this moment the table's own recordings hold.
     *
     * Plain SQL over `recordings`, no model and no credential — which is why the
     * estimate may run it and tell the truth before anybody pays. Zero passages
     * means the records do not know this moment: the search is not bought, and
     * the picture is drawn from the description, which is a scene somebody
     * imagined and a legitimate thing to ask for.
     *
     * Aliases are probed too. Whisper mangles proper nouns, so a name spelt one
     * way on the sheet and another at the table would otherwise read as silence.
     */
    private probeRecords(campaignId: number, cast: CastMember[]): number {
        let found = 0;
        for (const member of cast) {
            for (const term of probeTerms(campaignId, member)) {
                found += recordingRepository.searchTranscripts(campaignId, term, 2).length;
                // One hit for a name is enough to know the records can speak
                // about it; the agent will do the reading.
                if (found > 0) break;
            }
        }
        return found;
    }

    /**
     * What reading the records would cost, without reading them.
     *
     * Same shape as the appearance analyses this quote already sums: a pure
     * preparation, sized by `estimateAgentCost`, holding no credential.
     */
    private quoteBrief(campaignId: number, request: string, cast: CastMember[]) {
        const analyst = phaseConfigFor('analyst', scopeForCampaign(campaignId));
        const prepared = prepareSceneBrief({
            campaignId,
            request,
            cast: cast.map(member => ({ name: member.name, kind: member.kind })),
        });

        return {
            analyst,
            estimate: estimateAgentCost({
                scope: scopeForCampaign(campaignId),
                provider: analyst.provider,
                model: analyst.model,
                systemPrompt: prepared.systemPrompt,
                userPrompt: prepared.userPrompt,
                toolSchema: JSON.stringify(prepared.tools.map(tool => ({
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                }))),
                // One moment, however many people are in it: what grows with the
                // cast is the reading, and that is already in the tool budget.
                subjectCount: 1,
                maxTurns: SCENE_BRIEF_MAX_TURNS,
                maxToolCalls: SCENE_BRIEF_MAX_TOOL_CALLS,
                expectedToolResultChars: SCENE_BRIEF_EXPECTED_TOOL_RESULT_CHARS,
            }),
        };
    }

    /**
     * The mentions, the reference budget and the report, resolved once.
     *
     * Delegated to the portrait service on purpose: the answer shown before
     * paying has to describe the request that will actually run, and two
     * resolvers would eventually disagree about which name got a picture.
     */
    private prepare(
        campaignId: number,
        body: GenerateSceneDto,
        model: { provider: string; model: string },
    ) {
        const manual = this.images.referenceManifest(campaignId, body, null);
        const prepared = this.images.resolveMentions(campaignId, body, 'prompt', manual, model);
        try {
            validateReferenceCapabilities(model.provider as never, model.model, prepared.references);
        } catch (error) {
            if (error instanceof ReferenceContractError) throw new BadRequestException(error.message);
            throw error;
        }
        return prepared;
    }

    private validatePrompt(body: GenerateSceneDto): string {
        const prompt = String(body?.prompt ?? '').trim();
        if (!prompt) throw new BadRequestException('A scene needs a description');
        if (prompt.length > 1000) {
            throw new BadRequestException('A description must not exceed 1000 characters');
        }
        return prompt;
    }

    private validateShape(raw: unknown): ImageShape {
        const shape = String(raw ?? 'landscape');
        if (shape !== 'portrait' && shape !== 'landscape' && shape !== 'square') {
            throw new BadRequestException('shape must be portrait, landscape or square');
        }
        return shape;
    }

    private assertCanWrite(request: AuthenticatedRequest): void {
        const canWrite = canWriteCampaign(request.campaignId!, request.webSession.discordUserId, {
            guildCanManage: request.guildAccess?.canManage ?? false,
        });
        if (!canWrite) throw new BadRequestException('You must be part of this campaign to change its pictures');
    }
}
