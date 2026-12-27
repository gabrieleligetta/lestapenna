import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    Param,
    Patch,
    Post,
    Req,
    UseGuards,
} from '@nestjs/common';
import { ApiBadRequestResponse, ApiConflictResponse, ApiOkResponse } from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import { GuildAccessGuard } from '../auth/guildAccess.guard';
import { AuthenticatedRequest } from '../auth/types';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { optionalText, requiredText } from '../common/text';
import { campaignRepository, getGuildConfig } from '../../db';
import type { Campaign } from '../../db/types';
import { createCampaignWithParty, findCampaignByName } from '../../services/campaignSetup';
import { canManageMembership, canWriteCampaign } from '../../services/campaignAccess';
import { countNarrators, isWorldConfigured, MIN_TABLE_PEOPLE } from '../../services/worldReadiness';
import { isCampaignReady } from '../../services/setupProgress';
import { resourceProtection } from '../../services/resourceProtection';
import { coverUrl } from '../campaigns/campaignCover.service';
import { resolveTarotArcanum } from '../../services/tarotArcana';
import { normalizeLocale } from '../../i18n';
import { CreateCampaignDto } from '../campaigns/dto/table.dto';
import {
    DECK_METALS,
    DECK_MOTIFS,
    getDeckAppearance,
    isDeckGround,
    isDeckMetal,
    isDeckMotif,
    setDeckAppearance,
    type DeckAppearance,
} from '../../services/deckAppearance';

const CAMPAIGN_NAME_MAX_CHARS = 80;
const PLACE_MAX_CHARS = 120;
/** As long as the anchor event the campaign settings already accept. */
const ORIGIN_EVENT_MAX_CHARS = 400;

/** Same shape the campaign settings accept, so a place is a place everywhere. */
/** Blank here means "not sent", so it collapses to undefined rather than ''. */
const parseOptionalText = (raw: unknown, field: string, max = PLACE_MAX_CHARS): string | undefined =>
    optionalText(raw, field, max) || undefined;

const parseName = (raw: unknown, field: string): string => requiredText(raw, field, CAMPAIGN_NAME_MAX_CHARS);

function toCampaignSummary(c: Campaign, canWrite = false, canConfigure = false) {
    return {
        id: c.id,
        name: c.name,
        isActive: c.is_active === 1,
        currentYear: c.current_year ?? null,
        currentLocation:
            c.current_macro_location || c.current_micro_location
                ? { macro: c.current_macro_location ?? null, micro: c.current_micro_location ?? null }
                : null,
        language: c.language ?? null,
        tarotArcanum: resolveTarotArcanum(c),
        /** The ground chosen for this card, or null while the site chooses. */
        cardGround: c.card_ground ?? null,
        coverUrl: coverUrl(c.id, c.cover_thumbnail_key),
        /**
         * Whether the Bard would record into this campaign as it stands.
         *
         * The same function `$listen` asks, so the setup page and the command
         * cannot disagree about a campaign — the year, somewhere the party is,
         * and a party name that is not the placeholder one.
         */
        worldConfigured: isWorldConfigured(c),
        expectedPlayers: c.expected_players ?? null,
        /**
         * Whether this campaign is ready to be played.
         *
         * The same answer the setup page gives about its last two steps, so the
         * mark on the card and the steps on the page cannot disagree: the world,
         * the size of the table, everyone at it having a name, and the model its
         * memory is written with.
         */
        setupComplete: isCampaignReady(c),
        /**
         * How many people run this table: the MASTER seat with a named sheet.
         *
         * Counted here because the browser cannot: the party roster carries the
         * role a *faction* affiliation gives, which is not the campaign seat, and
         * matching the name the web panel writes would have missed every table
         * set up from Discord — both of the ones in production say `DM`.
         */
        narrators: countNarrators(c.id),
        /**
         * Whether this caller may change the campaign's cover.
         *
         * Decided here rather than in the browser: administering the Discord
         * server and sitting at this table are two different things, and only
         * the backend knows which of them the caller is.
         */
        canWrite,
        /**
         * Whether this caller may finish setting this campaign up.
         *
         * A master of it, or an administrator of the Discord server — the same
         * answer that decides whether the menu offers its settings, and the same
         * one its setup page is gated on. The card of an unfinished campaign
         * leads to that page for whoever can act on it and to the campaign for
         * everybody else, so a click never lands on a redirect.
         */
        canConfigure,
    };
}

@Controller('api/v1/guilds')
@UseGuards(SessionGuard)
export class GuildsController {
    @Get(':guildId')
    @UseGuards(GuildAccessGuard)
    getGuild(@Req() request: AuthenticatedRequest) {
        const { guildId, canManage } = request.guildAccess!;
        const guild = request.webSession.guilds.find((g) => g.id === guildId)!;
        return {
            id: guild.id,
            name: guild.name,
            icon: guild.icon,
            canManage,
            resourceState: resourceProtection.state(guildId),
            // Everyone at the table gets this, not only whoever may change it:
            // it is what the deck and every card of this server are drawn with.
            deck: getDeckAppearance(guildId),
            /**
             * The half of the setup that happens in Discord and nowhere else.
             *
             * The setup page walks the same six steps as the welcome message, and
             * three of them are settled with a command in a channel: the browser
             * has no way to know whether they were. Booleans and not the ids: a
             * channel id is of no use to a page that only reports whether the
             * step is done, and it is one more thing to leak.
             */
            discord: {
                commandChannel: getGuildConfig(guildId, 'cmd_channel_id') !== null,
                summaryChannel: getGuildConfig(guildId, 'summary_channel_id') !== null,
                recapEmails: (getGuildConfig(guildId, 'report_recipients') ?? '') !== '',
            },
        };
    }

    /**
     * How this server's deck is printed.
     *
     * Administering the Discord server is the permission, because a deck is the
     * whole table's: choosing its metal changes every card of every campaign,
     * not one person's view of them. A field left out is untouched and a field
     * set to `null` goes back to being drawn from the server's id, which is
     * what «automatic» means and how a choice is undone.
     */
    @Patch(':guildId/deck')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ description: 'The deck as it now stands.' })
    @ApiBadRequestResponse({ description: 'Unknown motif, ground or metal.' })
    updateDeck(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: Record<string, unknown>,
    ) {
        assertMutationOrigin(request);
        if (!request.guildAccess?.canManage) {
            throw new ForbiddenException('Only a server administrator may change the deck');
        }

        const patch: Partial<DeckAppearance> = {};
        if (body?.motif !== undefined) {
            if (body.motif !== null && !isDeckMotif(body.motif)) {
                throw new BadRequestException(`motif must be null or one of: ${DECK_MOTIFS.join(', ')}`);
            }
            patch.motif = body.motif as DeckAppearance['motif'];
        }
        if (body?.metal !== undefined) {
            if (body.metal !== null && !isDeckMetal(body.metal)) {
                throw new BadRequestException(`metal must be null or one of: ${DECK_METALS.join(', ')}`);
            }
            patch.metal = body.metal as DeckAppearance['metal'];
        }
        if (body?.ground !== undefined) {
            if (body.ground !== null && !isDeckGround(body.ground)) {
                throw new BadRequestException('ground must be null or an integer from 0 to 5');
            }
            patch.ground = body.ground as DeckAppearance['ground'];
        }

        return setDeckAppearance(guildId, patch);
    }

    @Get(':guildId/campaigns')
    @UseGuards(GuildAccessGuard)
    getCampaigns(@Req() request: AuthenticatedRequest, @Param('guildId') guildId: string) {
        const guildCanManage = request.guildAccess?.canManage ?? false;
        return campaignRepository.getCampaigns(guildId).map((campaign) => toCampaignSummary(
            campaign,
            canWriteCampaign(campaign.id, request.webSession.discordUserId, { guildCanManage }),
            canManageMembership(campaign.id, request.webSession.discordUserId, { guildCanManage }),
        ));
    }

    /**
     * Creates a campaign from the site.
     *
     * No charge: creating a campaign invokes no provider, it only touches
     * SQLite. A fee here would be a price with no variable cost, against the
     * rule of a price list governed by the real margin
     * (see the BYOK model: every table uses its own keys).
     *
     * It also accepts language, year and party name: on Discord these are three
     * separate steps (`$creacampagna`, `$language`, `$setworld`), but from the
     * web a single creation form is expected.
     */
    @Post(':guildId/campaigns')
    @UseGuards(GuildAccessGuard)
    @ApiOkResponse({ description: 'The campaign that was just created.' })
    @ApiBadRequestResponse({ description: 'Invalid name, language or year.' })
    @ApiConflictResponse({ description: 'A campaign with that name already exists in this server.' })
    createCampaign(
        @Req() request: AuthenticatedRequest,
        @Param('guildId') guildId: string,
        @Body() body: CreateCampaignDto,
    ) {
        assertMutationOrigin(request);
        /**
         * Creating a campaign is a server-level act, not a table-level one.
         *
         * `GuildAccessGuard` only asks whether the caller is a member of the
         * guild, which was enough to let anybody at all add tables to somebody
         * else's server — and to become their master, since creation enrols the
         * creator as one. Every other thing this endpoint's neighbours do to a
         * server asks `canManage`; this one asked nothing.
         */
        if (!request.guildAccess?.canManage) {
            throw new ForbiddenException('Only a server administrator can create a campaign');
        }

        const name = parseName(body?.name, 'name');

        if (findCampaignByName(guildId, name)) {
            throw new ConflictException('A campaign with that name already exists in this server');
        }

        let language: string | undefined;
        if (body?.language !== undefined && body.language !== null) {
            const normalized = normalizeLocale(body.language);
            if (!normalized) throw new BadRequestException('language is not a supported locale');
            language = normalized;
        }

        let currentYear: number | undefined;
        if (body?.current_year !== undefined && body.current_year !== null) {
            currentYear = Number(body.current_year);
            if (!Number.isInteger(currentYear)) throw new BadRequestException('current_year must be an integer');
        }

        const partyName = body?.party_name === undefined ? undefined : parseName(body.party_name, 'party_name');
        // Where the party starts. Asked on this form because `$listen` wants the
        // year, the place and a party name together.
        const macroLocation = parseOptionalText(body?.current_macro_location, 'current_macro_location');
        const microLocation = parseOptionalText(body?.current_micro_location, 'current_micro_location');

        let originYear: number | undefined;
        if (body?.origin_year !== undefined && body.origin_year !== null) {
            originYear = Number(body.origin_year);
            if (!Number.isInteger(originYear)) throw new BadRequestException('origin_year must be an integer');
        }
        const originEvent = parseOptionalText(body?.origin_event, 'origin_event', ORIGIN_EVENT_MAX_CHARS);

        let expectedPlayers: number | undefined;
        if (body?.expected_players !== undefined && body.expected_players !== null) {
            expectedPlayers = Number(body.expected_players);
            // At least two: the number includes whoever runs it, so a table of
            // one has nobody playing at it and nothing for the Bard to record.
            if (!Number.isInteger(expectedPlayers) || expectedPlayers < MIN_TABLE_PEOPLE || expectedPlayers > 64) {
                throw new BadRequestException(`expected_players must be a whole number between ${MIN_TABLE_PEOPLE} and 64`);
            }
        }

        /**
         * Every field on this form is required, and none of them is a formality.
         *
         * The year, a place and a party name of the table's own are the three
         * `$listen` waits for; the founding event is what makes the year mean
         * something. A campaign created with a name alone looks finished and is
         * not: it takes the seat of the active campaign and then refuses to
         * record, and the person who filled the form has no way of knowing which
         * of the six things they skipped is the one holding it.
         *
         * The service stays permissive: the bot's own creation paths pass through
         * it with less, and this rule belongs to the form that asks for all of it.
         */
        const missing = [
            partyName === undefined ? 'party_name' : null,
            currentYear === undefined ? 'current_year' : null,
            macroLocation === undefined ? 'current_macro_location' : null,
            microLocation === undefined ? 'current_micro_location' : null,
            originEvent === undefined ? 'origin_event' : null,
            originYear === undefined ? 'origin_year' : null,
            expectedPlayers === undefined ? 'expected_players' : null,
        ].filter((field): field is string => field !== null);
        if (missing.length > 0) {
            throw new BadRequestException(`These are required to create a campaign: ${missing.join(', ')}`);
        }

        const campaign = createCampaignWithParty({
            guildId,
            name,
            language,
            currentYear,
            partyName,
            macroLocation,
            microLocation,
            originYear,
            originEvent,
            expectedPlayers,
        });

        return toCampaignSummary(
            campaign,
            canWriteCampaign(campaign.id, request.webSession.discordUserId, {
                guildCanManage: request.guildAccess?.canManage ?? false,
            }),
            canManageMembership(campaign.id, request.webSession.discordUserId, {
                guildCanManage: request.guildAccess?.canManage ?? false,
            }),
        );
    }
}
