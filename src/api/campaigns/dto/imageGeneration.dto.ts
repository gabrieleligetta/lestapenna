import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IMAGE_GENERATION_MODES, type ImageGenerationMode } from '../../../db/types';
import type {
    ShotBackground,
    ShotFraming,
    ShotLight,
    ShotPose,
} from '../../../bard/imageShot';
import { AiExchangeRateDto } from './entities.dto';
import {
    MAX_REFERENCE_INSTRUCTION_CHARS,
    REFERENCE_ROLES,
    type ReferenceRole,
} from '../../../bard/imageReferences';
import { MENTION_KINDS, type MentionKind } from '../../../bard/promptMentions';

export class ReferenceDirectiveDto {
    @ApiProperty({ description: 'Candidate id, for example `media:<uuid>`.' })
    id!: string;
    @ApiPropertyOptional({ isArray: true, enum: REFERENCE_ROLES, deprecated: true })
    roles?: ReferenceRole[];
    @ApiPropertyOptional({ type: String, nullable: true, maxLength: MAX_REFERENCE_INSTRUCTION_CHARS })
    instruction?: string | null;
    @ApiPropertyOptional({ minimum: 1, deprecated: true })
    priority?: number;
}

/**
 * One thing the person pointed at from inside their own description.
 *
 * The text keeps the word they typed — `@Kishot` — and the pointer travels
 * beside it. Not markup inside the prompt, because a prompt is also an audit
 * record: a name that changes afterwards must not turn a saved request into a
 * different request, and a name typed by hand must not silently become somebody.
 */
export class PromptMentionDto {
    @ApiProperty({ enum: MENTION_KINDS })
    kind!: MentionKind;
    @ApiProperty({ description: 'Public id. Empty for `party`, which is the table itself.' })
    key!: string;
    @ApiProperty({ description: 'The word written after the `@`, exactly as typed.' })
    display!: string;
}

/** What one mention ended up giving the model, decided before anybody pays. */
export class CastContributionDto {
    @ApiProperty({ enum: MENTION_KINDS })
    kind!: MentionKind;
    @ApiProperty() name!: string;
    @ApiProperty({
        enum: ['image', 'text', 'name-only'],
        description:
            '`image` got a reference slot; `text` only its recorded appearance;'
            + ' `name-only` has neither, and will be analysed first.',
    })
    contribution!: 'image' | 'text' | 'name-only';
}

/** One row of the list a description picks its `@` names from. */
export class MentionOptionDto {
    @ApiProperty({ enum: MENTION_KINDS }) kind!: MentionKind;
    @ApiProperty() key!: string;
    @ApiProperty() name!: string;
    @ApiProperty({ description: 'What is written after the `@`. Never contains a space.' })
    token!: string;
    @ApiProperty({ description: 'There is a picture of it to hand the model.' })
    has_image!: boolean;
    @ApiProperty({ description: 'Its appearance has been analysed, so there are words for it.' })
    has_dossier!: boolean;
}

export class GenerateEntityImageDto {
    @ApiProperty({ enum: IMAGE_GENERATION_MODES })
    mode!: ImageGenerationMode;
    @ApiPropertyOptional({
        nullable: true,
        description: 'The description in the user\'s own words. Required for `prompt` and `mixed`.',
    })
    prompt?: string | null;
    /**
     * How the picture should be taken: how close, from where, in what light.
     *
     * Separate from the description because it answers a different question,
     * and closed sets rather than prose because each value maps to one phrase a
     * model reliably understands.
     */
    @ApiPropertyOptional({ type: 'object', additionalProperties: true })
    shot?: {
        framing?: ShotFraming | null;
        pose?: ShotPose | null;
        light?: ShotLight | null;
        background?: ShotBackground | null;
    } | null;
    /**
     * Which pictures to draw from, chosen explicitly.
     *
     * Empty means none: references cost input tokens on the table's own
     * account, so they travel because somebody asked for them, not by default.
     */
    @ApiPropertyOptional({ isArray: true, type: String })
    reference_ids?: string[];
    @ApiPropertyOptional({
        isArray: true,
        type: ReferenceDirectiveDto,
        description: 'Provider-neutral reference manifest. Takes precedence over legacy `reference_ids`.',
    })
    references?: ReferenceDirectiveDto[];
    @ApiPropertyOptional({
        isArray: true,
        type: PromptMentionDto,
        description: 'Entities named with `@` inside `prompt`. Ignored in `auto` mode.',
    })
    mentions?: PromptMentionDto[];
}

/** A picture that could be sent as a reference, for the picker to list. */
export class ReferenceCandidateDto {
    @ApiProperty() id!: string;
    @ApiProperty({
        enum: ['campaign', 'faction', 'entity', 'scratch'],
        description: '`scratch` is kept privately for one durable job, then deleted.',
    })
    scope!: 'campaign' | 'faction' | 'entity' | 'scratch';
    @ApiProperty() imageUrl!: string;
    @ApiProperty({ nullable: true }) label!: string | null;
    @ApiProperty({ isArray: true, enum: REFERENCE_ROLES }) roles!: ReferenceRole[];
    @ApiProperty({ type: String, nullable: true, maxLength: MAX_REFERENCE_INSTRUCTION_CHARS })
    instruction!: string | null;
    @ApiProperty({ description: 'Whether the UI should select this candidate before the paid confirmation.' })
    auto_selected!: boolean;
}

/**
 * What a portrait will cost, before anything is spent.
 *
 * Dossier composition is local. The nullable text-model fields remain in the
 * response for additive compatibility with clients deployed before that change.
 */
export class ImageGenerationEstimateDto {
    @ApiProperty({ enum: IMAGE_GENERATION_MODES }) mode!: ImageGenerationMode;
    @ApiProperty() provider!: string;
    @ApiProperty() model!: string;
    @ApiProperty({ nullable: true, description: 'The model that writes the brief, when the mode uses one.' })
    text_provider!: string | null;
    @ApiProperty({ nullable: true }) text_model!: string | null;
    @ApiProperty({ description: 'Always true: no image provider runs on the table\'s own hardware.' })
    billable!: boolean;
    @ApiProperty({ description: 'False when we do not know the rate. That is not the same as free.' })
    pricing_available!: boolean;
    @ApiProperty({ nullable: true }) estimated_cost_usd!: number | null;
    @ApiProperty({ nullable: true }) estimated_cost_eur!: number | null;
    @ApiProperty({ description: 'How many selected visual references were included in this quote.' })
    reference_count!: number;
    @ApiProperty({
        description: 'False when selected reference-token rates cannot be estimated; the total is then unavailable.',
    })
    reference_input_cost_included!: boolean;
    @ApiProperty({
        isArray: true,
        type: CastContributionDto,
        description:
            'What each `@` mention will give the model. Shown before paying, because'
            + ' a name that reached the model as words rather than a picture is the'
            + ' difference somebody would otherwise only see in the result.',
    })
    cast!: CastContributionDto[];
    @ApiProperty({
        description:
            'How many mentioned subjects have no recorded appearance and will be'
            + ' analysed first, on the table\'s own account, before the picture is drawn.',
    })
    appearance_analyses!: number;
    @ApiProperty({ type: AiExchangeRateDto }) exchange_rate!: AiExchangeRateDto;
}
