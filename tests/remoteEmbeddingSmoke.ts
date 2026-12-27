import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Manual integration smoke: run only against a writable copy of a production snapshot.
if (!process.env.DB_PATH || ![tmpdir(), '/private/tmp', '/tmp'].some((root) =>
    resolve(process.env.DB_PATH!).startsWith(resolve(root) + '/'))) {
    throw new Error('DB_PATH must point to a temporary SQLite copy');
}
process.env.NODE_ENV = 'test';
process.env.DISABLE_REDIS = 'true';
process.env.EMBEDDINGS_FORCE_CPU = 'true';
process.env.DISCORD_BOT_TOKEN = 'remote-embedding-smoke';

async function main() {
    const { db, campaignRepository } = await import('../src/db');
    const { tenantAiSettingsRepository } = await import('../src/db/repositories/TenantAiSettingsRepository');
    const { resolveEmbedding, tenantOllamaUrl } = await import('../src/bard/ai/embeddings');
    const { scopeForCampaign } = await import('../src/bard/ai/scope');
    const { EntityCrudService } = await import('../src/api/campaigns/crud/entity-crud.service');
    const { searchKnowledge } = await import('../src/bard/rag/search');

    const configured = tenantAiSettingsRepository.listScopeIds('guild').map((id) => ({
        id, settings: tenantAiSettingsRepository.get('guild', id)?.settings as Record<string, any> | undefined,
    }));
    const withMachine = configured.filter(({ settings }) =>
        settings?.remoteMachine?.url || settings?.transcription?.remote?.url);
    if (withMachine.length !== 1) throw new Error(`Expected one configured table PC, found ${withMachine.length}`);
    const { id: guildId, settings } = withMachine[0];
    const machineUrl = settings?.remoteMachine?.url ?? settings?.transcription?.remote?.url;

    // Existing campaigns are pinned to Gemini. A fresh campaign on the copy keeps
    // the local model in its own vector space; no cloud call is possible here.
    const campaignId = campaignRepository.createCampaign(guildId, 'Local embedding smoke ' + Date.now());
    tenantAiSettingsRepository.put('guild', guildId, {
        ...settings,
        ollama: { ...(settings?.ollama ?? {}), remoteUrl: `${machineUrl.replace(/\/+$/, '')}/ollama/v1` },
        embedding: { provider: 'ollama', model: 'qwen3-embedding:0.6b' },
    });
    const scope = scopeForCampaign(campaignId);
    const model = await resolveEmbedding(scope);
    if (model.provider !== 'ollama' || model.model !== 'qwen3-embedding:0.6b'
        || !tenantOllamaUrl(scope)?.startsWith(machineUrl)) {
        throw new Error('Refusing to call a non-local embedding provider');
    }

    const crud = new EntityCrudService();
    const name = 'Synthetic bridge keeper ' + campaignId;
    const created = await crud.create('npcs', campaignId, {
        name, description: 'Keeps the copper lantern at the bridge.',
    });
    const snapshot = () => db.prepare(`
        SELECT content, embedding_model, vector_dimension
        FROM knowledge_fragments WHERE campaign_id = ? AND card_kind = 'DOSSIER_UPDATE'
    `).all(campaignId) as Array<{ content: string; embedding_model: string; vector_dimension: number }>;

    const first = snapshot();
    if (first.length !== 1 || first[0].embedding_model !== model.model || first[0].vector_dimension !== 1024) {
        throw new Error('The created entity has no valid local RAG card');
    }
    const found = await searchKnowledge(campaignId, name + ' copper lantern', 3);
    if (!found.some((item) => item.includes('copper lantern'))) throw new Error('RAG search missed the new card');

    await crud.update('npcs', campaignId, String(created.short_id), {
        description: 'Keeps the silver lantern at the bridge.',
    });
    const revised = snapshot();
    if (revised.length !== 1 || !revised[0].content.split('SNAPSHOT TIMELINE')[0].includes('silver lantern')) {
        throw new Error('The updated RAG card does not reflect the current entity');
    }

    crud.remove('npcs', campaignId, String(created.short_id));
    if (snapshot().length !== 0 || (await searchKnowledge(campaignId, name, 3)).length !== 0) {
        throw new Error('Deleted entity is still retrievable from RAG');
    }
    console.log('Remote PC embedding and RAG CRUD smoke passed (1024 dimensions, search, update, delete).');
    db.close();
}

void main().catch((error) => { console.error(error); process.exit(1); });
