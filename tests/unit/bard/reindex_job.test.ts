/**
 * Reindexing as a job with a state.
 *
 * It used to run inside the HTTP request that asked for it: the only record of
 * a pass was the browser tab it started from, a reload showed nothing, and a
 * second click started a second pass over the same fragments. Worse, the pin is
 * written *before* the work — so from outside "running" and "finished" looked
 * exactly the same.
 */

jest.mock('../../../src/bard/llm/embeddings', () => ({ embedTexts: jest.fn() }));
jest.mock('../../../src/bard/ai/embeddingRuntime', () => ({
    ensureLocalEmbeddingModel: jest.fn().mockResolvedValue('already-installed'),
    LocalEmbeddingInstallError: class extends Error {},
}));

import { ConflictException } from '@nestjs/common';
import { wipeDatabase } from '../../../src/db/maintenance';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { db, knowledgeRepository } from '../../../src/db';
import { campaignEmbeddingModel, pinEmbeddingModel } from '../../../src/bard/ai/embeddings';
import { clearScopeCache } from '../../../src/bard/ai/scope';
import { reindexCampaign } from '../../../src/bard/rag/reindex';
import { embedTexts } from '../../../src/bard/llm/embeddings';
import { EmbeddingReindexService } from '../../../src/api/aiSettings/embeddingReindex.service';

const GUILD = 'gilda-reindex';
const TARGET = 'qwen3-embedding:0.6b';
const embed = embedTexts as jest.MockedFunction<typeof embedTexts>;

let campaignId: number;

function insertFragments(count: number, model: string): void {
    const insert = db.prepare(`
        INSERT INTO knowledge_fragments (campaign_id, content, embedding, embedding_model, vector_dimension)
        VALUES (?, ?, ?, ?, ?)
    `);
    for (let index = 0; index < count; index++) {
        insert.run(campaignId, `frammento ${index}`, Buffer.from(Float32Array.from([0.1, 0.2]).buffer), model, 768);
    }
}

beforeEach(() => {
    wipeDatabase();
    clearScopeCache();
    embed.mockReset();
    campaignId = campaignRepository.createCampaign(GUILD, 'Campagna');
    tenantAiSettingsRepository.put('guild', GUILD, {
        ollama: { remoteUrl: 'http://pc-del-tavolo:11434/v1' },
    }, 'tester');
    pinEmbeddingModel(campaignId, 'nomic-embed-text', 768);
});

describe('a pass that stops halfway', () => {
    it('keeps the batches it already wrote, and the next pass only does the rest', async () => {
        insertFragments(40, 'nomic-embed-text');   // two batches of 32 + 8
        embed
            .mockImplementationOnce(async (texts: string[]) => texts.map(() => new Array(1024).fill(0.5)))
            .mockImplementationOnce(async () => { throw new Error('il PC del tavolo si è spento'); });

        await expect(reindexCampaign(campaignId, TARGET)).rejects.toThrow('si è spento');

        // The first batch is not thrown away, and the campaign stays on the model
        // that can read it: going back would hide the larger half of the memory.
        expect(campaignEmbeddingModel(campaignId)).toBe(TARGET);
        expect(knowledgeRepository.getFragmentsNotOnModel(campaignId, TARGET)).toHaveLength(8);

        embed.mockImplementation(async (texts: string[]) => texts.map(() => new Array(1024).fill(0.5)));
        const second = await reindexCampaign(campaignId, TARGET);

        // Eight, not forty: a retry resumes rather than paying again for the
        // fragments the first pass already converted.
        expect(second.reindexed).toBe(8);
        expect(knowledgeRepository.getFragmentsNotOnModel(campaignId, TARGET)).toHaveLength(0);
    });

    it('rolls the pin back when nothing at all was written', async () => {
        insertFragments(3, 'nomic-embed-text');
        embed.mockImplementation(async () => { throw new Error('irraggiungibile'); });

        await expect(reindexCampaign(campaignId, TARGET)).rejects.toThrow('irraggiungibile');

        expect(campaignEmbeddingModel(campaignId)).toBe('nomic-embed-text');
    });
});

it('reports how far it has got, while it is getting there', async () => {
    insertFragments(40, 'nomic-embed-text');
    embed.mockImplementation(async (texts: string[]) => texts.map(() => new Array(1024).fill(0.5)));
    const seen: Array<{ done: number; total: number }> = [];

    await reindexCampaign(campaignId, TARGET, progress => seen.push({ done: progress.done, total: progress.total }));

    expect(seen).toEqual([{ done: 32, total: 40 }, { done: 40, total: 40 }]);
});

describe('one pass per campaign', () => {
    const service = new EmbeddingReindexService();

    it('refuses a second one while the first is still in flight', () => {
        service.enqueue(GUILD, campaignId, TARGET, 'tester');

        expect(() => service.enqueue(GUILD, campaignId, TARGET, 'tester')).toThrow(ConflictException);
    });

    it('records the model and the guild, so the pass survives the request', () => {
        const job = service.enqueue(GUILD, campaignId, TARGET, 'tester');

        const stored = aiJobRepository.getById(job.id)!;
        expect(stored.kind).toBe('embedding-reindex');
        expect(stored.status).toBe('queued');
        expect(JSON.parse(stored.params_json)).toEqual({ model: TARGET, guildId: GUILD });
    });
});
