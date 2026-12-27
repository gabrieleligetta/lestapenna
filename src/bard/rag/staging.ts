import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { db } from '../../db/client';
import { scopeColumns } from '../../db/cardKinds';

export interface StagedRagDocument {
    campaignId: number;
    pipelineSessionId: string;
    targetSessionId: string;
    kind: 'session' | 'snapshot';
    content: string;
    replaceHeader?: string;
    startTimestamp: number;
    macro: string | null;
    micro: string | null;
    npcs: string[];
    entityRefs: string[];
}

interface RagStagingContext {
    campaignId: number;
    pipelineSessionId: string;
}

const storage = new AsyncLocalStorage<RagStagingContext>();

export function currentRagStaging(): RagStagingContext | undefined {
    return storage.getStore();
}

export function runWithRagStaging<T>(
    campaignId: number,
    pipelineSessionId: string,
    action: () => Promise<T>,
): Promise<T> {
    return storage.run({ campaignId, pipelineSessionId }, action);
}

export function resetRagStaging(pipelineSessionId: string): void {
    db.prepare('DELETE FROM rag_sync_staging WHERE pipeline_session_id = ?').run(pipelineSessionId);
}

function sourceKey(document: StagedRagDocument): string {
    const stableIdentity = document.kind === 'snapshot'
        ? `${document.targetSessionId}\0${document.replaceHeader ?? ''}\0${document.entityRefs[0] ?? ''}`
        : `${document.targetSessionId}\0${document.content}`;
    return createHash('sha256').update(stableIdentity).digest('hex');
}

export function stageRagDocument(document: StagedRagDocument): void {
    const context = currentRagStaging();
    if (!context || context.campaignId !== document.campaignId) {
        throw new Error('RAG_STAGING_CONTEXT_MISSING');
    }
    db.prepare(`
        INSERT INTO rag_sync_staging (
            campaign_id, pipeline_session_id, target_session_id, target_card_kind, source_key,
            kind, content, replace_header, start_timestamp, macro_location,
            micro_location, associated_npcs, associated_entity_ids, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pipeline_session_id, source_key) DO UPDATE SET
            content = excluded.content,
            replace_header = excluded.replace_header,
            start_timestamp = excluded.start_timestamp,
            macro_location = excluded.macro_location,
            micro_location = excluded.micro_location,
            associated_npcs = excluded.associated_npcs,
            associated_entity_ids = excluded.associated_entity_ids,
            created_at = excluded.created_at,
            -- A vector belongs to the words it was computed from.
            embedding = CASE WHEN rag_sync_staging.content = excluded.content
                THEN rag_sync_staging.embedding ELSE NULL END,
            embedding_model = CASE WHEN rag_sync_staging.content = excluded.content
                THEN rag_sync_staging.embedding_model ELSE NULL END
    `).run(
        document.campaignId,
        context.pipelineSessionId,
        scopeColumns(document.targetSessionId).session_id,
        scopeColumns(document.targetSessionId).card_kind,
        sourceKey(document),
        document.kind,
        document.content,
        document.replaceHeader ?? null,
        document.startTimestamp,
        document.macro,
        document.micro,
        JSON.stringify(document.npcs),
        JSON.stringify(document.entityRefs),
        Date.now(),
    );
}

export interface StagedRagRow extends StagedRagDocument {
    id: number;
    /** Already computed by an earlier, interrupted flush — see `saveStagedEmbeddings`. */
    embedding?: number[];
    embeddingModel?: string;
}

export function stagedRagDocuments(pipelineSessionId: string): StagedRagRow[] {
    const rows = db.prepare(`
        SELECT id, campaign_id, pipeline_session_id, target_session_id, target_card_kind, kind,
               content, replace_header, start_timestamp, macro_location,
               micro_location, associated_npcs, associated_entity_ids, embedding, embedding_model
          FROM rag_sync_staging
         WHERE pipeline_session_id = ?
         ORDER BY id
    `).all(pipelineSessionId) as Array<Record<string, unknown>>;
    return rows.map(row => ({
        id: Number(row.id),
        campaignId: Number(row.campaign_id),
        pipelineSessionId: String(row.pipeline_session_id),
        // One target either way: the repository routes it back to the right column.
        targetSessionId: String(row.target_session_id ?? row.target_card_kind),
        kind: row.kind as 'session' | 'snapshot',
        content: String(row.content),
        replaceHeader: row.replace_header ? String(row.replace_header) : undefined,
        startTimestamp: Number(row.start_timestamp),
        macro: row.macro_location ? String(row.macro_location) : null,
        micro: row.micro_location ? String(row.micro_location) : null,
        npcs: JSON.parse(String(row.associated_npcs)) as string[],
        entityRefs: JSON.parse(String(row.associated_entity_ids)) as string[],
        ...(row.embedding ? {
            embedding: Array.from(new Float32Array(
                (row.embedding as Buffer).buffer,
                (row.embedding as Buffer).byteOffset,
                (row.embedding as Buffer).byteLength / 4,
            )),
            embeddingModel: String(row.embedding_model),
        } : {}),
    }));
}

/**
 * Keeps a batch of vectors the moment it is paid for, in the same Float32
 * layout `knowledge_fragments` uses.
 */
export function saveStagedEmbeddings(model: string, rows: Array<{ id: number; embedding: number[] }>): void {
    const update = db.prepare('UPDATE rag_sync_staging SET embedding = ?, embedding_model = ? WHERE id = ?');
    db.transaction(() => {
        for (const row of rows) {
            update.run(Buffer.from(Float32Array.from(row.embedding).buffer), model, row.id);
        }
    })();
}
