import { loadAiConfig, type AIProvider } from '../../config';
import { db } from '../../db/client';
import { resolveCredentials } from './credentials';
import { stripV1Suffix } from './resolver';
import { tenantAiSettingsRepository } from '../../db/repositories/TenantAiSettingsRepository';
import type { TenantAiSettings } from './resolver';
import type { AiScope, ResolvedCredentials } from './types';
import { PROVIDER_CREDENTIAL_POLICIES } from './credentialPolicy';
import {
    DEFAULT_LOCAL_EMBEDDING_MODEL,
    EMBEDDING_MODELS,
    embeddingProfile,
    type EmbeddingModelProfile,
} from './embeddingCatalog';

/**
 * Which model this campaign turns text into vectors with.
 *
 * It is the one choice in the pipeline that **cannot be changed without
 * consequences**. `knowledge_fragments.embedding_model` is already a search
 * filter, so changing model corrupts nothing: it simply makes every already
 * computed vector invisible. The RAG stops remembering, and tells nobody.
 *
 * That is why the model **is pinned to the campaign at the first indexing** and
 * stays there. Changing it is an explicit action that reindexes, not a default
 * that drifts because the guild's configuration changed in the meantime.
 *
 * The default for a new campaign, in order:
 *
 *  1. **The Ollama on the table's PC**, if it has configured one for
 *     transcription: it is their own hardware, and embeddings cost nothing there.
 *  2. **Their cloud key**, otherwise. It really does cost very little — a
 *     fragment is around 200 tokens, and a hundred-session campaign stays under
 *     a cent — but it is their money and it should be said.
 *
 * There is no instance Ollama node: everyone's embeddings on the operator's
 * hardware is the same thing as whisper.cpp on the server, removed in phase 0
 * for the same reason.
 */

export type EmbeddingModelInfo = EmbeddingModelProfile;
export { DEFAULT_LOCAL_EMBEDDING_MODEL, EMBEDDING_MODELS, embeddingProfile };

/** The cloud model to offer to whoever has that provider's key. */

export interface ResolvedEmbedding extends EmbeddingModelInfo {
    creds: ResolvedCredentials;
    /** True when the model was already pinned to the campaign. */
    pinned: boolean;
}

export class EmbeddingNotConfiguredError extends Error {
    readonly code = 'EMBEDDING_NOT_CONFIGURED';
    constructor(readonly scope: AiScope) {
        super(
            'No usable embedding model for this campaign: it needs an Ollama ' +
            'reachable on the table\'s PC, or an OpenAI or Gemini key.',
        );
        this.name = 'EmbeddingNotConfiguredError';
    }
}

interface CampaignEmbeddingRow {
    embedding_model: string | null;
    embedding_dimension: number | null;
}

function configuredLocalDefault(): EmbeddingModelProfile {
    const configured = embeddingProfile(loadAiConfig().embedding.recommendedLocalModel);
    return configured?.provider === 'ollama'
        ? configured
        : EMBEDDING_MODELS[DEFAULT_LOCAL_EMBEDDING_MODEL];
}

function pinnedFor(campaignId: number): CampaignEmbeddingRow | undefined {
    return db.prepare('SELECT embedding_model, embedding_dimension FROM campaigns WHERE id = ?')
        .get(campaignId) as CampaignEmbeddingRow | undefined;
}

export { tenantOllamaUrl } from './transcription';
import { tenantOllamaUrl } from './transcription';

/**
 * Resolves the campaign's embedding model.
 *
 * `probeOllama` remains in the public options for compatibility. Availability
 * is deliberately no longer part of model choice: a configured sleeping PC is
 * still the chosen PC, and the final RAG step wakes it or parks for retry.
 */
export async function resolveEmbedding(
    scope: AiScope,
    options: { probeOllama?: boolean } = {},
): Promise<ResolvedEmbedding> {
    void options;
    const pinned = scope.campaignId ? pinnedFor(scope.campaignId) : undefined;

    // The already pinned model wins over everything: changing it here would mean
    // making the campaign's memory invisible without anyone having asked for
    // that.
    if (pinned?.embedding_model) {
        const info = embeddingProfile(pinned.embedding_model) ?? {
            provider: 'ollama' as AIProvider,
            model: pinned.embedding_model,
            dimension: pinned.embedding_dimension ?? 0,
            usdPerMillionTokens: 0,
            maxInputTokens: 0,
            format: (input: string) => input,
        };
        return { ...info, creds: credsFor(info.provider, scope), pinned: true };
    }

    const chosen = await chooseDefault(scope);
    if (!chosen) throw new EmbeddingNotConfiguredError(scope);
    return { ...chosen, creds: credsFor(chosen.provider, scope), pinned: false };
}

async function chooseDefault(scope: AiScope): Promise<EmbeddingModelInfo | null> {
    const serverPreference = tenantAiSettingsRepository
        .get<TenantAiSettings>('guild', scope.guildId)?.settings?.embedding;
    if (serverPreference) {
        const preferred = embeddingProfile(serverPreference.model);
        if (preferred?.provider === serverPreference.provider) {
            if (preferred.provider !== 'ollama') {
                if (resolveCredentials(preferred.provider, scope).source !== 'none') return preferred;
            }
            const preferredUrl = tenantOllamaUrl(scope);
            if (preferredUrl) return preferred;
        }
    }
    return recommendEmbedding(scope);
}

/**
 * Recommendation shown during server setup when no explicit default exists.
 * A configured table PC wins even while asleep; otherwise use the embedding
 * family belonging to a cloud key the table actually owns.
 */
export function recommendEmbedding(scope: AiScope): EmbeddingModelInfo | null {
    const ollamaUrl = tenantOllamaUrl(scope);
    // A configured PC remains the choice while it is asleep. RAG_SYNCED owns
    // waking it and installing the model; silently falling through here would
    // move a new campaign onto a paid and incompatible vector space.
    if (ollamaUrl) {
        return configuredLocalDefault();
    }
    return chooseCloudDefault(scope);
}

/** The cloud model of whichever key the table actually has. */
function chooseCloudDefault(scope: AiScope): EmbeddingModelInfo | null {
    for (const provider of Object.keys(PROVIDER_CREDENTIAL_POLICIES) as AIProvider[]) {
        const policy = PROVIDER_CREDENTIAL_POLICIES[provider];
        if (policy.secretKey && policy.defaultEmbeddingModel && resolveCredentials(provider, scope).source !== 'none') {
            return EMBEDDING_MODELS[policy.defaultEmbeddingModel];
        }
    }
    return null;
}

/**
 * Which model this scope indexes with, for a page that only wants to say so, or
 * `null` when nobody has decided yet.
 *
 * Two ways of getting this wrong have already shipped, and the signature is what
 * keeps both out.
 *
 * The first was answering through the generic per-phase resolver, which reads
 * `ai.config.json` and therefore always said «Ollama · nomic-embed-text» — free,
 * on your own hardware — to tables whose indexing was in fact billed to Gemini.
 * Embedding does not come from there: it lives in `campaigns.embedding_model`.
 *
 * The second was answering anyway when there is no pin, by replaying
 * `chooseDefault` — which on the guild settings page, with no campaign in scope,
 * means guessing what a hypothetical new campaign would pick and printing it in a
 * column headed «model in use». A table holding both keys was shown OpenAI purely
 * because `chooseCloudDefault` iterates that array first, while the cost panel on
 * the same page named the model actually pinned. Two different models, one
 * screen.
 *
 * So: **the pin or nothing**. Before the first indexing there is no answer, and a
 * caller with nothing to show should show nothing. What it must not do is fall
 * back onto the per-phase config, which is where the first bug came from.
 *
 * Synchronous on purpose: this is a settings page reading a column, not the
 * moment of indexing.
 */
export function describeEmbedding(scope: AiScope): EmbeddingModelInfo | null {
    const pinned = scope.campaignId ? pinnedFor(scope.campaignId) : undefined;
    if (!pinned?.embedding_model) return null;

    // A table may have pinned an Ollama model we carry no entry for: it is a
    // real answer about a real campaign, so it is described, not dropped.
    return embeddingProfile(pinned.embedding_model) ?? {
        provider: 'ollama',
        model: pinned.embedding_model,
        dimension: pinned.embedding_dimension ?? 0,
        usdPerMillionTokens: 0,
        maxInputTokens: 0,
        format: (input: string) => input,
    };
}

function credsFor(provider: AIProvider, scope: AiScope): ResolvedCredentials {
    const creds = resolveCredentials(provider, scope);
    if (provider === 'ollama') {
        creds.baseUrl = tenantOllamaUrl(scope) ?? creds.baseUrl;
    }
    return creds;
}

/**
 * The model this campaign indexed with, used to filter the search.
 *
 * Synchronous on purpose: search calls it on every question, and it must not
 * depend on a network probe. If the campaign has not indexed anything yet, the
 * value does not matter — there are no fragments to filter.
 */
export function campaignEmbeddingModel(campaignId: number): string {
    return pinnedFor(campaignId)?.embedding_model ?? configuredLocalDefault().model;
}

/** Pins the model to the campaign, at the first indexing or at a reindex. */
export function pinEmbeddingModel(campaignId: number, model: string, dimension: number): void {
    db.prepare('UPDATE campaigns SET embedding_model = ?, embedding_dimension = ? WHERE id = ?')
        .run(model, dimension, campaignId);
}

/** Records a human configuration decision; automatic pipeline pins never call this. */
export function confirmEmbeddingChoice(campaignId: number, actorUserId: string): void {
    db.prepare(`
        UPDATE campaigns
           SET embedding_confirmed_at = ?, embedding_confirmed_by = ?
         WHERE id = ? AND embedding_model IS NOT NULL
    `).run(Date.now(), actorUserId, campaignId);
}

/** What indexing that many characters would cost, on the given model. */
export function estimateEmbeddingCostUsd(model: string, totalChars: number): number | null {
    const info = embeddingProfile(model);
    if (!info) return null;
    // ~4 characters per token: the same approximation as the rest of the pipeline.
    return (totalChars / 4 / 1_000_000) * info.usdPerMillionTokens;
}

export { stripV1Suffix };
