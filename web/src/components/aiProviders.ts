import type { AiCredentialStatus, AiProvider } from '../api/types';

/**
 * Text services the product knows about.
 *
 * Ollama Cloud was one of these, with a key and an endpoint of its own. It is
 * gone: an Ollama node forwards its `:cloud` models to that same plan, so they
 * arrive in the table's own model list beside the local ones and travel the one
 * address the table already configured.
 *
 * OpenAI went the same way, for price rather than plumbing: see the note on
 * `AI_PROVIDERS` in `api/aiSettings/aiSettings.dto.ts`, which is the one place
 * that argument is written down. The server keeps the same list, so a provider
 * absent here is refused there too rather than merely hidden.
 *
 * Keyless Ollama is admitted only by the guided local-hardware path; the BYOK
 * settings page filters to verified credentials.
 */
export const OFFERED_PROVIDERS: AiProvider[] = ['gemini', 'ollama'];

/** Providers for which this app implements image generation. */
export const IMAGE_PROVIDERS: AiProvider[] = ['gemini'];

/**
 * Providers that run on the table's own machine, and therefore need no key.
 *
 * The server says the same thing by mapping them to a `null` secret key
 * (`bard/ai/credentials.ts`); repeating it here is what lets the page decide
 * what to offer without a round trip.
 */
const KEYLESS_PROVIDERS: AiProvider[] = ['ollama'];

/**
 * Providers whose key has made a successful real request.
 *
 * Merely storing a secret is not enough for a model choice: until the provider
 * accepts it, the page cannot know whether it was copied whole, revoked or out
 * of credit. Keyless local hardware is opt-in because the guild settings page
 * is BYOK-only, while the guided self-hosted path deliberately still supports
 * Ollama on the table's own machine.
 */
export function verifiedProviders(
    credentials: AiCredentialStatus[],
    providers: AiProvider[] = OFFERED_PROVIDERS,
    allowKeyless = false,
): AiProvider[] {
    const byProvider = new Map(credentials.map((entry) => [entry.provider, entry]));
    return providers.filter((provider) => {
        if (allowKeyless && KEYLESS_PROVIDERS.includes(provider)) return true;
        const credential = byProvider.get(provider);
        return credential?.configured === true && credential.verify_status === 'OK';
    });
}

/** The id of the key field for a provider, so a hint can link straight to it. */
export function credentialFieldId(provider: AiProvider): string {
    return `ai-key-${provider}`;
}
