import { ApiProperty } from '@nestjs/swagger';
import { Paginated } from '../../common/pagination';

export class AskEstimateDto {
    @ApiProperty({ description: 'Provider that will answer, on the user\'s own account (BYOK).' })
    provider!: string;

    @ApiProperty({ description: 'Model that will answer.' })
    model!: string;
}

export class AskMessageDto {
    @ApiProperty() id!: number;
    @ApiProperty({ enum: ['user', 'assistant'] }) role!: 'user' | 'assistant';
    @ApiProperty() content!: string;
    @ApiProperty() created_at!: number;
    @ApiProperty({ nullable: true }) cost_usd!: number | null;
    @ApiProperty({ nullable: true }) cost_eur!: number | null;
    @ApiProperty({ nullable: true }) provider!: string | null;
    @ApiProperty({ nullable: true }) model!: string | null;
}

export class AskConversationDto {
    @ApiProperty() id!: number;
    @ApiProperty({ description: 'Derived from the first question, renameable.' }) title!: string;
    @ApiProperty({ description: 'Published read-only to the rest of the table.' }) shared!: boolean;
    @ApiProperty({ description: 'False when another member shared it with you.' }) owned!: boolean;
    @ApiProperty() created_at!: number;
    @ApiProperty() updated_at!: number;
    @ApiProperty() message_count!: number;
}

export class AskConversationDetailDto extends AskConversationDto {
    @ApiProperty({ type: [AskMessageDto] })
    messages!: AskMessageDto[];
}

export class PaginatedAskConversationDto extends Paginated(AskConversationDto) {}


export class AskQuestionBodyDto {
    @ApiProperty({ description: 'The question for the Bard.', maxLength: 2000 })
    question!: string;
}

export class AskConversationPatchDto {
    @ApiProperty({ required: false, description: 'New title. Empty or whitespace-only is rejected.' })
    title?: string;

    @ApiProperty({ required: false, description: 'Publish or withdraw the conversation for the rest of the table.' })
    shared?: boolean;
}
