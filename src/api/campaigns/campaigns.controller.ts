import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    NotFoundException,
    Param,
    Patch,
    Post,
    Put,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common';
import {
    ApiAcceptedResponse,
    ApiBadRequestResponse,
    ApiConflictResponse,
    ApiForbiddenResponse,
    ApiNotFoundResponse,
    ApiOkResponse,
    ApiQuery,
} from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignWriteGuard } from './campaignWrite.guard';
import { AuthenticatedRequest } from '../auth/types';
import { parsePagination, page, pageFromArray } from '../common/pagination';
import { parseSearch, parseSort, sortRows, filterRows } from '../common/sorting';
import { PaginatedHistoryEventDto, toEventPage } from './dto/events.dto';
import { removeFactionMember, requireFaction, setFactionMember } from './factionMembers';
import {
    FactionDetailDto,
    PaginatedFactionMemberDto,
    toFactionDetailDto,
    toFactionMemberDto,
} from './dto/factions.dto';
import {
    CharacterDetailDto,
    LocationDetailDto,
    NpcDetailDto,
    toAffiliationDto,
    toLocationDetailDto,
    toNpcDetailDto,
} from './dto/details.dto';
import { toAlignmentDto } from './dto/party.dto';
import {
    HISTORICAL_QUEST_AUDIT_MAX_TOOL_CALLS,
    HISTORICAL_QUEST_AUDIT_EXPECTED_TOOL_RESULT_CHARS,
    HISTORICAL_QUEST_AUDIT_MAX_TURNS,
    prepareHistoricalQuestAudit,
} from '../../bard/agent/questLifecycle';
import { phaseConfigFor } from '../../bard/config';
import { scopeForCampaign } from '../../bard/ai/scope';
import {
    PaginatedArtifactListDto,
    PaginatedBestiaryListDto,
    PaginatedCharacterListDto,
    PaginatedFactionListDto,
    PaginatedInventoryListDto,
    PaginatedLocationListDto,
    PaginatedNpcListDto,
    PaginatedQuestListDto,
    PaginatedTimelineListDto,
    InventoryDetailDto,
    QuestLifecycleSuggestionDto,
    QuestAuditEstimateDto,
    QuestAuditStartDto,
    UpdateInventoryCategoryDto,
    toArtifactListDto,
    toBestiaryListDto,
    toCharacterListDto,
    toFactionListDto,
    toInventoryListDto,
    toInventoryDetailDto,
    toLocationListDto,
    toNpcListDto,
    toQuestListDto,
    toTimelineListDto,
} from './dto/entities.dto';
import {
    campaignRepository,
    characterRepository,
    npcRepository,
    locationRepository,
    factionRepository,
    questRepository,
    questLifecycleRepository,
    inventoryRepository,
    artifactRepository,
    bestiaryRepository,
    worldRepository,
    sessionRepository,
} from '../../db';
import {
    INVENTORY_CATEGORIES,
    QuestStatus,
} from '../../db/types';
import { EntityMediaService } from './entityMedia.service';
import { MergeService } from './merge/merge.service';
import {
    DuplicatesResultDto,
    DuplicateMemberDto,
    MergeRequestDto,
    MergeResultDto,
    MergePreviewDto,
    MergePreviewRequestDto,
    MergeMembersRequestDto,
} from './dto/merge.dto';
import { assertMutationOrigin } from '../common/mutationOrigin';
import {
    canManageMembership,
    canWriteCampaign,
    getCampaignRole,
} from '../../services/campaignAccess';
import {
    estimateAgentCost,
    getUsdEurRate,
    UNAVAILABLE_EXCHANGE_RATE,
    usdRangeToEur,
} from '../../services/aiCostTransparency';
import { exchangeRateDto } from './dto/cost.dto';
import { buildQuestAuditTimeline, QuestAuditService } from './questAudit.service';
import {
    parseInventoryCategory,
    parseMergeableEntityType,
    SORTABLE,
    type ListQuery,
} from './campaignQuery';

/**
 * Read-only campaign data (roadmap 2.4).
 *
 * List endpoints return a `Page<T>` envelope of DTOs projected through
 * ./dto/projections.ts — never raw `SELECT *` rows, so plumbing columns cannot
 * leak and the OpenAPI document (web/openapi.json) can describe the shape.
 *
 * Detail endpoints still return repository rows as-is; they are next. Character
 * details are projected explicitly because recap delivery belongs to the
 * campaign seat, not to a character sheet.
 */
@Controller('api/v1/campaigns')
@UseGuards(SessionGuard, CampaignAccessGuard)
export class CampaignsController {
    constructor(
        private readonly entityMedia: EntityMediaService,
        private readonly mergeService: MergeService,
        private readonly questAudits: QuestAuditService,
    ) {}

    @Get(':campaignId')
    getOverview(@Req() request: AuthenticatedRequest) {
        const campaignId = request.campaignId!;
        const campaign = campaignRepository.getCampaignById(campaignId)!;
        const location = campaignRepository.getCampaignLocationById(campaignId);
        const party = characterRepository.getCampaignCharacters(campaignId);
        const partyImages = this.entityMedia.getImages(
            campaignId,
            // By the row, which is what `entity_media` is keyed by — not by the
            // player, which is what this asked for until characters became rows.
            party.map((character) => ({ entityType: 'character', entityKey: String(character.id) })),
        );
        const [lastSession] = sessionRepository.getAvailableSessions(undefined, campaignId, 1);
        const totalSessions = sessionRepository.getAvailableSessions(undefined, campaignId, 0).length;

        // The caller's role comes from the server, so the frontend does not have to
        // re-derive the permissions from the guild's `canManage`: they are two
        // different things (server administrator ≠ member of the table).
        const guildCanManage = request.guildAccess?.canManage ?? false;
        const userId = request.webSession.discordUserId;

        return {
            id: campaign.id,
            name: campaign.name,
            myRole: getCampaignRole(campaignId, userId),
            canWrite: canWriteCampaign(campaignId, userId, { guildCanManage }),
            canManageMembers: canManageMembership(campaignId, userId, { guildCanManage }),
            currentYear: campaign.current_year ?? null,
            currentLocation: location,
            partyAlignment: {
                moral: campaign.party_alignment_moral ?? null,
                ethical: campaign.party_alignment_ethical ?? null,
            },
            party: party.map((c) => ({
                shortId: c.short_id,
                userId: c.user_id,
                name: c.character_name,
                race: c.race,
                class: c.class,
                image: this.entityMedia.imageFromMap(partyImages, 'character', String(c.id)),
            })),
            lastSession: lastSession ?? null,
            counts: {
                sessions: totalSessions,
                openQuests: questRepository.countOpenQuests(campaignId),
                npcs: npcRepository.countNpcs(campaignId),
                locations: locationRepository.countAtlasEntries(campaignId),
                factions: factionRepository.listFactions(campaignId).length,
                inventory: inventoryRepository.countInventory(campaignId),
                artifacts: artifactRepository.countArtifacts(campaignId),
                bestiary: bestiaryRepository.countMonsters(campaignId),
            },
        };
    }

    /**
     * `status=all` adds the characters nobody plays any more.
     *
     * Active by default so the list keeps meaning «the party»; the page that
     * wants a player's whole history asks for the rest explicitly.
     */
    @Get(':campaignId/characters')
    @ApiQuery({ name: 'status', required: false, enum: ['active', 'all'] })
    @ApiOkResponse({ type: PaginatedCharacterListDto })
    getCharacters(@Req() request: AuthenticatedRequest, @Query() query: ListQuery & { status?: string }) {
        // Sorted and searched in memory, not in SQL: a party is a handful of PCs,
        // and building a query for it would be complexity with nothing to buy.
        const pagination = parsePagination(query);
        const sort = parseSort(query, SORTABLE.characters, 'name');
        const campaignId = request.campaignId!;
        const source = characterRepository.getCampaignCharacters(campaignId, {
            includeRetired: query.status === 'all',
        });
        const images = this.entityMedia.getImages(
            campaignId,
            source.map((row) => ({ entityType: 'character', entityKey: String(row.id) })),
        );
        const rows = source.map((row) =>
            toCharacterListDto(row, this.entityMedia.imageFromMap(images, 'character', String(row.id))),
        );
        const filtered = filterRows(rows, parseSearch(query), ['character_name', 'race', 'class']);
        return pageFromArray(sortRows(filtered, sort.orderBy.split(' ')[0], sort.direction), pagination);
    }

    // Addressed by its own short id, like every other species: it used to be the
    // player's Discord id, which stopped identifying anything once one person
    // could have two characters here.
    @Get(':campaignId/characters/:shortId')
    @ApiOkResponse({ type: CharacterDetailDto })
    getCharacterDetail(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
    ): CharacterDetailDto {
        const campaignId = request.campaignId!;
        const character = characterRepository.getCharacterByShortId(campaignId, shortId);
        if (!character?.character_name) throw new NotFoundException('Character not found');

        const factions = factionRepository.getEntityFactions('pc', character.id).map(toAffiliationDto);

        const detail: CharacterDetailDto = {
            short_id: character.short_id,
            id: character.id,
            userId: character.user_id,
            status: character.status,
            retired_at: character.retired_at,
            character_name: character.character_name,
            race: character.race,
            class: character.class,
            description: character.description,
            description_is_manual: character.manual_description !== null,
            foundation_description: character.foundation_description,
            alignment: toAlignmentDto(character.moral_score, character.ethical_score),
            factions,
            image: this.entityMedia.getImage(campaignId, 'character', String(character.id)),
        };

        return detail;
    }

    @Get(':campaignId/characters/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getCharacterEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const character = characterRepository.getCharacterByShortId(request.campaignId!, shortId);
        if (!character?.character_name) throw new NotFoundException('Character not found');
        const pagination = parsePagination(query);
        // By the character's key: one who died keeps their own past instead of inheriting
        // their successor's, even under the same name.
        const history = characterRepository.getCharacterHistory(character.id);
        return toEventPage(history, pagination);
    }

    @Get(':campaignId/npcs')
    @ApiOkResponse({ type: PaginatedNpcListDto })
    getNpcs(@Req() request: AuthenticatedRequest, @Query() query: ListQuery) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const sort = parseSort(query, SORTABLE.npcs, 'updated', 'desc');
        const search = parseSearch(query);
        // The count applies the same filter, or the footer would report the
        // unfiltered total while showing filtered rows.
        const opts = {
            orderBy: `${sort.orderBy}, id DESC`,
            search: search ? { term: search, fields: ['name', 'role', 'description'] } : undefined,
        };
        const rows = npcRepository.listNpcs(campaignId, pagination.limit, pagination.offset, opts);
        const images = this.entityMedia.getImages(
            campaignId,
            rows.map((row) => ({ entityType: 'npc', entityKey: String(row.id) })),
        );
        return page(
            rows.map((row) => toNpcListDto(row, this.entityMedia.imageFromMap(images, 'npc', String(row.id)))),
            npcRepository.countNpcs(campaignId, opts),
            pagination,
        );
    }

    @Get(':campaignId/npcs/:shortId')
    @ApiOkResponse({ type: NpcDetailDto })
    getNpcDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const npc = npcRepository.getNpcByShortId(request.campaignId!, shortId);
        if (!npc) throw new NotFoundException('NPC not found');
        return toNpcDetailDto(
            npc,
            factionRepository.getEntityFactions('npc', npc.id).map(toAffiliationDto),
            this.entityMedia.getImage(request.campaignId!, 'npc', String(npc.id)),
        );
    }

    @Get(':campaignId/npcs/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getNpcEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const npc = npcRepository.getNpcByShortId(request.campaignId!, shortId);
        if (!npc) throw new NotFoundException('NPC not found');
        const pagination = parsePagination(query);
        return toEventPage(npcRepository.getNpcHistory(npc.id), pagination);
    }

    @Get(':campaignId/locations')
    @ApiOkResponse({ type: PaginatedLocationListDto })
    getLocations(@Req() request: AuthenticatedRequest, @Query() query: ListQuery) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const sort = parseSort(query, SORTABLE.locations, 'updated', 'desc');
        const search = parseSearch(query);
        const opts = {
            orderBy: `${sort.orderBy}, id DESC`,
            search: search ? { term: search, fields: ['macro_location', 'micro_location', 'description'] } : undefined,
        };
        const rows = locationRepository.listAtlasEntries(campaignId, pagination.limit, pagination.offset, opts);
        const images = this.entityMedia.getImages(
            campaignId,
            rows.map((row) => ({ entityType: 'location', entityKey: String(row.id) })),
        );
        return page(
            rows.map((row) =>
                toLocationListDto(row, this.entityMedia.imageFromMap(images, 'location', String(row.id))),
            ),
            locationRepository.countAtlasEntries(campaignId, opts),
            pagination,
        );
    }

    @Get(':campaignId/locations/:shortId')
    @ApiOkResponse({ type: LocationDetailDto })
    getLocationDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const location = locationRepository.getAtlasEntryByShortId(request.campaignId!, shortId);
        if (!location) throw new NotFoundException('Location not found');
        return toLocationDetailDto(
            location,
            factionRepository.getEntityFactions('location', location.id).map(toAffiliationDto),
            this.entityMedia.getImage(request.campaignId!, 'location', String(location.id)),
        );
    }

    // A single location's travel log — who went there and when. Distinct from
    // /travels (campaign-wide) and from this location's narrative events:
    // atlas_history and location_history are different concepts.
    @Get(':campaignId/locations/:shortId/travels')
    getLocationTravels(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const location = locationRepository.getAtlasEntryByShortId(request.campaignId!, shortId);
        if (!location) throw new NotFoundException('Location not found');
        const pagination = parsePagination(query);
        const rows = locationRepository.getLocationTravelLog(location.id);
        return pageFromArray(rows, pagination);
    }

    // Narrative events for this atlas entry — NOT the raw travel log (see /travels below,
    // a campaign-wide, different table: the web app's data map).
    @Get(':campaignId/locations/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getLocationEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const location = locationRepository.getAtlasEntryByShortId(request.campaignId!, shortId);
        if (!location) throw new NotFoundException('Location not found');
        const pagination = parsePagination(query);
        const history = locationRepository.getAtlasHistory(location.id);
        return toEventPage(history, pagination);
    }

    // Campaign-wide chronological travel/visit log ($travels bot command) — distinct from
    // the per-location narrative events above.
    @Get(':campaignId/travels')
    getTravels(@Req() request: AuthenticatedRequest, @Query() query: { limit?: string }) {
        const { limit } = parsePagination(query);
        return locationRepository.getLocationHistoryWithIds(request.campaignId!, limit);
    }

    @Get(':campaignId/factions')
    @ApiOkResponse({ type: PaginatedFactionListDto })
    getFactions(@Req() request: AuthenticatedRequest, @Query() query: ListQuery) {
        // No DB-level pagination: factions rarely number more than a couple dozen per
        // campaign. Still enveloped so the SPA has a single list-handling path.
        const pagination = parsePagination(query);
        // Joined with reputation so a list of factions can show the party's
        // standing without an N+1 of getFactionReputation. Sorted in memory:
        // a campaign has dozens of factions at most.
        const sort = parseSort(query, SORTABLE.factions, 'updated', 'desc');
        const rows = factionRepository.listFactionsWithReputation(request.campaignId!).map(toFactionListDto);
        const filtered = filterRows(rows, parseSearch(query), ['name', 'description', 'type']);
        return pageFromArray(sortRows(filtered, sort.orderBy.split(' ')[0], sort.direction), pagination);
    }

    @Get(':campaignId/factions/:shortId')
    @ApiOkResponse({ type: FactionDetailDto })
    getFactionDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const campaignId = request.campaignId!;
        const faction = factionRepository.getFactionByShortId(campaignId, shortId);
        if (!faction) throw new NotFoundException('Faction not found');
        return toFactionDetailDto(
            faction,
            factionRepository.getFactionReputation(campaignId, faction.id),
            factionRepository.countFactionMembers(faction.id),
        );
    }

    @Get(':campaignId/factions/:shortId/members')
    @ApiOkResponse({ type: PaginatedFactionMemberDto })
    getFactionMembers(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const faction = factionRepository.getFactionByShortId(request.campaignId!, shortId);
        if (!faction) throw new NotFoundException('Faction not found');
        const pagination = parsePagination(query);
        const rows = factionRepository.listFactionMembersDetailed(faction.id).map(toFactionMemberDto);
        return pageFromArray(rows, pagination);
    }

    @Get(':campaignId/factions/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getFactionEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const campaignId = request.campaignId!;
        const faction = requireFaction(campaignId, shortId);
        const pagination = parsePagination(query);
        // Its members' actions for it sit beside its own events: the alignment
        // bar is computed from both, so the list has to show both.
        const contributions = factionRepository.getMemberContributions(campaignId, faction.id).map(event => ({
            ...event,
            // Negative, so an id can never collide with a faction_history row the
            // client might try to edit; the event is corrected on its owner's page.
            id: -event.id,
            reputation_change_value: null,
            source: {
                entityType: event.source_type === 'npc' ? 'npcs' as const : 'characters' as const,
                shortId: event.source_short_id,
                name: event.source_name,
            },
        }));
        return toEventPage([...factionRepository.getFactionHistory(faction.id), ...contributions], pagination);
    }

    /**
     * Adds a member to the faction — an NPC, a character or a place it holds —
     * or changes the role of one already there. Set by hand, so a later session
     * can neither change the role nor end the membership.
     */
    @Put(':campaignId/factions/:shortId/members')
    @UseGuards(CampaignWriteGuard)
    @HttpCode(204)
    @ApiForbiddenResponse({ description: 'You must be part of this campaign to change it.' })
    @ApiBadRequestResponse({ description: 'Unknown entity type, or a role that kind of member cannot hold.' })
    @ApiNotFoundResponse({ description: 'No such faction or member in this campaign.' })
    setFactionMember(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Body() body: unknown,
    ): void {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        setFactionMember(campaignId, requireFaction(campaignId, shortId), body);
    }

    @Delete(':campaignId/factions/:shortId/members/:entityType/:entityShortId')
    @UseGuards(CampaignWriteGuard)
    @HttpCode(204)
    @ApiForbiddenResponse({ description: 'You must be part of this campaign to change it.' })
    @ApiNotFoundResponse({ description: 'No such faction, member, or active membership.' })
    removeFactionMember(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Param('entityType') entityType: string,
        @Param('entityShortId') entityShortId: string,
    ): void {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        removeFactionMember(campaignId, requireFaction(campaignId, shortId), entityType, entityShortId);
    }

    @Get(':campaignId/quests')
    @ApiOkResponse({ type: PaginatedQuestListDto })
    getQuests(
        @Req() request: AuthenticatedRequest,
        @Query() query: { limit?: string; offset?: string; status?: string },
    ) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const status = query.status ?? 'ALL';
        const rows = questRepository.getQuestsByStatus(campaignId, status, pagination.limit, pagination.offset);
        return page(
            rows.map(toQuestListDto),
            questRepository.countQuestsByStatus(campaignId, status),
            pagination,
        );
    }

    // Quest create/update/delete have moved to the unified CRUD
    // (crud/entity-crud.controller.ts): same validation and same delete cascade
    // as the other seven families.

    @Get(':campaignId/quests/lifecycle-suggestions')
    @ApiOkResponse({ type: [QuestLifecycleSuggestionDto] })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    getQuestLifecycleSuggestions(
        @Req() request: AuthenticatedRequest,
        @Query() query: { status?: 'PENDING' | 'APPLIED' | 'DISMISSED' | 'ALL' },
    ) {
        const allowed = ['PENDING', 'APPLIED', 'DISMISSED', 'ALL'];
        const status = allowed.includes(String(query.status || 'PENDING').toUpperCase())
            ? String(query.status || 'PENDING').toUpperCase() as 'PENDING' | 'APPLIED' | 'DISMISSED' | 'ALL'
            : 'PENDING';
        return questLifecycleRepository.listSuggestions(request.campaignId!, status);
    }

    @Get(':campaignId/quests/lifecycle-audit/estimate')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: QuestAuditEstimateDto })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    async estimateQuestLifecycleAudit(
        @Req() request: AuthenticatedRequest,
    ): Promise<QuestAuditEstimateDto> {
        const campaignId = request.campaignId!;
        const { sessions, timeline } = buildQuestAuditTimeline(campaignId);
        const openQuestCount = questRepository.getOpenQuests(campaignId, 30, 0).length;
        const pendingSuggestionCount =
            questLifecycleRepository.listSuggestions(campaignId, 'PENDING').length;
        const cooldownEndsAt = this.questAudits.cooldownEndsAt(campaignId);
        // The TABLE's provider and model: the estimate tells the user what they will
        // spend on their own account, so it must name the model they will use.
        const analyst = phaseConfigFor('analyst', scopeForCampaign(campaignId));
        const common = {
            provider: analyst.provider,
            model: analyst.model,
            session_count: sessions.length,
            open_quest_count: openQuestCount,
            pending_suggestion_count: pendingSuggestionCount,
        };
        const noCostEstimate = (
            status: 'RUNNING' | 'COOLDOWN' | 'NO_SESSIONS' | 'NOTHING_TO_AUDIT',
            cooldown: number | null,
        ): QuestAuditEstimateDto => ({
            status,
            will_invoke_ai: false,
            billable: false,
            pricing_available: true,
            ...common,
            estimated_tokens: null,
            estimated_cost_usd: null,
            estimated_cost_eur: null,
            exchange_rate: exchangeRateDto(UNAVAILABLE_EXCHANGE_RATE),
            cooldown_ends_at: cooldown,
        });

        const skip = this.questAudits.skipReason(campaignId);
        if (skip) return noCostEstimate(skip, skip === 'COOLDOWN' ? cooldownEndsAt : null);

        const prepared = prepareHistoricalQuestAudit({ campaignId, timelineText: timeline });
        const estimate = estimateAgentCost({
            scope: scopeForCampaign(campaignId),
            provider: analyst.provider,
            model: analyst.model,
            systemPrompt: prepared.systemPrompt,
            userPrompt: prepared.userPrompt,
            toolSchema: prepared.toolSchema,
            subjectCount: prepared.openQuestCount,
            maxTurns: HISTORICAL_QUEST_AUDIT_MAX_TURNS,
            maxToolCalls: HISTORICAL_QUEST_AUDIT_MAX_TOOL_CALLS,
            expectedToolResultChars: HISTORICAL_QUEST_AUDIT_EXPECTED_TOOL_RESULT_CHARS,
        });
        const exchangeRate = estimate.billable && estimate.costUsd
            ? await getUsdEurRate()
            : UNAVAILABLE_EXCHANGE_RATE;
        return {
            status: 'READY',
            will_invoke_ai: true,
            billable: estimate.billable,
            pricing_available: estimate.pricingAvailable,
            ...common,
            open_quest_count: prepared.openQuestCount,
            estimated_tokens: {
                input_min: estimate.tokens.inputMin,
                input_max: estimate.tokens.inputMax,
                output_min: estimate.tokens.outputMin,
                output_max: estimate.tokens.outputMax,
            },
            estimated_cost_usd: estimate.costUsd,
            estimated_cost_eur: usdRangeToEur(estimate.costUsd, exchangeRate),
            exchange_rate: exchangeRateDto(exchangeRate),
            cooldown_ends_at: null,
        };
    }

    /**
     * Starts an audit of the campaign's open quests.
     *
     * **202 with a job id**, because this is an agent reading every session
     * summary the table has: minutes of work on the table's own account, which
     * must not depend on a browser staying connected. The proposals it makes
     * still land in `quest_lifecycle_suggestions` and are still accepted or
     * dismissed one by one — this route tracks the run, not the decisions.
     */
    @Post(':campaignId/quests/lifecycle-audit')
    @HttpCode(202)
    @UseGuards(CampaignWriteGuard)
    @ApiAcceptedResponse({ type: QuestAuditStartDto })
    @ApiBadRequestResponse({ description: 'No historical session summaries are available.' })
    @ApiConflictResponse({ description: 'A quest history audit is already running for this campaign.' })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    auditQuestLifecycle(@Req() request: AuthenticatedRequest): QuestAuditStartDto {
        assertMutationOrigin(request);
        const { jobId, skipped } = this.questAudits.enqueue(request);
        return {
            job_id: jobId,
            invoked_ai: jobId !== null,
            skipped_reason: skipped as QuestAuditStartDto['skipped_reason'],
        };
    }

    @Post(':campaignId/quests/lifecycle-suggestions/:suggestionId/apply')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: QuestLifecycleSuggestionDto })
    applyQuestLifecycleSuggestion(
        @Req() request: AuthenticatedRequest,
        @Param('suggestionId') suggestionId: string,
    ) {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const id = Number(suggestionId);
        const suggestion = Number.isInteger(id)
            ? questLifecycleRepository.getSuggestion(campaignId, id)
            : null;
        if (!suggestion || suggestion.status !== 'PENDING') {
            throw new NotFoundException('Pending quest lifecycle suggestion not found');
        }

        try {
            if (suggestion.proposed_action === 'CREATE') {
                questRepository.createManualQuest(campaignId, {
                    title: suggestion.proposed_title,
                    description: suggestion.proposed_description,
                    status: suggestion.proposed_status,
                    type: suggestion.proposed_type,
                    sessionId: suggestion.session_id
                });
            } else {
                const quest = suggestion.quest_id == null
                    ? null
                    : questRepository.getQuest(suggestion.quest_id);
                if (!quest) throw new Error('Quest target not found');
                if (
                    (quest.status === QuestStatus.COMPLETED || quest.status === QuestStatus.FAILED) &&
                    quest.status !== suggestion.proposed_status
                ) {
                    throw new Error('The quest has already reached a different terminal status');
                }
                questRepository.updateQuestStatusById(quest.id, suggestion.proposed_status);
                questRepository.addQuestEvent(
                    quest.id,
                    suggestion.session_id || '',
                    suggestion.proposed_description || suggestion.evidence,
                    'MANUAL_UPDATE',
                    true
                );
            }
            return questLifecycleRepository.resolveSuggestion(campaignId, id, 'APPLIED');
        } catch (error: any) {
            throw new BadRequestException(error?.message || 'Unable to apply suggestion');
        }
    }

    @Post(':campaignId/quests/lifecycle-suggestions/:suggestionId/dismiss')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: QuestLifecycleSuggestionDto })
    dismissQuestLifecycleSuggestion(
        @Req() request: AuthenticatedRequest,
        @Param('suggestionId') suggestionId: string,
    ) {
        assertMutationOrigin(request);
        const id = Number(suggestionId);
        const suggestion = Number.isInteger(id)
            ? questLifecycleRepository.resolveSuggestion(request.campaignId!, id, 'DISMISSED')
            : null;
        if (!suggestion) throw new NotFoundException('Pending quest lifecycle suggestion not found');
        return suggestion;
    }

    @Get(':campaignId/quests/:shortId')
    getQuestDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const quest = questRepository.getQuestByShortId(request.campaignId!, shortId);
        if (!quest) throw new NotFoundException('Quest not found');
        return quest;
    }

    @Get(':campaignId/quests/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getQuestEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const quest = questRepository.getQuestByShortId(request.campaignId!, shortId);
        if (!quest) throw new NotFoundException('Quest not found');
        const pagination = parsePagination(query);
        return toEventPage(questRepository.getQuestHistory(quest.id), pagination);
    }

    @Get(':campaignId/inventory')
    @ApiOkResponse({ type: PaginatedInventoryListDto })
    @ApiQuery({ name: 'category', required: false, enum: INVENTORY_CATEGORIES })
    @ApiQuery({
        name: 'session',
        required: false,
        type: String,
        description: 'Only items picked up in this session.',
    })
    @ApiQuery({
        name: 'depleted',
        required: false,
        type: Boolean,
        description: 'Also list what the party has used up (quantity 0), hidden by default.',
    })
    getInventory(
        @Req() request: AuthenticatedRequest,
        @Query() query: { limit?: string; offset?: string; q?: string; category?: string; session?: string; depleted?: string },
    ) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const category = query.category === undefined
            ? undefined
            : parseInventoryCategory(query.category);
        // Not validated against the session list: an id that matches nothing
        // simply selects nothing, which is the honest answer to asking for it.
        const sessionId = query.session?.trim() || undefined;
        const includeDepleted = query.depleted === 'true' || query.depleted === '1';
        const search = parseSearch(query) ?? undefined;
        const rows = inventoryRepository.getInventoryWithArtifactInfo(
            campaignId,
            pagination.limit,
            pagination.offset,
            category,
            sessionId,
            includeDepleted,
            search,
        );
        const artifactImages = this.entityMedia.getImages(
            campaignId,
            rows
                .filter((row) => row.artifact_id !== null)
                .map((row) => ({ entityType: 'artifact', entityKey: String(row.artifact_id) })),
        );
        return page(
            rows.map((row) =>
                toInventoryListDto(
                    row,
                    row.artifact_id === null
                        ? null
                        : this.entityMedia.imageFromMap(artifactImages, 'artifact', String(row.artifact_id)),
                ),
            ),
            inventoryRepository.countInventory(campaignId, category, sessionId, includeDepleted, search),
            pagination,
        );
    }

    @Get(':campaignId/inventory/:shortId')
    @ApiOkResponse({ type: InventoryDetailDto })
    getInventoryItemDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const item = inventoryRepository.getInventoryItemWithArtifactInfoByShortId(
            request.campaignId!,
            shortId,
        );
        if (!item) throw new NotFoundException('Inventory item not found');
        return toInventoryDetailDto(
            item,
            item.artifact_id === null
                ? null
                : this.entityMedia.getImage(request.campaignId!, 'artifact', String(item.artifact_id)),
        );
    }

    @Patch(':campaignId/inventory/:shortId/category')
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: InventoryDetailDto })
    @ApiBadRequestResponse({ description: 'The category is missing or is not a supported enum value.' })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    updateInventoryItemCategory(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Body() body: UpdateInventoryCategoryDto,
    ) {
        const category = parseInventoryCategory(body?.category);
        const campaignId = request.campaignId!;
        const item = inventoryRepository.getInventoryItemByShortId(campaignId, shortId);
        if (!item) throw new NotFoundException('Inventory item not found');

        inventoryRepository.updateInventoryCategory(campaignId, shortId, category);
        const updated = inventoryRepository.getInventoryItemWithArtifactInfoByShortId(
            campaignId,
            shortId,
        );
        if (!updated) throw new NotFoundException('Inventory item not found');
        return toInventoryDetailDto(
            updated,
            updated.artifact_id === null
                ? null
                : this.entityMedia.getImage(campaignId, 'artifact', String(updated.artifact_id)),
        );
    }

    @Get(':campaignId/inventory/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getInventoryItemEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const item = inventoryRepository.getInventoryItemByShortId(request.campaignId!, shortId);
        if (!item) throw new NotFoundException('Inventory item not found');
        const pagination = parsePagination(query);
        return toEventPage(inventoryRepository.getInventoryHistory(item.id), pagination);
    }

    @Get(':campaignId/artifacts')
    @ApiOkResponse({ type: PaginatedArtifactListDto })
    getArtifacts(@Req() request: AuthenticatedRequest, @Query() query: ListQuery) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const sort = parseSort(query, SORTABLE.artifacts, 'updated', 'desc');
        const search = parseSearch(query);
        const opts = {
            orderBy: `${sort.orderBy}, id DESC`,
            search: search ? { term: search, fields: ['name', 'description'] } : undefined,
        };
        const rows = artifactRepository.listArtifacts(campaignId, pagination.limit, pagination.offset, opts);
        const images = this.entityMedia.getImages(
            campaignId,
            rows.map((row) => ({ entityType: 'artifact', entityKey: String(row.id) })),
        );
        return page(
            rows.map((row) =>
                toArtifactListDto(row, this.entityMedia.imageFromMap(images, 'artifact', String(row.id))),
            ),
            artifactRepository.countArtifacts(campaignId, opts),
            pagination,
        );
    }

    @Get(':campaignId/artifacts/:shortId')
    getArtifactDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const artifact = artifactRepository.getArtifactByShortId(request.campaignId!, shortId);
        if (!artifact) throw new NotFoundException('Artifact not found');
        return toArtifactListDto(
            artifact,
            this.entityMedia.getImage(request.campaignId!, 'artifact', String(artifact.id)),
        );
    }

    @Get(':campaignId/artifacts/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getArtifactEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const artifact = artifactRepository.getArtifactByShortId(request.campaignId!, shortId);
        if (!artifact) throw new NotFoundException('Artifact not found');
        const pagination = parsePagination(query);
        return toEventPage(artifactRepository.getArtifactHistory(artifact.id), pagination);
    }

    // --- DUPLICATE MERGE (Artifacts + NPCs + Factions) ---
    // A dedicated /merge/:entityType namespace to avoid routing collisions with
    // :campaignId/{npcs|artifacts|factions}/:shortId (a static `merge` segment in position 2).

    @Get(':campaignId/merge/:entityType/duplicates')
    @ApiOkResponse({ type: DuplicatesResultDto })
    @ApiBadRequestResponse({ description: 'entityType must be one of: artifacts, npcs, factions.' })
    @ApiQuery({ name: 'semantic', required: false, description: '1 = include embedding-based semantic dup detection.' })
    getDuplicateClusters(
        @Req() request: AuthenticatedRequest,
        @Param('entityType') entityType: string,
        @Query('semantic') semantic?: string,
    ): Promise<DuplicatesResultDto> {
        const type = parseMergeableEntityType(entityType);
        return this.mergeService.findDuplicates(request.campaignId!, type, semantic === '1');
    }

    @Post(':campaignId/merge/:entityType/members')
    @HttpCode(200)
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: DuplicateMemberDto, isArray: true })
    @ApiBadRequestResponse({ description: 'entityType must be one of: artifacts, npcs, factions.' })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    getMergeMembers(
        @Req() request: AuthenticatedRequest,
        @Param('entityType') entityType: string,
        @Body() body: MergeMembersRequestDto,
    ): Promise<DuplicateMemberDto[]> {
        const type = parseMergeableEntityType(entityType);
        return this.mergeService.getMembers(request.campaignId!, type, body.short_ids ?? []);
    }

    @Post(':campaignId/merge/:entityType')
    @HttpCode(200)
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: MergeResultDto })
    @ApiBadRequestResponse({ description: 'Missing/invalid keep_short_id or drop_short_ids.' })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    @ApiConflictResponse({ description: 'Manual drop not confirmed, or final_name already used by an unselected entity.' })
    @ApiNotFoundResponse({ description: 'Survivor or drop entity not found.' })
    mergeDuplicates(
        @Req() request: AuthenticatedRequest,
        @Param('entityType') entityType: string,
        @Body() body: MergeRequestDto,
    ): Promise<MergeResultDto> {
        assertMutationOrigin(request);
        const type = parseMergeableEntityType(entityType);
        return this.mergeService.mergeEntities(request.campaignId!, type, body.keep_short_id, body.drop_short_ids, {
            description: body.description,
            autoMergeDescription: body.auto_merge_description,
            confirmManualMerge: body.confirm_manual_merge,
            finalName: body.final_name,
        });
    }

    @Post(':campaignId/merge/:entityType/preview')
    @HttpCode(200)
    @UseGuards(CampaignWriteGuard)
    @ApiOkResponse({ type: MergePreviewDto })
    @ApiBadRequestResponse({ description: 'Missing/invalid keep_short_id or drop_short_ids.' })
    @ApiNotFoundResponse({ description: 'Survivor entity not found.' })
    @ApiConflictResponse({ description: 'The requested final_name is already used by an unselected entity.' })
    @ApiForbiddenResponse({ description: 'Campaign management permission is required.' })
    previewMerge(
        @Req() request: AuthenticatedRequest,
        @Param('entityType') entityType: string,
        @Body() body: MergePreviewRequestDto,
    ): Promise<MergePreviewDto> {
        const type = parseMergeableEntityType(entityType);
        return this.mergeService.previewMerge(
            request.campaignId!,
            type,
            body.keep_short_id,
            body.drop_short_ids,
            body.final_name,
            body.description,
        );
    }

    @Get(':campaignId/bestiary')
    @ApiOkResponse({ type: PaginatedBestiaryListDto })
    getBestiary(@Req() request: AuthenticatedRequest, @Query() query: ListQuery) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const sort = parseSort(query, SORTABLE.bestiary, 'lastSeen', 'desc');
        const search = parseSearch(query);
        // The GROUP BY name must reach the count too: without it the total counts
        // duplicate rows and the footer promises pages that do not exist.
        const opts = {
            orderBy: `${sort.orderBy}, id DESC`,
            search: search ? { term: search, fields: ['name'] } : undefined,
        };
        const rows = bestiaryRepository.listMonsters(campaignId, pagination.limit, pagination.offset, opts);
        const images = this.entityMedia.getImages(
            campaignId,
            rows.map((row) => ({ entityType: 'monster', entityKey: String(row.id) })),
        );
        return page(
            rows.map((row) => toBestiaryListDto(row, this.entityMedia.imageFromMap(images, 'monster', String(row.id)))),
            bestiaryRepository.countMonsters(campaignId, opts),
            pagination,
        );
    }

    @Get(':campaignId/bestiary/:shortId')
    getBestiaryDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const monster = bestiaryRepository.getMonsterByShortId(request.campaignId!, shortId);
        if (!monster) throw new NotFoundException('Bestiary entry not found');
        // The sheet is still the raw row — the bestiary has no detail DTO yet —
        // plus the one thing the row cannot know, which is its own picture.
        return {
            ...monster,
            image: this.entityMedia.getImage(request.campaignId!, 'monster', String(monster.id)),
        };
    }

    @Get(':campaignId/bestiary/:shortId/events')
    @ApiOkResponse({ type: PaginatedHistoryEventDto })
    getBestiaryEvents(
        @Req() request: AuthenticatedRequest,
        @Param('shortId') shortId: string,
        @Query() query: { limit?: string; offset?: string },
    ) {
        const monster = bestiaryRepository.getMonsterByShortId(request.campaignId!, shortId);
        if (!monster) throw new NotFoundException('Bestiary entry not found');
        const pagination = parsePagination(query);
        return toEventPage(bestiaryRepository.getBestiaryHistory(monster.id), pagination);
    }

    @Get(':campaignId/timeline')
    @ApiOkResponse({ type: PaginatedTimelineListDto })
    getTimeline(@Req() request: AuthenticatedRequest, @Query() query: { limit?: string; offset?: string }) {
        // Still sliced in memory: getWorldTimeline returns the whole ledger. DB-level
        // pagination is a Fase 2 repository addition (getWorldTimelinePage).
        const pagination = parsePagination(query);
        // The repository returns the ledger oldest-first, which is what the bot's
        // $timeline and the RAG summaries read; a reader opening the page wants
        // what just happened, so the reversal is here and not in the repository.
        const rows = [...worldRepository.getWorldTimeline(request.campaignId!)].reverse();
        const numbers = sessionRepository.getSessionNumbers(
            rows.map((row) => row.session_id).filter((id): id is string => Boolean(id)),
        );
        return pageFromArray(
            rows.map((row) => toTimelineListDto(row, (row.session_id && numbers.get(row.session_id)) || null)),
            pagination,
        );
    }

    // Timeline has no "history of a history": each row already IS a complete
    // event (see the web app's data map) — this is a single-event permalink.
    @Get(':campaignId/timeline/:shortId')
    getTimelineEventDetail(@Req() request: AuthenticatedRequest, @Param('shortId') shortId: string) {
        const event = worldRepository.getWorldEventByShortId(request.campaignId!, shortId);
        if (!event) throw new NotFoundException('Timeline event not found');
        return event;
    }

}
