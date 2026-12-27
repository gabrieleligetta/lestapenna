import { validationTally } from '../../../src/utils/validationTally';

const items = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `item ${index}` }));
const kept = (count: number, skip: unknown[] = []) => ({ keep: items(count), skip });

describe('validationTally', () => {
    // Session 26: 21 entries, three dropped, printed as «18/18, filtered 0».
    const input = {
        character_events: items(4), npc_events: items(4), world_events: items(1),
        artifact_events: items(8), loot: items(1), loot_removed: items(3),
    };

    it('counts the same groups on both sides', () => {
        const tally = validationTally(input, {
            character_events: kept(4), npc_events: kept(2, ['La Regina: trivial', { name: 'Jerome', reason: 'in the loot' }]),
            world_events: kept(1), artifact_events: kept(8), loot: kept(0, ['Spada corta: common']), loot_removed: kept(3),
        });
        expect(tally).toMatchObject({ given: 21, kept: 18, skipped: 3, unaccounted: 0 });
        expect(tally.reasons).toEqual([
            'npc_events: La Regina: trivial',
            'npc_events: {"name":"Jerome","reason":"in the loot"}',
            'loot: Spada corta: common',
        ]);
    });

    it('ignores a remark on a group that was given nothing', () => {
        const tally = validationTally({ npc_events: items(1) }, { npc_events: kept(1), quests: { keep: [], skip: ['no quests in this batch'] } });
        expect(tally).toMatchObject({ skipped: 0, unaccounted: 0, reasons: [] });
    });

    it('shows an entry dropped without a reason', () => {
        const tally = validationTally({ npc_events: items(4) }, { npc_events: kept(3) });
        expect(tally.unaccounted).toBe(1);
    });
});
