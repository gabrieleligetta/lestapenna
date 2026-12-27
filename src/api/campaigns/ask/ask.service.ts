import {
    ConflictException,
    ForbiddenException,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import { askBard, type AskSearchPlan } from '../../../bard';
import type { AgentCheckpoint } from '../../../bard/agent/runtime';
import { isRetryableNetworkError } from '../../../bard/llm/retry';
import { acquireGpuLease, releaseGpuLease, runWithGpuLease } from '../../../bard/ai/gpuLease';
import {
    ActiveJobExistsError,
    aiJobRepository,
    parseAiJobParams,
    type AiJobRow,
} from '../../../db/repositories/AiJobRepository';
import { aiJobEvents } from '../../../services/aiJobs/events';
import { AiJobFailure, type AiJobHandler, type AiJobOutcome } from '../../../services/aiJobs/types';
import type { AiJobAcceptedDto } from '../dto/aiJob.dto';
import { phaseConfigFor } from '../../../bard/config';
import { scopeForCampaign } from '../../../bard/ai/scope';
import {
    askConversationRepository,
    type AskConversation,
    type AskConversationSummary,
    type AskMessage,
} from '../../../db/repositories/AskConversationRepository';
import { aiUsageRepository } from '../../../db/repositories/AiUsageRepository';
import type { AskConversationDto, AskEstimateDto, AskMessageDto } from './ask.dto';

export const ASK_QUESTION_MAX_CHARS = 2000;
export const ASK_TITLE_MAX_CHARS = 120;
/** Same history budget as the `$ask` Discord command: 6 messages, 3 exchanges. */
export const ASK_HISTORY_TURNS = 6;

/** What the runner needs to hold the exchange after the request is gone. */
interface AskJobParams {
    conversationId: number;
    question: string;
    /** Query generation paid by an earlier attempt. */
    searchPlan?: AskSearchPlan;
    /** Exact native agent state after the last paid answer/tool turn. */
    agentCheckpoint?: AgentCheckpoint;
}

/**
 * The Bard answers out of a queue, like every other paid action.
 *
 * It used to answer inside the HTTP request: a dropped connection, a closed tab
 * or a provider that was briefly away lost the question, and there was nothing
 * anywhere to say it had been asked. Now the question is a row in `ai_job` —
 * it survives a restart, it is retried for free while the provider is
 * unreachable, and it shows up in the bell like a portrait or an audit does.
 *
 * One exchange at a time per conversation is no longer a `Set` in this process:
 * it is the one-active-job index, keyed on `ask:<conversation>`, which also
 * holds across two containers and a redeploy.
 */
@Injectable()
export class AskService implements AiJobHandler {
    /** A question waits out a provider while every completed paid stage is resumable. */
    readonly retryOnTransient = true;

    /**
     * A paid query plan is written into params before answer generation starts,
     * so a transient answer failure resumes at stage two. A partial agent turn
     * is explicitly marked unsafe by askBard and never reaches this retry path.
     */
    readonly rerunsWithoutRepaying = true;

    /**
     * Estimate for the exchange: no call to the model.
     *
     * Feeds the always-visible cost line above the composer. Under BYOK it
     * declares which provider and model *of the user's* the spend will go to,
     * not a list price of ours: the real monetary estimate comes from the cost
     * transparency layer.
     */
    async estimate(campaignId: number, _userId: string): Promise<AskEstimateDto> {
        // Provider and model only: an estimate must not build a client nor touch
        // the credentials. Asking for them here would mean that a table with no
        // keys could not even *find out* what configuring them would cost it.
        const phase = phaseConfigFor('chat', scopeForCampaign(campaignId));
        return {
            provider: phase.provider,
            model: phase.model,
        };
    }

    listConversations(campaignId: number, userId: string, limit: number, offset: number) {
        const rows = askConversationRepository.listVisible(campaignId, userId, limit, offset);
        return {
            items: rows.map((row) => toConversationDto(row, userId)),
            total: askConversationRepository.countVisible(campaignId, userId),
        };
    }

    create(campaignId: number, userId: string): AskConversationDto {
        return toConversationDto(askConversationRepository.create(campaignId, userId), userId, 0);
    }

    /** Reading: one's own conversation, or one a member has shared. */
    readable(campaignId: number, userId: string, conversationId: number): AskConversation {
        const conversation = this.require(campaignId, conversationId);
        if (conversation.user_id !== userId && conversation.shared !== 1) {
            throw new ForbiddenException('This conversation is private');
        }
        return conversation;
    }

    /**
     * Writing: the owner only.
     *
     * Sharing publishes read-only. Letting others write too would interleave two
     * conversational histories in the same context, and would cause spend on the
     * provider account of whoever opened the thread.
     */
    owned(campaignId: number, userId: string, conversationId: number, guildCanManage = false): AskConversation {
        const conversation = this.require(campaignId, conversationId);
        if (conversation.user_id !== userId && !guildCanManage) {
            throw new ForbiddenException('Only the author can change this conversation');
        }
        return conversation;
    }

    messages(conversationId: number): AskMessageDto[] {
        return askConversationRepository.getMessages(conversationId).map(toMessageDto);
    }

    rename(conversationId: number, title: string): void {
        askConversationRepository.rename(conversationId, title);
    }

    setShared(conversationId: number, shared: boolean): void {
        askConversationRepository.setShared(conversationId, shared);
    }

    remove(conversationId: number): void {
        askConversationRepository.remove(conversationId);
    }

    /**
     * Takes the question and hands back a job.
     *
     * The answer is written by `run`, outside this request. What comes back is
     * the row to watch — the page follows it, and so does the bell.
     */
    enqueue(
        campaignId: number,
        userId: string,
        conversation: AskConversation,
        question: string,
    ): AiJobAcceptedDto {
        const params: AskJobParams = { conversationId: conversation.id, question };
        let job;
        try {
            job = aiJobRepository.enqueue({
                campaignId,
                kind: 'ask',
                // A conversation is not an entity, and the exchange belongs to
                // the campaign. The key is what makes «one answer at a time in
                // this thread» a database rule instead of a process-local one.
                targetType: 'campaign',
                targetKey: `ask:${conversation.id}`,
                targetLabel: question.slice(0, 80),
                requestedBy: userId,
                params,
            });
        } catch (error) {
            if (error instanceof ActiveJobExistsError) {
                throw new ConflictException('The Bard is still answering in this conversation');
            }
            throw error;
        }
        aiJobEvents.emitEnqueued();
        return { job_id: job.id, status: job.status };
    }

    /**
     * One exchange with the Bardo, run out of the queue.
     *
     * `askBard` already records the usage itself in `ai_usage_log`: it must
     * not be duplicated here. What is recorded here is
     * that the provider was paid at all — the runner reads it to be sure a
     * question that was answered is never asked again.
     */
    async run(job: AiJobRow): Promise<AiJobOutcome> {
        const params = parseAiJobParams<AskJobParams>(job);
        if (!params) throw new AiJobFailure('internal', 'This job carries no question');
        const { conversationId, question } = params;
        const conversation = askConversationRepository.get(conversationId);
        if (!conversation || conversation.campaign_id !== job.campaign_id) {
            throw new AiJobFailure('internal', 'That conversation no longer exists');
        }

        const history = askConversationRepository.getRecentTurns(conversationId, ASK_HISTORY_TURNS);
        /*
         * The configuration as it reads *now*, used to gate the resumed
         * checkpoint and to have something to say when the call never happened.
         *
         * It is not what labels the answer. `askBard` consults `getChatClient()`
         * again at each paid call, so a table that changes its chat model
         * mid-exchange gets an answer from the new model — and this reading,
         * taken once when the attempt starts, would name the old one. Measured
         * in production: answered by gemini-3.6-flash, labelled 3.7. Whoever
         * actually answered comes back on the result, and that is what is
         * recorded.
         */
        const scope = scopeForCampaign(job.campaign_id);
        const phase = phaseConfigFor('chat', scope);
        const usageRunId = `ASK:${job.id}`;
        if (params.agentCheckpoint
            && (params.agentCheckpoint.provider !== phase.provider
                || params.agentCheckpoint.model !== phase.model)) {
            throw new AiJobFailure(
                'provider',
                'The model configured for this conversation changed while its answer was in progress',
            );
        }

        // Callbacks happen at different paid boundaries. Keep one evolving
        // object so a later agent checkpoint cannot overwrite the search plan
        // persisted a few milliseconds earlier with the frozen input copy.
        let durableParams: AskJobParams = { ...params };
        const remember = (patch: Partial<AskJobParams>): void => {
            durableParams = { ...durableParams, ...patch };
            aiJobRepository.rememberParams(job.id, durableParams);
        };
        const bardOptions = {
            searchPlan: params.searchPlan,
            agentCheckpoint: params.agentCheckpoint,
            usageRunId,
            onSearchPlan: (searchPlan: AskSearchPlan) => remember({ searchPlan }),
            onAgentCheckpoint: (agentCheckpoint: AgentCheckpoint) => remember({ agentCheckpoint }),
        };

        /*
         * A Bard that thinks on the table's own card queues for it.
         *
         * Same rule as a portrait: one lock on that machine, and whoever asks
         * while a session is being transcribed waits their turn rather than
         * fighting a transcription for the same VRAM. A cloud model takes no
         * lease — there is no card to share — and the lease travels through
         * ambient storage, so every call `askBard` makes inside carries it.
         */
        const holder = phase.provider === 'ollama' ? `ask:${job.id}` : null;
        if (holder) await acquireGpuLease(scope.guildId, holder);

        let result;
        try {
            result = await (holder
                ? runWithGpuLease(holder, () => askBard(job.campaign_id, question, history, bardOptions))
                : askBard(job.campaign_id, question, history, bardOptions));
        } finally {
            // The card goes back however the answer ended: what follows — the
            // cost row, the stored message — is our own work.
            if (holder) await releaseGpuLease(scope.guildId, holder);
        }

        // `succeeded: false` means the answer is only a fallback text: we do not
        // pollute the conversation with a non-answer. Which failure it was
        // decides what happens next — a provider that was not there is thrown
        // as it came, so the runner can park the question and try again.
        if (!result.succeeded) {
            if (result.agentCheckpoint) {
                // askBard appended this attempt's usage before returning. A
                // resumed loop therefore starts a fresh accumulator while it
                // keeps the exact conversation and pending FunctionResponse.
                remember({
                    agentCheckpoint: {
                        ...result.agentCheckpoint,
                        usage: { ...result.agentCheckpoint.usage },
                        usageAccounted: true,
                    },
                });
            }
            if (result.spent) {
                aiJobRepository.recordSpend(job.id, {
                    usageRunId,
                    ...(result.answeredBy ?? phase),
                    pricingAvailable: result.costUsd > 0,
                });
            }
            if (result.retrySafe === false) {
                throw new AiJobFailure(
                    'provider',
                    'The Bard started answering but the provider stopped before the answer was complete; the paid part was not repeated',
                );
            }
            if (isRetryableNetworkError(result.failure)) throw result.failure;
            throw new AiJobFailure('provider', 'The Bard could not answer right now');
        }

        aiJobRepository.recordSpend(job.id, {
            usageRunId,
            ...(result.answeredBy ?? phase),
            pricingAvailable: result.costUsd > 0,
        });

        const accumulated = aiUsageRepository.getRunCost(usageRunId);
        const message = askConversationRepository.appendExchange({
            conversationId,
            question,
            answer: result.answer,
            costUsd: accumulated.costUsd ?? result.costUsd,
            costEur: accumulated.rows > 0 ? accumulated.costEur : result.costEur,
            provider: result.answeredBy?.provider ?? phase.provider,
            model: result.answeredBy?.model ?? phase.model,
        });

        return {
            status: 'succeeded',
            summary: {
                conversation_id: conversationId,
                message_id: message.id,
                grounded: result.grounded,
                missing: result.missing,
            },
        };
    }

    private require(campaignId: number, conversationId: number): AskConversation {
        const conversation = askConversationRepository.get(conversationId);
        if (!conversation || conversation.campaign_id !== campaignId) {
            throw new NotFoundException('No such conversation in this campaign');
        }
        return conversation;
    }
}

function toConversationDto(
    row: AskConversation | AskConversationSummary,
    viewerUserId: string,
    messageCount?: number,
): AskConversationDto {
    return {
        id: row.id,
        title: row.title,
        shared: row.shared === 1,
        owned: row.user_id === viewerUserId,
        created_at: row.created_at,
        updated_at: row.updated_at,
        message_count: messageCount ?? (row as AskConversationSummary).message_count ?? 0,
    };
}

function toMessageDto(row: AskMessage): AskMessageDto {
    return {
        id: row.id,
        role: row.role,
        content: row.content,
        created_at: row.created_at,
        cost_usd: row.cost_usd,
        cost_eur: row.cost_eur,
        provider: row.provider,
        model: row.model,
    };
}
