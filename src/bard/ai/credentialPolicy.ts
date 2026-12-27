import type { AIProvider } from '../../config';

export interface ProviderCredentialPolicy {
    readonly secretKey: string | null;
    readonly probeModel: string;
    readonly generationTransport: 'compatible' | 'gemini-native' | 'anthropic-native';
    readonly defaultEmbeddingModel?: string;
    readonly batchTranscription?: boolean;
}

/** Provider metadata; operator overrides never leak into rotation or admission logic. */
export const PROVIDER_CREDENTIAL_POLICIES: Record<AIProvider, ProviderCredentialPolicy> = {
    openai: { secretKey: 'openai.apiKey', probeModel: process.env.AI_PROBE_MODEL_OPENAI || 'gpt-5.4-nano', generationTransport: 'compatible', defaultEmbeddingModel: 'text-embedding-3-small' },
    gemini: { secretKey: 'gemini.apiKey', probeModel: process.env.AI_PROBE_MODEL_GEMINI || 'gemini-3.1-flash-lite', generationTransport: 'gemini-native', defaultEmbeddingModel: 'gemini-embedding-001', batchTranscription: true },
    anthropic: { secretKey: 'anthropic.apiKey', probeModel: process.env.AI_PROBE_MODEL_ANTHROPIC || 'claude-haiku-4-5', generationTransport: 'anthropic-native' },
    // Local embedding recommendation lives in ai.config.json; keeping a second
    // default here is how the old Nomic hard-code drifted from the setup UI.
    ollama: { secretKey: null, probeModel: process.env.AI_PROBE_MODEL_OLLAMA || 'qwen3:8b', generationTransport: 'compatible' },
};
