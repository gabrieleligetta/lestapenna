// No real Redis in the test environment — same in-memory fake the other API suites use.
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
        ttl: jest.fn(async (key: string) => (store.has(key) ? 3600 : -2))
    }));
});

import type { FastifyInstance } from 'fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createNestApp } from '../../../src/api/main';
import { SESSION_COOKIE_NAME } from '../../../src/api/auth/session.guard';
import { type WebSessionData } from '../../../src/api/auth/webSession.store';
import { signIn } from '../../fixtures/signIn';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { ensureMembership } from '../../../src/services/campaignAccess';
import { db } from '../../../src/db';
import { seedNpc } from '../../fixtures/entities';

const GUILD = 'scenes-guild';
const OWNER = 'scenes-owner';

function fakeSession(userId: string): WebSessionData {
    return {
        discordUserId: userId,
        username: 'tester',
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds: [{ id: GUILD, name: 'Scenes Table', icon: null, canManage: true }],
        guildsFetchedAt: Date.now()
    };
}

/**
 * The campaign's own pictures, over HTTP.
 *
 * This suite exists because of what it would have caught: the controller was
 * registered with `CampaignAccessGuard` and without `SessionGuard`, so the
 * access guard read a session nobody had put on the request and **every** route
 * here answered 500 — to everybody, every time. Nothing in the type system says
 * a guard depends on another guard; a request-level test does.
 */
describe('Scene (web)', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let campaignId: number;
    let ownerCookie: string;
    let npcShortId: string;

    beforeAll(async () => {
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();

        campaignId = campaignRepository.createCampaign(GUILD, 'Scenes Campaign');
        ownerCookie = 'scenes-owner-session';
        await signIn(ownerCookie, fakeSession(OWNER));
        ensureMembership(campaignId, OWNER, 'MASTER');

        seedNpc(campaignId, 'Il Retore delle Spore', 'Un uomo coperto di funghi grigi.');
        npcShortId = (db.prepare(
            'SELECT short_id FROM npc_dossier WHERE campaign_id = ?',
        ).get(campaignId) as { short_id: string }).short_id;
    });

    afterAll(async () => {
        await app.close();
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    const base = () => `/api/v1/campaigns/${campaignId}/scenes`;

    const withSession = (cookie: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${cookie}` });

    it('lists the campaign\'s scenes for a member', async () => {
        const response = await fastify.inject({
            method: 'GET', url: base(), headers: withSession(ownerCookie)
        });

        expect(response.statusCode).toBe(200);
        expect(JSON.parse(response.payload)).toEqual([]);
    });

    it('quotes a scene without spending anything', async () => {
        const response = await fastify.inject({
            method: 'POST',
            url: `${base()}/estimate`,
            headers: { ...withSession(ownerCookie), 'content-type': 'application/json' },
            payload: JSON.stringify({
                prompt: `Il gruppo incontra @${'Il_Retore_delle_Spore'} nel nosocomio`,
                shape: 'landscape',
                mentions: [{ kind: 'npc', key: npcShortId, display: 'Il_Retore_delle_Spore' }],
                references: []
            })
        });

        expect(response.statusCode).toBe(201);
        const quote = JSON.parse(response.payload);
        // What each name gives the model is the whole point of the report shown
        // before paying: the NPC is named, so it must appear in it.
        expect(quote.cast).toEqual([
            expect.objectContaining({ kind: 'npc', name: 'Il Retore delle Spore' }),
        ]);
    });

    /*
     * A scene of something that happened is read out of the recordings first —
     * and whether there is anything to read is a question SQL can answer, so it
     * is answered *before* the confirmation instead of being discovered by a
     * search nobody would have bought.
     */
    describe('a moment that happened', () => {
        const estimate = (payload: Record<string, unknown>) => fastify.inject({
            method: 'POST',
            url: `${base()}/estimate`,
            headers: { ...withSession(ownerCookie), 'content-type': 'application/json' },
            payload: JSON.stringify({
                prompt: 'Il gruppo incontra @Il_Retore_delle_Spore nel nosocomio',
                shape: 'landscape',
                mentions: [{ kind: 'npc', key: npcShortId, display: 'Il_Retore_delle_Spore' }],
                references: [],
                ...payload
            })
        });

        it('does not buy a search when the recordings say nothing', async () => {
            const quote = JSON.parse((await estimate({ from_records: true })).payload);

            expect(quote.records_found).toBe(0);
            // Nothing to read means nothing to pay for reading: no model is even
            // named, and the picture will come from the description.
            expect(quote.brief_model).toBeNull();
        });

        it('quotes the reading once the recordings hold the moment', async () => {
            db.prepare('INSERT INTO sessions (session_id, session_number, campaign_id) VALUES (?, ?, ?)')
                .run('scenes-sess', 4, campaignId);
            db.prepare(`
                INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text)
                VALUES (?, 'a.flac', '/tmp/a.flac', 'u1', 1000, 'PROCESSED', ?)
            `).run('scenes-sess', 'Il Retore delle Spore ci aspettava in fondo alla corsia allagata.');

            const quote = JSON.parse((await estimate({ from_records: true })).payload);

            expect(quote.records_found).toBeGreaterThan(0);
            expect(typeof quote.brief_model).toBe('string');
        });

        it('never looks when the scene is one somebody imagined', async () => {
            const quote = JSON.parse((await estimate({ from_records: false })).payload);

            expect(quote.records_found).toBe(0);
            expect(quote.brief_model).toBeNull();
        });
    });

    /*
     * The third button under a finished picture.
     *
     * A redraw is the same request with the dice rolled again, and that is a
     * statement about money as much as about the picture: the appearance dossiers
     * are rows in the database and the reading of the records is written back into
     * the job's own params, so neither is bought a second time. The quote has to
     * say so, and the clone has to carry the brief across for it to be true.
     */
    describe('asking for the same scene again', () => {
        const awaitingReview = (brief: unknown) => {
            const job = aiJobRepository.enqueue({
                campaignId,
                kind: 'scene',
                targetType: 'campaign',
                targetKey: `scene:${Math.random().toString(36).slice(2)}`,
                targetLabel: 'Il gruppo incontra il Retore',
                requestedBy: OWNER,
                params: {
                    userPrompt: 'Il gruppo incontra @Il_Retore_delle_Spore nel nosocomio',
                    shape: 'landscape',
                    shot: null,
                    references: [],
                    cast: [{
                        kind: 'npc',
                        key: npcShortId,
                        name: 'Il Retore delle Spore',
                        display: 'Il_Retore_delle_Spore',
                        dossier: 'Subject: coperto di funghi.',
                        pictures: [],
                        needsAppearance: false
                    }],
                    mentionReplacements: [],
                    fromRecords: true,
                    brief
                }
            });
            aiJobRepository.markAwaitingReview(job.id, {
                originalKey: '', displayKey: '', expiresAt: Date.now() + 3_600_000
            });
            return job.id;
        };

        it('quotes only the picture, because the readings are already paid for', async () => {
            const jobId = awaitingReview({ found: true, scene: [], subjects: [], dialogue: [], notRecorded: [] });

            const response = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/redraw/estimate`,
                headers: withSession(ownerCookie)
            });

            expect(response.statusCode).toBe(200);
            const quote = JSON.parse(response.payload);
            expect(quote.appearance_analyses).toBe(0);
            expect(quote.records_found).toBe(0);
            expect(quote.brief_model).toBeNull();
            expect(quote.cast).toEqual([
                expect.objectContaining({ name: 'Il Retore delle Spore', contribution: 'text' }),
            ]);
        });

        it('discards the refused picture and queues the same request, brief included', async () => {
            const brief = { found: true, scene: [], subjects: [], dialogue: [], notRecorded: [] };
            const jobId = awaitingReview(brief);

            const response = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/redraw`,
                headers: withSession(ownerCookie)
            });

            expect(response.statusCode).toBe(202);
            const { job_id: freshId } = JSON.parse(response.payload);
            expect(freshId).not.toBe(jobId);
            expect(aiJobRepository.getById(jobId)?.status).toBe('discarded');

            // Not `queued`: this app has a live runner, and it may already have
            // picked the row up (and failed it, there being no image provider in a
            // test). What the redraw owes is the request, not a status.
            const fresh = aiJobRepository.getById(freshId)!;
            // The one thing that must survive: reading the records again would be
            // the same question to the same recordings, at the same price — and the
            // analyst is free to answer it differently, which would make this a
            // different scene rather than a second attempt at the same one.
            expect(JSON.parse(fresh.params_json!).brief).toEqual(brief);
        });

        /*
         * The fourth button, and the only one that keeps the picture.
         *
         * A correction is not a second attempt at the question: the answer was
         * nearly right, and what goes back to the model is that answer plus the
         * one thing to change about it. Two refusals are worth a test on their
         * own, because both are easy to answer with the wrong status — a blank
         * textarea is not a broken bucket, and a picture already decided is not
         * a server fault.
         */
        it('refuses a correction that does not say what to change', async () => {
            const jobId = awaitingReview(null);

            const response = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/refine`,
                headers: { ...withSession(ownerCookie), 'content-type': 'application/json' },
                payload: JSON.stringify({ correction: '   ' })
            });

            expect(response.statusCode).toBe(400);
        });

        it('quotes a correction as one input, not as the whole manifest', async () => {
            const jobId = awaitingReview({ found: true, scene: [], subjects: [], dialogue: [], notRecorded: [] });

            const response = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/refine/estimate`,
                headers: withSession(ownerCookie)
            });

            expect(response.statusCode).toBe(200);
            const quote = JSON.parse(response.payload);
            // The picture being corrected, and nothing else: its subjects are
            // already drawn in it, so re-sending the portraits they came from is
            // what invites the model to compose the scene again.
            expect(quote.reference_count).toBe(1);
            expect(quote.appearance_analyses).toBe(0);
            expect(quote.records_found).toBe(0);
        });

        it('refuses to correct a picture nobody is waiting on', async () => {
            const jobId = awaitingReview(null);
            aiJobRepository.markDiscarded(jobId);

            const response = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/refine`,
                headers: { ...withSession(ownerCookie), 'content-type': 'application/json' },
                payload: JSON.stringify({ correction: 'the lantern must strike her arm' })
            });

            expect(response.statusCode).toBe(404);
        });

        it('refuses to redraw a picture nobody is waiting on', async () => {
            const jobId = awaitingReview(null);
            await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/redraw`,
                headers: withSession(ownerCookie)
            });

            const again = await fastify.inject({
                method: 'POST',
                url: `${base()}/${jobId}/redraw`,
                headers: withSession(ownerCookie)
            });

            expect(again.statusCode).toBe(404);
        });
    });

    it('answers a request with no session as unauthorised, not as a server failure', async () => {
        const list = await fastify.inject({ method: 'GET', url: base() });
        const estimate = await fastify.inject({
            method: 'POST',
            url: `${base()}/estimate`,
            headers: { 'content-type': 'application/json' },
            payload: JSON.stringify({ prompt: 'niente', shape: 'landscape' })
        });

        expect(list.statusCode).toBe(401);
        expect(estimate.statusCode).toBe(401);
    });
});
