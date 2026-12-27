import { normalizeNpcPresence } from '../../../src/bard/agent/summaryAgents';
import { ANALYST_PROMPT } from '../../../src/bard/prompts';

describe('Analyst NPC identity and presence contract', () => {
    it('restores named hostile combatants without turning remote contacts into physical presence', () => {
        const output = normalizeNpcPresence({
            present_npcs: ['Helena', 'Tommy', 'helena'],
            monsters: [
                { name: 'Condanna' },
                { name: 'Contagio' },
                { name: 'Tre scheletri' },
                { name: 'Tommy' },
            ],
            npc_events: [
                { name: 'Condanna', type: 'COMBAT', event: 'Attacca il gruppo.' },
                { name: 'Contagio', type: 'COMBAT', event: 'Attacca il gruppo.' },
                { name: 'Cassandra', type: 'FIRST_APPEARANCE', event: 'Comunica in sogno.' },
                { name: 'Tre scheletri', type: 'GENERIC', event: 'Assalgono il gruppo.' },
                { name: 'Tommy', type: 'COMBAT', event: 'Combatte.' },
            ],
            npc_dossier_updates: [
                { name: 'Cassandra', description: 'Figura apparsa per la prima volta in sogno.' },
            ],
            npc_locations: [
                { name: 'Helena', macro: 'Caelum', micro: 'Palazzo' },
                { name: 'Condanna', macro: 'Caelum', micro: 'Palazzo' },
                { name: 'Cassandra', macro: 'Caelum', micro: 'Palazzo' },
                { name: 'Tommy', macro: 'Caelum', micro: 'Palazzo' },
            ],
        }, ['Tommy']);

        expect(output.present_npcs).toEqual(['Helena', 'Condanna', 'Contagio']);
        expect(output.npc_locations.map((location: any) => location.name)).toEqual(['Helena', 'Condanna']);
        expect(output.npc_dossier_updates).toEqual([
            { name: 'Cassandra', description: 'Figura apparsa per la prima volta in sogno.' },
        ]);
    });

    it('states the creation and physical-presence boundary in the monolithic prompt', () => {
        const prompt = ANALYST_PROMPT('', '', 'Cassandra parla al gruppo in sogno.');

        expect(prompt).toContain('first appearance of a PROPER-NAMED NPC');
        expect(prompt).toContain('FIRST_APPEARANCE event and npc_dossier_updates');
        expect(prompt).toContain('NOT physically present');
        expect(prompt).toContain('hostile individual with a PROPER NAME');
        expect(prompt).toContain('generic creature type or anonymous group');
    });
});
