import { ApiProperty } from '@nestjs/swagger';
import { INVENTORY_CATEGORIES, InventoryCategory } from '../../../db/types';
import { EntityImageDto } from './media.dto';

export class SessionNavigationItemDto {
    @ApiProperty() session_id!: string;
    @ApiProperty() start_time!: number;
    @ApiProperty({ nullable: true, type: Number }) session_number!: number | null;
    @ApiProperty({ nullable: true, type: String }) title!: string | null;
}

export class SessionNavigationDto {
    @ApiProperty({ type: SessionNavigationItemDto, nullable: true })
    previous!: SessionNavigationItemDto | null;

    @ApiProperty({ type: SessionNavigationItemDto, nullable: true })
    next!: SessionNavigationItemDto | null;
}

export class SessionParticipantDto {
    @ApiProperty() userId!: string;
    @ApiProperty({
        nullable: true,
        type: String,
        description: 'The character they played that evening — not necessarily the one they play now.',
    })
    characterShortId!: string | null;
    @ApiProperty({ nullable: true, type: String }) characterName!: string | null;
    @ApiProperty({ type: EntityImageDto, nullable: true }) image!: EntityImageDto | null;
}

export class SessionMediaDto {
    @ApiProperty() audioAvailable!: boolean;
    @ApiProperty() transcriptAvailable!: boolean;
}

export class SessionSummaryMetadataDto {
    @ApiProperty() title!: string;
    @ApiProperty() tone!: string;
    @ApiProperty() tokens!: number;
    @ApiProperty({ description: 'Epoch milliseconds.' }) generatedAt!: number;
    @ApiProperty() acts!: number;
}

export class SessionNoteDto {
    @ApiProperty() id!: number;
    @ApiProperty() session_id!: string;
    @ApiProperty({ nullable: true, type: String }) user_id!: string | null;
    @ApiProperty() content!: string;
    @ApiProperty({ nullable: true, type: Number }) timestamp!: number | null;
    @ApiProperty({ nullable: true, type: Number }) created_at!: number | null;
    @ApiProperty({ nullable: true, type: String }) macro_location!: string | null;
    @ApiProperty({ nullable: true, type: String }) micro_location!: string | null;
}

export class SessionNpcDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty({ nullable: true, type: String }) role!: string | null;
    @ApiProperty() status!: string;
    @ApiProperty({ type: EntityImageDto, nullable: true }) image!: EntityImageDto | null;
}

export class SessionQuestDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() title!: string;
    @ApiProperty() status!: string;
}

export class SessionInventoryDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() item_name!: string;
    @ApiProperty() quantity!: number;
    @ApiProperty({ enum: INVENTORY_CATEGORIES, enumName: 'InventoryCategory' })
    category!: InventoryCategory;
    @ApiProperty({ type: EntityImageDto, nullable: true, description: 'Image of the linked artifact, when present.' })
    image!: EntityImageDto | null;
}

export class SessionBestiaryDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty() status!: string;
}

export class SessionTravelDto {
    @ApiProperty() macro_location!: string;
    @ApiProperty() micro_location!: string;
    @ApiProperty() timestamp!: number;
}

/** The extra chronicle facts otherwise only ever surfaced in the Discord
 *  publish and the recap email (`analyst_data`, not `summary_data`) — added
 *  here so the reader's diary can show them too. */
export class SessionFactionUpdateDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty({ nullable: true, type: Number }) reputation_value!: number | null;
    @ApiProperty({ nullable: true, type: String }) reputation_reason!: string | null;
}

export class SessionCharacterGrowthDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty() event!: string;
    @ApiProperty() type!: string;
}

export class SessionPartyAlignmentChangeDto {
    @ApiProperty({ nullable: true, type: Number }) moral_impact!: number | null;
    @ApiProperty({ nullable: true, type: Number }) ethical_impact!: number | null;
    @ApiProperty() reason!: string;
}

export class SessionArtifactDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty({ nullable: true, type: String }) status!: string | null;
    @ApiProperty({ nullable: true, type: String }) description!: string | null;
}

export class SessionArtifactEventDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty() event!: string;
    @ApiProperty() type!: string;
}

export class SessionNpcEventDto {
    @ApiProperty({ nullable: true, type: String }) short_id!: string | null;
    @ApiProperty() name!: string;
    @ApiProperty() event!: string;
    @ApiProperty() type!: string;
}

export class SessionWorldEventDto {
    @ApiProperty() event!: string;
    @ApiProperty() type!: string;
}

export class SessionDetailDto {
    @ApiProperty() session_id!: string;
    @ApiProperty() start_time!: number;
    @ApiProperty() fragments!: number;
    @ApiProperty({ nullable: true, type: String }) campaign_name!: string | null;
    @ApiProperty() campaign_id!: number;
    @ApiProperty({ nullable: true, type: Number }) session_number!: number | null;
    @ApiProperty({ nullable: true, type: String }) title!: string | null;
    @ApiProperty({ nullable: true, type: String }) brief!: string | null;
    @ApiProperty({ nullable: true, type: String }) narrative!: string | null;
    @ApiProperty({ type: SessionSummaryMetadataDto, nullable: true })
    metadata!: SessionSummaryMetadataDto | null;
    @ApiProperty({ type: [SessionNoteDto] }) notes!: SessionNoteDto[];
    @ApiProperty({ type: [SessionNpcDto] }) npcsEncountered!: SessionNpcDto[];
    @ApiProperty({ type: [SessionQuestDto] }) quests!: SessionQuestDto[];
    @ApiProperty({ type: [SessionInventoryDto] }) inventory!: SessionInventoryDto[];
    @ApiProperty({ type: [SessionBestiaryDto] }) bestiary!: SessionBestiaryDto[];
    @ApiProperty({ type: [SessionTravelDto] }) travels!: SessionTravelDto[];
    @ApiProperty({ type: SessionNavigationDto }) navigation!: SessionNavigationDto;
    @ApiProperty({ type: [SessionParticipantDto] }) participants!: SessionParticipantDto[];
    @ApiProperty({ type: SessionMediaDto }) media!: SessionMediaDto;
    @ApiProperty({ type: [SessionFactionUpdateDto] }) factionUpdates!: SessionFactionUpdateDto[];
    @ApiProperty({ type: [SessionCharacterGrowthDto] }) characterGrowth!: SessionCharacterGrowthDto[];
    @ApiProperty({ type: SessionPartyAlignmentChangeDto, nullable: true })
    partyAlignmentChange!: SessionPartyAlignmentChangeDto | null;
    @ApiProperty({ type: [SessionArtifactDto] }) artifacts!: SessionArtifactDto[];
    @ApiProperty({ type: [SessionArtifactEventDto] }) artifactEvents!: SessionArtifactEventDto[];
    @ApiProperty({ type: [SessionNpcEventDto] }) npcEvents!: SessionNpcEventDto[];
    @ApiProperty({ type: [SessionWorldEventDto] }) worldEvents!: SessionWorldEventDto[];
}

export class SessionTranscriptEntryDto {
    @ApiProperty() text!: string;
    @ApiProperty({ nullable: true, type: String }) userId!: string | null;
    @ApiProperty({ nullable: true, type: String }) characterName!: string | null;
    @ApiProperty() timestamp!: number;
    @ApiProperty({ nullable: true, type: String }) macroLocation!: string | null;
    @ApiProperty({ nullable: true, type: String }) microLocation!: string | null;
    /** What the places pass called this stretch of the evening; null when it never ran. */
    @ApiProperty({ nullable: true, type: String }) sceneTitle!: string | null;
    /** Source recording's filename — fetch its audio at .../recordings/:filename/audio. The
     *  endpoint itself 404s once the raw fragment has been pruned by retention (only the
     *  session's merged master survives past that point); the filename is always present. */
    @ApiProperty({ nullable: true, type: String }) filename!: string | null;
    /** Where this line sits inside its fragment, in seconds — null when the transcriber
     *  returned no per-segment offsets (plain-text transcription). */
    @ApiProperty({ nullable: true, type: Number }) offsetStart!: number | null;
    @ApiProperty({ nullable: true, type: Number }) offsetEnd!: number | null;
    /** Why this line's audio could not be vouched for, or null. A machine-readable
     *  reason key — the reader's own language writes the sentence, not the server. */
    @ApiProperty({ nullable: true, type: String }) hallucinationReason!: string | null;
    /** A person listened and said the words are real: suspected or not, the line is settled. */
    @ApiProperty({ type: Boolean }) verified!: boolean;
}

/**
 * A fragment the engines could not turn into words, offered to the reader so
 * the hole in the evening is visible and can be closed by hand.
 *
 * It carries no text and no offsets — there are no phrases to place inside it —
 * but it keeps the instant, the speaker and the place, which is what lets the
 * page drop it into the timeline where it was spoken rather than in a list of
 * problems nobody reads.
 */
export class SessionLostFragmentDto {
    @ApiProperty() filename!: string;
    @ApiProperty({ nullable: true, type: String }) userId!: string | null;
    @ApiProperty({ nullable: true, type: String }) characterName!: string | null;
    @ApiProperty({ nullable: true, type: Number }) timestamp!: number | null;
    @ApiProperty({ nullable: true, type: String }) macroLocation!: string | null;
    @ApiProperty({ nullable: true, type: String }) microLocation!: string | null;
    /** Why it could not be read, verbatim from the pipeline. */
    @ApiProperty({ nullable: true, type: String }) reason!: string | null;
    /** Discarded by a rule after the engine wrote words, rather than unreadable. */
    @ApiProperty() skipped!: boolean;
    /** What the engine wrote, for a discarded fragment; null for a hole. */
    @ApiProperty({ nullable: true, type: String }) engineText!: string | null;
    /** The mark raised on it (`skipped_sample` puts it among the lines to listen to). */
    @ApiProperty({ nullable: true, type: String }) hallucinationReason!: string | null;
}

export class ManualTranscriptionDto {
    @ApiProperty() text!: string;
    /**
     * Which phrase inside the fragment these words replace, by its start in
     * seconds. Absent means the fragment has no phrases to preserve — a hole
     * being filled in for the first time.
     */
    @ApiProperty({ required: false, nullable: true, type: Number })
    offsetStart?: number | null;
}

export class SessionTranscriptDto {
    /** Fragments with no words, for the reader to listen to, write out or throw away. */
    @ApiProperty({ type: [SessionLostFragmentDto] })
    lostFragments!: SessionLostFragmentDto[];

    @ApiProperty({ type: [SessionTranscriptEntryDto] })
    items!: SessionTranscriptEntryDto[];

    /**
     * Fragments this session has but the archive does not, asked of the archive
     * itself. `null` when it could not be asked — which is not «none missing».
     */
    @ApiProperty({ nullable: true, type: Number }) unarchivedFragments!: number | null;

    /**
     * How many of those the bot still holds, and could therefore still archive.
     *
     * Zero with `unarchivedFragments` above zero means they are not waiting
     * anywhere: the disk that held them has been emptied, and what is left of
     * those minutes is the session mix.
     */
    @ApiProperty({ type: Number }) recoverableFragments!: number;

    /**
     * How many of those the archive itself refused: a wrong key, a bucket that
     * is not there, a quota nobody can retry past. Retrying changes nothing
     * here, so this is the only count that legitimately asks for an
     * administrator — the rest are already being worked on.
     */
    @ApiProperty({ type: Number }) blockedFragments!: number;

    /**
     * The instant the session master's first sample corresponds to, in epoch ms.
     *
     * With it, a line's own timestamp becomes a position inside the mix — which is
     * where its words can still be heard once the fragment itself is gone, to
     * retention or to an accident. Null when there is no master to point into.
     */
    @ApiProperty({ nullable: true, type: Number }) masterStartsAt!: number | null;
}

/** How many doubted fragments the bulk delete actually removed. */
export class DeletedRecordingsDto {
    @ApiProperty() deleted!: number;
}

export class SessionBatchStatusDto {
    @ApiProperty({ description: 'Gemini Batch API job state, e.g. JOB_STATE_RUNNING, JOB_STATE_SUCCEEDED.' })
    state!: string;

    @ApiProperty() jobName!: string;
    @ApiProperty({ description: 'Epoch milliseconds.' }) submittedAt!: number;
    @ApiProperty() model!: string;
    @ApiProperty() fileCount!: number;
}

/**
 * A session still mid-pipeline, not the published recap (`SessionDetailDto`
 * is that — a different thing). What the retry button and any "still
 * processing" view need: the phase, how many recordings are in each status,
 * and — only when the table uses the `batch` engine — the outstanding
 * Gemini batch job's own state as last polled.
 */
export class SessionProcessingStatusDto {
    @ApiProperty({ nullable: true, description: 'SessionPhaseManager phase, e.g. TRANSCRIBING, CORRECTING, DONE.' })
    phase!: string | null;

    @ApiProperty({ type: Object, description: 'recordings.status → count, for this session.' })
    recordingCounts!: Record<string, number>;

    @ApiProperty({ type: SessionBatchStatusDto, nullable: true })
    batch!: SessionBatchStatusDto | null;

    /**
     * Why a stopped session stopped, as a key the visitor's own dictionary
     * writes out — never the server's sentence, because the language here is
     * the browser's and not the guild's. `blocked_gave_up` is the one worth
     * distinguishing: it means nothing is broken in the session itself, the
     * table's own provider or bucket needed a repair and did not get one in
     * time, and resuming is a matter of fixing that.
     */
    @ApiProperty({ nullable: true, enum: ['blocked_gave_up', 'failed'] })
    stoppedReason!: 'blocked_gave_up' | 'failed' | null;

    @ApiProperty({ nullable: true, type: Object, description: 'A known automatic retry after a provider rate limit.' })
    automaticResume!: {
        resource: 'storage' | 'gemini';
        reason: 'daily_limit' | 'rate_limit';
        resumesAt: number;
    } | null;
}
