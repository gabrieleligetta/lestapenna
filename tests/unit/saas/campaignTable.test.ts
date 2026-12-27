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

const regenerateBioMock = jest.fn();
jest.mock('../../../src/bard', () => ({
    ...jest.requireActual('../../../src/bard'),
    resetAndRegenerateCharacterBio: (...args: unknown[]) => regenerateBioMock(...args),
}));

import { createNestApp } from '../../../src/api/main';
import { AiJobRunnerProvider } from '../../../src/api/aiJobs/aiJobRunner.provider';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyInstance } from 'fastify';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { campaignMemberRepository } from '../../../src/db/repositories/CampaignMemberRepository';
import { characterRepository } from '../../../src/db/repositories/CharacterRepository';
import { factionRepository } from '../../../src/db/repositories/FactionRepository';
import { getCampaignRole } from '../../../src/services/campaignAccess';
import { db } from '../../../src/db';
import { WebSessionData } from '../../../src/api/auth/webSession.store';
import { signIn } from '../../fixtures/signIn';
import { SESSION_COOKIE_NAME } from '../../../src/api/auth/session.guard';
import { characterId } from '../../fixtures/entities';

const GUILD = 'table-guild';
const MASTER = 'user-table-master';
const PLAYER = 'user-table-player';
const OUTSIDER = 'user-table-outsider';

function fakeSession(userId: string, canManage = false): WebSessionData {
    return {
        discordUserId: userId,
        username: 'tester',
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds: [{ id: GUILD, name: 'Table Guild', icon: null, canManage }],
        guildsFetchedAt: Date.now(),
    };
}

/**
 * Campaign creation, table governance and the character sheet from the web.
 *
 * These were all Discord-only actions: what matters here is that the rules do not diverge
 * between the two interfaces — joining is explicit, the nominated master is
 * immutable, and bio regeneration does not charge when there is no history to
 * rewrite from.
 */
describe('Tavolo e personaggi (web)', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let masterCookie: string;
    let adminCookie: string;
    let playerCookie: string;
    let outsiderCookie: string;
    const createdCampaigns: number[] = [];

    beforeAll(async () => {
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();

        masterCookie = 'table-master-session';
        await signIn(masterCookie, fakeSession(MASTER));
        // The same person, seen as an administrator of the Discord server:
        // making a campaign is a server-level act, and that is the only
        // privilege it needs. Every other case here keeps the plain member
        // session, so the campaign-role checks stay honest.
        adminCookie = 'table-admin-session';
        await signIn(adminCookie, fakeSession(MASTER, true));
        playerCookie = 'table-player-session';
        await signIn(playerCookie, fakeSession(PLAYER));
        outsiderCookie = 'table-outsider-session';
        await signIn(outsiderCookie, fakeSession(OUTSIDER));
    });

    afterAll(async () => {
        await app.close();
        for (const id of createdCampaigns) {
            db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
        }
    });

    beforeEach(() => {
        regenerateBioMock.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    function get(url: string, cookie = masterCookie) {
        return fastify.inject({ method: 'GET', url, headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } });
    }

    function mutate(
        method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
        url: string,
        payload?: Record<string, unknown>,
        cookie = masterCookie,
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

    /**
     * Everything the creation form asks for, because it asks for all of it.
     *
     * A campaign born without the year, a place, a party name and the founding
     * event looks finished and refuses to record, so the endpoint requires them.
     * Tests that are about something else say `name` and inherit the rest.
     */
    const COMPLETE_CAMPAIGN = {
        current_year: 1482,
        party_name: 'I Corvi Grigi',
        current_macro_location: 'Waterdeep',
        current_micro_location: 'Taverna del Portale',
        origin_year: 0,
        origin_event: 'La Caduta della Dama Bianca',
        expected_players: 4,
    };

    async function createCampaign(
        name: string,
        extra: Record<string, unknown> = {},
        cookie = adminCookie,
        assignMaster = true,
    ) {
        const response = await mutate(
            'POST', `/api/v1/guilds/${GUILD}/campaigns`, { name, ...COMPLETE_CAMPAIGN, ...extra }, cookie,
        );
        if (response.statusCode === 201) {
            const id = JSON.parse(response.payload).id;
            createdCampaigns.push(id);
            if (assignMaster) campaignMemberRepository.upsert(id, MASTER, 'MASTER');
        }
        return response;
    }

    describe('creazione campagna', () => {
        it('arriva finita: luogo di partenza e origine del calendario', async () => {
            // The three things `$listen` waits for are all on this one form —
            // year, place, party name — and the calendar's origin is what makes
            // the year mean anything: 1482 is a number until somebody says 1482
            // years since what.
            const response = await createCampaign('Il Trono del Deserto', {
                current_year: 1482,
                party_name: 'I Corvi Grigi',
                current_macro_location: 'Waterdeep',
                current_micro_location: 'Taverna del Portale',
                origin_year: 0,
                origin_event: 'La Caduta della Dama Bianca',
            });

            expect(response.statusCode).toBe(201);
            const campaign = JSON.parse(response.payload);
            expect(campaign.currentLocation).toEqual({ macro: 'Waterdeep', micro: 'Taverna del Portale' });
            // The Bard would record into it as it stands: that is the whole point
            // of asking for all of it here.
            expect(campaign.worldConfigured).toBe(true);

            const origin = db.prepare(
                'SELECT description, year FROM world_history WHERE campaign_id = ?',
            ).get(campaign.id) as { description: string; year: number };
            expect(origin).toEqual({ description: 'La Caduta della Dama Bianca', year: 0 });
            // And the current year is untouched: the origin is a mark in the
            // chronicle, not a reset of the count.
            expect(campaign.currentYear).toBe(1482);
        });

        it('moves the calendar\'s anchor instead of leaving two of them', async () => {
            // The creation form asks for the founding event and the settings edit
            // the same one: two rows would show the chronicle starting twice.
            const created = JSON.parse((await createCampaign('La Corona di Ferro')).payload);

            const patched = await mutate('PATCH', `/api/v1/campaigns/${created.id}/settings`, {
                origin_event: 'L\'Incoronazione', origin_year: 12,
            });

            expect(patched.statusCode).toBe(200);
            expect(JSON.parse(patched.payload)).toMatchObject({
                origin_event: 'L\'Incoronazione', origin_year: 12,
                // The count is not restarted: that is `year_zero`, and it is a
                // different gesture with a different button.
                current_year: 1482,
            });
            expect(db.prepare(
                "SELECT COUNT(*) n FROM world_history WHERE campaign_id = ? AND event_type = 'ORIGIN'",
            ).get(created.id)).toEqual({ n: 1 });
        });

        it('refuses a campaign that would look finished and then not record', async () => {
            // Name alone used to be enough. The campaign took the active seat and
            // then `$listen` refused it, and whoever filled the form had no way of
            // knowing which of the six things they had skipped was the one holding
            // it up.
            const response = await mutate(
                'POST', `/api/v1/guilds/${GUILD}/campaigns`, { name: 'Solo il nome' }, adminCookie,
            );

            expect(response.statusCode).toBe(400);
            expect(JSON.parse(response.payload).message).toContain('current_year');
            expect(JSON.parse(response.payload).message).toContain('origin_event');
            expect(JSON.parse(response.payload).message).toContain('expected_players');
        });

        it('is a server administrator\'s to make, not any member\'s', async () => {
            // Membership of the guild used to be the whole check, so anybody at
            // all could add tables to somebody else's server — and become their
            // master, since creating one enrols the creator as one.
            const response = await createCampaign('Il Tavolo di Nessuno', {}, playerCookie);

            expect(response.statusCode).toBe(403);
            expect(JSON.parse(response.payload).message).toContain('administrator');
        });

        it('creates the campaign without guessing who will run it', async () => {
            const response = await createCampaign('La Corona Spezzata', {
                language: 'it',
                current_year: 1482,
                party_name: 'I Corvi Grigi',
            }, adminCookie, false);

            expect(response.statusCode).toBe(201);
            const campaign = JSON.parse(response.payload);
            expect(campaign).toMatchObject({ name: 'La Corona Spezzata', currentYear: 1482, language: 'it' });

            expect(getCampaignRole(campaign.id, MASTER)).toBeNull();
            expect(factionRepository.getPartyFaction(campaign.id)?.name).toBe('I Corvi Grigi');
        });

        it('rejects a duplicate name within the same guild', async () => {
            await createCampaign('Duplicata');
            const again = await createCampaign('  duplicata  ');
            expect(again.statusCode).toBe(409);
        });

        it('rejects an empty name and an unsupported language', async () => {
            expect((await createCampaign('   ')).statusCode).toBe(400);
            expect((await createCampaign('Lingua Ignota', { language: 'klingon' })).statusCode).toBe(400);
        });
    });

    describe('membri', () => {
        let campaignId: number;

        beforeEach(async () => {
            const response = await createCampaign(`Tavolo ${Math.random()}`);
            campaignId = JSON.parse(response.payload).id;
            campaignMemberRepository.upsert(campaignId, PLAYER, 'PLAYER');
        });

        it('lists the members with their character name where there is one', async () => {
            characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Thalia');

            const response = await get(`/api/v1/campaigns/${campaignId}/members`);
            expect(response.statusCode).toBe(200);
            const members = JSON.parse(response.payload);
            expect(members).toEqual(expect.arrayContaining([
                expect.objectContaining({ user_id: MASTER, role: 'MASTER', character_name: null }),
                expect.objectContaining({ user_id: PLAYER, role: 'PLAYER', character_name: 'Thalia' }),
            ]));
        });

        it('lists whoever has a character here, seat or no seat', async () => {
            // The seat register only ever got a row from `$iam` or campaign
            // creation: a table whose players joined earlier showed one member.
            characterRepository.updateUserCharacter(OUTSIDER, campaignId, 'character_name', 'Tommy');

            const response = await get(`/api/v1/campaigns/${campaignId}/members`);
            const members = JSON.parse(response.payload);

            expect(members).toEqual(expect.arrayContaining([
                expect.objectContaining({ user_id: MASTER, enrolled: true }),
                expect.objectContaining({ user_id: OUTSIDER, character_name: 'Tommy', enrolled: false }),
            ]));
            // No Discord connection in the tests: the names degrade to null
            // rather than failing the list.
            expect(members.every((m: { display_name: unknown }) => m.display_name === null)).toBe(true);
        });

        it('enrols a character owner who had no seat', async () => {
            characterRepository.updateUserCharacter(OUTSIDER, campaignId, 'character_name', 'Tommy');

            const enrolled = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/members/${OUTSIDER}`, { role: 'PLAYER' },
            );
            expect(enrolled.statusCode).toBe(204);
            expect(getCampaignRole(campaignId, OUTSIDER)).toBe('PLAYER');
        });

        it('only the server administrator can make the first, immutable DM', async () => {
            const byPlayer = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/dm`, { user_id: PLAYER }, playerCookie,
            );
            expect(byPlayer.statusCode).toBe(403);

            const fresh = JSON.parse((await createCampaign(
                `DM ${Math.random()}`, {}, adminCookie, false,
            )).payload).id;
            await mutate('PUT', `/api/v1/campaigns/${fresh}/members/me`, {}, playerCookie);
            const promoted = await mutate(
                'POST', `/api/v1/campaigns/${fresh}/dm`, { user_id: PLAYER }, adminCookie,
            );
            expect(promoted.statusCode).toBe(201);
            expect(getCampaignRole(fresh, PLAYER)).toBe('MASTER');
            expect((await mutate('POST', `/api/v1/campaigns/${fresh}/dm`, { user_id: PLAYER }, adminCookie)).statusCode)
                .toBe(409);
        });

        it('never changes or removes the campaign DM', async () => {
            const demoted = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/members/${MASTER}`, { role: 'PLAYER' },
            );
            const removed = await mutate('DELETE', `/api/v1/campaigns/${campaignId}/members/${MASTER}`);

            expect(demoted.statusCode).toBe(409);
            expect(removed.statusCode).toBe(409);
            expect(getCampaignRole(campaignId, MASTER)).toBe('MASTER');
        });

        it('removes a player without deleting their character', async () => {
            characterRepository.updateUserCharacter(PLAYER, campaignId, 'character_name', 'Thalia');

            const removed = await mutate('DELETE', `/api/v1/campaigns/${campaignId}/members/${PLAYER}`);
            expect(removed.statusCode).toBe(204);
            expect(getCampaignRole(campaignId, PLAYER)).toBeNull();
            expect(characterRepository.getUserName(PLAYER, campaignId)).toBe('Thalia');
        });

        it('requires the nominated DM to be enrolled', async () => {
            const fresh = JSON.parse((await createCampaign(
                `Missing DM ${Math.random()}`, {}, adminCookie, false,
            )).payload).id;
            const response = await mutate(
                'POST', `/api/v1/campaigns/${fresh}/dm`, { user_id: OUTSIDER }, adminCookie,
            );
            expect(response.statusCode).toBe(404);
        });
    });

    describe('campagna attiva', () => {
        /**
         * Saying which campaign is being played was Discord-only: the web read
         * `is_active` and had no way to write it, so a table that lived on the
         * site had to go back to chat for that one line.
         */
        it('lets any player at the table say which campaign is being played', async () => {
            const first = JSON.parse((await createCampaign('Prima')).payload).id;
            const second = JSON.parse((await createCampaign('Seconda')).payload).id;
            campaignMemberRepository.upsert(second, PLAYER, 'PLAYER');

            // A player, not a master: the same gate the command has.
            const response = await mutate('POST', `/api/v1/campaigns/${second}/activate`, undefined, playerCookie);

            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toMatchObject({ id: second, is_active: true });
            expect(campaignRepository.getCampaignById(first)!.is_active).toBe(0);
            expect(campaignRepository.getActiveCampaign(GUILD)?.id).toBe(second);
        });
    });

    describe('impostazioni campagna', () => {
        let campaignId: number;

        beforeEach(async () => {
            const response = await createCampaign(`Mondo ${Math.random()}`, { party_name: 'Vecchio Nome' });
            campaignId = JSON.parse(response.payload).id;
            campaignMemberRepository.upsert(campaignId, PLAYER, 'PLAYER');
        });

        it('updates name, language, year and party name', async () => {
            const response = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                name: 'Le Ceneri di Neverwinter',
                language: 'en',
                current_year: 1499,
                party_name: 'I Senza Nome',
                allow_auto_character_update: true,
            });

            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toMatchObject({
                name: 'Le Ceneri di Neverwinter',
                language: 'en',
                current_year: 1499,
                party_name: 'I Senza Nome',
                allow_auto_character_update: true,
            });
            expect(factionRepository.getPartyFaction(campaignId)?.name).toBe('I Senza Nome');
        });

        it('moves the party, from the web, the way the bot does', async () => {
            // `$luogo` and this endpoint write the same two columns through the
            // same `arriveAt`. Two ways of moving a party that did not
            // share a function would be two chronologies.
            const response = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                current_macro_location: 'Pestum',
                current_micro_location: 'Nosocomio',
            });

            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toMatchObject({
                current_macro_location: 'Pestum',
                current_micro_location: 'Nosocomio',
            });
            expect(campaignRepository.getCampaignLocationById(campaignId)).toEqual({
                macro: 'Pestum', micro: 'Nosocomio',
            });
        });

        it('changes one half of the place without forgetting the other', async () => {
            // Walking out of a room does not move you to another region.
            await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                current_macro_location: 'Pestum',
                current_micro_location: 'Nosocomio',
            });
            await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                current_micro_location: 'Cripta',
            });

            expect(campaignRepository.getCampaignLocationById(campaignId)).toEqual({
                macro: 'Pestum', micro: 'Cripta',
            });
        });

        it('lets a party be nowhere in particular', async () => {
            // Empty is not an error here, unlike a name: a party that has left a
            // building is in no building.
            await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                current_macro_location: 'Pestum',
                current_micro_location: 'Nosocomio',
            });
            await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                current_micro_location: null,
            });

            expect(campaignRepository.getCampaignLocationById(campaignId)?.micro).toBeNull();
        });

        it('anchors the calendar, setting the year and saying what happened', async () => {
            // Year zero is not a number, it is what the count starts from. The
            // year alone would be a calendar nobody can read.
            const response = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                year_zero: 'La Caduta della Dama Bianca',
            });

            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload).current_year).toBe(0);

            const anchors = db.prepare(
                'SELECT description, year FROM world_history WHERE campaign_id = ?',
            ).all(campaignId) as { description: string; year: number }[];
            expect(anchors).toContainEqual(
                expect.objectContaining({ description: 'La Caduta della Dama Bianca', year: 0 }),
            );
        });

        it('refuses an anchor with nothing written on it', async () => {
            const response = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, {
                year_zero: '   ',
            });

            expect(response.statusCode).toBe(400);
        });

        it('a player can read the settings but not change them', async () => {
            expect((await get(`/api/v1/campaigns/${campaignId}/settings`, playerCookie)).statusCode).toBe(200);
            const write = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/settings`, { current_year: 1500 }, playerCookie,
            );
            expect(write.statusCode).toBe(403);
        });

        /**
         * The ground is the one thing about a card's printing that belongs to
         * the campaign: the metal and the symbol are the server's deck, and a
         * card that could contradict its own deck would stop looking like it
         * came out of one.
         */
        it('chooses the ground of its own card, and can hand the choice back', async () => {
            const chosen = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, { card_ground: 4 });
            expect(chosen.statusCode).toBe(200);
            expect(JSON.parse(chosen.payload).card_ground).toBe(4);

            const cleared = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, { card_ground: null });
            expect(JSON.parse(cleared.payload).card_ground).toBeNull();
        });

        it('refuses a ground it cannot print', async () => {
            for (const card_ground of [6, -1, 'green']) {
                const response = await mutate('PATCH', `/api/v1/campaigns/${campaignId}/settings`, { card_ground });
                expect(response.statusCode).toBe(400);
            }
        });

        it('rejects an unsupported language and a name already taken', async () => {
            const other = await createCampaign('Nome Occupato');
            const clash = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/settings`, { name: 'Nome Occupato' },
            );
            const badLanguage = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/settings`, { language: 'klingon' },
            );

            expect(other.statusCode).toBe(201);
            expect(clash.statusCode).toBe(409);
            expect(badLanguage.statusCode).toBe(400);
        });
    });

    describe('scheda personaggio', () => {
        let campaignId: number;

        beforeEach(async () => {
            const response = await createCampaign(`PG ${Math.random()}`);
            campaignId = JSON.parse(response.payload).id;
        });

        it('crea la propria scheda e iscrive chi la compila al tavolo', async () => {
            const response = await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
                race: 'Mezzelfo',
                class: 'Ladro',
            }, outsiderCookie);

            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toMatchObject({
                user_id: OUTSIDER, character_name: 'Kaelen', race: 'Mezzelfo', class: 'Ladro',
            });
            // Filling in the sheet is the gesture of sitting down at the table.
            expect(getCampaignRole(campaignId, OUTSIDER)).toBe('PLAYER');
        });

        it('creates another character inactive and changes the current one only explicitly', async () => {
            await mutate('PUT', `/api/v1/campaigns/${campaignId}/members/me`, {}, outsiderCookie);
            const first = JSON.parse((await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie)).payload);
            const second = JSON.parse((await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Nera',
            }, outsiderCookie)).payload);

            expect(first.status).toBe('ACTIVE');
            expect(second.status).toBe('INACTIVE');

            const activated = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/${second.short_id}/activate`,
                undefined, outsiderCookie,
            );
            expect(activated.statusCode).toBe(201);
            expect(JSON.parse(activated.payload).status).toBe('ACTIVE');
            expect(characterRepository.getCharacterByShortId(campaignId, first.short_id)?.status).toBe('INACTIVE');
        });

        it('brings a dead character back into play', async () => {
            await mutate('PUT', `/api/v1/campaigns/${campaignId}/members/me`, {}, outsiderCookie);
            const fallen = JSON.parse((await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie)).payload);
            await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me/succeed`, {
                previous_status: 'DEAD',
            }, outsiderCookie);
            const next = JSON.parse((await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Nera',
            }, outsiderCookie)).payload);
            expect(characterRepository.getCharacterByShortId(campaignId, fallen.short_id)?.status).toBe('DEAD');

            const raised = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/${fallen.short_id}/activate`,
                undefined, outsiderCookie,
            );
            expect(raised.statusCode).toBe(201);
            expect(JSON.parse(raised.payload)).toMatchObject({ status: 'ACTIVE', retired_at: null });
            expect(characterRepository.getCharacterByShortId(campaignId, next.short_id)?.status).toBe('INACTIVE');

            const again = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/${fallen.short_id}/activate`,
                undefined, outsiderCookie,
            );
            expect(again.statusCode).toBe(409);
        });

        it('a biography belongs to the AI unless the player claims it', async () => {
            // This used to assert the opposite: writing a sheet took its prose away from the
            // model for good. Nobody asked for that and nothing said it had happened — and the
            // player most likely to be caught by it is the one who fills a sheet in early, so
            // the pipeline has a character to attach the evening to. The sheet is addressed by
            // the character, not by its player: the same person can have had several here.
            const created = await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen', description: 'Cresciuto fra i moli di Luskan.',
            }, outsiderCookie);
            const kaelen = JSON.parse(created.payload).short_id;

            const sheet = JSON.parse(
                (await get(`/api/v1/campaigns/${campaignId}/characters/${kaelen}/sheet`)).payload,
            );
            // A person made this sheet — that stays true, and `$rebuild` reads it to leave the
            // character alone. What is not claimed is the prose.
            expect(sheet.is_manual).toBe(true);
            expect(sheet.description_is_manual).toBe(false);
            const row = db.prepare('SELECT manual_description FROM characters WHERE campaign_id = ? AND user_id = ?')
                .get(campaignId, OUTSIDER) as { manual_description: string | null };
            expect(row.manual_description).toBeNull();
        });

        it('keeps the campaign DM out of the character collection', async () => {
            const response = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Not a player character',
            });

            expect(response.statusCode).toBe(409);
            expect(characterRepository.listUserCharacters(MASTER, campaignId)).toHaveLength(0);
        });

        it('scopes the DM role to one campaign', async () => {
            const otherCampaign = JSON.parse((await createCampaign(
                `Player elsewhere ${Math.random()}`, {}, adminCookie, false,
            )).payload).id;

            const joined = await mutate(
                'PUT', `/api/v1/campaigns/${otherCampaign}/members/me`, {}, masterCookie,
            );
            const character = await mutate(
                'POST', `/api/v1/campaigns/${otherCampaign}/characters/me`,
                { character_name: 'Iria' }, masterCookie,
            );

            expect(joined.statusCode).toBe(200);
            expect(JSON.parse(joined.payload).role).toBe('PLAYER');
            expect(character.statusCode).toBe(201);
            expect(getCampaignRole(campaignId, MASTER)).toBe('MASTER');
            expect(getCampaignRole(otherCampaign, MASTER)).toBe('PLAYER');
        });

        it('and keeps it word for word when they do', async () => {
            const created = await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
                description: 'Cresciuto fra i moli di Luskan.',
                description_is_manual: true,
            }, outsiderCookie);
            const kaelen = JSON.parse(created.payload).short_id;

            const sheet = JSON.parse(
                (await get(`/api/v1/campaigns/${campaignId}/characters/${kaelen}/sheet`)).payload,
            );
            expect(sheet.description_is_manual).toBe(true);
            const row = db.prepare('SELECT manual_description FROM characters WHERE campaign_id = ? AND user_id = ?')
                .get(campaignId, OUTSIDER) as { manual_description: string };
            expect(row.manual_description).toBe('Cresciuto fra i moli di Luskan.');
        });

        it('un giocatore non modifica la scheda di un altro, un master sì', async () => {
            campaignMemberRepository.upsert(campaignId, PLAYER, 'PLAYER');
            const created = await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie);
            const kaelen = JSON.parse(created.payload).short_id;

            const byPlayer = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/sheet`, { class: 'Bardo' }, playerCookie,
            );
            const byMaster = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/sheet`, { class: 'Bardo' },
            );

            expect(byPlayer.statusCode).toBe(403);
            expect(byMaster.statusCode).toBe(200);
            expect(JSON.parse(byMaster.payload).class).toBe('Bardo');
        });

        it('keeps the recap address on the campaign seat, without creating a character', async () => {
            const joined = await mutate('PUT', `/api/v1/campaigns/${campaignId}/members/me`, {
                recap_email: 'kaelen@example.com',
            }, outsiderCookie);
            expect(joined.statusCode).toBe(200);
            expect(JSON.parse(joined.payload)).toMatchObject({
                enrolled: true, role: 'PLAYER', recap_email: 'kaelen@example.com',
            });
            expect(characterRepository.listUserCharacters(OUTSIDER, campaignId)).toHaveLength(0);

            const cleared = await mutate('PUT', `/api/v1/campaigns/${campaignId}/members/me`, {
                recap_email: '',
            }, outsiderCookie);
            expect(JSON.parse(cleared.payload).recap_email).toBeNull();

            const rubbish = await mutate('PUT', `/api/v1/campaigns/${campaignId}/members/me`, {
                recap_email: 'not an address',
            }, outsiderCookie);
            expect(rubbish.statusCode).toBe(400);
        });

        it('invites by handing over a link, because there is no account to create', async () => {
            // The web app signs in with Discord and nothing else, and a voice the
            // bot records has to be in this server anyway. So an invitation is not
            // a token to redeem: it is the address of the page where filling in a
            // sheet also takes a seat.
            const invite = await get(`/api/v1/campaigns/${campaignId}/invite`);
            expect(invite.statusCode).toBe(200);
            const body = JSON.parse(invite.payload);
            expect(body.app_url).toContain(`/guilds/${GUILD}/campaigns/${campaignId}/setup`);
            // No Discord connection in the tests: absence is reported as absence,
            // and the page then asks for the server's own invite.
            expect(body.discord_invite_url).toBeNull();

            // Who sits at the table is the master's call, like the rest of the
            // member routes.
            const byPlayer = await get(`/api/v1/campaigns/${campaignId}/invite`, playerCookie);
            expect(byPlayer.statusCode).toBe(403);
        });

        it('ends a character without manufacturing a successor', async () => {
            const first = JSON.parse((await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen', race: 'Mezzelfo',
            }, outsiderCookie)).payload);
            expect(first.status).toBe('ACTIVE');

            const successor = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/me/succeed`,
                { previous_status: 'DEAD' }, outsiderCookie,
            );
            expect(successor.statusCode).toBe(201);
            expect(JSON.parse(successor.payload)).toMatchObject({ short_id: first.short_id, status: 'DEAD' });

            // The one who died is still theirs to read.
            const dead = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/characters/${first.short_id}/sheet`, outsiderCookie,
            )).payload);
            expect(dead).toMatchObject({ character_name: 'Kaelen', status: 'DEAD' });
            expect(dead.retired_at).toBeGreaterThan(0);

            let mine = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/characters/me/all`, outsiderCookie,
            )).payload);
            expect(mine).toHaveLength(1);

            const second = JSON.parse((await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Nera',
            }, outsiderCookie)).payload);
            expect(second.status).toBe('ACTIVE');
            mine = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/characters/me/all`, outsiderCookie,
            )).payload);
            expect(mine.map((row: { short_id: string }) => row.short_id))
                .toEqual([second.short_id, first.short_id]);
        });

        it('keeps the party to the living, and the whole cast to whoever asks for it', async () => {
            const first = JSON.parse((await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie)).payload);
            await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/me/succeed`,
                { previous_status: 'DEAD' }, outsiderCookie,
            );
            await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Nera',
            }, outsiderCookie);

            const active = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/characters`)).payload);
            expect(active.items.map((row: { character_name: string }) => row.character_name)).toEqual(['Nera']);

            const all = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/characters?status=all`)).payload);
            expect(all.items.map((row: { character_name: string }) => row.character_name).sort())
                .toEqual(['Kaelen', 'Nera']);

            // A player holds one seat however many characters they have had.
            const members = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/members`)).payload);
            expect(members.filter((m: { user_id: string }) => m.user_id === OUTSIDER)).toHaveLength(1);

            // And a master can correct an ending recorded wrong, which retires
            // whoever holds the seat now rather than refusing with a constraint.
            const restored = await mutate(
                'PATCH', `/api/v1/campaigns/${campaignId}/characters/${first.short_id}/status`, { status: 'ACTIVE' },
            );
            expect(restored.statusCode).toBe(200);
            expect(JSON.parse(restored.payload).status).toBe('ACTIVE');
            const afterwards = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/characters?status=all`,
            )).payload);
            expect(afterwards.items.filter((row: { status: string }) => row.status === 'ACTIVE'))
                .toHaveLength(1);
        });

        it('refuses two characters at one table under one name', async () => {
            // `character_history`, the alignment and the RAG cards are all keyed
            // on the name: namesakes would share one past.
            await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie);
            await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/me/succeed`,
                { previous_status: 'RETIRED' }, outsiderCookie,
            );

            const namesake = await mutate('PUT', `/api/v1/campaigns/${campaignId}/characters/me`, {
                character_name: 'Kaelen',
            }, outsiderCookie);
            expect(namesake.statusCode).toBe(409);

            const nonsense = await mutate(
                'POST', `/api/v1/campaigns/${campaignId}/characters/me/succeed`,
                { previous_status: 'PROMOTED' }, outsiderCookie,
            );
            expect(nonsense.statusCode).toBe(400);
        });

        it('does not invoke the AI for the bio when there is no history to rewrite', async () => {
            const kaelen = JSON.parse((await mutate(
                'PUT', `/api/v1/campaigns/${campaignId}/characters/me`, { character_name: 'Kaelen' }, outsiderCookie,
            )).payload).short_id;

            const estimate = JSON.parse(
                (await get(`/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio/estimate`)).payload,
            );
            const response = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio`);

            expect(estimate).toMatchObject({ status: 'NO_HISTORY', will_invoke_ai: false });
            expect(response.statusCode).toBe(202);
            // No history, no job, nothing spent: the free path stays free.
            expect(JSON.parse(response.payload)).toMatchObject({ invoked_ai: false, job_id: null });
            expect(regenerateBioMock).not.toHaveBeenCalled();
        });

        it('reports the real cost when the biography is actually regenerated', async () => {
            const kaelen = JSON.parse((await mutate(
                'PUT', `/api/v1/campaigns/${campaignId}/characters/me`, { character_name: 'Kaelen' }, outsiderCookie,
            )).payload).short_id;
            characterRepository.addCharacterEvent(characterId(campaignId, 'Kaelen'), 'sess-1', 'Ha tradito la gilda.', 'ACHIEVEMENT');
            regenerateBioMock.mockImplementation(async (_c: number, _u: string, onCost?: (c: unknown) => void) => {
                onCost?.({ costUsd: 0.004, costEur: 0.0036 });
                return 'Una nuova biografia.';
            });

            const estimate = JSON.parse(
                (await get(`/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio/estimate`)).payload,
            );
            const response = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio`);

            expect(estimate).toMatchObject({ status: 'READY', will_invoke_ai: true });
            expect(response.statusCode).toBe(202);
            const { job_id: jobId } = JSON.parse(response.payload);
            await app.get(AiJobRunnerProvider).instance.waitForIdle();

            const job = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/ai-jobs/${jobId}`,
            )).payload);
            expect(job.status).toBe('succeeded');
            // The declared cost is the one really incurred on the provider account.
            expect(job.cost_usd).toBeCloseTo(0.004);
        });

        it('refuses a second rewrite of the same biography while one is running', async () => {
            const kaelen = JSON.parse((await mutate(
                'PUT', `/api/v1/campaigns/${campaignId}/characters/me`, { character_name: 'Kaelen' }, outsiderCookie,
            )).payload).short_id;
            characterRepository.addCharacterEvent(characterId(campaignId, 'Kaelen'), 'sess-1', 'Ha tradito la gilda.', 'ACHIEVEMENT');
            let release: (value: unknown) => void = () => {};
            regenerateBioMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));

            const first = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio`);
            expect(first.statusCode).toBe(202);
            // This route had no lock at all before the register: a double click
            // was two paid rewrites of the same biography.
            const second = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio`);
            expect(second.statusCode).toBe(409);

            release('Una nuova biografia.');
            await app.get(AiJobRunnerProvider).instance.waitForIdle();
            expect(regenerateBioMock).toHaveBeenCalledTimes(1);
        });

        it('records a failed rewrite instead of losing it', async () => {
            const kaelen = JSON.parse((await mutate(
                'PUT', `/api/v1/campaigns/${campaignId}/characters/me`, { character_name: 'Kaelen' }, outsiderCookie,
            )).payload).short_id;
            characterRepository.addCharacterEvent(characterId(campaignId, 'Kaelen'), 'sess-1', 'Ha tradito la gilda.', 'ACHIEVEMENT');
            regenerateBioMock.mockRejectedValue(new Error('provider down'));

            const response = await mutate('POST', `/api/v1/campaigns/${campaignId}/characters/${kaelen}/bio`);
            expect(response.statusCode).toBe(202);
            await app.get(AiJobRunnerProvider).instance.waitForIdle();

            const job = JSON.parse((await get(
                `/api/v1/campaigns/${campaignId}/ai-jobs/${JSON.parse(response.payload).job_id}`,
            )).payload);
            // The failure is a record a person can read later, not a status code
            // that vanished with the request that received it.
            expect(job.status).toBe('failed');
            expect(job.error_message).toContain('provider down');
        });
    });
});
