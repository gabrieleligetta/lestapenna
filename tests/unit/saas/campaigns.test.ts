// No real Redis in the test environment — same in-memory fake as auth.test.ts.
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

const mockCloudObjectExists = jest.fn().mockResolvedValue(false);
const mockGetObjectRange = jest.fn().mockResolvedValue(null);

jest.mock('../../../src/services/backup', () => ({
    ...jest.requireActual('../../../src/services/backup'),
    cloudObjectExists: mockCloudObjectExists,
    getObjectRange: mockGetObjectRange,
    sessionMasterExists: (...args: unknown[]) => mockCloudObjectExists(...args),
    getSessionMasterRange: (sessionId: string, range?: string) => mockGetObjectRange(
        `recordings/${sessionId}/session_${sessionId}_master.ogg`, sessionId, range,
    )
}));

/** One object's worth of bytes, framed the way the S3 adapter frames them. */
function fakeAudio(body: string, contentRange?: string) {
    return {
        stream: Readable.from([Buffer.from(body)]),
        contentLength: body.length,
        contentRange,
        contentType: 'audio/ogg'
    };
}

const mockGetUsdEurRate = jest.fn().mockResolvedValue({
    source: 'ECB',
    usdPerEur: 1.1,
    rateDate: '2026-07-27',
    fetchedAt: 1_775_000_000_000
});

jest.mock('../../../src/services/aiCostTransparency', () => ({
    ...jest.requireActual('../../../src/services/aiCostTransparency'),
    getUsdEurRate: mockGetUsdEurRate
}));

const mockRunHistoricalQuestAuditAgent = jest.fn();

jest.mock('../../../src/bard/agent/questLifecycle', () => ({
    ...jest.requireActual('../../../src/bard/agent/questLifecycle'),
    runHistoricalQuestAuditAgent: mockRunHistoricalQuestAuditAgent
}));

import { createNestApp } from '../../../src/api/main';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Readable } from 'stream';
import { FastifyInstance } from 'fastify';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { npcRepository } from '../../../src/db/repositories/NpcRepository';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { campaignMemberRepository } from '../../../src/db/repositories/CampaignMemberRepository';
import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { questRepository } from '../../../src/db/repositories/QuestRepository';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { artifactRepository } from '../../../src/db/repositories/ArtifactRepository';
import { bestiaryRepository } from '../../../src/db/repositories/BestiaryRepository';
import { worldRepository } from '../../../src/db/repositories/WorldRepository';
import { sessionRepository } from '../../../src/db/repositories/SessionRepository';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { db } from '../../../src/db';
import { WebSessionData } from '../../../src/api/auth/webSession.store';
import { signIn } from '../../fixtures/signIn';
import { SESSION_COOKIE_NAME } from '../../../src/api/auth/session.guard';
import { AiJobRunnerProvider } from '../../../src/api/aiJobs/aiJobRunner.provider';
import { arriveAt } from '../../../src/services/atlasEntries';
import { seedNpc, npcId, seedPlace, placeId, factionId, questId, artifactId, characterId } from '../../fixtures/entities';

const MEMBER_GUILD = 'test-guild-with-access';
const OTHER_GUILD = 'test-guild-without-access';

function fakeSession(guilds: WebSessionData['guilds']): WebSessionData {
    return {
        discordUserId: 'user-1',
        username: 'tester',
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds,
        guildsFetchedAt: Date.now(), // fresh: ensureGuilds won't try to refetch from Discord
    };
}

describe('Guilds + Campaigns read endpoints (Fase 2.3/2.4)', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let campaignId: number;
    let sessionCookie: string;
    let readOnlySessionCookie: string;

    beforeAll(async () => {
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();

        campaignId = campaignRepository.createCampaign(MEMBER_GUILD, 'Test Campaign');
        campaignRepository.setCampaignYear(campaignId, 1250);
        characterRepository.updateUserCharacter('pc-1', campaignId, 'character_name', 'Aria');
        seedNpc(campaignId, 'Helena', 'A mysterious figure', undefined, undefined, 'session-1');
        seedNpc(campaignId, 'Bram', 'A gruff blacksmith', undefined, undefined, 'session-1');

        sessionCookie = 'test-session-id';
        await signIn(
            sessionCookie,
            fakeSession([
                { id: MEMBER_GUILD, name: 'My Table', icon: null, canManage: true },
            ]),
        );
        readOnlySessionCookie = 'test-read-only-session-id';
        await signIn(
            readOnlySessionCookie,
            fakeSession([
                { id: MEMBER_GUILD, name: 'My Table', icon: null, canManage: false },
            ]),
        );
    });

    afterAll(async () => {
        await app.close();
    });

    function authedRequest(url: string, headers: Record<string, string> = {}) {
        return fastify.inject({
            method: 'GET', url,
            headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`, ...headers }
        });
    }

    function authedPatch(url: string, payload: Record<string, string>, cookie: string = sessionCookie) {
        return fastify.inject({
            method: 'PATCH',
            url,
            headers: {
                cookie: `${SESSION_COOKIE_NAME}=${cookie}`,
                'content-type': 'application/json'
            },
            payload: JSON.stringify(payload)
        });
    }

    function authedMutation(
        method: 'POST' | 'PATCH' | 'DELETE',
        url: string,
        payload?: Record<string, unknown>,
        cookie: string = sessionCookie,
    ) {
        return fastify.inject({
            method,
            url,
            headers: {
                cookie: `${SESSION_COOKIE_NAME}=${cookie}`,
                ...(payload ? { 'content-type': 'application/json' } : {})
            },
            ...(payload ? { payload: JSON.stringify(payload) } : {})
        });
    }

    describe('GET /api/v1/guilds/:guildId', () => {
        it('returns guild info for a guild the user belongs to', async () => {
            const response = await authedRequest(`/api/v1/guilds/${MEMBER_GUILD}`);
            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toEqual({
                id: MEMBER_GUILD,
                name: 'My Table',
                icon: null,
                canManage: true,
                // No dependency is down, so nothing on the page is degraded.
                resourceState: 'healthy',
                // Nothing chosen yet: the deck is drawn from the server's id.
                deck: { motif: null, ground: null, metal: null },
                // The half of the setup that happens in Discord: this guild has
                // said nothing there, so the setup page has three steps to show
                // as still owed.
                discord: { commandChannel: false, summaryChannel: false, recapEmails: false }
            });
        });

        it('returns 403 for a guild the user does not belong to', async () => {
            const response = await authedRequest(`/api/v1/guilds/${OTHER_GUILD}`);
            expect(response.statusCode).toBe(403);
        });

        /**
         * The deck is the whole table's: its metal and its symbol are what
         * every card of every campaign on this server is printed with, so the
         * permission to change them is administering the server — and «you
         * choose» has to remain reachable, or a decision made once could never
         * be handed back.
         */
        describe('PATCH /api/v1/guilds/:guildId/deck', () => {
            afterEach(async () => {
                await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, {
                    motif: null,
                    ground: null,
                    metal: null
                });
            });

            it('records a chosen symbol, ground and metal', async () => {
                const response = await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, {
                    motif: 'moon',
                    ground: 4,
                    metal: 'silver'
                });

                expect(response.statusCode).toBe(200);
                expect(JSON.parse(response.payload)).toEqual({ motif: 'moon', ground: 4, metal: 'silver' });
                const guild = await authedRequest(`/api/v1/guilds/${MEMBER_GUILD}`);
                expect(JSON.parse(guild.payload).deck).toEqual({ motif: 'moon', ground: 4, metal: 'silver' });
            });

            it('leaves out of the body what it should not touch', async () => {
                await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, { metal: 'silver' });
                const response = await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, { ground: 2 });

                expect(JSON.parse(response.payload)).toEqual({ motif: null, ground: 2, metal: 'silver' });
            });

            it('takes a choice back: null is «you choose», not the first colour', async () => {
                await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, { ground: 0, metal: 'gold' });
                const response = await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, {
                    ground: null,
                    metal: null
                });

                expect(JSON.parse(response.payload)).toEqual({ motif: null, ground: null, metal: null });
            });

            it('refuses a symbol, ground or metal it cannot print', async () => {
                for (const body of [{ motif: 'comet' }, { ground: 9 }, { ground: 1.5 }, { metal: 'bronze' }]) {
                    const response = await authedMutation('PATCH', `/api/v1/guilds/${MEMBER_GUILD}/deck`, body);
                    expect(response.statusCode).toBe(400);
                }
            });

            it('refuses someone who only sits at the table', async () => {
                const response = await authedMutation(
                    'PATCH',
                    `/api/v1/guilds/${MEMBER_GUILD}/deck`,
                    { metal: 'silver' },
                    readOnlySessionCookie,
                );

                expect(response.statusCode).toBe(403);
                const guild = await authedRequest(`/api/v1/guilds/${MEMBER_GUILD}`);
                expect(JSON.parse(guild.payload).deck.metal).toBeNull();
            });
        });

        it('returns 401 without a session', async () => {
            const response = await fastify.inject({ method: 'GET', url: `/api/v1/guilds/${MEMBER_GUILD}` });
            expect(response.statusCode).toBe(401);
        });
    });

    describe('GET /api/v1/guilds/:guildId/campaigns', () => {
        it('lists campaigns for the guild', async () => {
            const response = await authedRequest(`/api/v1/guilds/${MEMBER_GUILD}/campaigns`);
            expect(response.statusCode).toBe(200);
            const campaigns = JSON.parse(response.payload);
            expect(campaigns).toHaveLength(1);
            expect(campaigns[0]).toMatchObject({ id: campaignId, name: 'Test Campaign', currentYear: 1250 });
        });
    });

    describe('GET /api/v1/campaigns/:campaignId', () => {
        it('returns the campaign overview with party and counts', async () => {
            const response = await authedRequest(`/api/v1/campaigns/${campaignId}`);
            expect(response.statusCode).toBe(200);
            const overview = JSON.parse(response.payload);
            expect(overview.id).toBe(campaignId);
            expect(overview.currentYear).toBe(1250);
            expect(overview.party).toEqual([
                {
                    userId: 'pc-1',
                    shortId: characterRepository.getActiveCharacter('pc-1', campaignId)!.short_id,
                    name: 'Aria',
                    race: null,
                    class: null,
                    image: null
                },
            ]);
            expect(overview.counts.npcs).toBe(2);
        });

        it('returns 403 when the campaign belongs to a guild the user is not in', async () => {
            const otherCampaignId = campaignRepository.createCampaign(OTHER_GUILD, 'Someone Else\'s Campaign');
            const response = await authedRequest(`/api/v1/campaigns/${otherCampaignId}`);
            expect(response.statusCode).toBe(403);
        });

        it('returns 404 for a campaign that does not exist', async () => {
            const response = await authedRequest('/api/v1/campaigns/999999999');
            expect(response.statusCode).toBe(404);
        });
    });

    describe('GET /api/v1/campaigns/:campaignId/npcs', () => {
        it('lists NPCs in a paginated envelope carrying the unsliced total', async () => {
            const response = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs?limit=1`);
            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.items).toHaveLength(1);
            // `total` counts every matching row, not the page — this is what lets the
            // SPA render "1-1 of 2" instead of guessing from items.length.
            expect(body).toMatchObject({ total: 2, limit: 1, offset: 0 });
        });

        it('clamps an out-of-range limit to the max', async () => {
            const response = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs?limit=9999`);
            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.limit).toBe(100);
            expect(body.items.length).toBeLessThanOrEqual(100);
            expect(body.items.length).toBe(2);
        });

        it('projects away plumbing columns instead of returning SELECT * rows', async () => {
            const response = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs`);
            const [npc] = JSON.parse(response.payload).items;
            expect(npc).toHaveProperty('short_id');
            expect(npc).toHaveProperty('name');
            for (const leaked of ['rag_sync_needed', 'manual_description', 'first_session_id', 'campaign_id', 'id']) {
                expect(npc).not.toHaveProperty(leaked);
            }
        });
    });

    describe('Entity recency (report #73)', () => {
        it.each([
            ['npcs', 'npc_dossier', 'name', 'last_updated'],
            ['locations', 'location_atlas', 'micro_location', 'last_updated'],
            ['artifacts', 'artifacts', 'name', 'last_updated'],
            ['bestiary', 'bestiary', 'name', 'last_seen'],
            ['factions', 'factions', 'name', 'last_updated'],
            ['inventory', 'inventory', 'item_name', 'last_updated'],
        ])('%s puts updated records before older and newly created records, before pagination', async (route, table, nameColumn, dateColumn) => {
            const isolatedCampaign = campaignRepository.createCampaign(MEMBER_GUILD, `Recency ${route}`);
            const locationColumn = route === 'locations' ? ', macro_location' : '';
            const locationValue = route === 'locations' ? ", 'Region'" : '';
            const insert = db.prepare(`
                INSERT INTO ${table} (campaign_id, ${nameColumn}, ${dateColumn}, short_id${locationColumn})
                VALUES (?, ?, ?, ?${locationValue})
            `);
            const numeric = route === 'bestiary' || route === 'inventory';
            insert.run(isolatedCampaign, 'A old', numeric ? 1000 : '2026-01-01 00:00:00', 'old01');
            insert.run(isolatedCampaign, 'Z new', numeric ? 2000 : '2026-02-01 00:00:00', 'new01');
            // The older row is edited, which should move it ahead of the newer insertion.
            db.prepare(`UPDATE ${table} SET ${dateColumn} = ? WHERE campaign_id = ? AND short_id = 'old01'`)
                .run(numeric ? 3000 : '2026-03-01 00:00:00', isolatedCampaign);

            const url = `/api/v1/campaigns/${isolatedCampaign}/${route}`;
            const first = await authedRequest(`${url}?limit=1`);
            expect(first.statusCode).toBe(200);
            expect(first.json()).toMatchObject({ total: 2, items: [{ short_id: 'old01' }] });
            expect((await authedRequest(`${url}?limit=1&offset=1`)).json().items[0].short_id).toBe('new01');

            if (route !== 'inventory') {
                expect((await authedRequest(`${url}?dir=asc`)).json().items[0].short_id).toBe('new01');
                const nameSort = route === 'locations' ? 'place' : 'name';
                expect((await authedRequest(`${url}?sort=${nameSort}&dir=desc`)).json().items[0].short_id).toBe('new01');
            }
        });
    });

    describe('Inventory categories (VIS-07)', () => {
        it('persists the default category and the campaign/category/item index', () => {
            const column = (db.pragma('table_info(inventory)') as Array<{
                name: string;
                notnull: number;
                dflt_value: string | null;
            }>).find((candidate) => candidate.name === 'category');
            expect(column).toMatchObject({ name: 'category', notnull: 1, dflt_value: "'OTHER'" });

            const index = db.prepare(
                "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_inventory_campaign_category'",
            ).get() as { sql: string } | undefined;
            expect(index?.sql).toContain('(campaign_id, category, item_name)');
        });

        it('returns category in list/detail, filters it, and permits only campaign managers to mutate it', async () => {
            // Deliberately a name the category-guessing heuristic in addLoot
            // (src/utils/inventoryCategory.ts) won't match, so this stays at
            // the schema default until the manager PATCH below sets it.
            const itemName = 'VIS-07 Mystery Trinket';
            inventoryRepository.addLoot(campaignId, itemName, 1, 'vis-07-session', 'Cold silver light');
            const item = inventoryRepository.findInventoryItemByName(campaignId, itemName)!;
            const shortId = item.short_id!;
            expect(item.category).toBe('OTHER');

            const readOnly = await authedPatch(
                `/api/v1/campaigns/${campaignId}/inventory/${shortId}/category`,
                { category: 'WEAPON' },
                readOnlySessionCookie,
            );
            expect(readOnly.statusCode).toBe(403);
            expect(inventoryRepository.getInventoryItemByShortId(campaignId, shortId)?.category).toBe('OTHER');

            const invalid = await authedPatch(
                `/api/v1/campaigns/${campaignId}/inventory/${shortId}/category`,
                { category: 'weapon' },
            );
            expect(invalid.statusCode).toBe(400);

            const updated = await authedPatch(
                `/api/v1/campaigns/${campaignId}/inventory/${shortId}/category`,
                { category: 'WEAPON' },
            );
            expect(updated.statusCode).toBe(200);
            expect(JSON.parse(updated.payload)).toMatchObject({
                short_id: shortId,
                item_name: itemName,
                category: 'WEAPON',
                is_artifact: false
            });

            const detail = await authedRequest(
                `/api/v1/campaigns/${campaignId}/inventory/${shortId}`,
            );
            expect(detail.statusCode).toBe(200);
            expect(JSON.parse(detail.payload)).toMatchObject({
                short_id: shortId,
                category: 'WEAPON',
                artifact_short_id: null,
                artifact_status: null,
                is_cursed: null
            });

            const filtered = await authedRequest(
                `/api/v1/campaigns/${campaignId}/inventory?category=WEAPON`,
            );
            expect(filtered.statusCode).toBe(200);
            const filteredBody = JSON.parse(filtered.payload);
            expect(filteredBody.items).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ short_id: shortId, category: 'WEAPON' }),
                ]),
            );
            expect(filteredBody.total).toBe(filteredBody.items.length);

            const invalidFilter = await authedRequest(
                `/api/v1/campaigns/${campaignId}/inventory?category=weapon`,
            );
            expect(invalidFilter.statusCode).toBe(400);
        });

        it('includes category in inventory references on session detail', async () => {
            const sessionId = 'vis-07-category-session';
            const itemName = 'VIS-07 Healing Draught';
            sessionRepository.createSession(sessionId, MEMBER_GUILD, campaignId);
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
                 VALUES (?, ?, ?, ?, ?, 'PROCESSED')`,
            ).run(
                sessionId,
                'vis-07-category-session.flac',
                '/tmp/vis-07-category-session.flac',
                'user-1',
                7_007,
            );
            inventoryRepository.addLoot(campaignId, itemName, 2, sessionId);
            const item = inventoryRepository.findInventoryItemByName(campaignId, itemName)!;
            const shortId = item.short_id!;
            inventoryRepository.updateInventoryCategory(campaignId, shortId, 'CONSUMABLE');

            const response = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/${sessionId}`,
            );
            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload).inventory).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        short_id: shortId,
                        item_name: itemName,
                        quantity: 2,
                        category: 'CONSUMABLE'
                    }),
                ]),
            );

            // Keep this fixture isolated from the navigation ordering assertions
            // in the session-detail contract tests below.
            db.prepare('DELETE FROM inventory WHERE id = ?').run(item.id);
            db.prepare('DELETE FROM recordings WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
        });
    });

    describe('Quest CRUD and canonical enums', () => {
        it('allows campaign managers to create, edit and hard-delete a quest', async () => {
            const payload = {
                title: 'The UI Quest',
                description: 'Created directly from the campaign UI.',
                status: 'OPEN',
                type: 'MINOR'
            };
            const readOnly = await authedMutation(
                'POST',
                `/api/v1/campaigns/${campaignId}/quests`,
                payload,
                readOnlySessionCookie,
            );
            expect(readOnly.statusCode).toBe(403);

            const invalid = await authedMutation(
                'POST',
                `/api/v1/campaigns/${campaignId}/quests`,
                { ...payload, status: 'IN CORSO' },
            );
            expect(invalid.statusCode).toBe(400);

            const createdResponse = await authedMutation(
                'POST',
                `/api/v1/campaigns/${campaignId}/quests`,
                payload,
            );
            expect(createdResponse.statusCode).toBe(201);
            const created = JSON.parse(createdResponse.payload);
            expect(created).toMatchObject({
                title: payload.title,
                status: 'OPEN',
                type: 'MINOR'
            });

            const updatedResponse = await authedMutation(
                'PATCH',
                `/api/v1/campaigns/${campaignId}/quests/${created.short_id}`,
                {
                    ...payload,
                    title: 'The UI Quest Renamed',
                    status: 'IN_PROGRESS'
                },
            );
            expect(updatedResponse.statusCode).toBe(200);
            expect(JSON.parse(updatedResponse.payload)).toMatchObject({
                title: 'The UI Quest Renamed',
                status: 'IN_PROGRESS',
                type: 'MINOR'
            });

            const events = await authedRequest(
                `/api/v1/campaigns/${campaignId}/quests/${created.short_id}/events`,
            );
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ event_type: 'MANUAL_UPDATE' }),
                ]),
            );

            // The delete returns the cascade's report, not a mute 204: the UI
            // has to be able to say what was removed beyond the entity row.
            const removed = await authedMutation(
                'DELETE',
                `/api/v1/campaigns/${campaignId}/quests/${created.short_id}`,
            );
            expect(removed.statusCode).toBe(200);
            expect(JSON.parse(removed.payload)).toMatchObject({
                name: 'The UI Quest Renamed',
                report: expect.objectContaining({ rag_fragments_deleted: expect.any(Number) })
            });
            const missing = await authedRequest(
                `/api/v1/campaigns/${campaignId}/quests/${created.short_id}`,
            );
            expect(missing.statusCode).toBe(404);
        });

        it('estimates the quest audit without invoking AI and exposes the configured model', async () => {
            const sessionId = 'quest-audit-estimate-session';
            sessionRepository.createSession(sessionId, MEMBER_GUILD, campaignId);
            sessionRepository.setSessionNumber(sessionId, 99);
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                sessionId,
                'quest-audit-estimate.flac',
                '/tmp/quest-audit-estimate.flac',
                'user-1',
                99_000,
                'The party completed a chapter.',
            );
            questRepository.addQuest(
                campaignId,
                'Quest audit estimate fixture',
                sessionId,
                'A quest included in the cost estimate.',
            );

            const readOnly = await fastify.inject({
                method: 'GET',
                url: `/api/v1/campaigns/${campaignId}/quests/lifecycle-audit/estimate`,
                headers: { cookie: `${SESSION_COOKIE_NAME}=${readOnlySessionCookie}` }
            });
            expect(readOnly.statusCode).toBe(403);

            const response = await authedRequest(
                `/api/v1/campaigns/${campaignId}/quests/lifecycle-audit/estimate`,
            );
            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body).toMatchObject({
                status: 'READY',
                will_invoke_ai: true,
                billable: true,
                pricing_available: true,
                provider: expect.any(String),
                model: expect.any(String),
                session_count: expect.any(Number),
                open_quest_count: expect.any(Number),
                exchange_rate: {
                    source: 'ECB',
                    usd_per_eur: 1.1,
                    rate_date: '2026-07-27'
                }
            });
            expect(body.session_count).toBeGreaterThanOrEqual(1);
            expect(body.open_quest_count).toBeGreaterThanOrEqual(1);
            expect(body.estimated_tokens.input_max).toBeGreaterThan(body.estimated_tokens.input_min);
            expect(body.estimated_cost_eur.max).toBeGreaterThan(body.estimated_cost_eur.min);

            db.prepare('DELETE FROM quest_history WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM quests WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM recordings WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
        });

        it('returns and persists measured audit cost, then reuses cooldown without another AI call', async () => {
            const sessionId = 'quest-audit-cost-session';
            sessionRepository.createSession(sessionId, MEMBER_GUILD, campaignId);
            sessionRepository.setSessionNumber(sessionId, 100);
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                sessionId,
                'quest-audit-cost.flac',
                '/tmp/quest-audit-cost.flac',
                'user-1',
                100_000,
                'The party reviewed its unresolved goals.',
            );
            questRepository.addQuest(
                campaignId,
                'Quest audit cost fixture',
                sessionId,
                'An unresolved quest used to exercise audit billing.',
            );
            mockRunHistoricalQuestAuditAgent.mockResolvedValueOnce({
                data: { decisions: [] },
                debug: '[]',
                tokens: {
                    input: 1_000,
                    output: 100,
                    inputChars: 4_000,
                    outputChars: 400,
                    cached: 0
                },
                provider: 'gemini',
                model: 'gemini-3.1-pro-preview'
            });

            const response = await authedMutation(
                'POST',
                `/api/v1/campaigns/${campaignId}/quests/lifecycle-audit`,
            );
            // Accepted, not done: the audit reads every session summary the
            // table has, which is no work to hold an HTTP connection open for.
            expect(response.statusCode).toBe(202);
            const body = JSON.parse(response.payload);
            expect(body).toMatchObject({ invoked_ai: true, skipped_reason: null });
            expect(body.job_id).toEqual(expect.any(String));
            await app.get(AiJobRunnerProvider).instance.waitForIdle();

            const job = JSON.parse((await fastify.inject({
                method: 'GET',
                url: `/api/v1/campaigns/${campaignId}/ai-jobs/${body.job_id}`,
                headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` }
            })).payload);
            expect(job.status).toBe('succeeded');
            expect(job.model).toBe('gemini-3.1-pro-preview');
            expect(job.cost_usd).toBeCloseTo(0.0032);
            expect(job.cost_eur).toBeCloseTo(0.0032 / 1.1);
            expect(
                db.prepare(
                    `SELECT phase, provider, model, cost_usd, cost_eur,
                            usd_per_eur, exchange_rate_source, exchange_rate_date
                     FROM ai_usage_log
                     WHERE campaign_id = ? AND phase = 'quest-history-audit'
                     ORDER BY id DESC LIMIT 1`,
                ).get(campaignId),
            ).toMatchObject({
                phase: 'quest-history-audit',
                provider: 'gemini',
                model: 'gemini-3.1-pro-preview',
                cost_usd: expect.closeTo(0.0032),
                cost_eur: expect.closeTo(0.0032 / 1.1),
                usd_per_eur: 1.1,
                exchange_rate_source: 'ECB',
                exchange_rate_date: '2026-07-27'
            });

            const cooldown = await authedMutation(
                'POST',
                `/api/v1/campaigns/${campaignId}/quests/lifecycle-audit`,
            );
            expect(cooldown.statusCode).toBe(202);
            // The cooldown is read from the register now, so a restart no longer
            // hands out a free second run of an agent on the table's account.
            expect(JSON.parse(cooldown.payload)).toMatchObject({
                job_id: null,
                invoked_ai: false,
                skipped_reason: 'COOLDOWN'
            });
            expect(mockRunHistoricalQuestAuditAgent).toHaveBeenCalledTimes(1);

            db.prepare('DELETE FROM ai_job WHERE campaign_id = ?').run(campaignId);

            db.prepare(
                `DELETE FROM ai_usage_log
                 WHERE campaign_id = ? AND phase = 'quest-history-audit'`,
            ).run(campaignId);
            db.prepare('DELETE FROM quest_history WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM quests WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM recordings WHERE session_id = ?').run(sessionId);
            db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
        });
    });

    describe('Entity detail + event history endpoints (the web app\'s data map)', () => {
        it('NPC: detail by short_id, events, 404 for unknown short_id', async () => {
            const npc = npcRepository.findNpcByName(campaignId, 'Helena')!;
            npcRepository.addNpcEvent(npcId(campaignId, 'Helena'), 'session-1', 'First appeared in the tavern', 'FIRST_APPEARANCE');

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs/${npc.short_id}`);
            expect(detail.statusCode).toBe(200);
            expect(JSON.parse(detail.payload).name).toBe('Helena');

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs/${npc.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);

            const notFound = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs/zzzzz`);
            expect(notFound.statusCode).toBe(404);
        });

        it('Location: detail, atlas events (not the travel log), and the separate travels endpoint', async () => {
            seedPlace(campaignId, 'Ashvale', 'Old Market', 'A bustling market square', 'session-1');
            locationRepository.addAtlasEvent(placeId(campaignId, 'Ashvale', 'Old Market'), 'session-1', 'A fire broke out', 'GENERIC');
            const location = locationRepository.findAtlasEntryByName(campaignId, 'Ashvale', 'Old Market')!;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/locations/${location.short_id}`);
            expect(detail.statusCode).toBe(200);

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/locations/${location.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);

            arriveAt(campaignId, 'Ashvale', 'Old Market', { sessionId: 'session-1' });
            const travels = await authedRequest(`/api/v1/campaigns/${campaignId}/travels`);
            expect(travels.statusCode).toBe(200);
            expect(JSON.parse(travels.payload).length).toBeGreaterThanOrEqual(1);
        });

        it('Faction: detail + events', async () => {
            const faction = factionRepository.createFaction(campaignId, 'The Ashen Circle', { description: 'A secretive cabal' })!;
            factionRepository.addFactionEvent(factionId(campaignId, 'The Ashen Circle'), 'session-1', 'Made contact with the party', 'GENERIC', false, 0, 0, 0);

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/factions/${faction.short_id}`);
            expect(detail.statusCode).toBe(200);

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/factions/${faction.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);
        });

        it('Quest: detail + events', async () => {
            questRepository.addQuest(campaignId, 'Find the Lost Amulet', 'session-1', 'Recover the amulet from the ruins');
            questRepository.addQuestEvent(questId(campaignId, 'Find the Lost Amulet'), 'session-1', 'Located the ruins entrance', 'PROGRESS');
            const quest = questRepository.findQuestByTitle(campaignId, 'Find the Lost Amulet')!;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/quests/${quest.short_id}`);
            expect(detail.statusCode).toBe(200);

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/quests/${quest.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);
        });

        it('Inventory item: detail + events', async () => {
            const daggerId = inventoryRepository.addLoot(campaignId, 'Silver Dagger', 1, 'session-1', 'A finely crafted dagger');
            inventoryRepository.addInventoryEvent(campaignId, daggerId, 'session-1', 'Found in the chest', 'LOOT');
            const item = inventoryRepository.getInventoryItem(daggerId)!;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/inventory/${item.short_id}`);
            expect(detail.statusCode).toBe(200);

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/inventory/${item.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);
        });

        it('Artifact: detail + events', async () => {
            artifactRepository.upsertArtifact(campaignId, 'Crown of Whispers', 'FUNCTIONAL', 'session-1', { description: 'Hums faintly' });
            artifactRepository.addArtifactEvent(artifactId(campaignId, 'Crown of Whispers'), 'session-1', 'The crown began to glow', 'OBSERVATION');
            const artifact = artifactRepository.findArtifactByName(campaignId, 'Crown of Whispers')!;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/artifacts/${artifact.short_id}`);
            expect(detail.statusCode).toBe(200);

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/artifacts/${artifact.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);
        });

        it('Bestiary: detail + events', async () => {
            const trollId = bestiaryRepository.upsertMonster(campaignId, 'Cave Troll', 'ALIVE', 'session-1');
            bestiaryRepository.addBestiaryEvent(trollId, 'session-1', 'Encountered near the cave mouth', 'ENCOUNTER');
            const monster = bestiaryRepository.getMonster(trollId)!;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/bestiary/${monster.short_id}`);
            expect(detail.statusCode).toBe(200);
            expect(JSON.parse(detail.payload)).not.toHaveProperty('count');

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/bestiary/${monster.short_id}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);
        });

        it('Timeline: single-event detail by short_id (no separate history — the row IS the event)', async () => {
            worldRepository.addWorldEvent(campaignId, 'session-1', 'The kingdom fell to civil war', 'POLITICS', 1250);
            const [event] = worldRepository.getWorldTimeline(campaignId).slice(-1);

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/timeline/${event.short_id}`);
            expect(detail.statusCode).toBe(200);
            expect(JSON.parse(detail.payload).description).toBe('The kingdom fell to civil war');

            const notFound = await authedRequest(`/api/v1/campaigns/${campaignId}/timeline/zzzzz`);
            expect(notFound.statusCode).toBe(404);
        });

        it('Timeline: newest first, and the session shown by number rather than by id', async () => {
            // The reader wants what just happened; the repository order stays
            // oldest-first because $timeline and the RAG summaries read it that way.
            sessionRepository.createSession('session-numbered', MEMBER_GUILD, campaignId);
            sessionRepository.setSessionNumber('session-numbered', 7);
            worldRepository.addWorldEvent(campaignId, 'session-numbered', 'An older event', 'GENERIC', 1000);
            worldRepository.addWorldEvent(campaignId, 'session-numbered', 'The newest event', 'GENERIC', 1900);

            const list = await authedRequest(`/api/v1/campaigns/${campaignId}/timeline`);
            expect(list.statusCode).toBe(200);
            const items = JSON.parse(list.payload).items as { description: string; session_number: number | null }[];

            expect(items[0].description).toBe('The newest event');
            expect(items.findIndex((item) => item.description === 'An older event'))
                .toBeGreaterThan(items.findIndex((item) => item.description === 'The newest event'));
            expect(items[0].session_number).toBe(7);
        });

        it('History events carry the session number, and null when the session has none', async () => {
            sessionRepository.createSession('session-unnumbered', MEMBER_GUILD, campaignId);
            npcRepository.addNpcEvent(npcId(campaignId, 'Helena'), 'session-numbered', 'Spoke of the war', 'GENERIC');
            npcRepository.addNpcEvent(npcId(campaignId, 'Helena'), 'session-unnumbered', 'Vanished', 'GENERIC');
            const npc = npcRepository.findNpcByName(campaignId, 'Helena')!;

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/npcs/${npc.short_id}/events`);
            expect(events.statusCode).toBe(200);
            const items = JSON.parse(events.payload).items as { description: string; session_number: number | null }[];

            expect(items.find((item) => item.description === 'Spoke of the war')!.session_number).toBe(7);
            expect(items.find((item) => item.description === 'Vanished')!.session_number).toBeNull();
        });

        it('Character: detail (with alignment fields) + events, 404 for an unknown character', async () => {
            characterRepository.updateUserCharacter('pc-1', campaignId, 'race', 'Elf');
            characterRepository.addCharacterEvent(characterId(campaignId, 'Aria'), 'session-1', 'Discovered her hidden past', 'BACKGROUND');
            // Addressed by the character's own public id, not by its player.
            const aria = characterRepository.getActiveCharacter('pc-1', campaignId)!.short_id;

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/characters/${aria}`);
            expect(detail.statusCode).toBe(200);
            const body = JSON.parse(detail.payload);
            expect(body).toMatchObject({
                short_id: aria, userId: 'pc-1', status: 'ACTIVE', character_name: 'Aria', race: 'Elf'
            });

            const events = await authedRequest(`/api/v1/campaigns/${campaignId}/characters/${aria}/events`);
            expect(events.statusCode).toBe(200);
            expect(JSON.parse(events.payload).items.length).toBeGreaterThanOrEqual(1);

            const notFound = await authedRequest(`/api/v1/campaigns/${campaignId}/characters/nobod`);
            expect(notFound.statusCode).toBe(404);
        });

        it('Character: recap email lives on the private campaign seat, never on a sheet', async () => {
            characterRepository.updateUserCharacter('pc-1', campaignId, 'email', 'aria@example.test');
            characterRepository.updateUserCharacter('user-1', campaignId, 'character_name', 'Tester');
            campaignMemberRepository.upsert(campaignId, 'user-1', 'PLAYER');
            campaignMemberRepository.setRecapEmail(campaignId, 'user-1', 'tester@example.test');
            const aria = characterRepository.getActiveCharacter('pc-1', campaignId)!.short_id;
            const tester = characterRepository.getActiveCharacter('user-1', campaignId)!.short_id;

            // Session belongs to 'user-1' (see fakeSession), so 'pc-1' is somebody else.
            const other = await authedRequest(`/api/v1/campaigns/${campaignId}/characters/${aria}`);
            expect(other.statusCode).toBe(200);
            const otherBody = JSON.parse(other.payload);
            expect(otherBody.character_name).toBe('Aria');
            expect(otherBody).not.toHaveProperty('email');

            const self = await authedRequest(`/api/v1/campaigns/${campaignId}/characters/${tester}`);
            expect(self.statusCode).toBe(200);
            expect(JSON.parse(self.payload)).toMatchObject({ userId: 'user-1' });
            expect(JSON.parse(self.payload)).not.toHaveProperty('email');

            const seat = await authedRequest(`/api/v1/campaigns/${campaignId}/members/me`);
            expect(JSON.parse(seat.payload)).toMatchObject({
                enrolled: true, role: 'PLAYER', recap_email: 'tester@example.test'
            });
        });

        it('Session: detail exposes enriched navigation, participants and media state', async () => {
            const sessions = [
                { id: 'sess-detail-prev', number: 41 },
                { id: 'sess-detail-1', number: 42 },
                { id: 'sess-detail-next', number: 43 },
            ];
            for (const session of sessions) {
                sessionRepository.createSession(session.id, MEMBER_GUILD, campaignId);
                sessionRepository.setSessionNumber(session.id, session.number);
                sessionRepository.updateSessionTitle(session.id, `Chapter ${session.number}`);
            }

            characterRepository.updateUserCharacter('speaker-b', campaignId, 'character_name', 'Borin');
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status,
                    transcription_text, character_name_snapshot, macro_location, micro_location
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?, ?, ?)`,
            ).run(
                'sess-detail-1',
                'session-detail-a-late.flac',
                '/tmp/session-detail-a-late.flac',
                'speaker-a',
                4_000,
                'Second intervention',
                'Alyra',
                'North',
                'Tower',
            );
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status,
                    transcription_text, character_name_snapshot, macro_location, micro_location
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?, ?, ?)`,
            ).run(
                'sess-detail-1',
                'session-detail-b-first.flac',
                '/tmp/session-detail-b-first.flac',
                'speaker-b',
                2_000,
                'First intervention',
                null,
                'South',
                'Gate',
            );
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status,
                    transcription_text, character_name_snapshot
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?, ?)`,
            ).run(
                'sess-detail-1',
                'session-detail-a-repeat.flac',
                '/tmp/session-detail-a-repeat.flac',
                'speaker-a',
                3_000,
                'Middle intervention',
                'Alyra',
            );
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
                 VALUES (?, ?, ?, ?, ?, 'PROCESSED')`,
            ).run(
                'sess-detail-prev',
                'session-detail-prev.flac',
                '/tmp/session-detail-prev.flac',
                'speaker-a',
                1_000,
            );
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
                 VALUES (?, ?, ?, ?, ?, 'PROCESSED')`,
            ).run(
                'sess-detail-next',
                'session-detail-next.flac',
                '/tmp/session-detail-next.flac',
                'speaker-a',
                5_000,
            );
            mockCloudObjectExists.mockResolvedValueOnce(true);

            const detail = await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/sess-detail-1`);
            expect(detail.statusCode).toBe(200);
            const body = JSON.parse(detail.payload);
            expect(body.session_id).toBe('sess-detail-1');
            expect(body).toHaveProperty('brief');
            expect(body).toHaveProperty('narrative');
            expect(body.navigation).toEqual({
                previous: {
                    session_id: 'sess-detail-prev',
                    start_time: 1_000,
                    session_number: 41,
                    title: 'Chapter 41'
                },
                next: {
                    session_id: 'sess-detail-next',
                    start_time: 5_000,
                    session_number: 43,
                    title: 'Chapter 43'
                }
            });
            // `characterId` is resolved from the name in the recording, so a
            // speaker whose name matches no sheet — Alyra, who never had one —
            // is listed without one rather than borrowing somebody's.
            expect(body.participants).toEqual([
                {
                    userId: 'speaker-b',
                    characterShortId: characterRepository.getActiveCharacter('speaker-b', campaignId)!.short_id,
                    characterName: 'Borin',
                    image: null
                },
                { userId: 'speaker-a', characterShortId: null, characterName: 'Alyra', image: null },
            ]);
            expect(body.media).toEqual({ audioAvailable: true, transcriptAvailable: true });
            expect(sessionRepository.getSessionNavigation(campaignId, 'sess-detail-prev').previous).toBeNull();
            expect(sessionRepository.getSessionNavigation(campaignId, 'sess-detail-next').next).toBeNull();

            const notFound = await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/no-such-session`);
            expect(notFound.statusCode).toBe(404);
        });

        it('Session transcript is chronological and keeps speaker and location context', async () => {
            const response = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/transcript`,
            );
            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toEqual({
                // This table has no archive to ask, and «could not ask» is a
                // third answer: drawing it as «none missing» is how a session
                // whose audio exists only on a temporary disk looks healthy.
                unarchivedFragments: null,
                // Without a reachable archive there is no trustworthy set of
                // missing names to intersect with the local spool, and nothing
                // the archive can be said to have refused either.
                recoverableFragments: 0,
                blockedFragments: 0,
                // No mix has run for this session, so the master's zero falls back to
                // the earliest fragment on record — the clock a line is measured
                // against when its own audio is gone.
                masterStartsAt: 2_000,
                // Every fragment of this session was read; the holes a reader is
                // asked to close by hand are covered in manualTranscription.test.ts.
                lostFragments: [],
                items: [
                    {
                        text: 'First intervention',
                        userId: 'speaker-b',
                        characterName: null,
                        timestamp: 2_000,
                        macroLocation: 'South',
                        microLocation: 'Gate',
                        sceneTitle: null,
                        filename: 'session-detail-b-first.flac',
                        offsetStart: null,
                        offsetEnd: null,
                        hallucinationReason: null, verified: false
                    },
                    {
                        text: 'Middle intervention',
                        userId: 'speaker-a',
                        characterName: 'Alyra',
                        timestamp: 3_000,
                        macroLocation: null,
                        microLocation: null,
                        sceneTitle: null,
                        filename: 'session-detail-a-repeat.flac',
                        offsetStart: null,
                        offsetEnd: null,
                        hallucinationReason: null, verified: false
                    },
                    {
                        text: 'Second intervention',
                        userId: 'speaker-a',
                        characterName: 'Alyra',
                        timestamp: 4_000,
                        macroLocation: 'North',
                        microLocation: 'Tower',
                        sceneTitle: null,
                        filename: 'session-detail-a-late.flac',
                        offsetStart: null,
                        offsetEnd: null,
                        hallucinationReason: null, verified: false
                    },
                ]
            });
        });

        it('Session transcript interleaves phrases by when they were said, not by which file opened first', async () => {
            // The reported bug: a recording stays open for up to three minutes, so a phrase spoken
            // at second 120 of an early file used to render before a phrase spoken at second 0 of a
            // file that opened a minute later. Each segment's own offset settles the order.
            sessionRepository.createSession('sess-order-fix', MEMBER_GUILD, campaignId);
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                'sess-order-fix',
                'order-fix-long-file.flac',
                '/tmp/a.flac',
                'speaker-a',
                0,
                JSON.stringify([
                    { start: 0, end: 2, text: 'Opened the scene' },
                    { start: 120, end: 122, text: 'Spoke again much later' },
                ]),
            );
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                'sess-order-fix',
                'order-fix-later-file.flac',
                '/tmp/b.flac',
                'speaker-b',
                60_000,
                JSON.stringify([{ start: 0, end: 3, text: 'Answered in between' }]),
            );
            // No JSON at all: one line, at the file's own time, offsets unknown.
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run('sess-order-fix', 'order-fix-plain.flac', '/tmp/c.flac', 'speaker-a', 200_000, 'Plain transcription');

            const response = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-order-fix/transcript`,
            );
            expect(response.statusCode).toBe(200);
            const items = JSON.parse(response.payload).items;
            expect(items.map((item: { text: string }) => item.text)).toEqual([
                'Opened the scene',
                'Answered in between',
                'Spoke again much later',
                'Plain transcription',
            ]);
            expect(items[2]).toMatchObject({
                timestamp: 120_000,
                filename: 'order-fix-long-file.flac',
                offsetStart: 120,
                offsetEnd: 122
            });
            expect(items[3]).toMatchObject({ offsetStart: null, offsetEnd: null });
        });

        it('Session transcript splits distant phrases and keeps a continuous turn in one line', async () => {
            sessionRepository.createSession('sess-json-transcript', MEMBER_GUILD, campaignId);
            db.prepare(
                `INSERT INTO recordings (
                    session_id, filename, filepath, user_id, timestamp, status, transcription_text
                ) VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                'sess-json-transcript',
                'session-json.flac',
                '/tmp/session-json.flac',
                'speaker-json',
                1_000,
                JSON.stringify([
                    { start: 0.49, end: 0.83, text: 'Bye!' },
                    // Half a second later: same breath, merged into the line above.
                    { start: 1.33, end: 2.1, text: 'See you.' },
                    // A minute later: its own line, at its own time.
                    { start: 63.14, end: 66.38, text: 'Long sentence.' },
                ]),
            );

            const response = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-json-transcript/transcript`,
            );
            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.items).toHaveLength(2);
            expect(body.items[0]).toMatchObject({
                text: 'Bye! See you.',
                userId: 'speaker-json',
                timestamp: 1_490,
                offsetStart: 0.49,
                offsetEnd: 2.1
            });
            expect(body.items[1]).toMatchObject({ text: 'Long sentence.', timestamp: 64_140 });
        });

        it('Session audio is streamed from here, not redirected to the bucket', async () => {
            mockGetObjectRange.mockResolvedValueOnce(fakeAudio('master-bytes'));
            const found = await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/audio`);
            expect(found.statusCode).toBe(200);
            expect(found.payload).toBe('master-bytes');
            // A redirect would send the listener at the table's own store, which
            // need not be an address their browser can reach — a self-hosted one
            // on a private network is reachable by this process alone.
            expect(found.headers.location).toBeUndefined();
            expect(found.headers['accept-ranges']).toBe('bytes');
            // The session id is passed even though the key is already whole: it
            // is what resolves the guild, and therefore which table's bucket holds it.
            expect(mockGetObjectRange).toHaveBeenLastCalledWith(
                'recordings/sess-detail-1/session_sess-detail-1_master.ogg',
                'sess-detail-1',
                undefined,
            );

            mockGetObjectRange.mockResolvedValueOnce(null);
            const missing = await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/audio`);
            expect(missing.statusCode).toBe(404);
        });

        it('Forwards the Range a player asks for and answers 206', async () => {
            mockGetObjectRange.mockResolvedValueOnce(fakeAudio('ytes', 'bytes 6-9/12'));
            const partial = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/audio`,
                { range: 'bytes=6-9' },
            );
            // Without this a transcript line cannot be seeked to: every fragment is a
            // window inside a whole stem, and the player would have to fetch it entire.
            expect(mockGetObjectRange).toHaveBeenLastCalledWith(
                expect.any(String), 'sess-detail-1', 'bytes=6-9',
            );
            expect(partial.statusCode).toBe(206);
            expect(partial.headers['content-range']).toBe('bytes 6-9/12');
            expect(partial.payload).toBe('ytes');
        });

        it('Recording fragment audio is read per file and refuses a filename from another session', async () => {
            mockGetObjectRange.mockResolvedValueOnce(fakeAudio('fragment-bytes'));
            const found = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/recordings/session-detail-b-first.flac/audio`,
            );
            expect(found.statusCode).toBe(200);
            expect(found.payload).toBe('fragment-bytes');

            // The fragment exists, but under a different session: the ownership check must reject it
            // before any storage access, so the URL cannot be used to probe another session's audio.
            const foreign = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/recordings/session-json.flac/audio`,
            );
            expect(foreign.statusCode).toBe(404);

            // Pruned by retention: the row is still there, the object is not.
            mockGetObjectRange.mockResolvedValueOnce(null);
            const pruned = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/recordings/session-detail-b-first.flac/audio`,
            );
            expect(pruned.statusCode).toBe(404);
        });

        it('A doubted fragment can be cleared by the reader, and only within its own session', async () => {
            const marked = 'session-detail-b-first.flac';
            recordingRepository.markHallucinationSuspect(marked, 'impossible_density');
            const doubted = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/transcript`,
            );
            expect(JSON.parse(doubted.payload).items[0].hallucinationReason).toBe('impossible_density');

            // The reader listened: the words are what was said, so the badge goes.
            const cleared = await authedMutation(
                'DELETE',
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/recordings/${marked}/hallucination-mark`,
            );
            expect(cleared.statusCode).toBe(204);

            const after = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/transcript`,
            );
            expect(JSON.parse(after.payload).items[0].hallucinationReason).toBeNull();
            // The line itself is untouched: clearing a doubt is not deleting anything.
            expect(JSON.parse(after.payload).items).toHaveLength(3);

            // A filename from another session must not be reachable through this one.
            const foreign = await authedMutation(
                'DELETE',
                `/api/v1/campaigns/${campaignId}/sessions/sess-detail-1/recordings/session-json.flac/hallucination-mark`,
            );
            expect(foreign.statusCode).toBe(404);
        });

        it('Session child resources reject a session belonging to another campaign before storage access', async () => {
            const otherCampaignId = campaignRepository.createCampaign(MEMBER_GUILD, 'Other same-guild campaign');
            sessionRepository.createSession('sess-other-campaign', MEMBER_GUILD, otherCampaignId);
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, transcription_text)
                 VALUES (?, ?, ?, ?, ?, 'PROCESSED', ?)`,
            ).run(
                'sess-other-campaign',
                'session-other-campaign.flac',
                '/tmp/session-other-campaign.flac',
                'speaker-x',
                6_000,
                'Private to the other campaign',
            );

            const transcript = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-other-campaign/transcript`,
            );
            expect(transcript.statusCode).toBe(404);

            const storeCalls = mockGetObjectRange.mock.calls.length;
            const audio = await authedRequest(
                `/api/v1/campaigns/${campaignId}/sessions/sess-other-campaign/audio`,
            );
            expect(audio.statusCode).toBe(404);
            expect(mockGetObjectRange).toHaveBeenCalledTimes(storeCalls);
        });
    });


    /**
     * The evening this pipeline lost, and the way back out of it: read the hole,
     * type what was said, press resume — all of it from the web app, without
     * paying Gemini a second time for transcriptions already bought.
     */
    describe('a session stopped on a fragment nobody could read', () => {
        const sessionId = 'stuck-session';

        function seedStuckSession() {
            sessionRepository.createSession(sessionId, MEMBER_GUILD, campaignId);
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, error_log, character_name_snapshot)
                 VALUES (?, ?, ?, ?, ?, 'ERROR', ?, ?)`,
            ).run(sessionId, 'hole.ogg', '/tmp/hole.ogg', 'user-1', 5_000,
                'GEMINI_BATCH_UNRECOVERED_RESULT: hole.ogg', 'Alia');
            db.prepare(
                `INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status)
                 VALUES (?, ?, ?, ?, ?, 'QUEUED')`,
            ).run(sessionId, 'waiting.ogg', '/tmp/waiting.ogg', 'user-1', 9_000);
        }

        it('offers the hole with its audio, and takes the words typed into it', async () => {
            seedStuckSession();

            const before = JSON.parse(
                (await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/${sessionId}/transcript`)).body,
            );
            expect(before.lostFragments).toEqual([
                expect.objectContaining({ filename: 'hole.ogg', characterName: 'Alia' }),
            ]);

            const written = await authedMutation(
                'PUT' as never,
                `/api/v1/campaigns/${campaignId}/sessions/${sessionId}/recordings/hole.ogg/transcription`,
                { text: 'Aspetta. Senti anche tu?' },
            );
            expect(written.statusCode).toBe(200);

            // It is a line now, not a hole, and it is marked as a person's own words.
            const after = JSON.parse(
                (await authedRequest(`/api/v1/campaigns/${campaignId}/sessions/${sessionId}/transcript`)).body,
            );
            expect(after.lostFragments).toEqual([]);
            expect(after.items).toEqual([
                expect.objectContaining({ text: 'Aspetta. Senti anche tu?' }),
            ]);
            expect(recordingRepository.getRecording('hole.ogg')).toMatchObject({
                status: 'PROCESSED', is_manual: 1
            });
        });

        it('refuses an empty correction', async () => {
            const response = await authedMutation(
                'PUT' as never,
                `/api/v1/campaigns/${campaignId}/sessions/${sessionId}/recordings/hole.ogg/transcription`,
                { text: '   ' },
            );
            expect(response.statusCode).toBe(400);
        });
    });
});
