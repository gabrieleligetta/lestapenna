/**
 * The domain update resumes at the piece that failed.
 *
 * It was one checkpoint: a failure near the end of a chain of paid calls and
 * append-only history rows, then a resume, bought the chain again and wrote the
 * history twice. Each piece now checkpoints itself — during the live
 * finalization only; $rebuild re-applies on purpose.
 */
import { db, campaignRepository, sessionRepository } from '../../../src/db';
import { IngestionService } from '../../../src/publisher/services/IngestionService';
import { currentRagStaging, stagedRagDocuments, stageRagDocument } from '../../../src/bard/rag/staging';

describe('domain update sub-steps', () => {
    const guildId = `substeps-guild-${process.pid}`;
    let campaignId: number;
    let sessionId: string;
    let counter = 0;
    let service: IngestionService;
    let factions: jest.SpyInstance;
    let monsters: jest.SpyInstance;
    let artifacts: jest.SpyInstance;
    const result = { faction_updates: [{ name: 'Gilda' }], monsters: [], artifacts: [{ name: 'Bastone' }] };

    beforeAll(() => {
        campaignId = campaignRepository.createCampaign(guildId, 'Sub-steps');
    });

    beforeEach(() => {
        sessionId = `substeps-session-${process.pid}-${counter++}`;
        sessionRepository.createSession(sessionId, guildId, campaignId);
        service = new IngestionService();
        const proto = IngestionService.prototype as any;
        factions = jest.spyOn(proto, 'processFactionUpdates').mockImplementation(async () => {
            // A staged RAG document, as the real pieces write: it must survive the resume.
            if (currentRagStaging()) stageRagDocument({
                campaignId, pipelineSessionId: sessionId, targetSessionId: sessionId, kind: 'session',
                content: 'the guild moved', startTimestamp: 1, macro: null, micro: null, npcs: [], entityRefs: [],
            });
        });
        monsters = jest.spyOn(proto, 'processMonsters').mockResolvedValue(undefined);
        artifacts = jest.spyOn(proto, 'processArtifacts');
        jest.spyOn(proto, 'processNpcLastSeenLocations').mockResolvedValue(undefined);
        jest.spyOn(proto, 'syncDirtyEntities').mockResolvedValue(undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    afterAll(() => {
        db.prepare('DELETE FROM rag_sync_staging WHERE campaign_id = ?').run(campaignId);
        db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    });

    it('resumes at the piece that failed, keeping what the finished pieces staged', async () => {
        artifacts.mockRejectedValueOnce(new Error('provider 503')).mockResolvedValue(undefined);

        await expect(service.processBatchEventsForFinalization(campaignId, sessionId, result)).rejects.toThrow('provider 503');
        await service.processBatchEventsForFinalization(campaignId, sessionId, result);

        expect(factions).toHaveBeenCalledTimes(1);
        expect(monsters).toHaveBeenCalledTimes(1);
        expect(artifacts).toHaveBeenCalledTimes(2);
        expect(stagedRagDocuments(sessionId).map(doc => doc.content)).toEqual(['the guild moved']);
    });

    it('re-applies everything outside the finalization ($rebuild)', async () => {
        artifacts.mockResolvedValue(undefined);

        await service.processBatchEventsForFinalization(campaignId, sessionId, result);
        await service.processBatchEvents(campaignId, sessionId, result, undefined, true);

        expect(factions).toHaveBeenCalledTimes(2);
    });
});
