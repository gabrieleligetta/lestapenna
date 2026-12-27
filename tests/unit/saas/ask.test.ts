// No real Redis in the test environment — same in-memory fake as campaigns.test.ts.
jest.mock('ioredis', () => {
    const store = new Map<string, string>();
    return jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        get: jest.fn(async (key: string) => store.get(key) ?? null),
        set: jest.fn(async (key: string, value: string) => {
            store.set(key, value);
            return 'OK';
        }),
        del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
        ttl: jest.fn(async (key: string) => (store.has(key) ? 3600 : -2)),
    }));
});

// The real Bardo would call a paid provider: what matters here is the boundary
// around it, not the quality of the answer.
const askBardMock = jest.fn();
jest.mock('../../../src/bard', () => ({
    ...jest.requireActual('../../../src/bard'),
    askBard: (...args: unknown[]) => askBardMock(...args),
}));

import { createNestApp } from '../../../src/api/main';
import { AiJobRunnerProvider } from '../../../src/api/aiJobs/aiJobRunner.provider';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyInstance } from 'fastify';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { askConversationRepository } from '../../../src/db/repositories/AskConversationRepository';
import { ensureMembership } from '../../../src/services/campaignAccess';
import { db } from '../../../src/db';
import { WebSessionData } from '../../../src/api/auth/webSession.store';
import { signIn } from '../../fixtures/signIn';
import { SESSION_COOKIE_NAME } from '../../../src/api/auth/session.guard';

const GUILD = 'ask-guild';
const OWNER = 'user-ask-owner';
const MATE = 'user-ask-mate';

function fakeSession(userId: string, canManage = false): WebSessionData {
    return {
        discordUserId: userId,
        username: 'tester',
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds: [{ id: GUILD, name: 'Ask Table', icon: null, canManage }],
        guildsFetchedAt: Date.now(),
    };
}

function goodAnswer(costUsd = 0.0028) {
    return { answer: 'Helena vive a Neverwinter.', costUsd, costEur: costUsd / 1.1, succeeded: true };
}

/**
 * The chat with the Bardo from the web app.
 *
 * The value of these tests is not the answer — that is mocked — but the
 * boundary around it: that the model is invoked exactly once, that a provider
 * failure does not pollute the conversation, that a provider which was not
 * there at all is waited out rather than lost, and that sharing publishes
 * read-only.
 *
 * The exchange is queued, so every question here is accepted first and answered
 * when the runner is driven: that is the shape of the feature, not a detail of
 * the test.
 */
describe('Chat col Bardo (web)', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let campaignId: number;
    let ownerCookie: string;
    let mateCookie: string;

    beforeAll(async () => {
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();

        campaignId = campaignRepository.createCampaign(GUILD, 'Ask Campaign');

        ownerCookie = 'ask-owner-session';
        await signIn(ownerCookie, fakeSession(OWNER));
        ensureMembership(campaignId, OWNER, 'MASTER');

        mateCookie = 'ask-mate-session';
        await signIn(mateCookie, fakeSession(MATE));
        ensureMembership(campaignId, MATE);

    });

    afterAll(async () => {
        await app.close();
        db.prepare('DELETE FROM ask_conversations WHERE campaign_id = ?').run(campaignId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    beforeEach(() => {
        askBardMock.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    function get(url: string, cookie = ownerCookie) {
        return fastify.inject({ method: 'GET', url, headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } });
    }

    function mutate(
        method: 'POST' | 'PATCH' | 'DELETE',
        url: string,
        payload?: Record<string, unknown>,
        cookie = ownerCookie,
    ) {
        return fastify.inject({
            method,
            url,
            headers: {
                cookie: `${SESSION_COOKIE_NAME}=${cookie}`,
                ...(payload ? { 'content-type': 'application/json' } : {}),
            },
            ...(payload ? { payload: JSON.stringify(payload) } : {}),
        });
    }

    const base = () => `/api/v1/campaigns/${campaignId}/ask`;

    /** Runs the queue to a standstill, which is what an answer waits for. */
    const answerQueued = () => app.get(AiJobRunnerProvider).instance.waitForIdle();

    /** Asks, and lets the queue answer. Returns the job that carried it. */
    async function ask(conversationId: number, question: string, cookie = ownerCookie) {
        const accepted = await mutate(
            'POST', `${base()}/conversations/${conversationId}/messages`, { question }, cookie,
        );
        if (accepted.statusCode === 202) await answerQueued();
        return accepted;
    }

    async function newConversation(cookie = ownerCookie): Promise<number> {
        const created = await mutate('POST', `${base()}/conversations`, undefined, cookie);
        expect(created.statusCode).toBe(201);
        return JSON.parse(created.payload).id;
    }

    describe('preventivo', () => {
        it('declares provider and model without invoking the Bard', async () => {
            const response = await get(`${base()}/estimate`);

            expect(response.statusCode).toBe(200);
            const estimate = JSON.parse(response.payload);
            // Under BYOK the estimate says which of the user's accounts will be spent on,
            // not a list price of ours.
            expect(typeof estimate.provider).toBe('string');
            expect(estimate.provider.length).toBeGreaterThan(0);
            expect(typeof estimate.model).toBe('string');
            expect(estimate.model.length).toBeGreaterThan(0);

            expect(askBardMock).not.toHaveBeenCalled();
        });
    });

    describe('domanda', () => {
        it('persists the exchange with its real cost and titles it from the first question', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, '  Dove si trova Helena adesso?  ');

            // Accepted, not answered: the answer is written out of the queue.
            expect(accepted.statusCode).toBe(202);
            const { job_id: jobId } = JSON.parse(accepted.payload);

            const detail = JSON.parse((await get(`${base()}/conversations/${conversationId}`)).payload);
            expect(detail.messages[1]).toMatchObject({
                role: 'assistant',
                content: 'Helena vive a Neverwinter.',
            });
            // The real cost incurred on the user's account stays tracked.
            expect(detail.messages[1].cost_usd).toBeCloseTo(0.0028);
            expect(detail.title).toBe('Dove si trova Helena adesso?');
            expect(detail.message_count).toBe(2);

            // And it is findable afterwards, like every other piece of AI work.
            const job = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-jobs/${jobId}`)).payload);
            expect(job).toMatchObject({ kind: 'ask', status: 'succeeded' });

            // La domanda arriva al Bardo già ripulita dagli spazi.
            expect(askBardMock).toHaveBeenCalledWith(
                campaignId,
                'Dove si trova Helena adesso?',
                [],
                expect.objectContaining({ onSearchPlan: expect.any(Function) }),
            );
        });

        /*
         * The label must name whoever answered, not whoever was configured.
         *
         * `askBard` re-reads the chat model at every paid call, so a table that
         * switches model mid-exchange is answered by the new one. The caller
         * used to resolve the configuration a second time to label the stored
         * message, and the two disagreed the moment they were read at different
         * instants: in production an answer produced by gemini-3.6-flash was
         * shown as 3.7.
         */
        it('labels the answer with the model that produced it, not the one configured', async () => {
            askBardMock.mockResolvedValue({
                ...goodAnswer(),
                answeredBy: { provider: 'gemini', model: 'gemini-3.6-flash' },
            });
            const conversationId = await newConversation();

            await ask(conversationId, 'Chi ha risposto?');

            const detail = JSON.parse((await get(`${base()}/conversations/${conversationId}`)).payload);
            expect(detail.messages[1]).toMatchObject({
                role: 'assistant',
                model: 'gemini-3.6-flash',
            });
        });

        it('carries the conversation history into the next question', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();

            await ask(conversationId, 'Chi è Helena?');
            await ask(conversationId, 'E ora dov’è?');

            const [, , history] = askBardMock.mock.calls[1];
            expect(history).toEqual([
                { role: 'user', content: 'Chi è Helena?' },
                { role: 'assistant', content: 'Helena vive a Neverwinter.' },
            ]);
        });

        it('persists nothing when the provider refuses', async () => {
            askBardMock.mockResolvedValue({
                answer: 'nebbia…', costUsd: 0.0001, costEur: null, succeeded: false,
                failure: new Error('invalid request'),
            });
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            const job = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-jobs/${jobId}`)).payload);
            expect(job.status).toBe('failed');
            expect(askConversationRepository.countMessages(conversationId)).toBe(0);
        });

        /*
         * The reason the exchange is queued at all.
         *
         * A provider that answers nothing has charged nothing, so the question
         * is not lost and not failed: it goes back in the queue, keeps its place
         * in the register and its notification, and is asked again. What the
         * test cannot wait for is the backoff — so it brings the row forward,
         * which is exactly what the clock would have done.
         */
        it('waits out a provider that is not there, and answers when it returns', async () => {
            askBardMock.mockResolvedValue({
                answer: 'nebbia…', costUsd: 0, costEur: null, succeeded: false,
                failure: Object.assign(new Error('fetch failed'), { status: 503 }),
            });
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            let job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('queued');
            expect(job.attempts).toBe(1);
            expect(job.next_attempt_at).toBeGreaterThan(Date.now());
            expect(askConversationRepository.countMessages(conversationId)).toBe(0);

            askBardMock.mockResolvedValue(goodAnswer());
            db.prepare('UPDATE ai_job SET next_attempt_at = 0 WHERE id = ?').run(jobId);
            await answerQueued();

            job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('succeeded');
            expect(askConversationRepository.countMessages(conversationId)).toBe(2);
        });

        it('lets the requester cancel a question parked between provider attempts', async () => {
            askBardMock.mockResolvedValue({
                answer: 'nebbia…', costUsd: 0, costEur: null, succeeded: false,
                spent: false, retrySafe: true,
                failure: Object.assign(new Error('fetch failed'), { status: 503 }),
            });
            const conversationId = await newConversation();
            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            expect(aiJobRepository.getById(jobId)?.status).toBe('queued');
            const cancelled = await mutate(
                'POST',
                `/api/v1/campaigns/${campaignId}/ai-jobs/${jobId}/cancel`,
            );

            expect(cancelled.statusCode).toBe(204);
            expect(aiJobRepository.getById(jobId)).toMatchObject({
                status: 'cancelled',
                finished_at: expect.any(Number),
                next_attempt_at: null,
            });
            expect(askConversationRepository.countMessages(conversationId)).toBe(0);
        });

        it('keeps a paid search plan and retries only the answer stage', async () => {
            const plan = { queries: ['Helena Neverwinter'], wantsLastSessionRecap: false };
            let invocation = 0;
            askBardMock.mockImplementation(async (...args: any[]) => {
                const options = args[3];
                if (invocation++ === 0) {
                    await options.onSearchPlan(plan);
                    return {
                        answer: 'nebbia…', costUsd: 0.0004, costEur: 0.00036,
                        succeeded: false, spent: true, retrySafe: true,
                        failure: Object.assign(new Error('fetch failed'), { status: 503 }),
                    };
                }
                expect(options.searchPlan).toEqual(plan);
                return goodAnswer();
            });
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            let job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('queued');
            expect(JSON.parse(job.params_json).searchPlan).toEqual(plan);
            expect(job.usage_run_id).toBe(`ASK:${jobId}`);

            db.prepare('UPDATE ai_job SET next_attempt_at = 0 WHERE id = ?').run(jobId);
            await answerQueued();

            job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('succeeded');
            expect(askBardMock).toHaveBeenCalledTimes(2);
        });

        it('resumes a checkpointed paid agent turn instead of buying it again', async () => {
            const estimate = JSON.parse((await get(`${base()}/estimate`)).payload);
            const checkpoint = {
                version: 1,
                format: 'programmatic-code',
                provider: estimate.provider,
                model: estimate.model,
                state: 'continue',
                prompt: 'continue after the saved tool result',
                transcript: [{ role: 'assistant', content: 'saved paid turn' }],
                turns: 1,
                usage: { input: 100, output: 20, cached: 0, inputChars: 400, outputChars: 80 },
            };
            let invocation = 0;
            askBardMock.mockImplementation(async (...args: any[]) => {
                const options = args[3];
                if (invocation++ === 0) {
                    await options.onAgentCheckpoint(checkpoint);
                    return {
                        answer: 'nebbia…', costUsd: 0.0007, costEur: 0.00064,
                        succeeded: false, spent: true, retrySafe: true,
                        agentCheckpoint: checkpoint,
                        failure: Object.assign(new Error('high demand'), { status: 503 }),
                    };
                }
                expect(options.agentCheckpoint).toMatchObject({
                    transcript: checkpoint.transcript,
                    turns: 1,
                    usageAccounted: true,
                });
                return goodAnswer();
            });
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            let job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('queued');
            expect(JSON.parse(job.params_json).agentCheckpoint).toMatchObject({
                transcript: checkpoint.transcript,
                usageAccounted: true,
            });

            db.prepare('UPDATE ai_job SET next_attempt_at = 0 WHERE id = ?').run(jobId);
            await answerQueued();

            job = aiJobRepository.getById(jobId)!;
            expect(job.status).toBe('succeeded');
            expect(askBardMock).toHaveBeenCalledTimes(2);
            expect(askConversationRepository.countMessages(conversationId)).toBe(2);
        });

        it('does not replay paid agent turns that have no durable checkpoint', async () => {
            askBardMock.mockResolvedValue({
                answer: 'nebbia…', costUsd: 0.0007, costEur: 0.00064,
                succeeded: false, spent: true, retrySafe: false,
                failure: Object.assign(new Error('fetch failed'), { status: 503 }),
            });
            const conversationId = await newConversation();

            const accepted = await ask(conversationId, 'Chi è Helena?');
            const { job_id: jobId } = JSON.parse(accepted.payload);

            expect(aiJobRepository.getById(jobId)).toMatchObject({
                status: 'failed',
                usage_run_id: `ASK:${jobId}`,
            });
            expect(askBardMock).toHaveBeenCalledTimes(1);
            expect(askConversationRepository.countMessages(conversationId)).toBe(0);
        });

        it('rejects an empty or over-long question without invoking the model', async () => {
            const conversationId = await newConversation();

            const empty = await mutate(
                'POST', `${base()}/conversations/${conversationId}/messages`, { question: '   ' },
            );
            const huge = await mutate(
                'POST', `${base()}/conversations/${conversationId}/messages`, { question: 'x'.repeat(2001) },
            );

            expect(empty.statusCode).toBe(400);
            expect(huge.statusCode).toBe(400);
            expect(askBardMock).not.toHaveBeenCalled();
        });

        it('does not spend twice when two submissions overlap', async () => {
            // The Bard is held mid-answer, which is the only moment the question
            // matters: the queue is what refuses the second one now, and a live
            // job per conversation is a unique index — it holds across two
            // processes and a restart, where the old in-memory Set held across
            // neither.
            let release: (value: unknown) => void = () => {};
            const gate = new Promise((resolve) => { release = resolve; });
            askBardMock.mockImplementation(async () => {
                await gate;
                return goodAnswer();
            });
            const conversationId = await newConversation();

            const first = await mutate(
                'POST', `${base()}/conversations/${conversationId}/messages`, { question: 'Chi è Helena?' },
            );
            const second = await mutate(
                'POST', `${base()}/conversations/${conversationId}/messages`, { question: 'Chi è Helena?' },
            );

            expect(first.statusCode).toBe(202);
            expect(second.statusCode).toBe(409);

            release(undefined);
            await answerQueued();
            // A single real invocation of the provider, therefore a single charge.
            expect(askBardMock).toHaveBeenCalledTimes(1);
            expect(askConversationRepository.countMessages(conversationId)).toBe(2);
        });
    });

    describe('conversazioni: proprietà e condivisione', () => {
        it('keeps conversations private until they are shared', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();
            await ask(conversationId, 'Chi è Helena?');

            const beforeShare = await get(`${base()}/conversations/${conversationId}`, mateCookie);
            expect(beforeShare.statusCode).toBe(403);
            const mateList = JSON.parse((await get(`${base()}/conversations`, mateCookie)).payload);
            expect(mateList.items).toHaveLength(0);

            const shared = await mutate('PATCH', `${base()}/conversations/${conversationId}`, { shared: true });
            expect(shared.statusCode).toBe(204);

            const afterShare = await get(`${base()}/conversations/${conversationId}`, mateCookie);
            expect(afterShare.statusCode).toBe(200);
            const seen = JSON.parse(afterShare.payload);
            expect(seen.owned).toBe(false);
            expect(seen.messages).toHaveLength(2);
        });

        it('public sharing is read-only: a companion can neither ask nor rename', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();
            await mutate('PATCH', `${base()}/conversations/${conversationId}`, { shared: true });

            const asked = await mutate(
                'POST', `${base()}/conversations/${conversationId}/messages`, { question: 'Chi è Helena?' }, mateCookie,
            );
            const renamed = await mutate(
                'PATCH', `${base()}/conversations/${conversationId}`, { title: 'Mio ora' }, mateCookie,
            );

            expect(asked.statusCode).toBe(403);
            expect(renamed.statusCode).toBe(403);
            expect(askBardMock).not.toHaveBeenCalled();
        });

        it('renames without the next question overwriting the title', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();
            await ask(conversationId, 'Chi è Helena?');

            await mutate('PATCH', `${base()}/conversations/${conversationId}`, { title: 'Il caso Helena' });
            await ask(conversationId, 'E poi?');

            const detail = JSON.parse((await get(`${base()}/conversations/${conversationId}`)).payload);
            expect(detail.title).toBe('Il caso Helena');
        });

        it('elimina la conversazione e i suoi messaggi', async () => {
            askBardMock.mockResolvedValue(goodAnswer());
            const conversationId = await newConversation();
            await ask(conversationId, 'Chi è Helena?');

            const removed = await mutate('DELETE', `${base()}/conversations/${conversationId}`);
            expect(removed.statusCode).toBe(204);
            expect(askConversationRepository.get(conversationId)).toBeNull();
            expect(askConversationRepository.countMessages(conversationId)).toBe(0);
        });

        it('does not expose another campaign\'s conversations', async () => {
            const otherCampaign = campaignRepository.createCampaign(GUILD, 'Altra Campagna');
            const foreign = askConversationRepository.create(otherCampaign, OWNER);

            const response = await get(`${base()}/conversations/${foreign.id}`);
            expect(response.statusCode).toBe(404);

            db.prepare('DELETE FROM campaigns WHERE id = ?').run(otherCampaign);
        });
    });
});
