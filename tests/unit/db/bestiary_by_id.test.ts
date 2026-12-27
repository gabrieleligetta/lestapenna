import { createCampaign, deleteCampaign } from '../../../src/db';
import { bestiaryRepository } from '../../../src/db/repositories/BestiaryRepository';
import { EntityNameConflictError } from '../../../src/db/repositories/shared';

describe('bestiary by id', () => {
    let campaignId: number;
    beforeAll(() => { campaignId = createCampaign('Bestiary by id', 'test-guild-bestiary-id'); });
    afterAll(() => { deleteCampaign(campaignId); });

    it('lands another spelling of a known monster on its row', () => {
        const first = bestiaryRepository.upsertMonster(campaignId, 'Goblin', 'ALIVE', 's1');
        const again = bestiaryRepository.upsertMonster(campaignId, 'goblin', 'DEAD', 's2');
        expect(again).toBe(first);
        expect(bestiaryRepository.getMonster(first)).toMatchObject({ name: 'Goblin', status: 'DEAD' });
    });

    it('never lets the AI bio overwrite a description written by hand', () => {
        const id = bestiaryRepository.upsertMonster(campaignId, 'Drago Rosso', 'ALIVE', 's1', { description: 'Scritto dal DM' } as never, undefined, true);
        bestiaryRepository.updateBestiaryDescription(id, 'Generato');
        expect(bestiaryRepository.getMonster(id)!.description).toBe('Scritto dal DM');
    });

    it('merges by id: lists unioned, history follows, the source goes', () => {
        const source = bestiaryRepository.upsertMonster(campaignId, 'Lupo', 'ALIVE', 's1', { abilities: ['Morso'] } as never);
        const target = bestiaryRepository.upsertMonster(campaignId, 'Lupo Grigio', 'ALIVE', 's1', { abilities: ['Ululato'] } as never);
        bestiaryRepository.addBestiaryEvent(source, 's1', 'Ha attaccato', 'ENCOUNTER');

        expect(bestiaryRepository.mergeMonsters(source, target)).toBe(true);

        expect(bestiaryRepository.getMonster(source)).toBeNull();
        expect(JSON.parse(bestiaryRepository.getMonster(target)!.abilities!).sort()).toEqual(['Morso', 'Ululato']);
        expect(bestiaryRepository.getBestiaryHistory(target).map((h: any) => [h.monster_name, h.description]))
            .toEqual([['Lupo Grigio', 'Ha attaccato']]);
    });

    it('refuses a rename onto a name another monster has', () => {
        const orc = bestiaryRepository.upsertMonster(campaignId, 'Orco', 'ALIVE', 's1');
        expect(() => bestiaryRepository.updateBestiaryFields(orc, { name: 'GOBLIN' })).toThrow(EntityNameConflictError);
        expect(bestiaryRepository.getMonster(orc)!.name).toBe('Orco');
    });
});
