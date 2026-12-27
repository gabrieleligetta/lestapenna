/**
 * An alias on file is certainty, and the matcher has to spend it.
 *
 * Writing the alias down (a merge, a confirmed reconciliation) only pays if the
 * next run reads it before it starts scoring similarities — otherwise the same
 * spelling goes back through the trigrams and, when they find nothing, back to
 * the model that already answered the question once.
 */
import { initDatabase, createCampaign, deleteCampaign, findNpcByName, npcRepository, factionRepository } from '../../../src/db';
import { db } from '../../../src/db/client';
import { buildEntityIndex, localMatch } from '../../../src/bard/reconciliation/entityIndex';
import { learnAlias } from '../../../src/bard/reconciliation/aliasMemory';
import { seedNpc, npcId } from '../../fixtures/entities';

describe('A registered alias resolves without asking anything', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Registered Alias', 'test-guild-registered-alias');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    it('answers with the entity that owns the alias, as exact evidence', () => {
        seedNpc(campaignId, 'Vierre', 'Il paladino', 'Paladino', undefined, 'sess-1');
        npcRepository.updateNpcAliases(npcId(campaignId, 'Vierre'), ['Pierre', 'Pier']);

        const index = buildEntityIndex(campaignId);
        const [match] = localMatch(index, 'Pier', 'npc');

        expect(match.entity.name).toBe('Vierre');
        expect(match.reason).toBe('registered_alias');
        expect(match.score).toBe(1);
    });

    it('reads the alias column of the other families too, not only the dossier', () => {
        factionRepository.createFaction(campaignId, 'Corte delle Ombre', { description: 'x', type: 'ORGANIZATION' });
        const faction = factionRepository.findFactionByName(campaignId, 'Corte delle Ombre')!;
        db.prepare('UPDATE factions SET aliases = ? WHERE id = ?').run('Le Ombre', faction.id);

        const index = buildEntityIndex(campaignId);
        const [match] = localMatch(index, 'Le Ombre', 'faction');

        expect(match.entity.name).toBe('Corte delle Ombre');
        expect(match.reason).toBe('registered_alias');
    });

    it('does not answer for a different family that happens to share the spelling', () => {
        const index = buildEntityIndex(campaignId);
        const candidates = localMatch(index, 'Pier', 'faction');

        expect(candidates.every((candidate) => candidate.reason !== 'registered_alias')).toBe(true);
    });
});

describe('What a confirmed reconciliation learns', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Alias Memory', 'test-guild-alias-memory');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    it('writes the confirmed spelling onto the entity it named', () => {
        seedNpc(campaignId, 'Theophile Deschamps', 'Il vescovo', 'Vescovo', undefined, 'sess-1');
        const npc = findNpcByName(campaignId, 'Theophile Deschamps')!;

        learnAlias(campaignId, 'npc', { id: npc.id, name: npc.name }, 'Vescovo');

        expect(findNpcByName(campaignId, 'Theophile Deschamps')!.aliases).toContain('Vescovo');
    });

    it('stays silent for a family with nowhere to keep a name', () => {
        // Locations, items, quests and monsters have no alias column: the call is a
        // no-op rather than an error, so the reconciler never has to know which is which.
        expect(() => learnAlias(campaignId, 'location', { id: 1, name: 'Verdania' }, 'Le Terre Verdi')).not.toThrow();
    });
});
