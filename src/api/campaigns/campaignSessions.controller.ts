import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    NotFoundException,
    Param,
    Post,
    Put,
    Query,
    Req,
    Res,
    UseGuards,
} from '@nestjs/common';
import {
    ApiBadRequestResponse,
    ApiNoContentResponse,
    ApiNotFoundResponse,
    ApiOkResponse,
    ApiParam,
    ApiTags,
} from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { promises as fs } from 'fs';
import { config } from '../../config';
import { resolveCredentials } from '../../bard/ai/credentials';
import { pollBatch } from '../../bard/geminiNativeBatchTranscribe';
import { parseSummaryData } from '../../bard/summaryData';
import { AnalystOutput } from '../../bard/types';
import {
    bestiaryRepository,
    getSessionGuildId,
    inventoryRepository,
    locationRepository,
    npcRepository,
    questRepository,
    recordingRepository,
    sessionRepository,
} from '../../db';
import { archiveUploadStatusesForSession } from '../../services/archiveUploadOutbox';
import {
    archivedRecordingNames,
    copyToHallucinationDataset,
    deleteFromArchive,
    getObjectRange,
    getSessionMasterRange,
    sessionMasterExists,
} from '../../services/backup';
import { analystEntryShortId } from '../../services/entityResolver';
import { recoverSession } from '../../services/sessionRecovery';
import { campaignSpeaker, campaignSpeakerName } from '../../services/worldReadiness';
import { sessionPhaseManager } from '../../services/SessionPhaseManager';
import { sessionResourceWait } from '../../services/sessionResourceWait';
import { indexedRecordingNames } from '../../services/storageInventory';
import { logger } from '../../utils/logger';
import { expandTranscriptLines } from '../../utils/transcript';
import { SessionGuard } from '../auth/session.guard';
import { AuthenticatedRequest } from '../auth/types';
import { page, parsePagination } from '../common/pagination';
import { CampaignAccessGuard } from './campaignAccess.guard';
import { CampaignWriteGuard } from './campaignWrite.guard';
import {
    DeletedRecordingsDto,
    ManualTranscriptionDto,
    SessionDetailDto,
    SessionProcessingStatusDto,
    SessionTranscriptDto,
} from './dto/sessions.dto';
import { EntityMediaService } from './entityMedia.service';

/** Batch states from which nothing can be recovered: only these justify paying again. */
const FAILED_BATCH_STATES = new Set(['JOB_STATE_FAILED', 'JOB_STATE_CANCELLED', 'JOB_STATE_EXPIRED']);
const log = logger('CampaignSessionsController');

async function sendObjectAudio(
    reply: FastifyReply,
    range: string | undefined,
    key: string,
    sessionId: string,
    notFoundMessage: string,
) {
    const found = await getObjectRange(key, sessionId, range);
    if (!found) throw new NotFoundException(notFoundMessage);

    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Type', found.contentType ?? audioContentType(key));
    if (found.contentLength != null) reply.header('Content-Length', String(found.contentLength));
    if (found.contentRange) {
        reply.header('Content-Range', found.contentRange);
        reply.code(206);
    }
    return reply.send(found.stream);
}

function audioContentType(key: string): string {
    if (key.endsWith('.ogg')) return 'audio/ogg';
    if (key.endsWith('.flac')) return 'audio/flac';
    if (key.endsWith('.wav')) return 'audio/wav';
    return 'audio/mpeg';
}

interface FragmentArchiveStatus {
    missing: number | null;
    recoverable: number;
    blocked: number;
}

async function fragmentArchiveStatus(sessionId: string): Promise<FragmentArchiveStatus> {
    const guildId = getSessionGuildId(sessionId);
    if (!guildId) return { missing: null, recoverable: 0, blocked: 0 };
    const expected = recordingRepository.getSessionTranscript(sessionId)
        .map(row => row.filename)
        .filter((name): name is string => !!name);
    if (expected.length === 0) return { missing: 0, recoverable: 0, blocked: 0 };
    try {
        const indexed = indexedRecordingNames(guildId, sessionId);
        const present = indexed && expected.every(name => indexed.has(name))
            ? indexed
            : await archivedRecordingNames(sessionId, guildId);
        const missing = [...new Set(expected.filter(name => !present.has(name)))];
        let localFiles = new Set<string>();
        try {
            localFiles = new Set(await fs.readdir(config.paths.recordingsDir));
        } catch {
            // An unreadable spool means none of its files can be rescued.
        }
        const outbox = archiveUploadStatusesForSession(sessionId);
        const held = missing.filter(name => localFiles.has(name));
        const blocked = held.filter(name => {
            const status = outbox.get(name);
            return status === 'blocked' || status === 'source_missing';
        }).length;
        return { missing: missing.length, recoverable: held.length - blocked, blocked };
    } catch {
        return { missing: null, recoverable: 0, blocked: 0 };
    }
}

/** The words the engine wrote for a discarded fragment, as one line of text. */
function engineWords(raw: string | null): string | null {
    try {
        const segments = JSON.parse(raw ?? '');
        return Array.isArray(segments) ? segments.map((s: { text?: string }) => (s.text ?? '').trim()).join(' ').trim() || null : null;
    } catch {
        return null;
    }
}

@Controller('api/v1/campaigns')
@ApiTags('Campaigns')
@UseGuards(SessionGuard, CampaignAccessGuard)
export class CampaignSessionsController {
    constructor(private readonly entityMedia: EntityMediaService) {}

    @Get(':campaignId/sessions')
    getSessions(@Req() request: AuthenticatedRequest, @Query() query: { limit?: string; offset?: string }) {
        const pagination = parsePagination(query);
        const campaignId = request.campaignId!;
        const rows = sessionRepository.getAvailableSessions(undefined, campaignId, pagination.limit, pagination.offset);
        // limit 0 means "all": the only way to count today, and the same full scan the
        // overview already does. A dedicated countSessions belongs with the next
        // SessionRepository change.
        const total = sessionRepository.getAvailableSessions(undefined, campaignId, 0).length;
        return page(rows, total, pagination);
    }

    @Get(':campaignId/sessions/:sessionId/transcript')
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ type: SessionTranscriptDto })
    @ApiNotFoundResponse({ description: 'Session not found in this campaign.' })
    async getSessionTranscript(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
    ): Promise<SessionTranscriptDto> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }

        const archiveStatus = await fragmentArchiveStatus(sessionId);

        // One line per phrase, not per file, on the mixer's own clock — see expandTranscriptLines.
        return {
            lostFragments: recordingRepository.getSessionLostFragments(sessionId).map((fragment) => ({
                filename: fragment.filename,
                userId: fragment.user_id,
                characterName: fragment.character_name_snapshot
                    ?? (fragment.user_id ? campaignSpeakerName(request.campaignId!, fragment.user_id) : null),
                timestamp: fragment.timestamp,
                macroLocation: fragment.macro_location,
                microLocation: fragment.micro_location,
                reason: fragment.error_log,
                skipped: fragment.status === 'SKIPPED',
                engineText: fragment.status === 'SKIPPED' ? engineWords(fragment.raw_transcription_text) : null,
                hallucinationReason: fragment.hallucination_reason,
            })),
            unarchivedFragments: archiveStatus.missing,
            recoverableFragments: archiveStatus.recoverable,
            blockedFragments: archiveStatus.blocked,
            masterStartsAt: sessionRepository.getMasterStartsAt(sessionId),
            items: expandTranscriptLines(recordingRepository.getSessionTranscript(sessionId)).map((line) => ({
                text: line.text,
                userId: line.userId,
                characterName: line.characterName,
                timestamp: line.absoluteTime,
                macroLocation: line.macroLocation,
                microLocation: line.microLocation,
                sceneTitle: line.sceneTitle,
                filename: line.filename,
                offsetStart: line.offsetStart,
                offsetEnd: line.offsetEnd,
                hallucinationReason: line.hallucinationReason,
                verified: line.verified,
            })),
        };
    }

    @Get(':campaignId/sessions/:sessionId/audio')
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ description: "Streams the session master, honouring the request's Range." })
    @ApiNotFoundResponse({ description: 'Session or master audio not found.' })
    async getSessionAudio(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
        @Res() reply: FastifyReply,
    ) {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }

        const found = await getSessionMasterRange(sessionId, request.headers.range, getSessionGuildId(sessionId));
        if (!found) throw new NotFoundException('Session audio not found');
        reply.header('Accept-Ranges', 'bytes');
        reply.header('Content-Type', found.contentType ?? 'audio/ogg');
        if (found.fileName) {
            reply.header('Content-Disposition', `inline; filename="${found.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
        }
        if (found.contentLength != null) reply.header('Content-Length', String(found.contentLength));
        if (found.contentRange) {
            reply.header('Content-Range', found.contentRange);
            reply.code(206);
        }
        return reply.send(found.stream);
    }

    @Get(':campaignId/sessions/:sessionId/recordings/:filename/audio')
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ description: "Streams one raw recording fragment, honouring the request's Range." })
    @ApiNotFoundResponse({ description: 'Session/recording not found, or the raw fragment has already been pruned by retention.' })
    async getRecordingAudio(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
        @Res() reply: FastifyReply,
    ) {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }
        // The filename alone would let anyone with a link probe another session's fragment —
        // this confirms the recording actually belongs to the session in the URL.
        const recording = recordingRepository.getRecording(filename);
        if (!recording || recording.session_id !== sessionId) {
            throw new NotFoundException('Recording not found');
        }

        return sendObjectAudio(
            reply, request.headers.range, filename, sessionId,
            'Recording audio not found — likely pruned by retention',
        );
    }

    /**
     * Removes one fragment: its line (or lines) in the transcript, and its audio.
     *
     * A mark says the words are doubted; this is the reader settling it, and it is
     * theirs to settle — they were in the room and the automatic gate was not. The
     * audio goes with the row because a fragment nothing references is a file
     * nobody can ever reach again, and the words are the only handle it had.
     *
     * What it does NOT undo: the summary and the RAG cards written from this
     * session before the line was deleted. Those were generated once, from the
     * transcript as it stood; re-running them is `$rebuild`, and deleting a line
     * here does not silently start that.
     */
    @Delete(':campaignId/sessions/:sessionId/recordings/:filename')
    @HttpCode(204)
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiNoContentResponse({ description: 'Fragment and its audio removed.' })
    @ApiNotFoundResponse({ description: 'Session or recording not found in this campaign.' })
    async deleteRecording(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
    ): Promise<void> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }
        const recording = recordingRepository.getRecording(filename);
        if (!recording || recording.session_id !== sessionId) {
            throw new NotFoundException('Recording not found');
        }

        // The row first: a delete that fails halfway must not leave a transcript line
        // pointing at audio that is gone — the reverse leaves an unreferenced object,
        // which the janitor sweeps and nobody reads. The audio is copied into the
        // hallucination dataset first: the delete is also the reader's verdict.
        await copyToHallucinationDataset(filename, sessionId);
        recordingRepository.deleteRecording(filename);
        await deleteFromArchive(filename, sessionId);
    }

    /**
     * The words a person wrote for a fragment no engine could read.
     *
     * The other half of the hole the reader is shown: listen, then either throw
     * the fragment away or write down what was said. It lands as a transcription
     * like any other — summary, RAG and search all read it — and carries a manual
     * mark, so a later re-transcription of the same audio cannot paint over it
     * (`finalizeTranscription` is where that promise is kept).
     *
     * What it does NOT do, deliberately: re-run the summary. That was generated
     * once from the transcript as it stood, and rewriting it is a paid action the
     * table starts itself, not a side effect of typing a line.
     */
    @Put(':campaignId/sessions/:sessionId/recordings/:filename/transcription')
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ description: 'Manual transcription stored.' })
    @ApiNotFoundResponse({ description: 'Session or recording not found in this campaign.' })
    async setManualTranscription(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
        @Body() body: ManualTranscriptionDto,
    ): Promise<{ ok: true }> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }
        const recording = recordingRepository.getRecording(filename);
        if (!recording || recording.session_id !== sessionId) {
            throw new NotFoundException('Recording not found');
        }
        const text = (body?.text ?? '').trim();
        if (!text) throw new BadRequestException('Transcription text is required');

        // It refuses when the named phrase is not in the fragment, rather than
        // overwrite the ones that are. Saying so beats a silent no-op that looks
        // like a save.
        const speaker = recording.user_id ? campaignSpeaker(request.campaignId!, recording.user_id) : undefined;
        const saved = recordingRepository.saveManualTranscription(filename, text, body?.offsetStart ?? null, speaker);
        if (!saved) throw new BadRequestException('Questa battuta non esiste più in questo frammento');
        // A corrected line is a labelled example too: its audio joins the dataset.
        void copyToHallucinationDataset(filename, sessionId);
        return { ok: true };
    }

    /**
     * Clears the doubt: the reader listened, and the words are what was said.
     *
     * The counterpart of the bin, and what makes the bin usable in bulk. The mark
     * is raised by a measurement that is right most of the time and wrong some of
     * it — «Oh.» over a tenth of an audible second is dense by the arithmetic and
     * perfectly real — so deleting everything marked would take real lines with it.
     * Listening settles each one; this records that it was settled.
     *
     * One-way on purpose: nothing re-raises a mark the pipeline already raised
     * once, because a fragment is transcribed once. Re-doubting a line the reader
     * has cleared would be the machine overruling the person who was in the room.
     */
    @Delete(':campaignId/sessions/:sessionId/recordings/:filename/hallucination-mark')
    @HttpCode(204)
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiNoContentResponse({ description: 'The fragment is no longer marked as doubted.' })
    @ApiNotFoundResponse({ description: 'Session or recording not found in this campaign.' })
    clearHallucinationMark(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
    ): void {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }
        const recording = recordingRepository.getRecording(filename);
        if (!recording || recording.session_id !== sessionId) {
            throw new NotFoundException('Recording not found');
        }

        // On a fragment a rule discarded, «it is real» means the rule was wrong: its words
        // go back into the transcript (restoreSkipped), not just a badge off a line.
        if (recording.status === 'SKIPPED') {
            const speaker = recording.user_id ? campaignSpeaker(request.campaignId!, recording.user_id) : null;
            if (!recordingRepository.restoreSkipped(filename, speaker?.name ?? null, speaker?.characterId ?? null)) {
                throw new BadRequestException('Di questo frammento non è rimasto il testo da ripristinare');
            }
        } else {
            recordingRepository.clearHallucinationMark(filename);
        }
        // A real line is the dataset's counter-example. Not awaited: the badge goes now,
        // and a failed copy is only logged.
        void copyToHallucinationDataset(filename, sessionId);
    }

    /**
     * Takes back a «real» verdict given by mistake (17-10-2026): the fragment is doubted
     * again, or discarded again, and its label leaves the hallucination dataset.
     */
    @Delete(':campaignId/sessions/:sessionId/recordings/:filename/verdict')
    @HttpCode(204)
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiNoContentResponse({ description: 'The verdict is withdrawn.' })
    @ApiNotFoundResponse({ description: 'Session, recording or verdict not found in this campaign.' })
    undoVerdict(
        @Param('sessionId') sessionId: string,
        @Param('filename') filename: string,
        @Req() request: AuthenticatedRequest,
    ): void {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }
        const recording = recordingRepository.getRecording(filename);
        if (!recording || recording.session_id !== sessionId || !recordingRepository.undoVerdict(filename)) {
            throw new NotFoundException('Verdict not found');
        }
    }

    /**
     * Removes every fragment this session has marked as doubted, in one go.
     *
     * The per-fragment button is for the reader who listens; this is for the one
     * who has listened enough to trust the mark. Same deletion, same limits.
     */
    @Delete(':campaignId/sessions/:sessionId/suspect-recordings')
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ type: DeletedRecordingsDto })
    @ApiNotFoundResponse({ description: 'Session not found in this campaign.' })
    async deleteSuspectRecordings(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
    ): Promise<DeletedRecordingsDto> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }

        const suspect = recordingRepository.getSuspectRecordings(sessionId);
        for (const recording of suspect) {
            await copyToHallucinationDataset(recording.filename, sessionId);
            recordingRepository.deleteRecording(recording.filename);
            await deleteFromArchive(recording.filename, sessionId);
        }
        return { deleted: suspect.length };
    }

    @Get(':campaignId/sessions/:sessionId/processing-status')
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ type: SessionProcessingStatusDto })
    @ApiNotFoundResponse({ description: 'Session not found in this campaign.' })
    async getSessionProcessingStatus(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
    ): Promise<SessionProcessingStatusDto> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }

        const batchJob = sessionRepository.getBatchTranscriptionJob(sessionId);
        let state = 'JOB_STATE_UNSPECIFIED';
        if (batchJob) {
            // A live read-only lookup, not a cached guess: the mirror only
            // ever records "submitted"/"cleared", never the job's own
            // RUNNING/SUCCEEDED/... — that lives at Google, not in SQLite.
            // `batches.get` is a free status check, not a billed call.
            try {
                const guildId = sessionRepository.getSessionGuildId(sessionId);
                const creds = resolveCredentials('gemini', { guildId: guildId!, campaignId: request.campaignId });
                const polled = await pollBatch(creds, batchJob.jobName);
                state = polled.state ?? state;
            } catch (error) {
                log.warn(`Lettura stato batch fallita per ${sessionId}: ${error}`);
            }
        }

        const phaseInfo = sessionPhaseManager.getPhase(sessionId);
        const stoppedReason = phaseInfo?.phase !== 'ERROR' ? null
            : phaseInfo.lastError?.startsWith('BLOCKED_GAVE_UP') ? 'blocked_gave_up' : 'failed';
        return {
            phase: phaseInfo?.phase ?? null,
            stoppedReason,
            automaticResume: stoppedReason || phaseInfo?.phase === 'DONE'
                ? null : await sessionResourceWait(sessionId),
            recordingCounts: recordingRepository.getSessionStatusCounts(sessionId),
            batch: batchJob ? {
                state,
                jobName: batchJob.jobName,
                submittedAt: batchJob.submittedAt,
                model: batchJob.model,
                fileCount: batchJob.fileCount,
            } : null,
        };
    }

    @Post(':campaignId/sessions/:sessionId/retry-batch')
    @HttpCode(200)
    @UseGuards(CampaignWriteGuard)
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ type: SessionProcessingStatusDto })
    @ApiNotFoundResponse({ description: 'Session not found in this campaign.' })
    @ApiBadRequestResponse({ description: 'Nothing to retry: no recording is in ERROR for this session.' })
    async retrySessionBatch(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
    ): Promise<SessionProcessingStatusDto> {
        if (!sessionRepository.belongsToCampaign(sessionId, request.campaignId!)) {
            throw new NotFoundException('Session not found');
        }

        /*
         * Resuming means going on, never transcribing again.
         *
         * A fragment nobody could read waits for a person: the transcript page
         * offers the two ways out — write down what was said, or throw it away —
         * and both clear the ERROR. So while one is still open there is nothing
         * to resume *to*, and sending the session forward would write a
         * chronicle with a hole in it; the interface hides the button, and this
         * refuses for the callers that are not the interface.
         *
         * Nothing is rewound here either. The old path reset ERROR recordings
         * and re-entered transcription, which bought those fragments from the
         * provider a second time — for a session whose only problem was that
         * nobody had typed one line yet.
         */
        const counts = recordingRepository.getSessionStatusCounts(sessionId);
        if ((counts.ERROR ?? 0) > 0) {
            throw new BadRequestException(
                `${counts.ERROR} frammenti aspettano una trascrizione a mano o di essere cestinati`,
            );
        }
        const phase = sessionPhaseManager.getPhase(sessionId)?.phase ?? null;
        if (phase !== 'ERROR') {
            throw new BadRequestException('Questa sessione non è ferma: non c\'è niente da riprendere');
        }

        // Read before deciding, because the live state is the one thing that says
        // whether the work already paid for can still be used.
        const before = await this.getSessionProcessingStatus(request, sessionId);
        // Only a batch that cannot deliver is thrown away. Clearing the mirror of
        // one that SUCCEEDED would resubmit every file and bill the table a second
        // time for transcriptions it already owns — its results are archived and
        // the next pass reads them from there.
        const unusable = before.batch === null || FAILED_BATCH_STATES.has(before.batch.state);
        if (unusable) sessionRepository.setBatchTranscriptionJob(sessionId, null);

        // `recoverSession` already owns the only question left — whether any
        // audio still needs transcribing, or the evening is ready for its
        // chronicle — and answers it from the recording rows rather than from
        // the phase. It clears the stale jobs and enqueues the right queue.
        await recoverSession(sessionId);

        return await this.getSessionProcessingStatus(request, sessionId);
    }

    @Get(':campaignId/sessions/:sessionId')
    @ApiParam({ name: 'campaignId', type: Number })
    @ApiOkResponse({ type: SessionDetailDto })
    @ApiNotFoundResponse({ description: 'Session not found in this campaign.' })
    async getSessionDetail(
        @Req() request: AuthenticatedRequest,
        @Param('sessionId') sessionId: string,
    ): Promise<SessionDetailDto> {
        const sessions = sessionRepository.getAvailableSessions(undefined, request.campaignId!, 0);
        const session = sessions.find((s) => s.session_id === sessionId);
        if (!session) throw new NotFoundException('Session not found');

        // The bot's own $sessionlist detail view shows only `brief`; the web
        // dashboard also exposes the full `narrative` (the web app's data map)
        // plus the generation metadata, which the bot never surfaces anywhere.
        const aiOutput = sessionRepository.getSessionAIOutput(sessionId);
        const summary = parseSummaryData(aiOutput?.summaryData);
        // `analyst_data` is the raw AnalystOutput extraction — the same source
        // NotificationService reads for the Discord publish and recap email.
        // `summary_data` (above) only ever carried narrative/brief/metadata.
        const analystData: Partial<AnalystOutput> = aiOutput?.analystData ?? {};

        // Cross-references: what this session actually produced. All from getters
        // that already exist, keyed by session_id.
        //
        // session_notes has no campaign_id column, so the ownership check above
        // (the session must belong to this campaign) is what scopes it — it has
        // to stay before this point.
        const transcript = recordingRepository.getSessionTranscript(sessionId);
        const sessionNpcs = npcRepository.getSessionEncounteredNPCs(sessionId);
        const sessionInventory = inventoryRepository.getSessionInventoryWithArtifactInfo(sessionId);
        const sessionParticipants = sessionRepository.getSessionParticipants(sessionId);
        // Sessions ingested before `stampAnalystIds` existed lack the id of what they created: ask the table.
        const shortIdOf = (family: 'artifacts' | 'factions' | 'characters' | 'npcs', ref: { id?: string; name: string }): string | null =>
            analystEntryShortId(request.campaignId!, family, ref);
        const referenceImages = this.entityMedia.getImages(request.campaignId!, [
            ...sessionNpcs.map((npc) => ({ entityType: 'npc' as const, entityKey: String(npc.id) })),
            ...sessionInventory
                .filter((item) => item.artifact_id !== null)
                .map((item) => ({ entityType: 'artifact' as const, entityKey: String(item.artifact_id) })),
            ...sessionParticipants
                .filter((participant) => participant.character_id !== null)
                .map((participant) => ({
                    entityType: 'character' as const,
                    entityKey: String(participant.character_id),
                })),
        ]);
        return {
            ...session,
            campaign_name: session.campaign_name ?? null,
            campaign_id: session.campaign_id!,
            session_number: session.session_number ?? null,
            title: session.title ?? null,
            brief: summary?.brief ?? null,
            narrative: summary?.narrative ?? null,
            metadata: summary?.metadata ?? null,
            notes: sessionRepository.getSessionNotes(sessionId).map((note) => ({
                id: note.id,
                session_id: note.session_id,
                user_id: note.user_id ?? null,
                content: note.content,
                timestamp: note.timestamp ?? null,
                created_at: note.created_at ?? null,
                macro_location: note.macro_location ?? null,
                micro_location: note.micro_location ?? null,
            })),
            npcsEncountered: sessionNpcs.map((npc) => ({
                short_id: npc.short_id ?? null,
                name: npc.name,
                role: npc.role,
                status: npc.status,
                image: this.entityMedia.imageFromMap(referenceImages, 'npc', String(npc.id)),
            })),
            quests: questRepository
                .getSessionQuests(sessionId)
                .map((quest: any) => ({ short_id: quest.short_id ?? null, title: quest.title, status: quest.status })),
            inventory: sessionInventory.map((item) => ({
                    short_id: item.short_id ?? null,
                    item_name: item.item_name,
                    quantity: item.quantity,
                    category: item.category,
                    image:
                        item.artifact_id === null
                            ? null
                            : this.entityMedia.imageFromMap(
                                  referenceImages,
                                  'artifact',
                                  String(item.artifact_id),
                              ),
                })),
            bestiary: bestiaryRepository
                .getSessionMonsters(sessionId)
                .map((monster) => ({ short_id: monster.short_id ?? null, name: monster.name, status: monster.status })),
            travels: locationRepository.getSessionTravelLog(sessionId),
            navigation: sessionRepository.getSessionNavigation(request.campaignId!, sessionId),
            participants: sessionParticipants.map((participant) => ({
                userId: participant.user_id,
                characterShortId: participant.character_short_id,
                // The name is stamped on a recording when it is transcribed: before that, or when
                // it never was, the seat still says who it is.
                characterName: participant.character_name ?? campaignSpeakerName(request.campaignId!, participant.user_id),
                image: participant.character_id === null
                    ? null
                    : this.entityMedia.imageFromMap(referenceImages, 'character', String(participant.character_id)),
            })),
            media: {
                audioAvailable: await sessionMasterExists(sessionId, getSessionGuildId(sessionId)),
                transcriptAvailable: transcript.length > 0,
            },
            factionUpdates: (analystData.faction_updates ?? [])
                .filter((faction) => faction.reputation_change)
                .map((faction) => ({
                    short_id: shortIdOf('factions', faction),
                    name: faction.name,
                    reputation_value: faction.reputation_change!.value,
                    reputation_reason: faction.reputation_change!.reason,
                })),
            characterGrowth: (analystData.character_growth ?? []).map((growth) => ({
                short_id: shortIdOf('characters', growth),
                name: growth.name,
                event: growth.event,
                type: growth.type,
            })),
            partyAlignmentChange: analystData.party_alignment_change
                ? {
                    moral_impact: analystData.party_alignment_change.moral_impact ?? null,
                    ethical_impact: analystData.party_alignment_change.ethical_impact ?? null,
                    reason: analystData.party_alignment_change.reason,
                }
                : null,
            artifacts: (analystData.artifacts ?? []).map((artifact) => ({
                short_id: shortIdOf('artifacts', artifact),
                name: artifact.name,
                status: artifact.status ?? null,
                description: artifact.description ?? null,
            })),
            artifactEvents: (analystData.artifact_events ?? []).map((event) => ({
                short_id: shortIdOf('artifacts', event),
                name: event.name,
                event: event.event,
                type: event.type,
            })),
            npcEvents: (analystData.npc_events ?? []).map((event) => ({
                short_id: shortIdOf('npcs', event),
                name: event.name,
                event: event.event,
                type: event.type,
            })),
            worldEvents: (analystData.world_events ?? []).map((event) => ({
                event: event.event,
                type: event.type,
            })),
        };
    }
}
