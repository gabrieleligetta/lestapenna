/**
 * A player's chronicle is correctable; their record is still not created or deleted here.
 *
 * Those two were one flag. `characters` is deliberately outside `CRUD_ENTITY_TYPES` because a
 * character is born from a Discord user, so "create" and "delete" are account operations rather
 * than record ones — and the event routes read the same list, so every player's history came out
 * read-only for want of a create button nobody asked for. This test holds the two apart: it fails
 * if characters lose their editable history, and equally if they quietly gain record CRUD.
 */
import {
    CRUD_ENTITY_TYPES,
    EVENT_EDITABLE_TYPES,
    isCrudEntityType,
    isEventEditableType,
} from '../../../src/services/entityDeletion';
import { ENTITY_EVENT_SPECS } from '../../../src/api/campaigns/crud/entity-crud.registry';

describe('Editable history versus editable record', () => {
    it('lets a player character’s events be corrected', () => {
        expect(isEventEditableType('characters')).toBe(true);
    });

    it('still refuses to create or delete the character record here', () => {
        // The reason characters were excluded in the first place, and it has not changed.
        expect(isCrudEntityType('characters')).toBe(false);
    });

    it('is exactly the CRUD families plus characters, with nothing lost', () => {
        expect(new Set(EVENT_EDITABLE_TYPES)).toEqual(new Set([...CRUD_ENTITY_TYPES, 'characters']));
        for (const type of CRUD_ENTITY_TYPES) expect(isEventEditableType(type)).toBe(true);
    });

    it('knows where every editable family keeps its history', () => {
        for (const type of EVENT_EDITABLE_TYPES) {
            const spec = ENTITY_EVENT_SPECS[type];
            expect([type, typeof spec?.find]).toEqual([type, 'function']);
            // The timeline is the one family with no history of its own: a world event IS the row.
            if (type !== 'timeline') expect([type, spec.history?.table]).toEqual([type, expect.any(String)]);
        }
    });

    it('reads a character’s history off the name, which is how the table is keyed', () => {
        const spec = ENTITY_EVENT_SPECS.characters;
        expect(spec.history?.table).toBe('character_history');
        expect(spec.history?.key).toBe('character_id');
        // No `entity_id` column on that table, so the name is the only link and must not be faked.
    });

    it('rejects anything that is neither', () => {
        for (const value of ['sessions', 'players', '', 'npc']) {
            expect([value, isEventEditableType(value)]).toEqual([value, false]);
        }
    });
});
