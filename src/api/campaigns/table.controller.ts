import {
    BadRequestException,
    Body,
    ConflictException,
    Controller,
    Delete,
    ForbiddenException,
    Get,
    HttpCode,
    NotFoundException,
    Param,
    Patch,
    Post,
    Put,
    Req,
    UseGuards,
} from '@nestjs/common';
import {
    ApiBadRequestResponse,
    ApiConflictResponse,
    ApiCreatedResponse,
    ApiForbiddenResponse,
    ApiNotFoundResponse,
    ApiOkResponse,
} from '@nestjs/swagger';
import { SessionGuard } from '../auth/session.guard';
import { AuthenticatedRequest } from '../auth/types';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignMasterGuard } from './campaignMaster.guard';
import { assertMutationOrigin } from '../common/mutationOrigin';
import { requiredText } from '../common/text';
import { campaignMemberRepository } from '../../db/repositories/CampaignMemberRepository';
import { campaignRepository } from '../../db/repositories/CampaignRepository';
import { characterRepository } from '../../db/repositories/CharacterRepository';
import { factionRepository } from '../../db/repositories/FactionRepository';
import { findCampaignByName } from '../../services/campaignSetup';
import { normalizeLocale } from '../../i18n';
import {
    botIsInVoice,
    createGuildInvite,
    guildVoiceMembers,
    resolveGuildDisplayNames,
} from '../../services/discordDirectory';
import { getGuildConfig } from '../../db';
import { config } from '../../config';
import { TAROT_ARCANA, isTarotArcanum, resolveTarotArcanum } from '../../services/tarotArcana';
import { readCampaignOrigin, setCampaignOrigin } from '../../services/campaignOrigin';
import { renameEntityCascade } from '../../services/entityRename';
import { isDeckGround } from '../../services/deckAppearance';
import { coverUrl } from './campaignCover.service';
import { addWorldEvent } from '../../db';
import { arriveAt } from '../../services/atlasEntries';
import { getActiveSession } from '../../state/sessionState';
import { campaignSpeakerName, MIN_TABLE_PEOPLE } from '../../services/worldReadiness';
import {
    CampaignInviteDto,
    CampaignMemberDto,
    CampaignMembershipDto,
    CampaignMembershipPatchDto,
    CampaignDmNominationDto,
    VoiceTableDto,
    CampaignMemberRoleDto,
    CampaignSettingsDto,
    CampaignSettingsPatchDto,
} from './dto/table.dto';

const NAME_MAX_CHARS = 80;
const PLACE_MAX_CHARS = 120;
const EMAIL_MAX_CHARS = 320;

function parseEmail(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null;
    const email = typeof raw === 'string' ? raw.trim() : '';
    if (!email) return null;
    if (email.length > EMAIL_MAX_CHARS || !email.includes('@') || /\s/.test(email)) {
        throw new BadRequestException('recap_email must be a valid address');
    }
    return email;
}

/**
 * A place, or nothing.
 *
 * Unlike a name, a location is allowed to be absent: a party that has left a
 * building is in no building, and the empty string means exactly that. Kept
 * distinct from `parseName` so clearing one is not an error.
 */
function parseOptionalPlace(raw: unknown, field: string): string | null {
    if (raw === null) return null;
    const place = typeof raw === 'string' ? raw.trim() : '';
    if (place.length === 0) return null;
    if (place.length > PLACE_MAX_CHARS) {
        throw new BadRequestException(`${field} must be at most ${PLACE_MAX_CHARS} characters`);
    }
    return place;
}

const parseName = (raw: unknown, field: string): string => requiredText(raw, field, NAME_MAX_CHARS);

/**
 * The governance of the table: who belongs to it and which world is played in.
 *
 * The web counterpart of `$membri`, `$setworld` and `$language`, which until now
 * lived only on Discord — a master managing the campaign from the site still had
 * to go back to chat to add or remove someone.
 *
 * Reading the members is open to whoever sits at the table (it is the group's
 * information, as it already is on the bot); every write goes through `CampaignMasterGuard`.
 */
@Controller('api/v1/campaigns')
@UseGuards(SessionGuard, CampaignAccessGuard)
export class CampaignTableController {
    @Get(':campaignId/members/me')
    @ApiOkResponse({ type: CampaignMembershipDto })
    getOwnMembership(@Req() request: AuthenticatedRequest): CampaignMembershipDto {
        const member = campaignMemberRepository.get(
            request.campaignId!, request.webSession.discordUserId,
        );
        return {
            enrolled: member !== null,
            role: member?.role ?? null,
            recap_email: member?.recap_email ?? null,
        };
    }

    /** Joining the table is explicit and does not manufacture a character. */
    @Put(':campaignId/members/me')
    @ApiOkResponse({ type: CampaignMembershipDto })
    updateOwnMembership(
        @Req() request: AuthenticatedRequest,
        @Body() body: CampaignMembershipPatchDto,
    ): CampaignMembershipDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const userId = request.webSession.discordUserId;
        campaignMemberRepository.upsert(campaignId, userId, 'PLAYER');
        if (body?.recap_email !== undefined) {
            campaignMemberRepository.setRecapEmail(campaignId, userId, parseEmail(body.recap_email));
        }
        const member = campaignMemberRepository.get(campaignId, userId)!;
        return { enrolled: true, role: member.role, recap_email: member.recap_email };
    }

    /** One immutable DM, nominated by a Discord server administrator. */
    @Post(':campaignId/dm')
    @ApiCreatedResponse({ type: CampaignMemberDto })
    nominateDm(
        @Req() request: AuthenticatedRequest,
        @Body() body: CampaignDmNominationDto,
    ): CampaignMemberDto {
        assertMutationOrigin(request);
        if (!request.guildAccess?.canManage) {
            throw new ForbiddenException('Only a server administrator can nominate the DM');
        }
        const campaignId = request.campaignId!;
        const userId = typeof body?.user_id === 'string' ? body.user_id.trim() : '';
        const member = userId ? campaignMemberRepository.get(campaignId, userId) : null;
        if (!member) throw new NotFoundException('The DM must join this campaign first');
        if (campaignMemberRepository.countMasters(campaignId) > 0) {
            throw new ConflictException('This campaign already has its DM');
        }
        if (characterRepository.listUserCharacters(userId, campaignId).length > 0) {
            throw new ConflictException('The DM cannot own characters in this campaign');
        }
        if (!campaignMemberRepository.assignMaster(campaignId, userId)) {
            throw new ConflictException('This campaign already has its DM');
        }
        return {
            user_id: userId,
            role: 'MASTER',
            character_name: null,
            display_name: null,
            username: null,
            enrolled: true,
            added_at: member.added_at,
            has_characters: false,
        };
    }
    /**
     * Everyone at this table, enrolled or not.
     *
     * `campaign_members` is the seat register, and it only ever got a row when
     * someone ran `$iam` or created the campaign — a table whose players joined
     * before that rule existed shows a single member and looks broken. Whoever
     * has a character here is visibly at the table, so they are listed too, with
     * `enrolled: false` and no seat: a master sees who is missing and can add
     * them, and a removal stays a removal instead of being silently undone.
     */
    /**
     * Who is in voice right now, and whether the Bard could name them.
     *
     * `$listen` records the people in the channel and skips the ones it cannot
     * attribute: a table that starts a session with two nameless voices gets a
     * transcript with two holes in it, and finds out afterwards. The setup page
     * asks this so the holes are visible before the session, not after — which is
     * also why it is here and not on the roster: the roster is who belongs to the
     * campaign, this is who is about to be recorded.
     *
     * Empty when the bot is not connected to Discord — a standalone web preview
     * knows nothing about voice, and says so by having nobody in it.
     */
    @Get(':campaignId/voice')
    @ApiOkResponse({ type: VoiceTableDto })
    listVoice(@Req() request: AuthenticatedRequest): VoiceTableDto {
        const campaignId = request.campaignId!;
        const guildId = request.guildAccess!.guildId;
        return {
            bot_in_voice: botIsInVoice(guildId),
            present: guildVoiceMembers(guildId).map((person) => ({
                user_id: person.userId,
                display_name: person.displayName,
                channel_name: person.channelName,
                // The field means “the transcript can name this voice”: a DM
                // qualifies through the campaign seat, without a fake sheet.
                has_character: campaignSpeakerName(campaignId, person.userId) !== null,
            })),
        };
    }

    /**
     * The invitation: two links, no token.
     *
     * There was no way to tell somebody how to join a campaign already under
     * way — the mechanism existed (filling in your own sheet seats you) but its
     * address was nowhere. This is that address, plus a way into the server for
     * somebody not in it yet.
     *
     * Behind the master's guard, like the rest of the member routes: who sits at
     * the table is the master's call, even when the seat is taken self-service.
     */
    @Get(':campaignId/invite')
    @UseGuards(CampaignMasterGuard)
    @ApiOkResponse({ type: CampaignInviteDto })
    async invite(@Req() request: AuthenticatedRequest): Promise<CampaignInviteDto> {
        const campaignId = request.campaignId!;
        const guildId = request.guildAccess!.guildId;
        const campaign = campaignRepository.getCampaignById(campaignId);

        return {
            app_url: `${config.links.appUrl}/guilds/${guildId}/campaigns/${campaignId}/setup`,
            discord_invite_url: await createGuildInvite(
                guildId,
                campaign?.cmd_channel_id ?? getGuildConfig(guildId, 'cmd_channel_id'),
            ),
        };
    }

    @Get(':campaignId/members')
    @ApiOkResponse({ type: [CampaignMemberDto] })
    async listMembers(@Req() request: AuthenticatedRequest): Promise<CampaignMemberDto[]> {
        const campaignId = request.campaignId!;
        const characters = characterRepository.getCampaignCharacters(campaignId);
        const allCharacters = characterRepository.getCampaignCharacters(campaignId, { includeRetired: true });
        const names = new Map(characters.map((c) => [c.user_id, c.character_name ?? null]));
        const characterOwners = new Set(allCharacters.map((c) => c.user_id));

        const enrolled = campaignMemberRepository.list(campaignId);
        const seated = new Set(enrolled.map((m) => m.user_id));
        const guests = characters
            .filter((c) => !seated.has(c.user_id))
            .map((c) => ({ user_id: c.user_id, role: 'PLAYER' as const, added_at: null }));

        const rows = [...enrolled, ...guests];
        const discord = await resolveGuildDisplayNames(
            request.guildAccess!.guildId,
            rows.map((row) => row.user_id),
        );

        return rows.map((row) => ({
            user_id: row.user_id,
            role: row.role,
            character_name: names.get(row.user_id) ?? null,
            display_name: discord.get(row.user_id)?.displayName ?? null,
            username: discord.get(row.user_id)?.username ?? null,
            enrolled: seated.has(row.user_id),
            added_at: row.added_at,
            has_characters: characterOwners.has(row.user_id),
        }));
    }

    /**
     * Sets a role — and gives a seat to whoever did not have one.
     *
     * A character owner listed with `enrolled: false` is enrolled by this same
     * call: it is the "add them back to the table" gesture, and inventing a
     * second endpoint for it would only split the master's permission check.
     */
    @Patch(':campaignId/members/:userId')
    @UseGuards(CampaignMasterGuard)
    @HttpCode(204)
    @ApiForbiddenResponse({ description: 'Only a campaign master can change roles.' })
    @ApiNotFoundResponse({ description: 'That user neither sits at this table nor has a character here.' })
    @ApiConflictResponse({ description: 'The last master cannot be demoted.' })
    setRole(
        @Req() request: AuthenticatedRequest,
        @Param('userId') userId: string,
        @Body() body: CampaignMemberRoleDto,
    ): void {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const role = body?.role;
        if (role !== 'MASTER' && role !== 'PLAYER') {
            throw new BadRequestException("role must be 'MASTER' or 'PLAYER'");
        }

        const current = campaignMemberRepository.getRole(campaignId, userId);
        if (role === 'MASTER') {
            throw new ConflictException('Use the one-time DM nomination');
        }
        if (current === 'MASTER') {
            throw new ConflictException('The DM role is immutable');
        }
        if (current === null) {
            if (!characterRepository.getCampaignCharacters(campaignId).some((c) => c.user_id === userId)) {
                throw new NotFoundException('That user is not part of this campaign');
            }
            // `upsert` never demotes an existing MASTER; there is no row here.
            campaignMemberRepository.upsert(campaignId, userId, role);
            return;
        }

        campaignMemberRepository.setRole(campaignId, userId, role);
    }

    @Delete(':campaignId/members/:userId')
    @UseGuards(CampaignMasterGuard)
    @HttpCode(204)
    @ApiForbiddenResponse({ description: 'Only a campaign master can remove members.' })
    @ApiNotFoundResponse({ description: 'That user is not part of this campaign.' })
    @ApiConflictResponse({ description: 'The last master cannot be removed.' })
    removeMember(
        @Req() request: AuthenticatedRequest,
        @Param('userId') userId: string,
    ): void {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const current = campaignMemberRepository.getRole(campaignId, userId);
        if (current === null) throw new NotFoundException('That user is not part of this campaign');

        if (current === 'MASTER') {
            throw new ConflictException('The DM role is immutable');
        }

        // The character stays: it is narrative content, not a permission.
        campaignMemberRepository.remove(campaignId, userId);
    }

    /**
     * Which campaign this server is playing.
     *
     * `is_active` was readable from the web and writable only from Discord:
     * `setActiveCampaign` had exactly one caller, `/selectcampaign`. So a table
     * that had done everything else on the site still had to go back to chat to
     * say which campaign tonight's recording belongs to.
     *
     * Membership is the only requirement, deliberately: it is the same gate the
     * command has, and choosing what you are about to play is not an
     * administrative act. It writes through the same repository function, so
     * there is one way for a campaign to become the active one.
     */
    @Post(':campaignId/activate')
    @HttpCode(200)
    @ApiOkResponse({ type: CampaignSettingsDto })
    @ApiNotFoundResponse({ description: 'No such campaign.' })
    activate(@Req() request: AuthenticatedRequest): CampaignSettingsDto {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const campaign = campaignRepository.getCampaignById(campaignId);
        if (!campaign) throw new NotFoundException('No such campaign');

        campaignRepository.setActiveCampaign(campaign.guild_id, campaignId);
        return this.readSettings(campaignId);
    }

    @Get(':campaignId/settings')
    @ApiOkResponse({ type: CampaignSettingsDto })
    getSettings(@Req() request: AuthenticatedRequest): CampaignSettingsDto {
        return this.readSettings(request.campaignId!);
    }

    /**
     * Name, spoken language, current year, party name, where the party is, and
     * where the calendar starts.
     *
     * The language is not the interface one: it drives Whisper transcription and
     * the output language of the summaries, so changing it is a decision of the
     * table, not a personal preference.
     *
     * The last two used to be reachable only from Discord — `$luogo` and
     * `$anno0` — which meant a master could not finish setting up a world from
     * the web. Both write through the same functions those commands call, so
     * there is one way of moving a party and one way of anchoring a calendar,
     * reachable from two places.
     */
    @Patch(':campaignId/settings')
    @UseGuards(CampaignMasterGuard)
    @ApiOkResponse({ type: CampaignSettingsDto })
    @ApiBadRequestResponse({ description: 'Invalid name, language or year.' })
    @ApiForbiddenResponse({ description: 'Only a campaign master can change the campaign.' })
    @ApiConflictResponse({ description: 'Another campaign in this server already has that name.' })
    async updateSettings(
        @Req() request: AuthenticatedRequest,
        @Body() body: CampaignSettingsPatchDto,
    ): Promise<CampaignSettingsDto> {
        assertMutationOrigin(request);
        const campaignId = request.campaignId!;
        const campaign = campaignRepository.getCampaignById(campaignId);
        if (!campaign) throw new NotFoundException('No such campaign');

        if (body?.name !== undefined) {
            const name = parseName(body.name, 'name');
            const clash = findCampaignByName(campaign.guild_id, name);
            if (clash && clash.id !== campaignId) {
                throw new ConflictException('Another campaign in this server already has that name');
            }
            campaignRepository.renameCampaign(campaignId, name);
        }

        if (body?.language !== undefined) {
            if (body.language === null) {
                campaignRepository.setCampaignLanguage(campaignId, null);
            } else {
                const language = normalizeLocale(body.language);
                if (!language) throw new BadRequestException('language is not a supported locale');
                campaignRepository.setCampaignLanguage(campaignId, language);
            }
        }

        if (body?.current_year !== undefined && body.current_year !== null) {
            const year = Number(body.current_year);
            if (!Number.isInteger(year)) throw new BadRequestException('current_year must be an integer');
            campaignRepository.setCampaignYear(campaignId, year);
        }

        if (body?.party_name !== undefined) {
            const partyName = parseName(body.party_name, 'party_name');
            const before = factionRepository.getPartyFaction(campaignId);
            // An imported campaign may not have a party faction yet.
            if (!factionRepository.renamePartyFaction(campaignId, partyName)) {
                factionRepository.createPartyFaction(campaignId, partyName);
            } else if (before) {
                // The party is a faction like any other, and this route used to rename it
                // without telling the memory: `renameFaction` moves the row and its history
                // and leaves the card answering under the old name.
                await renameEntityCascade(
                    campaignId, 'factions', before as never, { ...before, name: partyName } as never,
                ).catch((error: unknown) => console.warn('[Settings] cascata rinomina non riuscita:', error));
            }
        }

        if (body?.allow_auto_character_update !== undefined) {
            if (typeof body.allow_auto_character_update !== 'boolean') {
                throw new BadRequestException('allow_auto_character_update must be a boolean');
            }
            campaignRepository.setCampaignAutoUpdate(campaignId, body.allow_auto_character_update);
        }

        if (body?.art_direction !== undefined) {
            if (body.art_direction !== null && typeof body.art_direction !== 'string') {
                throw new BadRequestException('art_direction must be a string or null');
            }
            const artDirection = body.art_direction?.trim() ?? null;
            if (artDirection && artDirection.length > 400) {
                throw new BadRequestException('art_direction must be at most 400 characters');
            }
            // Empty and null mean the same thing — no preference — so clearing
            // the field restores the built-in style rather than sending an empty
            // instruction to the image model.
            campaignRepository.setCampaignArtDirection(campaignId, artDirection);
        }

        // The bot's rule, kept: during a session the definitive chronology is
        // built by the AI from `travel_sequence` at the end, so a manual move
        // must not also write a history row that the summary will then
        // contradict. Outside a session it is recorded normally.
        // See `commands/locations/location.ts:46-52`.
        if (body?.current_macro_location !== undefined || body?.current_micro_location !== undefined) {
            const current = campaignRepository.getCampaignLocationById(campaignId);
            const macro = body.current_macro_location !== undefined
                ? parseOptionalPlace(body.current_macro_location, 'current_macro_location')
                : current?.macro ?? null;
            const micro = body.current_micro_location !== undefined
                ? parseOptionalPlace(body.current_micro_location, 'current_micro_location')
                : current?.micro ?? null;

            const sessionId = await getActiveSession(campaign.guild_id);
            arriveAt(campaignId, macro, micro, { sessionId, isManual: true, skipHistory: !!sessionId });
        }

        /**
         * The calendar's origin: the year, and the event it commemorates.
         *
         * Distinct from `year_zero` below, which is the in-play gesture of
         * restarting the count from today and therefore moves the current year.
         * This one only moves the mark in the chronicle — it is what the creation
         * form asked for, and editing it must mean the same thing it meant there.
         */
        if (body?.expected_players !== undefined) {
            const expected = Number(body.expected_players);
            if (!Number.isInteger(expected) || expected < MIN_TABLE_PEOPLE || expected > 64) {
                throw new BadRequestException(`expected_players must be a whole number between ${MIN_TABLE_PEOPLE} and 64`);
            }
            campaignRepository.setExpectedPlayers(campaignId, expected);
        }

        if (body?.origin_event !== undefined) {
            const event = typeof body.origin_event === 'string' ? body.origin_event.trim() : '';
            if (!event) throw new BadRequestException('origin_event must say what the calendar counts from');
            if (event.length > 400) throw new BadRequestException('origin_event must be at most 400 characters');
            const year = body.origin_year === undefined || body.origin_year === null
                ? readCampaignOrigin(campaignId)?.year ?? 0
                : Number(body.origin_year);
            if (!Number.isInteger(year)) throw new BadRequestException('origin_year must be an integer');
            setCampaignOrigin(campaignId, year, event);
        }

        if (body?.year_zero !== undefined) {
            const description = typeof body.year_zero === 'string' ? body.year_zero.trim() : '';
            if (!description) throw new BadRequestException('year_zero must describe what the calendar counts from');
            if (description.length > 400) {
                throw new BadRequestException('year_zero must be at most 400 characters');
            }
            // Both halves, in the order `$anno0` does them: the year first, then
            // the anchor that explains it. A year 0 with nothing to explain it
            // is a calendar nobody can read.
            campaignRepository.setCampaignYear(campaignId, 0);
            addWorldEvent(campaignId, null, description, 'GENERIC', 0, true);
        }

        if (body?.card_ground !== undefined) {
            // Null is «you choose», which is where every card starts and where
            // this control has to be able to go back to.
            if (body.card_ground !== null && !isDeckGround(body.card_ground)) {
                throw new BadRequestException('card_ground must be null or an integer from 0 to 5');
            }
            campaignRepository.setCampaignCardGround(campaignId, body.card_ground);
        }

        if (body?.tarot_arcana !== undefined) {
            if (!isTarotArcanum(body.tarot_arcana)) {
                throw new BadRequestException(`tarot_arcana must be one of: ${TAROT_ARCANA.join(', ')}`);
            }
            campaignRepository.setCampaignTarotArcanum(campaignId, body.tarot_arcana);
        }

        return this.readSettings(campaignId);
    }

    private readSettings(campaignId: number): CampaignSettingsDto {
        const campaign = campaignRepository.getCampaignById(campaignId);
        if (!campaign) throw new NotFoundException('No such campaign');
        // By campaign, not by guild: `getCampaignLocation` answers for whichever
        // campaign is active, which is not necessarily the one being read.
        const location = campaignRepository.getCampaignLocationById(campaignId);
        const origin = readCampaignOrigin(campaignId);
        return {
            id: campaign.id,
            name: campaign.name,
            is_active: campaign.is_active === 1,
            language: campaign.language ?? null,
            current_year: campaign.current_year ?? null,
            party_name: factionRepository.getPartyFaction(campaignId)?.name ?? null,
            allow_auto_character_update: campaign.allow_auto_character_update === 1,
            art_direction: campaign.art_direction ?? null,
            tarot_arcana: resolveTarotArcanum(campaign),
            card_ground: campaign.card_ground ?? null,
            cover_url: coverUrl(campaign.id, campaign.cover_thumbnail_key),
            current_macro_location: location?.macro ?? null,
            current_micro_location: location?.micro ?? null,
            // The calendar's anchor, so the form that edits it can show what is
            // there instead of asking for it again.
            origin_year: origin?.year ?? null,
            origin_event: origin?.event ?? null,
            expected_players: campaign.expected_players ?? null,
        };
    }
}
