/**
 * The card's «current as of» stamp.
 *
 * One invariant matters more than the wording: the line goes AFTER the header.
 * `ingestEntitySnapshot` validates that the first line is the canonical
 * `[[...]]`, and `replaceEntityRagSnapshot` keys on it — a stamp inserted above
 * would make every card unidentifiable and unreplaceable at once.
 */
const getLatestSessionId = jest.fn();
const getExplicitSessionNumber = jest.fn();

jest.mock('../../../src/db', () => ({
    insertKnowledgeFragment: jest.fn(),
    findNpcByName: jest.fn(),
    createEntityRef: jest.fn(),
    getSessionCampaignId: jest.fn(),
    deleteSessionKnowledge: jest.fn(),
    getSessionStartTime: jest.fn(),
    getNpcIdByName: jest.fn(),
    getLatestSessionId: (...args: unknown[]) => getLatestSessionId(...args),
    getExplicitSessionNumber: (...args: unknown[]) => getExplicitSessionNumber(...args),
    knowledgeRepository: {},
    entityProfileRepository: {},
}));

import { datedCard } from '../../../src/bard/rag/ingest';

const CARD = '[[OFFICIAL RECORD: Gloxina]]\nROLE: spellcaster';

describe('datedCard', () => {
    beforeEach(() => jest.clearAllMocks());

    it('stamps the session under the header, never above it', () => {
        getLatestSessionId.mockReturnValue('a-session');
        getExplicitSessionNumber.mockReturnValue(19);

        const dated = datedCard(1, CARD);

        expect(dated.split('\n')[0]).toBe('[[OFFICIAL RECORD: Gloxina]]');
        expect(dated.split('\n')[1]).toBe('CURRENT AS OF SESSION #19');
        expect(dated).toContain('ROLE: spellcaster');
    });

    it('says nothing rather than guessing when the session has no number', () => {
        getLatestSessionId.mockReturnValue('a-session');
        getExplicitSessionNumber.mockReturnValue(null);
        expect(datedCard(1, CARD)).toBe(CARD);
    });

    it('says nothing on a campaign that has never recorded a session', () => {
        getLatestSessionId.mockReturnValue(null);
        expect(datedCard(1, CARD)).toBe(CARD);
    });
});
