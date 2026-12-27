import { campaignRepository, sessionRepository } from '../../../src/db';
import { summaryCheckpointHash } from '../../../src/bard/summary/checkpoints';

describe('session summary checkpoints', () => {
    const sessionId = `summary-checkpoint-${Date.now()}`;

    beforeAll(() => {
        const campaignId = campaignRepository.createCampaign(
            'summary-checkpoint-guild',
            'Summary checkpoint campaign',
        );
        sessionRepository.createSession(sessionId, 'summary-checkpoint-guild', campaignId);
    });

    afterAll(() => {
        sessionRepository.clearSessionSummaryCheckpoints(sessionId);
    });

    it('keeps Analyst and Writer results separate for the same act', () => {
        const analystHash = summaryCheckpointHash(['analyst', 'gemini', 'gemini-3.7-flash', 'part one']);
        const writerHash = summaryCheckpointHash(['writer', 'openai', 'gpt-5.6-sol', 'part one']);

        sessionRepository.saveSessionSummaryCheckpoint(
            sessionId, 1, 'analyst', analystHash, { data: { log: ['fact'] }, tokens: { input: 10 } },
        );
        sessionRepository.saveSessionSummaryCheckpoint(
            sessionId, 1, 'writer', writerHash, { parsed: { narrative: 'story' }, tokens: { input: 20 } },
        );

        expect(sessionRepository.getSessionSummaryCheckpoint(sessionId, 1, 'analyst', analystHash))
            .toEqual({ data: { log: ['fact'] }, tokens: { input: 10 } });
        expect(sessionRepository.getSessionSummaryCheckpoint(sessionId, 1, 'writer', writerHash))
            .toEqual({ parsed: { narrative: 'story' }, tokens: { input: 20 } });
    });

    it('invalidates a role when its model or prompt hash changes', () => {
        const oldHash = summaryCheckpointHash(['writer', 'gemini-3.7-flash', 'old prompt']);
        const newHash = summaryCheckpointHash(['writer', 'gpt-5.6-sol', 'new prompt']);
        sessionRepository.saveSessionSummaryCheckpoint(sessionId, 2, 'writer', oldHash, { parsed: 'old' });
        sessionRepository.saveSessionSummaryCheckpoint(sessionId, 2, 'writer', newHash, { parsed: 'new' });

        expect(sessionRepository.getSessionSummaryCheckpoint(sessionId, 2, 'writer', oldHash)).toBeNull();
        expect(sessionRepository.getSessionSummaryCheckpoint(sessionId, 2, 'writer', newHash))
            .toEqual({ parsed: 'new' });
    });
});
