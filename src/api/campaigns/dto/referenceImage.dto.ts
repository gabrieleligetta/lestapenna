import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    ENTITY_MEDIA_TYPES,
    REFERENCE_SCOPES,
    type EntityMediaType,
    type ReferenceScope,
} from '../../../db/types';
import { MAX_PRESET_ENTRIES } from '../../../db/repositories/ReferencePresetRepository';
import {
    MAX_REFERENCE_INSTRUCTION_CHARS,
    MAX_REFERENCE_LABEL_CHARS,
    REFERENCE_ROLES,
    type ReferenceRole,
} from '../../../bard/imageReferences';

/**
 * A picture the image model is told to draw from.
 *
 * The bytes are not in here: they live behind the read route, like every other
 * private object in this app, so a reference is served through the same signed
 * short-lived path as a portrait rather than embedded in a JSON payload.
 */
export class ReferenceImageDto {
    @ApiProperty() id!: string;
    @ApiProperty({ enum: REFERENCE_SCOPES }) scope!: ReferenceScope;
    @ApiProperty({ description: 'Empty for a campaign reference; the faction short id, or "<type>:<short id>".' })
    scope_key!: string;
    @ApiProperty({ description: 'Where to fetch the bytes, same signed short-lived path as a portrait.' })
    imageUrl!: string;
    @ApiProperty() width!: number;
    @ApiProperty() height!: number;
    @ApiProperty({ nullable: true }) label!: string | null;
    @ApiProperty({ isArray: true, enum: REFERENCE_ROLES }) roles!: ReferenceRole[];
    @ApiProperty({ type: String, nullable: true, maxLength: MAX_REFERENCE_INSTRUCTION_CHARS })
    instruction!: string | null;
    @ApiProperty() auto_select!: boolean;
    @ApiProperty() created_at!: number;
}

export class UpdateReferenceImageDto {
    @ApiPropertyOptional({ isArray: true, enum: REFERENCE_ROLES, deprecated: true }) roles?: ReferenceRole[];
    @ApiPropertyOptional({
        type: String,
        nullable: true,
        maxLength: MAX_REFERENCE_LABEL_CHARS,
        description: 'Omit to keep the current note; null to clear it.',
    })
    label?: string | null;
    @ApiPropertyOptional({ type: String, nullable: true, maxLength: MAX_REFERENCE_INSTRUCTION_CHARS })
    instruction?: string | null;
    @ApiPropertyOptional() auto_select?: boolean;
}

/** One reference inside a preset: which picture, for what, and in what order. */
export class ReferenceSelectionDto {
    @ApiProperty() id!: string;
    @ApiPropertyOptional({ isArray: true, enum: REFERENCE_ROLES, deprecated: true }) roles?: ReferenceRole[];
    @ApiPropertyOptional({ type: String, nullable: true, maxLength: MAX_REFERENCE_INSTRUCTION_CHARS })
    instruction?: string | null;
    @ApiPropertyOptional({ minimum: 1, deprecated: true }) priority?: number;
}

/**
 * A selection of references saved under a name.
 *
 * The per-picture «always use this» flag already covers a subject whose look is
 * settled. A preset is the other half: the same arrangement carried onto a
 * different subject — the face from one picture, the palette from another —
 * which is a recipe belonging to the table rather than to any one entity.
 */
export class ReferencePresetDto {
    @ApiProperty() id!: string;
    @ApiProperty() name!: string;
    @ApiProperty({
        enum: ENTITY_MEDIA_TYPES,
        nullable: true,
        description: 'Whose look this is. Null for a recipe that belongs to no one subject.',
    })
    entity_type!: EntityMediaType | null;
    @ApiProperty({ type: String, nullable: true, description: 'The subject\'s public id.' })
    entity_key!: string | null;
    @ApiProperty({
        isArray: true,
        type: ReferenceSelectionDto,
        description: 'The single image used by this variant. Missing pictures are left out.',
    })
    entries!: ReferenceSelectionDto[];
    @ApiProperty() created_at!: number;
}

export class SaveReferencePresetDto {
    @ApiProperty({ maxLength: MAX_REFERENCE_LABEL_CHARS, description: 'Saving over a name replaces it.' })
    name!: string;
    @ApiPropertyOptional({
        enum: ENTITY_MEDIA_TYPES,
        nullable: true,
        description: 'Attach this look to a subject, so it can be mentioned as one of its looks.',
    })
    entity_type?: EntityMediaType | null;
    @ApiPropertyOptional({ type: String, nullable: true })
    entity_key?: string | null;
    @ApiProperty({ isArray: true, type: ReferenceSelectionDto, minItems: 1, maxItems: MAX_PRESET_ENTRIES })
    entries!: ReferenceSelectionDto[];
}
