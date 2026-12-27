/**
 * A declared rename behaves the same for every family: it happens when the proof holds, and
 * nothing happens when the id points elsewhere, the new name is taken, or a person wrote the
 * record. And no family can be added to the Analyst's schema without the fields that carry it.
 */
import {
    initDatabase,
    createCampaign,
    deleteCampaign,
    npcRepository,
    factionRepository,
    questRepository,
    inventoryRepository,
    artifactRepository,
    bestiaryRepository,
    locationRepository
} from '../../../src/db';
import { db } from '../../../src/db/client';
import { applyDeclaredRename, knownByShortId, type RenamableFamily } from '../../../src/publisher/services/renameOnIngest';
import { ANALYST_OUTPUT_SCHEMA } from '../../../src/bard/agent/outputSchemas';
import { ANALYST_PROMPT, RENAME_RULE } from '../../../src/bard/prompts';
import { seedNpc, seedPlace } from '../../fixtures/entities';

interface Case {
    family: RenamableFamily;
    table: string;
    create(campaignId: number, names: string[]): void;
    get(campaignId: number, names: string[]): any;
    names(suffix: string): { a: string[]; b: string[]; c: string[] };
}

const one = (base: string) => (suffix: string) => ({
    a: [`${base} Alfa ${suffix}`],
    b: [`${base} Beta ${suffix}`],
    c: [`${base} Gamma ${suffix}`]
});

const CASES: Case[] = [
    {
        family: 'npcs', table: 'npc_dossier', names: one('Npc'),
        create: (c, [n]) => seedNpc(c, n, 'desc'),
        get: (c, [n]) => npcRepository.findNpcByName(c, n)
    },
    {
        family: 'factions', table: 'factions', names: one('Fazione'),
        create: (c, [n]) => { factionRepository.createFaction(c, n, { type: 'GENERIC', isManual: false }); },
        get: (c, [n]) => factionRepository.findFactionByName(c, n)
    },
    {
        family: 'quests', table: 'quests', names: one('Quest'),
        // Inserted directly: addQuest folds similar titles together, and these are similar on purpose.
        create: (c, [n]) => {
            db.prepare(`INSERT INTO quests (campaign_id, title, status, short_id, last_updated) VALUES (?, ?, 'OPEN', ?, ?)`)
                .run(c, n, Math.random().toString(36).slice(2, 7), Date.now());
        },
        get: (c, [n]) => questRepository.findQuestByTitle(c, n)
    },
    {
        family: 'inventory', table: 'inventory', names: one('Oggetto'),
        create: (c, [n]) => inventoryRepository.addLoot(c, n, 1, 's1', 'desc'),
        get: (c, [n]) => inventoryRepository.findInventoryItemByName(c, n)
    },
    {
        family: 'artifacts', table: 'artifacts', names: one('Artefatto'),
        create: (c, [n]) => artifactRepository.upsertArtifact(c, n, 'FUNCTIONAL', 's1', { description: 'desc' }),
        get: (c, [n]) => artifactRepository.findArtifactByName(c, n)
    },
    {
        family: 'bestiary', table: 'bestiary', names: one('Mostro'),
        create: (c, [n]) => bestiaryRepository.upsertMonster(c, n, 'ALIVE', 's1', { description: 'desc' }),
        get: (c, [n]) => bestiaryRepository.findMonsterByName(c, n)
    },
    {
        family: 'locations', table: 'location_atlas',
        names: (suffix) => ({ a: [`Regno ${suffix}`, 'Sala'], b: [`Regno ${suffix}`, 'Salone'], c: [`Regno ${suffix}`, 'Cripta'] }),
        create: (c, [macro, micro]) => seedPlace(c, macro, micro, 'desc'),
        get: (c, [macro, micro]) => locationRepository.findAtlasEntryByName(c, macro, micro)
    },
];

describe('applyDeclaredRename, the same for every family', () => {
    let campaignId: number;
    let n = 0;
    const suffix = () => `${process.pid}-${++n}`;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Rename On Ingest', 'test-guild-rename-on-ingest');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    describe.each(CASES)('$family', ({ family, table, create, get, names }) => {
        it('renames the record when previous_name matches, keeping its id and history', async () => {
            const { a, b } = names(suffix());
            create(campaignId, a);
            const before = get(campaignId, a);

            expect(await applyDeclaredRename(campaignId, family, { id: before.short_id, previous: a, next: b })).toBe(true);

            expect(get(campaignId, a)).toBeFalsy();
            const after = get(campaignId, b);
            expect(after.id).toBe(before.id);
            expect(knownByShortId(campaignId, family, before.short_id)?.names).toEqual(b);
            expect(after.is_manual ?? 0).toBe(0);
        });

        it('renames nothing when the id points at a record with another name', async () => {
            const { a, b, c } = names(suffix());
            create(campaignId, a);
            create(campaignId, c);
            const wrong = get(campaignId, c);

            expect(await applyDeclaredRename(campaignId, family, { id: wrong.short_id, previous: a, next: b })).toBe(false);

            expect(get(campaignId, a)).toBeTruthy();
            expect(get(campaignId, c)).toBeTruthy();
            expect(get(campaignId, b)).toBeFalsy();
        });

        it('renames nothing when the new name already belongs to another record', async () => {
            const { a, b } = names(suffix());
            create(campaignId, a);
            create(campaignId, b);
            const before = get(campaignId, a);

            expect(await applyDeclaredRename(campaignId, family, { id: before.short_id, previous: a, next: b })).toBe(false);

            expect(get(campaignId, a)?.id).toBe(before.id);
        });

        it('renames nothing a person wrote by hand', async () => {
            const { a, b } = names(suffix());
            create(campaignId, a);
            const before = get(campaignId, a);
            db.prepare(`UPDATE ${table} SET is_manual = 1 WHERE id = ?`).run(before.id);

            expect(await applyDeclaredRename(campaignId, family, { id: before.short_id, previous: a, next: b })).toBe(false);

            expect(get(campaignId, a)?.id).toBe(before.id);
        });

        it('does nothing without a declared previous name', async () => {
            const { a, b } = names(suffix());
            create(campaignId, a);
            const before = get(campaignId, a);

            expect(await applyDeclaredRename(campaignId, family, { id: before.short_id, next: b })).toBe(false);
            expect(get(campaignId, a)?.id).toBe(before.id);
        });
    });
});

describe('every family the Analyst extracts can carry an id and a declared rename', () => {
    const props = (key: string) => (ANALYST_OUTPUT_SCHEMA as any).properties[key].items.properties;

    it.each([
        ['npc_dossier_updates', 'previous_name'],
        ['faction_updates', 'previous_name'],
        ['artifacts', 'previous_name'],
        ['monsters', 'previous_name'],
        ['loot', 'previous_name'],
        ['quests', 'previous_title'],
        ['location_updates', 'previous_macro'],
        ['location_updates', 'previous_micro'],
    ])('%s has id and %s', (key, field) => {
        expect(props(key)).toHaveProperty('id');
        expect(props(key)).toHaveProperty(field);
    });

    it('loot_removed can carry the id the prompt asks for', () => {
        expect(props('loot_removed')).toHaveProperty('id');
    });

    it('the rule is in the prompt once, for every family', () => {
        const prompt = ANALYST_PROMPT('', '', '');
        expect(prompt.split(RENAME_RULE).length - 1).toBe(1);
    });
});
