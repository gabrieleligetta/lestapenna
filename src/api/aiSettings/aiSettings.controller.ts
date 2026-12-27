import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    HttpCode,
    Param,
    Post,
    Put,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common';
import {
    ApiForbiddenResponse,
    ApiQuery,
    ApiNoContentResponse,
    ApiAcceptedResponse,
    ApiOkResponse,
    ApiServiceUnavailableResponse,
} from '@nestjs/swagger';
import type { AIProvider } from '../../config';
import { PROVIDER_ADAPTERS } from '../../bard/ai/providerFactory';
import { SELECTABLE_SERVICE_TIERS, type AiPhase } from '../../bard/ai/types';
import { SessionGuard } from '../auth/session.guard';
import { GuildAccessGuard } from '../auth/guildAccess.guard';
import { GuildManageGuard } from '../auth/guildManage.guard';
import { AuthenticatedRequest } from '../auth/types';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { CampaignAccessGuard } from '../campaigns/campaignAccess.guard';
import { CampaignWriteGuard } from '../campaigns/campaignWrite.guard';
import {
    agentToolCallingMode,
    chosenServiceTier,
    explicitCacheEnabled,
    ragSweepEnabled,
    geminiTransport,
    sharedCachePossible,
    isAgenticSummaryEnabled,
} from '../../bard/ai/resolver';
import { AiSettingsService } from './aiSettings.service';
import {
    AI_PROVIDERS,
    CampaignAiSettingsDto,
    CampaignEmbeddingDto,
    CampaignTranscriptionDto,
    UpdateCampaignTranscriptionDto,
    ReindexEstimateDto,
    ReindexRequestDto,
    ReindexJobDto,
    CredentialTestResultDto,
    PhaseModelCostDto,
    PhaseOverrideDto,
    UpdateCampaignPhasesDto,
    GuildAiSettingsDto,
    ProviderModelsDto,
    RemoteWhisperModelsDto,
    PutCredentialDto,
    PricingOverrideDto,
    PutWakeSecretDto,
    RemotePcStatusDto,
    ShutdownResultDto,
    WakeAcceptedDto,
    SessionCostEstimateDto,
    UpdatePricingOverridesDto,
    TranscriptionProbeDto,
    TranscriptionSettingsDto,
    UpdateCampaignFlowDto,
    UpdateGuildAiSettingsDto,
    UpdateTranscriptionDto,
    WakeMethodDto,
    PutStorageSecretDto,
    PutStorageSettingsDto,
    StartStorageMigrationDto,
    StorageProviderDto,
    StorageSettingsDto,
    StorageTestResultDto,
    StorageUsageDto,
    StorageProfileDto,
    PutStorageProfileStatusDto,
    StorageProfileExclusiveDto,
    StorageInventorySummaryDto,
    StorageInventoryJobDto,
    ResourceStatusDto,
    ResourceChangeDto,
    VerifyAndScheduleCredentialDto,
} from './aiSettings.dto';

function parseProvider(raw: string): AIProvider {
    if (!AI_PROVIDERS.includes(raw as AIProvider)) {
        throw new BadRequestException(`Unknown provider: ${raw}`);
    }
    return raw as AIProvider;
}

function parseCredentialProvider(raw: string): AIProvider {
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_ADAPTERS, raw)
        || !PROVIDER_ADAPTERS[raw as AIProvider].secretKey) {
        throw new BadRequestException(`Unknown credential provider: ${raw}`);
    }
    return raw as AIProvider;
}

/** A four-hour evening: what a D&D session usually is. */
const DEFAULT_SESSION_MINUTES = 240;

/** Bounded so a query string cannot ask for an estimate over a year of audio. */
function parseAudioMinutes(raw: string | undefined): number {
    const minutes = Number.parseInt(raw ?? '', 10);
    if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_SESSION_MINUTES;
    return Math.min(minutes, 24 * 60);
}

/**
 * A table's keys and models.
 *
 * The routes live under the **guild**, not under the campaign, because it is the
 * guild that owns the keys: a campaign master is not necessarily an
 * administrator of the server, and confusing the two levels is how one player's
 * key ends up paying for another campaign's sessions.
 * Reading only requires membership; writing requires `GuildManageGuard`.
 *
 * **There is no `GET` for a credential's value.** You can know that it exists,
 * how it ends and whether the provider rejected it; the value goes in and never
 * comes back out.
 */
@Controller('api/v1')
@UseGuards(SessionGuard)
export class AiSettingsController {
    constructor(private readonly settings: AiSettingsService) {}

    @Get('guilds/:guildId/ai-settings')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: GuildAiSettingsDto })
    read(@Req() request: AuthenticatedRequest, @Param('guildId') guildId: string): GuildAiSettingsDto {
        return this.settings.read(guildId, request.guildAccess!.canManage);
    }

    @Get('guilds/:guildId/resource-status')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: ResourceStatusDto })
    resourceStatus(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): ResourceStatusDto {
        return this.settings.resourceStatus(guildId, request.webSession.discordUserId);
    }

    @Post('guilds/:guildId/resource-incidents/:incidentId/acknowledge')
    @UseGuards(GuildAccessGuard)
    @HttpCode(204)
    @ApiNoContentResponse()
    acknowledgeIncident(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('incidentId') incidentId: string,
    ): void {
        assertMutationOrigin(request);
        this.settings.acknowledgeIncident(guildId, incidentId, request.webSession.discordUserId);
    }

    @Post('guilds/:guildId/resource-changes/:changeId/:action')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(200)
    @ApiOkResponse({ type: ResourceChangeDto })
    controlResourceChange(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('changeId') changeId: string,
        @Param('action') action: string,
    ): ResourceChangeDto {
        assertMutationOrigin(request);
        if (action !== 'resume' && action !== 'cancel') throw new BadRequestException('Unknown change action');
        return this.settings.controlResourceChange(guildId, changeId, action);
    }

    @Put('guilds/:guildId/ai-settings')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: GuildAiSettingsDto })
    @ApiForbiddenResponse({ description: 'Managing this server is required.' })
    update(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: UpdateGuildAiSettingsDto,
    ): GuildAiSettingsDto {
        assertMutationOrigin(request);
        return this.settings.update(guildId, body ?? {}, request.webSession.discordUserId);
    }

    /**
     * Stores a key. Write-only: no route returns it.
     *
     * `204` on purpose — even echoing the `hint` back in response to a `PUT`
     * would create an endpoint from which something about the value could be
     * inferred.
     */
    @Put('guilds/:guildId/ai-settings/credentials/:provider')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Key stored, encrypted at rest.' })
    @ApiServiceUnavailableResponse({ description: 'The secret vault is not configured on this instance.' })
    putCredential(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('provider') provider: string,
        @Body() body: PutCredentialDto,
    ): void {
        assertMutationOrigin(request);
        const apiKey = typeof body?.api_key === 'string' ? body.api_key : '';
        this.settings.putCredential(
            guildId, parseCredentialProvider(provider), apiKey, request.webSession.discordUserId,
        );
    }

    /** Explicitly performs the minimal paid probe, then activates after drain. */
    @Post('guilds/:guildId/ai-settings/credentials/:provider/verify-and-schedule')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(202)
    @ApiAcceptedResponse({ type: ResourceChangeDto })
    verifyAndScheduleCredential(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('provider') provider: string,
        @Body() body: VerifyAndScheduleCredentialDto,
    ) {
        assertMutationOrigin(request);
        return this.settings.verifyAndScheduleCredential(
            guildId,
            parseCredentialProvider(provider),
            typeof body?.api_key === 'string' ? body.api_key : '',
            request.webSession.discordUserId,
        );
    }

    @Post('guilds/:guildId/ai-settings/credentials/:provider/emergency-disable')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse()
    emergencyDisableCredential(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('provider') provider: string,
    ): void {
        assertMutationOrigin(request);
        this.settings.emergencyDisableCredential(
            guildId, parseCredentialProvider(provider), request.webSession.discordUserId,
        );
    }

    @Delete('guilds/:guildId/ai-settings/credentials/:provider')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Key removed.' })
    removeCredential(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('provider') provider: string,
    ): void {
        assertMutationOrigin(request);
        this.settings.removeCredential(
            guildId, parseCredentialProvider(provider), request.webSession.discordUserId,
        );
    }

    /**
     * Tests the key against the provider, from the server.
     *
     * The probe does not start in the browser: the key must not reach it, and an
     * Ollama node normally sits on a network the browser cannot see.
     */
    @Post('guilds/:guildId/ai-settings/credentials/:provider/test')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: CredentialTestResultDto })
    testCredential(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('provider') provider: string,
    ): Promise<CredentialTestResultDto> {
        assertMutationOrigin(request);
        return this.settings.testCredential(guildId, parseCredentialProvider(provider));
    }

    // ============================================
    // TRASCRIZIONE
    // ============================================

    @Get('guilds/:guildId/ai-settings/transcription')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: TranscriptionSettingsDto })
    readTranscription(@Param('guildId') guildId: string): TranscriptionSettingsDto {
        return this.settings.readTranscription(guildId);
    }

    @Put('guilds/:guildId/ai-settings/transcription')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: TranscriptionSettingsDto })
    updateTranscription(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: UpdateTranscriptionDto,
    ): TranscriptionSettingsDto {
        assertMutationOrigin(request);
        return this.settings.updateTranscription(guildId, body ?? {}, request.webSession.discordUserId);
    }

    @Put('guilds/:guildId/ai-settings/transcription/auth-token')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Token stored, encrypted at rest.' })
    putTranscriptionAuthToken(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: PutWakeSecretDto,
    ): void {
        assertMutationOrigin(request);
        this.settings.putTranscriptionAuthToken(
            guildId,
            typeof body?.value === 'string' ? body.value : '',
            request.webSession.discordUserId,
        );
    }

    /**
     * The Whisper models installed on the table's PC.
     *
     * Read-only, so plain access is enough: it says nothing that whoever can see
     * the settings cannot already see.
     */
    @Get('guilds/:guildId/ai-settings/transcription/models')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: RemoteWhisperModelsDto })
    remoteTranscriptionModels(@Param('guildId') guildId: string): Promise<RemoteWhisperModelsDto> {
        return this.settings.remoteTranscriptionModels(guildId);
    }

    /**
     * Tries to reach the table's PC. Probes **from the server**: the token must
     * not reach the browser, and that PC normally sits on a network the browser
     * cannot see.
     */
    @Post('guilds/:guildId/ai-settings/transcription/test')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: TranscriptionProbeDto })
    testTranscription(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): Promise<TranscriptionProbeDto> {
        assertMutationOrigin(request);
        return this.settings.testTranscription(guildId);
    }

    /**
     * The state of the table's machine, and what it says about itself.
     *
     * Read-only, like the model list: it reports what whoever can see the
     * settings can already see. A `GET` because the page asks it when the
     * section opens, and on a timer while the machine boots.
     *
     * **`url` checks an address that is not saved yet**, which is what the
     * button on the page is for: you type your machine's address, you check it,
     * and only then do you keep it. Checking the stored value instead made the
     * button lie in the most discouraging way it could — «not configured», about
     * a machine that was on and answering, because nothing had been asked of it.
     *
     * And that is why `url` needs `canManage` while the plain check does not.
     * Probing a stored address tells a member something an administrator already
     * chose to store. Probing an arbitrary one is «make this server connect
     * wherever I say and describe what happened» — a reach no member has today,
     * and one that must stay with the people who could have saved the address in
     * the first place. Same validation as the save path, too: `validateRemoteUrl`
     * is what refuses a private range on a shared instance.
     */
    @Get('guilds/:guildId/ai-settings/transcription/status')
    @UseGuards(GuildAccessGuard)
    @ApiQuery({ name: 'url', required: false })
    @ApiOkResponse({ type: RemotePcStatusDto })
    remotePcStatus(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Query('url') url?: string,
    ): Promise<RemotePcStatusDto> {
        if (url && !request.guildAccess?.canManage) {
            throw new ForbiddenException('Only who can change the settings may check an unsaved address');
        }
        return this.settings.remotePcStatus(guildId, url);
    }

    /**
     * Switches the PC on.
     *
     * A separate action from the probe, not a fallback inside it: a boot
     * legitimately takes minutes, and two buttons tell the story of something
     * that happens in two stages better. It returns as soon as the request has
     * left — the page follows the machine through the status endpoint.
     */
    @Post('guilds/:guildId/ai-settings/transcription/wake')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(202)
    @ApiAcceptedResponse({ type: WakeAcceptedDto })
    wakeTranscription(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): Promise<WakeAcceptedDto> {
        assertMutationOrigin(request);
        return this.settings.wakeTranscription(guildId);
    }

    /**
     * Switches the PC off, now.
     *
     * The counterpart of the opt-in shutdown at the end of a session, with a
     * person behind it. Refusals come back as statuses rather than errors:
     * «no token», «disabled», «still transcribing» are three different things
     * to do about it, and an HTTP error would flatten them into one.
     */
    @Post('guilds/:guildId/ai-settings/transcription/shutdown')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: ShutdownResultDto })
    shutdownRemotePc(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): Promise<ShutdownResultDto> {
        assertMutationOrigin(request);
        return this.settings.shutdownRemotePc(guildId);
    }

    /**
     * The token that lets this table switch its own machine off.
     *
     * Separate from the auth token, matching the machine's own separation:
     * reading transcripts from a computer and turning it off are not the same
     * permission. Write-only, like every credential.
     */
    @Put('guilds/:guildId/ai-settings/transcription/shutdown-token')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Token stored, encrypted at rest.' })
    putTranscriptionShutdownToken(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: PutWakeSecretDto,
    ): void {
        assertMutationOrigin(request);
        this.settings.putTranscriptionShutdownToken(
            guildId,
            typeof body?.value === 'string' ? body.value : '',
            request.webSession.discordUserId,
        );
    }

    // ============================================
    // STORAGE (BYOB)
    // ============================================

    /** The stores a table can bring, with what each one costs and asks for. */
    @Get('guilds/:guildId/ai-settings/storage-providers')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: [StorageProviderDto] })
    storageProviders(): StorageProviderDto[] {
        return this.settings.storageProviders();
    }

    /**
     * Where this table keeps its own bytes.
     *
     * Everything but the secret half: the endpoint, the bucket, the access key
     * id and the deletion policy. Like the provider keys, the secret access key
     * goes in and never comes back out.
     */
    @Get('guilds/:guildId/ai-settings/storage')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: StorageSettingsDto })
    readStorage(@Param('guildId') guildId: string): StorageSettingsDto {
        return this.settings.readStorage(guildId);
    }

    @Put('guilds/:guildId/ai-settings/storage')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: StorageSettingsDto })
    @ApiForbiddenResponse({ description: 'Managing this server is required.' })
    putStorage(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: PutStorageSettingsDto,
    ): StorageSettingsDto {
        assertMutationOrigin(request);
        return this.settings.putStorage(guildId, body, request.webSession.discordUserId);
    }

    @Post('guilds/:guildId/ai-settings/storage/migrations')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(202)
    @ApiAcceptedResponse({ type: ResourceChangeDto })
    startStorageMigration(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: StartStorageMigrationDto,
    ) {
        assertMutationOrigin(request);
        return this.settings.migrateStorage(guildId, body, request.webSession.discordUserId);
    }

    /** The secret access key. Write-only, like every credential here. */
    @Put('guilds/:guildId/ai-settings/storage/secret')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Stored, encrypted at rest.' })
    @ApiServiceUnavailableResponse({ description: 'The secret vault is not configured on this instance.' })
    putStorageSecret(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: PutStorageSecretDto,
    ): void {
        assertMutationOrigin(request);
        this.settings.putStorageSecret(
            guildId,
            typeof body?.value === 'string' ? body.value : '',
            request.webSession.discordUserId,
        );
    }

    @Delete('guilds/:guildId/ai-settings/storage/secret')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Removed.' })
    removeStorageSecret(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): void {
        assertMutationOrigin(request);
        this.settings.removeStorageSecret(guildId, request.webSession.discordUserId);
    }

    /**
     * Writes, reads back and removes one small object.
     *
     * A round trip rather than a probe, because writing is the first thing this
     * software does with a bucket, and a key that can only list would otherwise
     * pass a test and fail on the first recording.
     */
    @Post('guilds/:guildId/ai-settings/storage/test')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: StorageTestResultDto })
    testStorage(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
    ): Promise<StorageTestResultDto> {
        assertMutationOrigin(request);
        return this.settings.testStorage(guildId);
    }

    /**
     * Every bucket this table has written to, and what each is doing now.
     *
     * `fallback` is the one worth showing: a migration leaves the old store
     * readable, and nothing here used to say so.
     */
    @Get('guilds/:guildId/ai-settings/storage/profiles')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: [StorageProfileDto] })
    listStorageProfiles(@Param('guildId') guildId: string): StorageProfileDto[] {
        return this.settings.storageProfileList(guildId);
    }

    /** Cached, guild-scoped contents of one credential's view of a bucket. */
    @Get('guilds/:guildId/ai-settings/storage/profiles/:profileId/inventory')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: StorageInventorySummaryDto })
    storageProfileInventory(
        @Param('guildId') guildId: string,
        @Param('profileId') profileId: string,
    ): StorageInventorySummaryDto {
        return this.settings.storageProfileInventory(guildId, profileId);
    }

    /** Queues one full listing. It never runs a potentially long scan in HTTP. */
    @Post('guilds/:guildId/ai-settings/storage/profiles/:profileId/inventory/rebuild')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(202)
    @ApiAcceptedResponse({ type: StorageInventoryJobDto })
    rebuildStorageProfileInventory(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('profileId') profileId: string,
    ): StorageInventoryJobDto {
        assertMutationOrigin(request);
        return this.settings.rebuildStorageProfileInventory(guildId, profileId);
    }

    /** Stops reading an old bucket, or starts again. Neither deletes anything. */
    @Put('guilds/:guildId/ai-settings/storage/profiles/:profileId')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: [StorageProfileDto] })
    @ApiForbiddenResponse({ description: 'Managing this server is required.' })
    putStorageProfileStatus(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('profileId') profileId: string,
        @Body() body: PutStorageProfileStatusDto,
    ): StorageProfileDto[] {
        assertMutationOrigin(request);
        return this.settings.setStorageProfileStatus(guildId, profileId, body?.status);
    }

    /** What would stop being readable if this profile were detached. */
    @Get('guilds/:guildId/ai-settings/storage/profiles/:profileId/exclusive')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: StorageProfileExclusiveDto })
    storageProfileExclusive(
        @Param('guildId') guildId: string,
        @Param('profileId') profileId: string,
    ): Promise<StorageProfileExclusiveDto> {
        return this.settings.storageProfileExclusive(guildId, profileId);
    }

    /** How full the bucket is, against the quota the table declared. */
    @Get('guilds/:guildId/ai-settings/storage/usage')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: StorageUsageDto })
    storageUsage(@Param('guildId') guildId: string): Promise<StorageUsageDto> {
        return this.settings.storageUsage(guildId);
    }

    /** The ways of switching the PC on, with the fields each of them asks for. */
    @Get('guilds/:guildId/ai-settings/wake-methods')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: [WakeMethodDto] })
    wakeMethods(): WakeMethodDto[] {
        return this.settings.wakeMethods();
    }

    /** A secret field of the wake method. Write-only, like the keys. */
    @Put('guilds/:guildId/ai-settings/wake-secrets/:method/:field')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @HttpCode(204)
    @ApiNoContentResponse({ description: 'Stored, encrypted at rest.' })
    putWakeSecret(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Param('method') method: string,
        @Param('field') field: string,
        @Body() body: PutWakeSecretDto,
    ): void {
        assertMutationOrigin(request);
        this.settings.putWakeSecret(
            guildId, method, field,
            typeof body?.value === 'string' ? body.value : '',
            request.webSession.discordUserId,
        );
    }

    /**
     * Roughly how much a session of several hours will cost.
     *
     * It is the question a person asks before pressing «listen»: the answer
     * belongs there, not in the recap four hours later.
     */
    @Get('guilds/:guildId/ai-settings/session-estimate')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: SessionCostEstimateDto })
    sessionEstimate(
        @Param('guildId') guildId: string,
        @Query('minutes') minutes: string,
    ): Promise<SessionCostEstimateDto> {
        const audioMinutes = Number(minutes);
        if (!Number.isFinite(audioMinutes) || audioMinutes <= 0) {
            throw new BadRequestException('minutes must be a positive number');
        }
        return this.settings.estimateSession({ guildId }, audioMinutes);
    }

    @Get('guilds/:guildId/ai-settings/pricing')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: [PricingOverrideDto] })
    pricingOverrides(@Param('guildId') guildId: string): PricingOverrideDto[] {
        return this.settings.pricingOverrides(guildId);
    }

    /**
     * Rates declared by the table.
     *
     * They win even over the models we know: anyone with an enterprise discount
     * or using the Batch API really does pay something else, and imposing our
     * price list on them would be a lie about their own invoice.
     */
    @Put('guilds/:guildId/ai-settings/pricing')
    @UseGuards(GuildAccessGuard, GuildManageGuard)
    @ApiOkResponse({ type: [PricingOverrideDto] })
    savePricingOverrides(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: UpdatePricingOverridesDto,
    ): PricingOverrideDto[] {
        assertMutationOrigin(request);
        return this.settings.savePricingOverrides(
            guildId, body?.overrides ?? [], request.webSession.discordUserId,
        );
    }

    /**
     * The models this table can choose from.
     *
     * Guild-scoped and not instance-scoped because of Ollama: what is installed
     * on someone's own PC is known only by that PC, and the catalogue cannot
     * guess it.
     */
    @Get('guilds/:guildId/ai-settings/models')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ type: ProviderModelsDto })
    models(
        @Param('guildId') guildId: string,
        @Query('provider') provider: string,
    ): Promise<ProviderModelsDto> {
        return this.settings.models(parseProvider(provider), guildId);
    }

    /**
     * Force a catalogue refresh and re-read the model list.
     *
     * The nightly job keeps the curated tables in sync, but if a table saw the
     * settings page first and the network was down, the lists are short: this
     * lets a server administrator kick the job by hand.
     */
    @Post('guilds/:guildId/ai-settings/models/refresh')
    @UseGuards(GuildManageGuard)
    modelsRefresh(
        @Param('guildId') guildId: string,
        @Query('provider') provider: string,
    ): Promise<ProviderModelsDto> {
        return this.settings.modelsRefresh(parseProvider(provider), guildId);
    }

    /**
     * What this campaign will actually use, read-only.
     *
     * Masters stay informed about provider and model without gaining access to
     * the keys, which belong to the server.
     */
    @Get('campaigns/:campaignId/ai-settings/effective')
    @UseGuards(CampaignAccessGuard)
    @ApiOkResponse({ type: CampaignAiSettingsDto })
    effective(@Req() request: AuthenticatedRequest): CampaignAiSettingsDto {
        const { guildId, canManage } = request.guildAccess!;
        const campaignId = request.campaignId!;
        const scope = { guildId, campaignId };
        const effective = this.settings.effectivePhases(scope);
        const agentic = isAgenticSummaryEnabled(scope);

        return {
            campaign_id: campaignId,
            guild_id: guildId,
            effective,
            can_manage: canManage,
            ready: this.settings.read(guildId).ready,
            overrides: this.settings.campaignOverrides(campaignId),
            agentic_summary: agentic,
            tool_calling: agentToolCallingMode(scope),
            explicit_cache: explicitCacheEnabled(scope),
            rag_sweep: ragSweepEnabled(scope),
            explicit_cache_supported: sharedCachePossible(scope),
            gemini_transport: geminiTransport(scope),
            // `chosenServiceTier`, not `serviceTierFor`: the latter answers undefined on
            // the `chats` transport, because there the field is a 400 and the absence has
            // to survive as an absence. The page has to show the choice, not the
            // transport's opinion of it.
            service_tier: chosenServiceTier(scope),
            // A weaker condition than the cache's on purpose: the transport governs every
            // Gemini call, not only the two agentic phases, so one phase on Gemini is
            // enough for the choice to mean something.
            gemini_transport_supported: effective.some(entry => entry.provider === 'gemini'),
        };
    }

    /** The campaign's embedding model and the possible alternatives. */
    @Get('campaigns/:campaignId/ai-settings/embedding')
    @UseGuards(CampaignAccessGuard)
    @ApiOkResponse({ type: CampaignEmbeddingDto })
    campaignEmbedding(@Req() request: AuthenticatedRequest): CampaignEmbeddingDto {
        return this.settings.campaignEmbedding({
            guildId: request.guildAccess!.guildId,
            campaignId: request.campaignId!,
        });
    }

    /** How much it would cost to move the campaign's memory onto another model. */
    @Get('campaigns/:campaignId/ai-settings/embedding/estimate')
    @UseGuards(CampaignAccessGuard)
    @ApiOkResponse({ type: ReindexEstimateDto })
    estimateReindex(
        @Req() request: AuthenticatedRequest,
        @Query('model') model: string,
    ): ReindexEstimateDto {
        return this.settings.estimateReindex(request.campaignId!, model);
    }

    /**
     * Changes the model and recomputes the vectors.
     *
     * An explicit action and not a side effect of a save: changing model makes
     * all the already indexed memory invisible, and it should be done knowing
     * how many fragments are being recomputed and what they cost.
     */
    @Post('campaigns/:campaignId/ai-settings/embedding/reindex')
    @UseGuards(CampaignAccessGuard, CampaignWriteGuard)
    @ApiOkResponse({ type: ReindexJobDto })
    reindex(
        @Req() request: AuthenticatedRequest,
        @Body() body: ReindexRequestDto,
    ): ReindexJobDto {
        assertMutationOrigin(request);
        return this.settings.reindex(
            request.guildAccess!.guildId,
            request.campaignId!,
            body?.model,
            request.webSession.discordUserId,
        );
    }

    /**
     * Chooses this campaign's summary pipeline.
     *
     * Being able to write to the campaign is enough: it is a choice about how the
     * session is told and how much that costs, not about who pays.
     */
    @Put('campaigns/:campaignId/ai-settings/flow')
    @UseGuards(CampaignAccessGuard, CampaignWriteGuard)
    @ApiOkResponse({ type: UpdateCampaignFlowDto })
    setCampaignFlow(
        @Req() request: AuthenticatedRequest,
        @Body() body: UpdateCampaignFlowDto,
    ): UpdateCampaignFlowDto {
        assertMutationOrigin(request);
        const saved = this.settings.setCampaignFlow(
            request.guildAccess!.guildId,
            request.campaignId!,
            body?.agentic_summary === true,
            request.webSession.discordUserId,
            body?.tool_calling === 'code' || body?.tool_calling === 'json' ? body.tool_calling : undefined,
            typeof body?.explicit_cache === 'boolean' ? body.explicit_cache : undefined,
            body?.gemini_transport === 'chats' || body?.gemini_transport === 'interactions'
                ? body.gemini_transport
                : undefined,
            // `batch` is a real tier in the price table and not a choice anything sends,
            // so it is not accepted here: an unknown string leaves the setting alone
            // rather than storing a value the request path would then refuse.
            SELECTABLE_SERVICE_TIERS.includes(body?.service_tier as never)
                ? body!.service_tier
                : undefined,
            typeof body?.rag_sweep === 'boolean' ? body.rag_sweep : undefined,
        );
        return {
            agentic_summary: saved.agenticSummary,
            tool_calling: saved.toolCalling,
            explicit_cache: saved.explicitCache,
            gemini_transport: saved.geminiTransport,
            service_tier: saved.serviceTier,
            rag_sweep: saved.ragSweep,
        };
    }

    /**
     * What a phase would cost with a model that has not been chosen yet.
     *
     * It is the figure that belongs next to an open select: the session estimate
     * prices what is already configured, so by the time it moves the decision
     * has been taken.
     */
    @Get('campaigns/:campaignId/ai-settings/phase-estimate')
    @UseGuards(CampaignAccessGuard)
    @ApiOkResponse({ type: PhaseModelCostDto })
    phaseEstimate(
        @Req() request: AuthenticatedRequest,
        @Query('phase') phase: string,
        @Query('provider') provider: string,
        @Query('model') model: string,
        @Query('minutes') minutes?: string,
    ): Promise<PhaseModelCostDto> {
        return this.settings.estimatePhase(
            { guildId: request.guildAccess!.guildId, campaignId: request.campaignId! },
            phase as AiPhase,
            parseProvider(provider),
            model ?? '',
            parseAudioMinutes(minutes),
        );
    }

    @Get('campaigns/:campaignId/ai-settings/transcription')
    @UseGuards(CampaignAccessGuard)
    @ApiOkResponse({ type: CampaignTranscriptionDto })
    campaignTranscription(@Req() request: AuthenticatedRequest): CampaignTranscriptionDto {
        return this.settings.readCampaignTranscription({
            guildId: request.guildAccess!.guildId,
            campaignId: request.campaignId!,
        });
    }

    /**
     * The transcription model for this campaign.
     *
     * Write access to the campaign is enough: the body cannot name the PC, the
     * tokens or a key, so nothing here can move who pays.
     */
    @Put('campaigns/:campaignId/ai-settings/transcription')
    @UseGuards(CampaignAccessGuard, CampaignWriteGuard)
    @ApiOkResponse({ type: CampaignTranscriptionDto })
    saveCampaignTranscription(
        @Req() request: AuthenticatedRequest,
        @Body() body: UpdateCampaignTranscriptionDto,
    ): CampaignTranscriptionDto {
        assertMutationOrigin(request);
        return this.settings.saveCampaignTranscription(
            request.guildAccess!.guildId,
            request.campaignId!,
            body ?? {},
            request.webSession.discordUserId,
        );
    }

    /**
     * Advanced settings: the model of a single phase, for this campaign.
     *
     * Being able to write to the campaign is enough, no need to administer the
     * server: what is chosen here is *which model*, and who pays does not change
     * — the keys stay the guild's and cannot be named from this route.
     */
    @Put('campaigns/:campaignId/ai-settings/phases')
    @UseGuards(CampaignAccessGuard, CampaignWriteGuard)
    @ApiOkResponse({ type: [PhaseOverrideDto] })
    saveCampaignPhases(
        @Req() request: AuthenticatedRequest,
        @Body() body: UpdateCampaignPhasesDto,
    ): PhaseOverrideDto[] {
        assertMutationOrigin(request);
        return this.settings.saveCampaignOverrides(
            request.guildAccess!.guildId,
            request.campaignId!,
            body?.overrides ?? [],
            request.webSession.discordUserId,
        );
    }
}
