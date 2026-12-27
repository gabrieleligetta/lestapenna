/**
 * A resumed finalization reads the summary kept on SUMMARY_READY instead of
 * rebuilding it, so a forced regeneration elsewhere ($rebuild, $reprocess) has
 * to replace that copy — or the resume would publish the one it superseded.
 */
const generateSummary = jest.fn();
jest.mock('../../../src/bard', () => ({
    prepareCleanText: () => '',
    generateSummary: (...args: unknown[]) => generateSummary(...args),
}));
jest.mock('../../../src/utils/normalize', () => ({ normalizeSummaryNames: async (_c: unknown, r: unknown) => r }));
jest.mock('../../../src/workers', () => ({ unloadTranscriptionModels: jest.fn() }));

import { db, campaignRepository, sessionRepository, sessionLifecycleRepository } from '../../../src/db';
import { PipelineService } from '../../../src/publisher/services/PipelineService';

describe('forced summary regeneration', () => {
    const guildId = `pipeline-result-${process.pid}`;
    const sessionId = `pipeline-result-session-${process.pid}`;
    let campaignId: number;

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Pipeline result');
        sessionRepository.createSession(sessionId, guildId, campaignId);
    });

    afterAll(() => {
        db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('replaces the result a resumed finalization would read', async () => {
        sessionLifecycleRepository.completeStep(sessionId, 'SUMMARY_READY', { result: { title: 'old' } });
        generateSummary.mockResolvedValue({ title: 'new' });

        await new PipelineService().generateSessionSummary(sessionId, campaignId, 'DM', { forceRegeneration: true });

        expect(sessionLifecycleRepository.getStep(sessionId, 'SUMMARY_READY')?.metadata).toEqual({ result: { title: 'new' } });
    });

    it('leaves it alone on an ordinary cached read', async () => {
        sessionLifecycleRepository.completeStep(sessionId, 'SUMMARY_READY', { result: { title: 'kept' } });
        generateSummary.mockResolvedValue({ title: 'cache' });

        await new PipelineService().generateSessionSummary(sessionId, campaignId);

        expect(sessionLifecycleRepository.getStep(sessionId, 'SUMMARY_READY')?.metadata).toEqual({ result: { title: 'kept' } });
    });
});
