import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { loadAiConfig, type AIProvider } from '../../config';
import { getPooled, poolCacheKey } from './clientPool';
import { secretVault } from '../../services/secretVault';
import { fetchWithoutDeadline } from './localTransport';
import type { ResolvedCredentials } from './types';
import { PROVIDER_CREDENTIAL_POLICIES, type ProviderCredentialPolicy } from './credentialPolicy';
import { protectProviderClient } from './protectedClient';

/**
 * Provider registry.
 *
 * Replaces the chain of `if`s in `bard/config.ts`: adding a provider becomes a
 * change to one file instead of one more branch in a hundred lines of nested
 * conditions.
 *
 * ⚠️ `Secret.reveal()` is allowed **only** when constructing an SDK client and
 * during vault rotation. The list of authorized files is verified by
 * `tests/unit/services/secretExposure.test.ts`: a new call site makes that test
 * fail until it is explicitly justified.
 */

const OPENAI_TIMEOUT_MS = 1800 * 1000;

/**
 * The longest a single cloud request may hang before it is given up on.
 *
 * Exported because the native Gemini SDK needs the same bound and does not
 * carry one of its own: `new GoogleGenAI({ apiKey })` has no default timeout at
 * all, so a connection that stops answering — not a 503, which comes back fast,
 * but a socket that goes quiet — has nothing to end it. The OpenAI-compatible
 * Gemini client below always had this bound; moving generation to the native
 * SDK is where it was lost, so this restores it rather than inventing a policy.
 *
 * No such hang has been observed — a job that looked stuck for ten minutes
 * turned out to be one long attempt that then succeeded. This is the missing
 * floor under that, not a fix for it.
 */
export const CLOUD_TIMEOUT_MS = 1200 * 1000;

export interface ProviderAdapter extends ProviderCredentialPolicy {
    /** Builds (or reuses from the pool) the SDK client for these credentials. */
    createClient(creds: ResolvedCredentials): OpenAI;
    /**
     * Minimal call to verify that the key is accepted.
     *
     * It lives here and not in the API service because it is provider knowledge:
     * Anthropic has no OpenAI-compatible endpoint, so a probe written once on
     * the common client would say "invalid key" to a perfectly good one.
     * It throws on rejection: the caller classifies the error.
     */
    probe(creds: ResolvedCredentials, model: string): Promise<void>;
}

/** Never the key in the cache key: only its fingerprint. */
export function fingerprintOf(creds: ResolvedCredentials): string {
    return creds.apiKey ? secretVault.fingerprintOf(creds.apiKey.reveal()) : 'none';
}

function pooledOpenAiClient(
    creds: ResolvedCredentials,
    options: { baseURL?: string; timeout: number; project?: string; fetch?: typeof fetch },
): OpenAI {
    const cacheKey = poolCacheKey([
        creds.provider, options.baseURL, options.project, options.timeout, fingerprintOf(creds),
    ]);
    return getPooled(cacheKey, creds.scope.guildId, () => new OpenAI({
        apiKey: creds.apiKey?.reveal() ?? '',
        baseURL: options.baseURL,
        project: options.project,
        timeout: options.timeout,
        fetch: options.fetch,
    }));
}

/**
 * Anthropic has no OpenAI-compatible endpoint: it is only spoken to through the
 * native SDK. This stub exists to honour the common signature and to fail with
 * an explicit message should a call site forget to branch onto the native path,
 * instead of producing an incomprehensible authentication error.
 */
function anthropicMisuseStub(): OpenAI {
    return {
        chat: {
            completions: {
                create: () => {
                    throw new Error(
                        'Anthropic does not support the OpenAI-compatible endpoint: use the ' +
                        'native path (generateAnthropicNativeJson/Text, runAnthropicNativeAgent).',
                    );
                },
            },
        },
    } as unknown as OpenAI;
}

/** A one-token request: enough to know whether the key is accepted. */
async function openAiCompatProbe(client: OpenAI, model: string): Promise<void> {
    await client.chat.completions.create({
        model,
        max_completion_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
    });
}

export const PROVIDER_ADAPTERS: Record<AIProvider, ProviderAdapter> = {
    openai: {
        ...PROVIDER_CREDENTIAL_POLICIES.openai,
        createClient: (creds) => pooledOpenAiClient(creds, {
            timeout: OPENAI_TIMEOUT_MS,
            project: creds.projectId || undefined,
        }),
        probe: (creds, model) => openAiCompatProbe(PROVIDER_ADAPTERS.openai.createClient(creds), model),
    },

    gemini: {
        ...PROVIDER_CREDENTIAL_POLICIES.gemini,
        createClient: (creds) => pooledOpenAiClient(creds, {
            baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
            timeout: CLOUD_TIMEOUT_MS,
        }),
        probe: (creds, model) => openAiCompatProbe(PROVIDER_ADAPTERS.gemini.createClient(creds), model),
    },

    anthropic: {
        ...PROVIDER_CREDENTIAL_POLICIES.anthropic,
        createClient: () => anthropicMisuseStub(),
        // The only path is the native SDK: probing with the common client
        // would declare a perfectly good key invalid.
        probe: async (creds, model) => {
            const client = getPooled(
                poolCacheKey(['anthropic-native', fingerprintOf(creds)]),
                creds.scope.guildId,
                () => new Anthropic({ apiKey: creds.apiKey?.reveal() ?? '' }),
            );
            await client.messages.create({
                model,
                max_tokens: 1,
                messages: [{ role: 'user', content: 'ping' }],
            });
        },
    },

    ollama: {
        ...PROVIDER_CREDENTIAL_POLICIES.ollama,
        createClient: (creds) => pooledOpenAiClient(creds, {
            baseURL: creds.baseUrl || loadAiConfig().ollama.remoteUrl || 'http://127.0.0.1:11434/v1',
            timeout: OPENAI_TIMEOUT_MS,
            // The only provider whose thinking time is measured in minutes, and the only one
            // where the declared timeout above was a lie: the SDK runs on the global `fetch`,
            // which undici caps at 300s of silence no matter what the client asks for. See
            // localTransport.ts. The cloud adapters keep the global one on purpose — there a
            // socket quiet for five minutes really is a dead socket.
            // The same fetch also carries the card lease, attached inside the
            // transport itself. It used to be a wrapper here, which spread the
            // SDK's headers into an object literal — and the SDK builds them as
            // a `Headers` instance, whose spread is `{}`. So every call made
            // while a lease was in scope reached the node stripped of its
            // content-type, and the node, unable to parse a body it was not
            // told was JSON, forwarded an empty one: `400 invalid input` on
            // every embedding of a session, and only of a session.
            fetch: fetchWithoutDeadline,
        }),
        probe: (creds, model) => openAiCompatProbe(PROVIDER_ADAPTERS.ollama.createClient(creds), model),
    },
};

export function createProviderClient(creds: ResolvedCredentials): OpenAI {
    return protectProviderClient(PROVIDER_ADAPTERS[creds.provider].createClient(creds), creds);
}

/** Verifies that the provider accepts these credentials. Throws if it rejects them. */
export function probeProviderCredentials(creds: ResolvedCredentials, model: string): Promise<void> {
    return PROVIDER_ADAPTERS[creds.provider].probe(creds, model);
}
