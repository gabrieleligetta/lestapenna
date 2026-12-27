import { BadRequestException } from '@nestjs/common';
import { parseSort } from '../../../src/api/common/sorting';
import {
    parseInventoryCategory,
    parseMergeableEntityType,
    SORTABLE,
} from '../../../src/api/campaigns/campaignQuery';

describe('campaign query contracts', () => {
    it('accepts only supported inventory and merge values', () => {
        expect(parseInventoryCategory('CONSUMABLE')).toBe('CONSUMABLE');
        expect(parseMergeableEntityType('npcs')).toBe('npcs');
        expect(() => parseInventoryCategory('UNKNOWN')).toThrow(BadRequestException);
        expect(() => parseMergeableEntityType('characters')).toThrow(BadRequestException);
    });

    it('maps public sort keys to fixed repository fields', () => {
        expect(SORTABLE.npcs.updated).toBe('last_updated');
        expect(SORTABLE.characters.name).toBe('character_name');
    });

    it.each(['npcs', 'locations', 'artifacts', 'factions', 'bestiary'])(
        '%s defaults to newest first while preserving explicit sorting', (family) => {
            const key = family === 'bestiary' ? 'lastSeen' : 'updated';
            const allowed = SORTABLE[family];
            expect(parseSort({}, allowed, key, 'desc').orderBy).toBe(`${allowed[key]} DESC`);
            expect(parseSort({ sort: 'unknown' }, allowed, key, 'desc').direction).toBe('desc');
            expect(parseSort({ dir: 'asc' }, allowed, key, 'desc').direction).toBe('asc');
            const nameKey = family === 'locations' ? 'place' : 'name';
            expect(parseSort({ sort: nameKey }, allowed, key, 'desc').direction).toBe('asc');
            expect(parseSort({ sort: nameKey, dir: 'desc' }, allowed, key, 'desc').direction).toBe('desc');
        },
    );
});
