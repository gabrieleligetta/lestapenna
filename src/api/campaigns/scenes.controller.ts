import {
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    Param,
    Patch,
    Post,
    Query,
    Req,
    Res,
    UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { AuthenticatedRequest } from '../auth/types';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { SessionGuard } from '../auth/session.guard';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { ScenesService } from './scenes.service';
import { ImageGenerationService } from './imageGeneration.service';
import { AiJobAcceptedDto } from './dto/aiJob.dto';
import {
    CommitSceneDto,
    GenerateSceneDto,
    RefineSceneDto,
    RenameSceneDto,
    SceneDto,
    SceneEstimateDto,
} from './dto/scene.dto';

/**
 * The campaign's own pictures: the ones that are of a moment rather than of a
 * subject.
 *
 * A separate controller from `entityMedia` for the reason the table is separate:
 * every route there is `:entityType/:entityId/...`, and a scene has neither.
 */
@ApiTags('scenes')
@Controller('api/v1/campaigns')
// Both, and in this order. `CampaignAccessGuard` reads the session this one
// puts on the request: alone, it found `undefined` and every route here — the
// list, the estimate, the generation — answered 500 to everybody. There is a
// test for it now, because nothing else in the type system says so.
@UseGuards(SessionGuard, CampaignAccessGuard)
export class ScenesController {
    constructor(
        private readonly scenes: ScenesService,
        // The preview and the refusal are the portrait service's, unchanged: the
        // bytes live on the job, and a second reader would be a second place
        // they could be served from.
        private readonly images: ImageGenerationService,
    ) {}

    @Get(':campaignId/scenes')
    @ApiQuery({ name: 'subjectType', required: false })
    @ApiQuery({ name: 'subjectKey', required: false })
    @ApiOkResponse({ type: [SceneDto] })
    list(
        @Req() request: AuthenticatedRequest,
        @Query('subjectType') subjectType?: string,
        @Query('subjectKey') subjectKey?: string,
    ): SceneDto[] {
        return this.scenes.list(
            request,
            subjectType && subjectKey ? { type: subjectType, key: subjectKey } : undefined,
        );
    }

    @Post(':campaignId/scenes/estimate')
    @ApiOkResponse({ type: SceneEstimateDto })
    estimate(
        @Req() request: AuthenticatedRequest,
        @Body() body: GenerateSceneDto,
    ): Promise<SceneEstimateDto> {
        return this.scenes.estimate(request, body ?? ({} as GenerateSceneDto));
    }

    @Post(':campaignId/scenes')
    @HttpCode(202)
    @ApiOkResponse({ type: AiJobAcceptedDto })
    generate(
        @Req() request: AuthenticatedRequest,
        @Body() body: GenerateSceneDto,
    ): AiJobAcceptedDto {
        assertMutationOrigin(request);
        return this.scenes.enqueue(request, body ?? ({} as GenerateSceneDto));
    }

    /**
     * The drawn picture, before anybody has decided to keep it.
     *
     * The same reader the portrait preview uses: the bytes live on the job until
     * it is accepted, and there is no second place they could come from.
     */
    @Get(':campaignId/scenes/:jobId/preview')
    @ApiOkResponse({ content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } } })
    async preview(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
        @Res() reply: FastifyReply,
    ) {
        const found = await this.images.readPreview(request, jobId);
        reply.header('Cache-Control', 'private, max-age=300');
        reply.header('X-Content-Type-Options', 'nosniff');
        return reply.type('image/webp').send(found.body);
    }

    /** Refuses a scene. The money is gone either way; the bytes need not stay. */
    @Delete(':campaignId/scenes/:jobId/draft')
    @HttpCode(204)
    async discard(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
    ): Promise<void> {
        assertMutationOrigin(request);
        await this.images.discard(request, jobId);
    }

    /**
     * What a second attempt at this same scene would cost, before it is asked for.
     *
     * A route of its own rather than `scenes/estimate`: that one prices a request
     * being composed, this one prices one already frozen, and the two differ by
     * exactly the things the first attempt has already paid for.
     */
    @Post(':campaignId/scenes/:jobId/redraw/estimate')
    @HttpCode(200)
    @ApiOkResponse({ type: SceneEstimateDto })
    redrawEstimate(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
    ): Promise<SceneEstimateDto> {
        return this.scenes.redrawEstimate(request, jobId);
    }

    /** Refuses this picture and asks for the same scene again. */
    @Post(':campaignId/scenes/:jobId/redraw')
    @HttpCode(202)
    @ApiOkResponse({ type: AiJobAcceptedDto })
    redraw(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
    ): Promise<AiJobAcceptedDto> {
        assertMutationOrigin(request);
        return this.scenes.redraw(request, jobId);
    }

    /**
     * What correcting this picture would cost, before it is asked for.
     *
     * Its own route beside `redraw/estimate` because it prices a different
     * request: a correction sends one input where a redraw sends the whole
     * manifest, and quoting the two the same way would overcharge on paper.
     */
    @Post(':campaignId/scenes/:jobId/refine/estimate')
    @HttpCode(200)
    @ApiOkResponse({ type: SceneEstimateDto })
    refineEstimate(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
    ): Promise<SceneEstimateDto> {
        return this.scenes.refineEstimate(request, jobId);
    }

    /** Sends this picture back with one thing to change about it. */
    @Post(':campaignId/scenes/:jobId/refine')
    @HttpCode(202)
    @ApiOkResponse({ type: AiJobAcceptedDto })
    refine(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
        @Body() body: RefineSceneDto,
    ): Promise<AiJobAcceptedDto> {
        assertMutationOrigin(request);
        return this.scenes.refine(request, jobId, body?.correction ?? '');
    }

    @Post(':campaignId/scenes/:jobId/keep')
    @ApiOkResponse({ type: SceneDto })
    keep(
        @Req() request: AuthenticatedRequest,
        @Param('jobId') jobId: string,
        @Body() body: CommitSceneDto,
    ): Promise<SceneDto> {
        assertMutationOrigin(request);
        return this.scenes.commit(request, jobId, body?.title ?? null);
    }

    @Patch(':campaignId/scenes/:sceneId')
    @ApiOkResponse({ type: SceneDto })
    rename(
        @Req() request: AuthenticatedRequest,
        @Param('sceneId') sceneId: string,
        @Body() body: RenameSceneDto,
    ): SceneDto {
        assertMutationOrigin(request);
        return this.scenes.rename(request, sceneId, body?.title ?? null);
    }

    @Delete(':campaignId/scenes/:sceneId')
    @HttpCode(204)
    remove(
        @Req() request: AuthenticatedRequest,
        @Param('sceneId') sceneId: string,
    ): Promise<void> {
        assertMutationOrigin(request);
        return this.scenes.remove(request, sceneId);
    }

    /** The bytes, behind the same private read path a portrait uses. */
    @Get(':campaignId/scenes/:sceneId/display')
    @ApiOkResponse({ content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } } })
    async display(
        @Req() request: AuthenticatedRequest,
        @Param('sceneId') sceneId: string,
        @Res() reply: FastifyReply,
    ) {
        const found = await this.scenes.display(request, sceneId);
        reply.header('Cache-Control', 'private, max-age=300');
        reply.header('X-Content-Type-Options', 'nosniff');
        return reply.type('image/webp').send(found.body);
    }
}
