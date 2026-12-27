import { loadAiConfig } from '../../config';
import { knowledgeRepository } from '../../db/repositories/KnowledgeRepository';
import { resolveEmbedding, pinEmbeddingModel } from '../ai/embeddings';
import { ensureLocalEmbeddingModel, unloadLocalModelsForEmbedding } from '../ai/embeddingRuntime';
import { scopeForCampaign } from '../ai/scope';
import { embedTexts } from '../llm/embeddings';
import { saveStagedEmbeddings, stagedRagDocuments } from './staging';

function configuredBatchSize(provider: string): number {
    const config = loadAiConfig();
    const explicit = config.embedding?.batchSize?.[provider as keyof typeof config.embedding.batchSize];
    return Math.max(1, explicit ?? config.concurrency[provider as keyof typeof config.concurrency] ?? 16);
}

/** Embeds and atomically applies the durable outbox created by finalization. */
export async function flushRagStaging(campaignId: number, pipelineSessionId: string): Promise<number> {
    const documents = stagedRagDocuments(pipelineSessionId);
    if (documents.length === 0) return 0;
    if (documents.some(document => document.campaignId !== campaignId)) {
        throw new Error('RAG_STAGING_CAMPAIGN_MISMATCH');
    }

    const scope = scopeForCampaign(campaignId);
    const resolved = await resolveEmbedding(scope);
    // Only what an earlier, interrupted flush did not already pay for.
    const missing = documents.filter(document => !document.embedding
        || document.embeddingModel !== resolved.model
        || (resolved.dimension > 0 && document.embedding.length !== resolved.dimension));
    if (missing.length > 0 && resolved.provider === 'ollama') {
        if (!resolved.creds.baseUrl) throw new Error('OLLAMA_EMBEDDING_URL_MISSING');
        await ensureLocalEmbeddingModel(scope, resolved.creds.baseUrl, resolved.model);
        await unloadLocalModelsForEmbedding(scope, resolved.creds.baseUrl, resolved.model);
    }

    const batchSize = configuredBatchSize(resolved.provider);
    for (let start = 0; start < missing.length; start += batchSize) {
        const batch = missing.slice(start, start + batchSize);
        const embedded = await embedTexts(
            batch.map(document => document.content),
            scope,
            { kind: 'document', fallbackPerItem: false, execution: 'gpu' },
        );
        if (embedded.length !== batch.length) throw new Error('EMBEDDING_BATCH_INCOMPLETE');
        for (const vector of embedded) {
            if (!vector) throw new Error('EMBEDDING_BATCH_INCOMPLETE');
            if (resolved.dimension > 0 && vector.length !== resolved.dimension) {
                throw new Error(
                    `EMBEDDING_DIMENSION_MISMATCH: ${resolved.model} ha prodotto ${vector.length} ` +
                    `dimensioni invece di ${resolved.dimension}`,
                );
            }
        }
        // Kept as soon as it is paid for: a failure at a later batch no
        // longer buys this one again on the resume.
        saveStagedEmbeddings(resolved.model, batch.map((document, index) => ({ id: document.id, embedding: embedded[index]! })));
        batch.forEach((document, index) => {
            document.embedding = embedded[index]!;
            document.embeddingModel = resolved.model;
        });
    }

    if (!resolved.pinned) pinEmbeddingModel(campaignId, resolved.model, resolved.dimension);
    knowledgeRepository.applyStagedRagSync(
        pipelineSessionId,
        resolved.model,
        documents.map(document => ({ ...document, embedding: document.embedding! })),
    );
    console.log(`[RAG] ✅ ${documents.length} frammenti applicati in un unico sync (${resolved.model})`);
    return documents.length;
}
