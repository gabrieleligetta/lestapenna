import type { AIProvider } from '../../config';
import { resolveCredentials } from './credentials';
import { hasTenantStorage } from '../../services/tenantStorage';
import { getAiContext } from './resolver';
import { canTranscribe } from './transcription';
import { ALL_AI_PHASES, type AiPhase, type AiScope } from './types';
import { tenantSecretsRepository } from '../../db/repositories/TenantSecretsRepository';
import { aiResource, resourceProtection } from '../../services/resourceProtection';

/**
 * Is a table ready to use AI?
 *
 * The question is asked **before** starting, not halfway through. Discovering a
 * missing key after recording two hours of session means having audio nobody
 * will be able to transcribe: the honest moment to say so is when "listen" is
 * pressed, when the only thing lost is a second.
 *
 * It does not touch the network: it resolves each phase's configuration and
 * looks at whether the corresponding credential exists in the vault. Whether the
 * key is valid and has credit is for the provider to say — that is only found
 * out by using it, and it is `providerErrors.ts`'s job.
 */

/**
 * Why a phase counts as unusable, which is not always «there is no key».
 *
 * All four stop a recording, and that is the only thing `ready` needs to know.
 * They are four different errands for the person reading the refusal, though,
 * and flattening them sent a table whose account had simply run dry into the
 * setup wizard to paste in a key that was correct all along.
 */
export type MissingCredentialReason =
    /** Nothing in the vault: the key has to be fetched and entered. */
    | 'absent'
    /** A key is there and the provider will not take it — revoked, or replaced. */
    | 'rejected'
    /** The key is right and the account behind it is empty. Nothing to configure. */
    | 'spent'
    /** An open incident or a pending change is holding this resource. */
    | 'blocked';

export interface MissingCredential {
    phase: AiPhase;
    provider: AIProvider;
    /** Name of the credential to configure, e.g. `openai.apiKey`. */
    secretKey: string;
    reason: MissingCredentialReason;
}

export interface AiReadiness {
    ready: boolean;
    missing: MissingCredential[];
    /** The providers to configure, without repetitions: it is what the user is told. */
    providers: AIProvider[];
    /**
     * True if the table has a usable transcription engine.
     *
     * It is the hard prerequisite: without it, a recording is audio nobody will
     * be able to read. The other phases degrade, this one does not.
     */
    canTranscribe: boolean;
    /**
     * True if the table has somewhere of its own to put what it records.
     *
     * The other hard prerequisite, alongside transcription, and for the same
     * reason: under BYOB there is no operator bucket to fall back to, so a
     * recording started without storage is audio with nowhere to go — and unlike
     * a missing summary key, that one is not recoverable afterwards.
     */
    canStore: boolean;
}

/**
 * Checks the given phases — by default all the ones a session goes through.
 *
 * Local Ollama always comes out ready: it runs on the table's own hardware and
 * has no credentials. Whether the node answers is another question, with another
 * answer (`isOllamaAlive`), because a switched-off PC can be switched on, a
 * missing key cannot.
 */
export function checkAiReadiness(scope: AiScope, phases: readonly AiPhase[] = ALL_AI_PHASES): AiReadiness {
    const ctx = getAiContext(scope);
    const missing: MissingCredential[] = [];

    for (const phase of phases) {
        // Transcription has no "phase key": it has an engine, and
        // `resolveTranscription` decides it. It is assessed separately, below.
        if (phase === 'transcription') continue;
        const { provider } = ctx.phaseConfig(phase);
        const creds = resolveCredentials(provider, scope);
        const meta = creds.secretKey ? tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: scope.guildId, secretKey: creds.secretKey,
        }) : undefined;
        const blocked = resourceProtection.blocksNewWork(scope.guildId, aiResource(provider));
        const rejected = blocked
            || meta?.verifyStatus === 'AUTH_FAILED'
            || meta?.verifyStatus === 'QUOTA_EXHAUSTED'
            || meta?.verifyStatus === 'UNDECRYPTABLE';
        if ((creds.source === 'none' || rejected) && creds.secretKey) {
            // Order matters: a spent account reads as present-but-refused, and
            // calling it absent is what sent people to re-enter a working key.
            const reason: MissingCredentialReason = creds.source === 'none' ? 'absent'
                : meta?.verifyStatus === 'QUOTA_EXHAUSTED' ? 'spent'
                    : blocked ? 'blocked' : 'rejected';
            missing.push({ phase, provider, secretKey: creds.secretKey, reason });
        }
    }

    const transcription = canTranscribe(scope);
    const storage = hasTenantStorage(scope.guildId);

    return {
        ready: missing.length === 0 && transcription && storage,
        missing,
        providers: [...new Set(missing.map(m => m.provider))],
        canTranscribe: transcription,
        canStore: storage,
    };
}
