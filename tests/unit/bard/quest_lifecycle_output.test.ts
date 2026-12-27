jest.mock('../../../src/db', () => ({
    normalizeQuestStatus: (value: unknown) =>
        ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED'].includes(String(value)) ? value : null,
    normalizeQuestType: (value: unknown) =>
        ['MAJOR', 'MINOR'].includes(String(value)) ? value : null,
    QuestStatus: {
        OPEN: 'OPEN',
        IN_PROGRESS: 'IN_PROGRESS',
        COMPLETED: 'COMPLETED',
        FAILED: 'FAILED',
    },
    questRepository: {
        getOpenQuests: jest.fn().mockReturnValue([]),
        listAllQuests: jest.fn().mockReturnValue([]),
    },
}));

import {
    normalizeLifecycleFallbackOutput,
    normalizeLifecycleOutput,
    QuestLifecycleOutputError,
    validateLifecycleOutput,
} from '../../../src/bard/agent/questLifecycle';
import { questRepository } from '../../../src/db';

describe('quest lifecycle output boundary', () => {
    it('keeps a complete HIGH CREATE decision', () => {
        expect(normalizeLifecycleOutput(1, {
            decisions: [{
                id: '',
                title: "Convocazione dall'imperatore",
                current_status: 'OPEN',
                proposed_status: 'IN_PROGRESS',
                description: "L'imperatore convoca il gruppo.",
                type: 'MAJOR',
                evidence: 'Il gruppo accetta e pianifica di presentarsi a palazzo.',
                confidence: 'HIGH',
                action: 'CREATE',
            }],
        })).toEqual({
            decisions: [{
                title: "Convocazione dall'imperatore",
                proposed_status: 'IN_PROGRESS',
                description: "L'imperatore convoca il gruppo.",
                type: 'MAJOR',
                evidence: 'Il gruppo accetta e pianifica di presentarsi a palazzo.',
                confidence: 'HIGH',
                action: 'CREATE',
            }],
        });
    });

    it('fails loudly on the exact incomplete CREATE shape observed in S1', () => {
        const malformed = {
            decisions: [{
                id: '',
                title: "Convocazione dall'imperatore",
                current_status: 'OPEN',
                proposed_status: 'IN_PROGRESS',
                action: 'CREATE',
                confidence: 'HIGH',
                evidence: 'Il gruppo accetta la convocazione.',
            }],
        };

        expect(() => normalizeLifecycleOutput(1, malformed)).toThrow(QuestLifecycleOutputError);
        expect(() => normalizeLifecycleOutput(1, malformed)).toThrow('decisions[0].description');
        expect(() => normalizeLifecycleOutput(1, malformed)).toThrow('decisions[0].type');
    });

    it('distinguishes a valid empty audit from a malformed payload', () => {
        expect(normalizeLifecycleOutput(1, { decisions: [] })).toEqual({ decisions: [] });
        expect(() => normalizeLifecycleOutput(1, {})).toThrow('campo richiesto mancante: decisions');
        expect(() => normalizeLifecycleOutput(1, null)).toThrow('la risposta non è un oggetto JSON');
    });

    it('returns a retry issue when a first-session candidate uses an empty existing-quest id', () => {
        const wrongAction = {
            decisions: [{
                id: '',
                title: "Convocazione dall'imperatore",
                current_status: 'OPEN',
                proposed_status: 'IN_PROGRESS',
                description: "L'imperatore convoca il gruppo.",
                type: 'MAJOR',
                evidence: 'Il gruppo accetta e pianifica di presentarsi a palazzo.',
                confidence: 'HIGH',
                action: 'NO_CHANGE',
            }],
        };

        expect(validateLifecycleOutput(1, wrongAction)).toEqual([
            'decisions[0].id non identifica una quest aperta: (vuoto)',
        ]);
        expect(validateLifecycleOutput(1, {
            ...wrongAction,
            decisions: [{ ...wrongAction.decisions[0], action: 'CREATE' }],
        })).toEqual([]);
    });

    it('repairs the single-root NO_CHANGE shape from the non-agentic fallback', () => {
        (questRepository.getOpenQuests as jest.Mock).mockReturnValue([{
            short_id: 'u7spc',
            title: 'Invito Imperiale / Indagine a Caelum',
            status: 'IN_PROGRESS',
            type: 'MAJOR',
            description: 'Indagare sulla crisi delle province.',
        }]);

        expect(normalizeLifecycleFallbackOutput(1, {
            id: 'u7spc',
            action: 'NO_CHANGE',
            proposed_status: 'IN_PROGRESS',
            confidence: 'MEDIUM',
            evidence: 'Nessuna evoluzione significativa in questa sessione.',
        })).toEqual({
            decisions: [{
                id: 'u7spc',
                title: 'Invito Imperiale / Indagine a Caelum',
                current_status: 'IN_PROGRESS',
                proposed_status: 'IN_PROGRESS',
                description: 'Indagare sulla crisi delle province.',
                type: 'MAJOR',
                evidence: 'Nessuna evoluzione significativa in questa sessione.',
                confidence: 'MEDIUM',
                action: 'NO_CHANGE',
            }],
        });
    });
});
