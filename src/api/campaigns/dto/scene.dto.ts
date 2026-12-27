import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AiExchangeRateDto } from './entities.dto';
import { CastContributionDto, PromptMentionDto, ReferenceDirectiveDto } from './imageGeneration.dto';
import type {
    ShotBackground,
    ShotFraming,
    ShotLight,
    ShotPose,
} from '../../../bard/imageShot';

/** One subject a scene shows, as the gallery lists it. */
export class SceneSubjectDto {
    @ApiProperty({ enum: ['npc', 'location', 'character', 'artifact', 'faction'] })
    entity_type!: string;
    @ApiProperty() entity_key!: string;
    @ApiProperty() name!: string;
}

/**
 * A picture of the campaign that belongs to no one entity.
 *
 * It has no `entity_type`/`entity_id` because it has no owner: what it shows is
 * a list, derived from the names its description pointed at, and that is what a
 * gallery filters on.
 */
export class SceneDto {
    @ApiProperty() id!: string;
    @ApiProperty({ type: String, nullable: true }) title!: string | null;
    @ApiProperty({ type: String, nullable: true, description: 'The description in the person\'s own words.' })
    prompt!: string | null;
    @ApiProperty() width!: number;
    @ApiProperty() height!: number;
    @ApiProperty() imageUrl!: string;
    @ApiProperty({ isArray: true, type: SceneSubjectDto })
    subjects!: SceneSubjectDto[];
    /**
     * The sessions this picture was drawn from, when it is of a moment that
     * happened. Empty means somebody imagined it, which is most scenes.
     */
    @ApiProperty({ isArray: true, type: String })
    record_sessions!: string[];
    @ApiProperty() created_at!: number;
}

export class GenerateSceneDto {
    @ApiProperty({ maxLength: 1000, description: 'Required: a scene has no dossier to fall back on.' })
    prompt!: string;
    @ApiPropertyOptional({ enum: ['portrait', 'landscape', 'square'], default: 'landscape' })
    shape?: 'portrait' | 'landscape' | 'square';
    @ApiPropertyOptional({ type: 'object', additionalProperties: true })
    shot?: {
        framing?: ShotFraming | null;
        pose?: ShotPose | null;
        light?: ShotLight | null;
        background?: ShotBackground | null;
    } | null;
    @ApiPropertyOptional({ isArray: true, type: ReferenceDirectiveDto })
    references?: ReferenceDirectiveDto[];
    @ApiPropertyOptional({ isArray: true, type: PromptMentionDto })
    mentions?: PromptMentionDto[];
    /**
     * Whether this is a moment that actually happened.
     *
     * True and the campaign's own recordings are read before drawing, so the
     * picture is of that evening rather than of a plausible one. False — or a
     * scene that names nobody — and it is invention, which is a legitimate thing
     * to ask for and costs nothing to look up.
     */
    @ApiPropertyOptional({ default: false })
    from_records?: boolean;
}

export class SceneEstimateDto {
    @ApiProperty() provider!: string;
    @ApiProperty() model!: string;
    @ApiProperty() billable!: boolean;
    @ApiProperty({ description: 'False when we do not know the rate. That is not the same as free.' })
    pricing_available!: boolean;
    @ApiProperty({ nullable: true }) estimated_cost_usd!: number | null;
    @ApiProperty({ nullable: true }) estimated_cost_eur!: number | null;
    @ApiProperty() reference_count!: number;
    @ApiProperty() reference_input_cost_included!: boolean;
    @ApiProperty({ isArray: true, type: CastContributionDto })
    cast!: CastContributionDto[];
    @ApiProperty() appearance_analyses!: number;
    /**
     * How many passages of the table's own recordings mention what was asked for.
     *
     * Counted with plain SQL, so this costs nothing and is known *before*
     * paying: zero means the records do not hold this moment, the search is not
     * bought, and the picture will be drawn from the description alone.
     */
    @ApiProperty() records_found!: number;
    @ApiProperty({ type: String, nullable: true, description: 'Who would read the records, when there is anything to read.' })
    brief_provider!: string | null;
    @ApiProperty({ type: String, nullable: true }) brief_model!: string | null;
    @ApiProperty({ type: AiExchangeRateDto }) exchange_rate!: AiExchangeRateDto;
}

export class RenameSceneDto {
    @ApiProperty({ type: String, nullable: true, maxLength: 160 })
    title!: string | null;
}

/** What to change about a picture that is nearly right. */
export class RefineSceneDto {
    @ApiProperty({
        maxLength: 500,
        description: 'One or two sentences: what is wrong with the picture that was drawn.',
    })
    correction!: string;
}

export class CommitSceneDto {
    @ApiPropertyOptional({ type: String, nullable: true, maxLength: 160 })
    title?: string | null;
}
