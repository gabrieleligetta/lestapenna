import { BadRequestException, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiAcceptedResponse, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import type { AuthenticatedRequest } from '../auth/types';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignWriteGuard } from './campaignWrite.guard';
import { FactionRebuildService, type FactionRebuildSuggestion } from './factionRebuild.service';
import { phaseConfigFor } from '../../bard/config';
import { scopeForCampaign } from '../../bard/ai/scope';
import { aiJobRepository } from '../../db/repositories/AiJobRepository';
import { estimateAgentCost, getUsdEurRate, UNAVAILABLE_EXCHANGE_RATE, usdRangeToEur } from '../../services/aiCostTransparency';
import { exchangeRateDto } from './dto/cost.dto';
import { AiExchangeRateDto, AiMoneyRangeDto, AiTokenRangeDto } from './dto/entities.dto';

class FactionRebuildSuggestionDto {
    @ApiProperty() id!: number;
    @ApiProperty({ enum: ['MEMBER', 'REPUTATION'] }) kind!: string;
    @ApiProperty({ nullable: true }) entity_type!: string | null;
    @ApiProperty({ nullable: true }) entity_short_id!: string | null;
    @ApiProperty({ nullable: true }) entity_name!: string | null;
    @ApiProperty({ nullable: true }) role!: string | null;
    @ApiProperty({ nullable: true }) session_id!: string | null;
    @ApiProperty({ nullable: true }) reputation_change!: number | null;
    @ApiProperty({ nullable: true }) reason!: string | null;
    @ApiProperty() fragment_id!: number;
    @ApiProperty() quote!: string;
    @ApiProperty({ enum: ['PENDING', 'APPLIED', 'DISMISSED'] }) status!: string;
}

class FactionRebuildEstimateDto {
    @ApiProperty({ enum: ['READY', 'RUNNING', 'NO_FRAGMENTS'] }) status!: string;
    @ApiProperty() provider!: string;
    @ApiProperty() model!: string;
    @ApiProperty() fragment_count!: number;
    @ApiProperty() billable!: boolean;
    @ApiProperty() pricing_available!: boolean;
    @ApiProperty({ type: AiTokenRangeDto, nullable: true }) estimated_tokens!: AiTokenRangeDto | null;
    @ApiProperty({ type: AiMoneyRangeDto, nullable: true }) estimated_cost_usd!: AiMoneyRangeDto | null;
    @ApiProperty({ type: AiMoneyRangeDto, nullable: true }) estimated_cost_eur!: AiMoneyRangeDto | null;
    @ApiProperty({ type: AiExchangeRateDto }) exchange_rate!: AiExchangeRateDto;
}

class FactionRebuildStartDto { @ApiProperty() job_id!: string; }

@ApiTags('factions')
@Controller('api/v1/campaigns')
@UseGuards(SessionGuard, CampaignAccessGuard)
export class FactionRebuildController {
    constructor(private readonly rebuilds: FactionRebuildService) {}

    @Get(':campaignId/factions/:shortId/rebuild-suggestions')
    @ApiOkResponse({ type: [FactionRebuildSuggestionDto] })
    list(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string): FactionRebuildSuggestion[] {
        return this.rebuilds.list(request.campaignId!, shortId);
    }

    @Get(':campaignId/factions/:shortId/rebuild-estimate')
    @ApiOkResponse({ type: FactionRebuildEstimateDto })
    async estimate(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string): Promise<FactionRebuildEstimateDto> {
        const campaignId = request.campaignId!;
        const { fragments, prompt } = this.rebuilds.prepare(campaignId, shortId);
        const phase = phaseConfigFor('analyst', scopeForCampaign(campaignId));
        const common = { provider: phase.provider, model: phase.model, fragment_count: fragments.length };
        const status = fragments.length === 0 ? 'NO_FRAGMENTS'
            : aiJobRepository.activeFor(campaignId, 'faction-rebuild', 'campaign', `faction:${shortId}`) ? 'RUNNING' : 'READY';
        if (status !== 'READY') return { status, ...common, billable: false, pricing_available: true,
            estimated_tokens: null, estimated_cost_usd: null, estimated_cost_eur: null,
            exchange_rate: exchangeRateDto(UNAVAILABLE_EXCHANGE_RATE) };
        const quote = estimateAgentCost({ scope: scopeForCampaign(campaignId), provider: phase.provider,
            model: phase.model, systemPrompt: 'Audit D&D faction history conservatively. Use only direct fragment quotes.',
            userPrompt: prompt, toolSchema: '', subjectCount: fragments.length,
            maxTurns: 2, maxToolCalls: 0, expectedToolResultChars: 0 });
        const exchange = quote.billable && quote.costUsd ? await getUsdEurRate() : UNAVAILABLE_EXCHANGE_RATE;
        return { status, ...common, billable: quote.billable, pricing_available: quote.pricingAvailable,
            estimated_tokens: { input_min: quote.tokens.inputMin, input_max: quote.tokens.inputMax,
                output_min: quote.tokens.outputMin, output_max: quote.tokens.outputMax },
            estimated_cost_usd: quote.costUsd, estimated_cost_eur: usdRangeToEur(quote.costUsd, exchange),
            exchange_rate: exchangeRateDto(exchange) };
    }

    @Post(':campaignId/factions/:shortId/rebuild')
    @UseGuards(CampaignWriteGuard)
    @ApiAcceptedResponse({ type: FactionRebuildStartDto })
    start(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string): FactionRebuildStartDto {
        assertMutationOrigin(request);
        return { job_id: this.rebuilds.enqueue(request, shortId) };
    }

    @Post(':campaignId/factions/:shortId/rebuild-suggestions/:id/apply')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: FactionRebuildSuggestionDto })
    apply(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string, @Param('id') rawId: string) {
        assertMutationOrigin(request);
        const id = Number(rawId);
        if (!Number.isInteger(id) || id < 1) throw new BadRequestException('Invalid suggestion id');
        return this.rebuilds.resolve(request.campaignId!, shortId, id, 'apply');
    }

    @Post(':campaignId/factions/:shortId/rebuild-suggestions/:id/dismiss')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: FactionRebuildSuggestionDto })
    dismiss(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string, @Param('id') rawId: string) {
        assertMutationOrigin(request);
        const id = Number(rawId);
        if (!Number.isInteger(id) || id < 1) throw new BadRequestException('Invalid suggestion id');
        return this.rebuilds.resolve(request.campaignId!, shortId, id, 'dismiss');
    }
}
