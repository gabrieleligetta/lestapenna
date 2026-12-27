/**
 * The merge flow on the four families that gained it after NPCs, artifacts and factions:
 * quests, inventory, bestiary and places. Same HTTP contract, same wizard — what is
 * checked here is what each family's storage needs on top of it.
 */
jest.mock('ioredis', () => {
    const store = new Map<string, string>();
    return jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        get: jest.fn(async (key: string) => store.get(key) ?? null),
        set: jest.fn(async (key: string, value: string) => { store.set(key, value); return 'OK'; }),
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
import { questRepository } from '../../../src/db/repositories/QuestRepository';
import { inventoryRepository } from '../../../src/db/repositories/InventoryRepository';
import { bestiaryRepository } from '../../../src/db/repositories/BestiaryRepository';
import { locationRepository } from '../../../src/db/repositories/LocationRepository';
import { entityMediaRepository } from '../../../src/db/repositories/EntityMediaRepository';
import { db, insertKnowledgeFragment } from '../../../src/db';
import { seedPlace, placeId, questId } from '../../fixtures/entities';
import { MERGE_ENTITY_SPECS } from '../../../src/api/campaigns/merge/merge-entity.registry';

const GUILD_ID = 'merge-families-guild';
const MANAGER_ID = 'merge-families-manager';

function webSession(discordUserId: string): WebSessionData {
    return {
        discordUserId,
        username: discordUserId,
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds: [{ id: GUILD_ID, name: 'Merge Families', icon: null, canManage: true }],
        guildsFetchedAt: Date.now()
    };
}

describe('Merge API on quests, inventory, bestiary and places', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let campaignId: number;
    const session = 'merge-families-session';

    beforeAll(async () => {
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();
        campaignId = campaignRepository.createCampaign(GUILD_ID, 'Merge Families Campaign');
        await signIn(session, webSession(MANAGER_ID));
    });

    afterAll(async () => {
        await app.close();
    });

    function post(path: string, payload: unknown) {
        return fastify.inject({
            method: 'POST',
            url: `/api/v1/campaigns/${campaignId}/merge/${path}`,
            headers: {
                cookie: `${SESSION_COOKIE_NAME}=${session}`,
                'content-type': 'application/json',
                origin: 'https://app.example.test'
            },
            payload: JSON.stringify(payload)
        });
    }

    const unique = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    it('folds a quest into another: history and card timeline follow, the loser is gone', async () => {
        const u = unique();
        const keepTitle = `Find the Crown ${u}`;
        const dropTitle = `Recover the Crown ${u}`;
        questRepository.addQuest(campaignId, keepTitle, 's1', 'The crown was stolen');
        questRepository.addQuest(campaignId, dropTitle, 's2', '');
        questRepository.addQuestEvent(questId(campaignId, dropTitle), 's2', 'Clue found in the crypt', 'PROGRESS');
        insertKnowledgeFragment(campaignId, 'QUEST_UPDATE', `[[OFFICIAL QUEST RECORD: ${keepTitle}]]\nStolen from the vault`, [0.1, 0.2], 'test-model');
        insertKnowledgeFragment(campaignId, 'QUEST_UPDATE', `[[OFFICIAL QUEST RECORD: ${dropTitle}]]\nLast seen in the crypt`, [0.1, 0.2], 'test-model');
        const keep = questRepository.findQuestByTitle(campaignId, keepTitle)!;
        const drop = questRepository.findQuestByTitle(campaignId, dropTitle)!;
        insertKnowledgeFragment(
            campaignId, 's2', `[ENTITIES: ${dropTitle} [#${drop.short_id}]]\nThe party argued about it ${u}`, [0.3, 0.4], 'test-model',
        );

        const members = await post('quests/members', { short_ids: [keep.short_id, drop.short_id] });
        expect(members.statusCode).toBe(200);
        expect(JSON.parse(members.body).map((m: any) => m.name)).toEqual([keepTitle, dropTitle]);

        const res = await post('quests', { keep_short_id: keep.short_id, drop_short_ids: [drop.short_id] });
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).survivor_name).toBe(keepTitle);

        expect(questRepository.findQuestByTitle(campaignId, dropTitle)).toBeNull();
        expect(questRepository.getQuestHistory(questId(campaignId, keepTitle)).map((h: any) => h.description))
            .toContain('Clue found in the crypt');
        const staleCards = db.prepare(
            `SELECT COUNT(*) AS c FROM knowledge_fragments WHERE campaign_id = ? AND instr(content, ?) > 0`,
        ).get(campaignId, `[[OFFICIAL QUEST RECORD: ${dropTitle}]]`) as { c: number };
        expect(staleCards.c).toBe(0);
        // Not deleted: one card under the survivor's header, carrying both versions.
        const cards = db.prepare(
            `SELECT content FROM knowledge_fragments WHERE campaign_id = ? AND card_kind = 'QUEST_UPDATE' AND instr(content, ?) > 0`,
        ).all(campaignId, `[[OFFICIAL QUEST RECORD: ${keepTitle}]]`) as Array<{ content: string }>;
        expect(cards).toHaveLength(1);
        expect(cards[0].content).toContain('Stolen from the vault');
        expect(cards[0].content).toContain('Last seen in the crypt');
        // The stamp next to the short id moves to the survivor's name *and* id.
        const { content } = db.prepare(
            `SELECT content FROM knowledge_fragments WHERE campaign_id = ? AND instr(content, ?) > 0`,
        ).get(campaignId, `The party argued about it ${u}`) as { content: string };
        expect(content).toContain(`${keepTitle} [#${keep.short_id}]`);
    });

    it('adds up an item stack, and the preview says so before the merge', async () => {
        const u = unique();
        inventoryRepository.addLoot(campaignId, `Healing Potion ${u}`, 2, 's1', 'Red vial');
        inventoryRepository.addLoot(campaignId, `Potion of Healing ${u}`, 3, 's2', 'Smells of mint');
        const keep = inventoryRepository.findInventoryItemByName(campaignId, `Healing Potion ${u}`)!;
        const drop = inventoryRepository.findInventoryItemByName(campaignId, `Potion of Healing ${u}`)!;

        const preview = await post('inventory/preview', { keep_short_id: keep.short_id, drop_short_ids: [drop.short_id] });
        expect(preview.statusCode).toBe(200);
        const record = JSON.parse(preview.body).record;
        expect(record).toContainEqual(expect.objectContaining({ field: 'quantity', survivor_value: '5', verdict: 'kept' }));
        expect(record).toContainEqual(expect.objectContaining({
            field: 'description', survivor_value: 'Red vial\nSmells of mint', verdict: 'kept'
        }));

        const res = await post('inventory', { keep_short_id: keep.short_id, drop_short_ids: [drop.short_id] });
        expect(res.statusCode).toBe(200);
        const merged = inventoryRepository.findInventoryItemByName(campaignId, `Healing Potion ${u}`)!;
        expect(merged.quantity).toBe(5);
        expect(merged.description).toBe('Red vial\nSmells of mint');
        expect(inventoryRepository.findInventoryItemByName(campaignId, `Potion of Healing ${u}`)).toBeFalsy();
    });

    it('folds a monster seen in two sessions and carries its picture onto the survivor', async () => {
        const u = unique();
        const keepName = `Cave Troll ${u}`;
        const dropName = `Troll of the Cave ${u}`;
        bestiaryRepository.upsertMonster(campaignId, keepName, 'ALIVE', 's1', { description: 'Big' }, undefined, false, 1_000);
        bestiaryRepository.upsertMonster(campaignId, dropName, 'ALIVE', 's2', { description: 'Green' }, undefined, false, 2_000);
        bestiaryRepository.upsertMonster(campaignId, dropName, 'ALIVE', 's3', { description: 'Green' }, undefined, false, 3_000);
        const keep = bestiaryRepository.findMonsterByName(campaignId, keepName)!;
        const drop = bestiaryRepository.findMonsterByName(campaignId, dropName)!;

        const id = `${u}-picture`;
        entityMediaRepository.add({
            id,
            campaign_id: campaignId,
            entity_type: 'monster',
            entity_key: String(drop.id),
            display_object_key: `media/${id}/display.webp`,
            thumbnail_object_key: `media/${id}/thumbnail.webp`,
            width: 800,
            height: 800,
            size_bytes: 100,
            focal_x: 50,
            focal_y: 50,
            alt_text: null,
            source: 'upload',
            generation_mode: null,
            generation_prompt: null,
            generation_user_prompt: null,
            uploaded_by: MANAGER_ID
        });

        const res = await post('bestiary', { keep_short_id: keep.short_id, drop_short_ids: [drop.short_id] });
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).report.media_moved).toBe(1);

        const rows = db.prepare(`SELECT name FROM bestiary WHERE campaign_id = ? AND name IN (?, ?)`)
            .all(campaignId, keepName, dropName) as Array<{ name: string }>;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.name === keepName)).toBe(true);
        const visible = bestiaryRepository.findMonsterByName(campaignId, keepName)!;
        expect(entityMediaRepository.listForEntity(campaignId, 'monster', String(visible.id)).map((m) => m.id))
            .toContain(id);
    });

    it('refuses a final name taken while the merge was preparing, and merges nothing', async () => {
        const u = unique();
        const [keepName, dropName, finalName] = [`Wolf ${u}`, `Grey Wolf ${u}`, `Dire Wolf ${u}`];
        const keep = bestiaryRepository.upsertMonster(campaignId, keepName, 'ALIVE', 's1');
        const drop = bestiaryRepository.upsertMonster(campaignId, dropName, 'ALIVE', 's1');
        const spec = MERGE_ENTITY_SPECS.bestiary;
        const prepare = spec.prepare;
        // The other process, in the minutes a model may take to write the merged biography.
        spec.prepare = async (...args) => {
            bestiaryRepository.upsertMonster(campaignId, finalName, 'ALIVE', 's1');
            return prepare(...args);
        };
        try {
            const res = await post('bestiary', {
                keep_short_id: bestiaryRepository.getMonster(keep)!.short_id,
                drop_short_ids: [bestiaryRepository.getMonster(drop)!.short_id],
                final_name: finalName,
            });
            expect(res.statusCode).toBe(409);
        } finally {
            spec.prepare = prepare;
        }
        expect(bestiaryRepository.getMonster(keep)!.name).toBe(keepName);
        expect(bestiaryRepository.getMonster(drop)!.name).toBe(dropName);
    });

    it('renames only the survivor, not a case twin the merge was not told about', async () => {
        const u = unique();
        const keepName = `Bear ${u}`;
        const keep = bestiaryRepository.upsertMonster(campaignId, keepName, 'ALIVE', 's1');
        const twin = Number(db.prepare(`INSERT INTO bestiary (campaign_id, name, status, short_id) VALUES (?, ?, 'ALIVE', ?)`)
            .run(campaignId, keepName.toUpperCase(), `t${String(u).slice(-4)}`).lastInsertRowid);

        MERGE_ENTITY_SPECS.bestiary.rename(campaignId, keep, keepName, `Cave Bear ${u}`);

        expect(bestiaryRepository.getMonster(keep)!.name).toBe(`Cave Bear ${u}`);
        expect(bestiaryRepository.getMonster(twin)!.name).toBe(keepName.toUpperCase());
    });

    it('folds a place and moves what still pointed at the loser onto the survivor', async () => {
        const u = unique();
        const region = `Pestum ${u}`;
        seedPlace(campaignId, region, 'Upper Hall', 'A wide hall');
        seedPlace(campaignId, region, 'Great Hall', '');
        locationRepository.addAtlasEvent(placeId(campaignId, region, 'Great Hall'), 's1', 'The party camped here', 'VISIT');
        db.prepare(`UPDATE campaigns SET current_macro_location = ?, current_micro_location = ? WHERE id = ?`)
            .run(region, 'Great Hall', campaignId);
        const keep = locationRepository.findAtlasEntryByName(campaignId, region, 'Upper Hall')!;
        const drop = locationRepository.findAtlasEntryByName(campaignId, region, 'Great Hall')!;

        const badName = await post('locations/preview', {
            keep_short_id: keep.short_id, drop_short_ids: [drop.short_id], final_name: 'Just a hall'
        });
        expect(badName.statusCode).toBe(400);

        const res = await post('locations', { keep_short_id: keep.short_id, drop_short_ids: [drop.short_id] });
        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).survivor_name).toBe(`${region} - Upper Hall`);

        expect(locationRepository.findAtlasEntryByName(campaignId, region, 'Great Hall')).toBeNull();
        expect(locationRepository.getAtlasHistory(placeId(campaignId, region, 'Upper Hall')).map((h) => h.description))
            .toContain('The party camped here');
        expect(db.prepare(`SELECT current_micro_location AS micro FROM campaigns WHERE id = ?`).get(campaignId))
            .toEqual({ micro: 'Upper Hall' });
    });

    it('renames a place on merge when the final name keeps the "Region - Place" form', async () => {
        const u = unique();
        const region = `Vorn ${u}`;
        seedPlace(campaignId, region, 'Gate', 'Iron gate');
        seedPlace(campaignId, region, 'Main Gate', '');
        const keep = locationRepository.findAtlasEntryByName(campaignId, region, 'Gate')!;
        const drop = locationRepository.findAtlasEntryByName(campaignId, region, 'Main Gate')!;

        const res = await post('locations', {
            keep_short_id: keep.short_id, drop_short_ids: [drop.short_id], final_name: `${region} - North Gate`
        });
        expect(res.statusCode).toBe(200);
        expect(locationRepository.findAtlasEntryByName(campaignId, region, 'North Gate')).toBeTruthy();
        expect(locationRepository.findAtlasEntryByName(campaignId, region, 'Gate')).toBeNull();
    });

    it('finds duplicate places by region and room, not by the whole label', async () => {
        const own = campaignRepository.createCampaign(GUILD_ID, `Duplicate places ${unique()}`);
        const place = (macro: string, micro: string) => seedPlace(own, macro, micro, 'x');
        place('Caelum', 'Locanda');
        place('Caelum', 'Locanda - La Lancia di Tyr');
        // Same region, different rooms: the label blend used to cluster these three.
        place('Dominio di Ogma', 'Città di Ogma');
        place('Dominio di Ogma', 'Dominio di Ogma');
        place('Dominio di Ogma', 'Pensatoio di Ogma');
        // One place, split differently between region and room.
        place('Pestum - Città', 'Sala');
        place('Pestum', 'Città - Sala');

        const res = await fastify.inject({
            method: 'GET',
            url: `/api/v1/campaigns/${own}/merge/locations/duplicates`,
            headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` }
        });
        expect(res.statusCode).toBe(200);
        const clusters = (JSON.parse(res.body).clusters as Array<{ members: Array<{ name: string }> }>)
            .map((cluster) => cluster.members.map((member) => member.name).sort());
        expect(clusters).toHaveLength(2);
        expect(clusters).toContainEqual(['Caelum - Locanda', 'Caelum - Locanda - La Lancia di Tyr']);
        expect(clusters).toContainEqual(['Pestum - Città - Sala', 'Pestum - Città - Sala']);
    });

    it('refuses two records that differ only in letter case instead of deleting the survivor', async () => {
        const u = unique();
        const insert = db.prepare(
            `INSERT INTO quests (campaign_id, title, status, short_id, last_updated) VALUES (?, ?, 'OPEN', ?, ?)`,
        );
        insert.run(campaignId, `the ring ${u}`, `qa${u.slice(-4)}`, Date.now());
        insert.run(campaignId, `The Ring ${u}`, `qb${u.slice(-4)}`, Date.now());

        const res = await post('quests', { keep_short_id: `qa${u.slice(-4)}`, drop_short_ids: [`qb${u.slice(-4)}`] });
        expect(res.statusCode).toBe(400);
        const left = db.prepare(`SELECT COUNT(*) AS c FROM quests WHERE campaign_id = ? AND lower(title) = lower(?)`)
            .get(campaignId, `the ring ${u}`) as { c: number };
        expect(left.c).toBe(2);
    });
});
