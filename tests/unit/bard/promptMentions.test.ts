/**
 * The register a description picks its names from.
 *
 * This list had a page size, and the browser fetches it once and filters what it
 * holds: everything collected after the first twenty rows — every place, every
 * artefact, every creature, and every NPC past the fifteenth — could not be
 * mentioned at all. A register is not a page, and these are the tests that say
 * so out loud.
 */

const NPCS = Array.from({ length: 40 }, (_, index) => ({
    id: 100 + index,
    short_id: `npc${index}`,
    name: `Comparsa ${index}`,
}));

jest.mock('../../../src/db/repositories/NpcRepository', () => ({
    npcRepository: { listNpcs: () => NPCS },
}));

jest.mock('../../../src/db/repositories/CharacterRepository', () => ({
    characterRepository: {
        getCampaignCharacters: () => [
            { id: 1, short_id: 'astr1', user_id: 'u1', character_name: 'Astrid', class: 'Ranger' },
            { id: 9, short_id: 'gabr1', user_id: 'u9', character_name: 'Gabriele', class: 'Dungeon Master' },
        ],
    },
}));

jest.mock('../../../src/db/repositories/LocationRepository', () => ({
    locationRepository: {
        listAtlasEntries: () => [
            { id: 700, short_id: 'nos01', macro_location: 'Vecchia Città', micro_location: 'Nosocomio' },
        ],
    },
}));

jest.mock('../../../src/db/repositories/ArtifactRepository', () => ({
    artifactRepository: { listArtifacts: () => [{ id: 500, short_id: 'kish1', name: 'Kishot' }] },
}));

jest.mock('../../../src/db/repositories/BestiaryRepository', () => ({
    bestiaryRepository: {
        listMonsters: () => [
            { id: 11, short_id: 'dama1', name: 'Dama Pallida' },
            { id: 12, short_id: 'ratt1', name: 'Ratto' },
        ],
    },
}));

jest.mock('../../../src/db/repositories/FactionRepository', () => ({
    factionRepository: {
        getPartyFaction: () => ({ name: 'La Compagnia', short_id: 'party1' }),
        listFactions: () => [{ id: 3, short_id: 'fac01', name: 'Corte d’Inverno', is_party: 0 }],
    },
}));

jest.mock('../../../src/db/repositories/EntityProfileRepository', () => ({
    entityProfileRepository: { listAnalysed: () => new Set(['character:astr1', 'monster:dama1']) },
}));

jest.mock('../../../src/db/repositories/EntityMediaRepository', () => ({
    // The bestiary has a gallery like every other species that can be drawn.
    entityMediaRepository: { getForEntities: () => new Map([['monster:11', { id: 'pic' }]]) },
}));

jest.mock('../../../src/db/repositories/ReferencePresetRepository', () => ({
    referencePresetRepository: {
        listForEntities: () => [{
            id: 'look-armour',
            name: 'in armatura',
            entity_type: 'character',
            entity_key: 'astr1',
            entries_json: '[{"id":"media:1","roles":["subject_identity"]}]',
        }],
    },
}));

import { listMentionOptions, slug } from '../../../src/bard/promptMentions';

const tokens = () => listMentionOptions(1).map(option => option.token);

describe('the mention register', () => {
    it('reaches the species collected after the NPCs, however many of those there are', () => {
        const found = tokens();
        expect(found).toContain('Vecchia_Citta_Nosocomio');
        expect(found).toContain('Kishot');
        expect(found).toContain('Dama_Pallida');
        expect(found).toContain('Corte_d_Inverno');
    });

    it('finds a name nobody would have scrolled to', () => {
        expect(listMentionOptions(1, 'dama').map(option => option.name)).toEqual(['Dama Pallida']);
    });

    it('leaves whoever runs the table out of the picture', () => {
        expect(tokens()).toContain('Astrid');
        expect(tokens()).not.toContain('Gabriele');
    });

    it('gives a creature the same picture and dossier as anybody else', () => {
        const monsters = listMentionOptions(1).filter(option => option.kind === 'monster');
        expect(monsters.map(option => [option.name, option.has_image, option.has_dossier])).toEqual([
            ['Dama Pallida', true, true],
            ['Ratto', false, false],
        ]);
    });

    it('offers a look beside the subject it is a look of, not after every register', () => {
        // The picker shows the first eight matches of what it is handed. A look
        // appended to the tail is the first thing that cap cuts, and «@Astrid»
        // would then offer Astrid and not Astrid in her armour — which is the
        // one case somebody types a look for.
        const found = tokens();
        expect(found.indexOf('Astrid_in_armatura')).toBe(found.indexOf('Astrid') + 1);
    });

    it('a look is its subject wearing other pictures, so it inherits the dossier', () => {
        const look = listMentionOptions(1).find(option => option.kind === 'look')!;
        expect(look.name).toBe('Astrid — in armatura');
        expect(look.has_dossier).toBe(true);
        expect(look.has_image).toBe(true);
    });

    it('writes a name without spaces, and without its accents', () => {
        expect(slug('Corte d’Inverno')).toBe('Corte_d_Inverno');
    });
});
