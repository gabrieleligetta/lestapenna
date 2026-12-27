import type { AIProvider } from '../../config';

export type EmbeddingInputKind = 'document' | 'query';

export interface EmbeddingModelProfile {
    provider: AIProvider;
    model: string;
    dimension: number;
    usdPerMillionTokens: number;
    maxInputTokens: number;
    localPriority?: number;
    aliases?: readonly string[];
    format(input: string, kind: EmbeddingInputKind): string;
}

const unchanged = (input: string): string => input;
const qwenRetrievalTask = 'Given a tabletop role-playing campaign query, retrieve relevant campaign memories and entity records';

/** The prompt convention is part of a vector space, not presentation text. */
export const EMBEDDING_MODELS: Record<string, EmbeddingModelProfile> = {
    'qwen3-embedding:0.6b': {
        provider: 'ollama', model: 'qwen3-embedding:0.6b', dimension: 1024,
        usdPerMillionTokens: 0, maxInputTokens: 32_768, localPriority: 100,
        format: (input, kind) => kind === 'query'
            ? `Instruct: ${qwenRetrievalTask}\nQuery: ${input}`
            : input,
    },
    embeddinggemma: {
        provider: 'ollama', model: 'embeddinggemma', dimension: 768,
        usdPerMillionTokens: 0, maxInputTokens: 2_048, localPriority: 90,
        format: (input, kind) => kind === 'query'
            ? `task: search result | query: ${input}`
            : `title: none | text: ${input}`,
    },
    'nomic-embed-text-v2-moe': {
        provider: 'ollama', model: 'nomic-embed-text-v2-moe', dimension: 768,
        usdPerMillionTokens: 0, maxInputTokens: 512, localPriority: 80,
        format: (input, kind) => `${kind === 'query' ? 'search_query' : 'search_document'}: ${input}`,
    },
    // Preserve raw input for existing pins. Retrofitting prefixes would mix spaces.
    'nomic-embed-text': {
        provider: 'ollama', model: 'nomic-embed-text', dimension: 768,
        usdPerMillionTokens: 0, maxInputTokens: 8_192, localPriority: 20, format: unchanged,
    },
    'mxbai-embed-large': {
        provider: 'ollama', model: 'mxbai-embed-large', dimension: 1024,
        usdPerMillionTokens: 0, maxInputTokens: 512, localPriority: 10, format: unchanged,
    },
    'text-embedding-3-small': {
        provider: 'openai', model: 'text-embedding-3-small', dimension: 1536,
        usdPerMillionTokens: 0.02, maxInputTokens: 8_191, format: unchanged,
    },
    'text-embedding-3-large': {
        provider: 'openai', model: 'text-embedding-3-large', dimension: 3072,
        usdPerMillionTokens: 0.13, maxInputTokens: 8_191, format: unchanged,
    },
    'gemini-embedding-001': {
        provider: 'gemini', model: 'gemini-embedding-001', dimension: 3072,
        usdPerMillionTokens: 0.15, maxInputTokens: 2_048, format: unchanged,
    },
};

export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'qwen3-embedding:0.6b';

export function embeddingProfile(model: string): EmbeddingModelProfile | null {
    const normalized = model.endsWith(':latest') ? model.slice(0, -':latest'.length) : model;
    return EMBEDDING_MODELS[normalized] ?? null;
}
