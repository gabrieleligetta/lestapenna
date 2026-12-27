import { wipeDatabase } from '../../../src/db/maintenance';
import { db, campaignRepository, sessionRepository, knowledgeRepository } from '../../../src/db';
import {
    runWithRagStaging,
    stageRagDocument,
    stagedRagDocuments,
} from '../../../src/bard/rag/staging';

describe('durable RAG finalization outbox', () => {
    beforeEach(() => wipeDatabase());

    it('keeps prepared text out of search until one atomic apply', async () => {
        const campaignId = campaignRepository.createCampaign('rag-stage-guild', 'Staging');
        const sessionId = 'rag-stage-session';
        sessionRepository.createSession(sessionId, 'rag-stage-guild', campaignId);

        await runWithRagStaging(campaignId, sessionId, async () => {
            stageRagDocument({
                campaignId,
                pipelineSessionId: sessionId,
                targetSessionId: sessionId,
                kind: 'session',
                content: 'The party crossed the bridge.',
                startTimestamp: 10,
                macro: null,
                micro: 'Bridge',
                npcs: [],
                entityRefs: [],
            });
            stageRagDocument({
                campaignId,
                pipelineSessionId: sessionId,
                targetSessionId: 'DOSSIER_UPDATE',
                kind: 'snapshot',
                replaceHeader: '[[NPC_UPDATE: Mira]]',
                content: '[[NPC_UPDATE: Mira]]\nCURRENT STATE\nMira guards the bridge.',
                startTimestamp: 10,
                macro: null,
                micro: 'Bridge',
                npcs: ['Mira'],
                entityRefs: ['npc:1'],
            });
        });

        expect(db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments').get()).toEqual({ n: 0 });
        const staged = stagedRagDocuments(sessionId);
        expect(staged).toHaveLength(2);

        knowledgeRepository.applyStagedRagSync(
            sessionId,
            'qwen3-embedding:0.6b',
            staged.map((document, index) => ({ ...document, embedding: [index, index + 1] })),
        );

        expect(db.prepare('SELECT COUNT(*) AS n FROM knowledge_fragments').get()).toEqual({ n: 2 });
        expect(stagedRagDocuments(sessionId)).toEqual([]);
    });
});
