import { ApiProperty } from '@nestjs/swagger';
import { SUPPORTED_LOCALES } from '../../../i18n';
import { TAROT_ARCANA, type TarotArcanum } from '../../../services/tarotArcana';

/** Somebody in a voice channel of this server right now, and whether the Bard could name them. */
export class VoicePresenceDto {
    @ApiProperty({ description: 'Discord user id.' })
    user_id!: string;

    @ApiProperty({ nullable: true, description: 'Nickname on this server, else the global name.' })
    display_name!: string | null;

    @ApiProperty({ description: 'The voice channel they are sitting in.' })
    channel_name!: string;

    @ApiProperty({ description: 'Whether they have a character in this campaign — what `$listen` needs to attribute their lines.' })
    has_character!: boolean;
}

export class VoiceTableDto {
    @ApiProperty({ description: 'Whether the bot is itself in a voice channel here, i.e. a session is under way.' })
    bot_in_voice!: boolean;

    @ApiProperty({ type: [VoicePresenceDto] })
    present!: VoicePresenceDto[];
}

export class CampaignMemberDto {
    @ApiProperty({ description: 'Discord user id.' })
    user_id!: string;

    @ApiProperty({ enum: ['MASTER', 'PLAYER'] })
    role!: 'MASTER' | 'PLAYER';

    @ApiProperty({ nullable: true, description: 'Name of their character in this campaign, when they have one.' })
    character_name!: string | null;

    @ApiProperty({
        nullable: true,
        description: 'Discord nickname on this server, else the global name. Null when Discord cannot be reached.',
    })
    display_name!: string | null;

    @ApiProperty({ nullable: true, description: 'Discord @handle, when known.' })
    username!: string | null;

    @ApiProperty({
        description:
            'Whether they hold a seat in the campaign. False for someone who has a character here but was '
            + 'never enrolled (or was removed): they show up in the list so a master can put them back.',
    })
    enrolled!: boolean;

    @ApiProperty({ nullable: true })
    added_at!: number | null;

    @ApiProperty({ description: 'Whether this person owns any character row in the campaign, active or not.' })
    has_characters!: boolean;
}

export class CampaignMemberRoleDto {
    @ApiProperty({ enum: ['MASTER', 'PLAYER'] })
    role!: 'MASTER' | 'PLAYER';
}

export class CampaignMembershipDto {
    @ApiProperty() enrolled!: boolean;
    @ApiProperty({ nullable: true, enum: ['MASTER', 'PLAYER'] })
    role!: 'MASTER' | 'PLAYER' | null;
    @ApiProperty({ nullable: true, description: 'Private recap destination for this campaign seat.' })
    recap_email!: string | null;
}

export class CampaignMembershipPatchDto {
    @ApiProperty({ required: false, nullable: true, maxLength: 320 })
    recap_email?: string | null;
}

export class CampaignDmNominationDto {
    @ApiProperty({ description: 'Discord id of an already enrolled member.' })
    user_id!: string;
}

export class CampaignSettingsDto {
    @ApiProperty() id!: number;
    @ApiProperty() name!: string;
    @ApiProperty({ description: 'Whether this is the campaign the server is currently playing and recording into.' })
    is_active!: boolean;
    @ApiProperty({ nullable: true, enum: SUPPORTED_LOCALES, description: 'Spoken language: drives transcription and summaries.' })
    language!: string | null;
    @ApiProperty({ nullable: true }) current_year!: number | null;
    @ApiProperty({ nullable: true, description: 'Name of the party faction.' })
    party_name!: string | null;
    @ApiProperty({ description: 'Whether the AI may update character sheets on its own.' })
    allow_auto_character_update!: boolean;
    @ApiProperty({
        nullable: true,
        description: 'How this table\'s generated pictures should look. Null keeps the built-in painterly style.',
    })
    art_direction!: string | null;
    @ApiProperty({
        enum: TAROT_ARCANA,
        description: 'The major arcanum the campaign card is drawn as. Never null: a campaign that has never chosen one shows the card it was dealt.',
    })
    tarot_arcana!: TarotArcanum;
    @ApiProperty({
        type: Number,
        required: false,
        nullable: true,
        description: 'One of the six grounds, or null for automatic.',
    })
    card_ground!: number | null;
    @ApiProperty({ nullable: true, description: 'Where to fetch the cover thumbnail; null when the card shows its sigil.' })
    cover_url!: string | null;

    /**
     * Where the party is, in two halves.
     *
     * The macro is the region or the city, the micro the room or the building.
     * Both come from the same two columns the bot's `$luogo` writes, so the two
     * ways of moving a party cannot drift apart.
     */
    @ApiProperty({
        nullable: true,
        description: 'The year the calendar counts from: the founding event sits there and every date is measured against it.',
    })
    origin_year!: number | null;

    @ApiProperty({ nullable: true, description: 'What happened in that year.' })
    origin_event!: string | null;

    @ApiProperty({
        nullable: true,
        description: 'People expected at this table, the one running it included. Null on campaigns made before it was asked for.',
    })
    expected_players!: number | null;

    @ApiProperty({ nullable: true, description: 'Region or city the party is in.' })
    current_macro_location!: string | null;

    @ApiProperty({ nullable: true, description: 'Building or room, inside the macro location.' })
    current_micro_location!: string | null;
}

export class CampaignSettingsPatchDto {
    @ApiProperty({ required: false, maxLength: 80 }) name?: string;
    @ApiProperty({ required: false, enum: SUPPORTED_LOCALES, nullable: true }) language?: string | null;
    @ApiProperty({ required: false, nullable: true }) current_year?: number | null;
    @ApiProperty({ required: false, maxLength: 80 }) party_name?: string;
    @ApiProperty({ required: false }) allow_auto_character_update?: boolean;
    @ApiProperty({ required: false, nullable: true, maxLength: 400 }) art_direction?: string | null;
    @ApiProperty({ required: false, enum: TAROT_ARCANA }) tarot_arcana?: TarotArcanum;
    @ApiProperty({ type: Number, required: false, nullable: true }) card_ground?: number | null;

    @ApiProperty({ required: false, nullable: true, maxLength: 120, description: 'Region or city. Null clears it.' })
    current_macro_location?: string | null;

    @ApiProperty({ required: false, nullable: true, maxLength: 120, description: 'Building or room. Null clears it.' })
    current_micro_location?: string | null;

    /**
     * Fixes the calendar's origin: sets the current year to 0 and records this
     * text as the event the campaign counts from.
     *
     * A description rather than a number, because year zero is not a number —
     * it is what happened. `$anno0` asks for the same thing, and this writes the
     * same anchor so the two cannot tell a different story about when time
     * started.
     */
    @ApiProperty({
        required: false,
        maxLength: 400,
        description: 'Describes the event the calendar counts from. Sets the current year to 0.',
    })
    year_zero?: string;

    /**
     * The calendar's origin, edited rather than restarted.
     *
     * `year_zero` above is the in-play gesture — «from today we count from
     * this» — and it moves the current year to 0. These two move the mark in the
     * chronicle and leave the year alone, which is what the creation form asked
     * for and therefore what editing it has to mean.
     */
    @ApiProperty({ required: false, maxLength: 400, description: 'The event the calendar counts from.' })
    origin_event?: string;

    @ApiProperty({ required: false, description: 'The year that event sits at. Kept as it is when only the event changes.' })
    origin_year?: number;

    @ApiProperty({ required: false, description: 'People at this table, the one running it included.' })
    expected_players?: number;
}

export class CreateCampaignDto {
    @ApiProperty({ maxLength: 80 }) name!: string;
    @ApiProperty({ required: false, enum: SUPPORTED_LOCALES, description: 'Spoken language of the table.' })
    language?: string;
    @ApiProperty({ required: false, description: 'In-world year the campaign starts from.' })
    current_year?: number;
    @ApiProperty({ required: false, maxLength: 80, description: 'Name of the party faction.' })
    party_name?: string;
    @ApiProperty({ required: false, maxLength: 120, description: 'Region or city the party starts in.' })
    current_macro_location?: string;
    @ApiProperty({ required: false, maxLength: 120, description: 'The precise place inside it.' })
    current_micro_location?: string;
    @ApiProperty({ required: false, description: 'The year the calendar counts from. Defaults to 0.' })
    origin_year?: number;
    @ApiProperty({
        required: false, maxLength: 400,
        description: 'What happened in that year: the event the timeline is measured from. Without it the year is not recorded.',
    })
    origin_event?: string;
    @ApiProperty({
        required: false,
        description: 'People at this table, the one running it included. It is what lets the setup say how many still have no character.',
    })
    expected_players?: number;
}

/**
 * What a master hands somebody to get them to the table.
 *
 * Two links and no token. The web app signs in with Discord and nothing else,
 * and a voice the bot records has to be in this server anyway — so the gate is
 * guild membership, and a token in front of it would only be a second door with
 * the same key. `discord_invite_url` is null when the bot may not mint one; the
 * page then says to paste the server's own invite, which every master has.
 */
export class CampaignInviteDto {
    @ApiProperty({ description: 'Where a new player fills in their character sheet, which also seats them.' })
    app_url!: string;

    @ApiProperty({
        nullable: true,
        type: String,
        description: 'A joinable link to the Discord server, or null when the bot cannot create one.',
    })
    discord_invite_url!: string | null;
}

export class CharacterSheetDto {
    @ApiProperty({ description: 'The public id: what the URL carries.', nullable: true, type: String })
    short_id!: string | null;
    @ApiProperty({ description: 'The row this character is.' })
    id!: number;
    @ApiProperty({ description: 'ACTIVE | INACTIVE | RETIRED | DEAD.' })
    status!: string;
    @ApiProperty({ nullable: true, description: 'When they stopped being played.' })
    retired_at!: number | null;
    @ApiProperty({ description: 'The player who plays, or played, this character.' })
    user_id!: string;
    @ApiProperty({ nullable: true }) character_name!: string | null;
    @ApiProperty({ nullable: true }) race!: string | null;
    @ApiProperty({ nullable: true }) class!: string | null;
    @ApiProperty({ nullable: true, description: 'Biography shown in the app: AI-generated unless written by hand.' })
    description!: string | null;
    @ApiProperty({ description: 'True when a person made this sheet. `$rebuild` skips such a character whole.' })
    is_manual!: boolean;
    @ApiProperty({ description: 'True when a person wrote the biography, so no regeneration replaces it.' })
    description_is_manual!: boolean;
}

export class CharacterSheetPatchDto {
    @ApiProperty({ required: false, maxLength: 80 }) character_name?: string;
    @ApiProperty({ required: false, maxLength: 80 }) race?: string;
    @ApiProperty({ required: false, maxLength: 80 }) class?: string;
    @ApiProperty({
        required: false,
        maxLength: 4000,
        description: 'The biography as it should read. Who keeps it up to date is `description_is_manual`.',
    })
    description?: string;
    @ApiProperty({
        required: false,
        description: 'True to keep this biography exactly as written; false, the default, leaves it to the AI.',
    })
    description_is_manual?: boolean;
}

export class BioRegenEstimateDto {
    @ApiProperty({
        enum: ['READY', 'NO_HISTORY'],
        description: 'NO_HISTORY means there is nothing to regenerate from: no AI call is made.',
    })
    status!: 'READY' | 'NO_HISTORY';
    @ApiProperty() will_invoke_ai!: boolean;
    @ApiProperty({ description: "Provider that will run it, on the user's own account (BYOK)." })
    provider!: string;
    @ApiProperty() model!: string;
}

/**
 * The answer to "rewrite this biography".
 *
 * A job id rather than the new text: the rewrite happens outside the request.
 * `job_id` is null when there was no history to rewrite from — nothing started,
 * nothing spent.
 */
export class BioRegenStartDto {
    @ApiProperty({ nullable: true }) job_id!: string | null;
    @ApiProperty({ description: 'False when there was nothing to rewrite.' })
    invoked_ai!: boolean;
}
