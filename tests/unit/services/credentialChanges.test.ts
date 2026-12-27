/**
 * Replacing a key is a change with a before and an after, not an edit.
 *
 * The rule the whole flow exists for: the working credential is never touched
 * until a new one has proved itself against the provider, and the swap happens
 * when nothing is mid-call. Everything asserted here is a way that rule can be
 * broken silently — a rejected candidate overwriting the active key, a promotion
 * landing while a request is in flight, a rotation that leaves the old identity
 * unrecoverable — and none of them raises anything on its own.
 *
 * The provider is OpenAI on purpose: the protection is a registry, so a flow
 * that only ever ran against Gemini would prove nothing about the abstraction.
 */

const probeProviderCredentials = jest.fn();
jest.mock('../../../src/bard/ai/providerFactory', () => ({
    ...jest.requireActual('../../../src/bard/ai/providerFactory'),
    probeProviderCredentials: (...args: unknown[]) => probeProviderCredentials(...args),
}));

import { wipeDatabase } from '../../../src/db/maintenance';
import { db } from '../../../src/db/client';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import {
    cancelCredentialChange,
    emergencyDisableCredential,
    processPendingCredentialChanges,
    scheduleCredentialRemoval,
    verifyAndScheduleCredentialChange,
    ResourceChangeConflictError,
} from '../../../src/services/credentialChanges';
import { aiResource, resourceProtection } from '../../../src/services/resourceProtection';
import { ProviderCallError } from '../../../src/bard/ai/providerErrors';

const GUILD = 'gilda-chiavi';
const DM = 'utente-dm';
const SECRET_KEY = 'openai.apiKey';
const MASTER_KEY = Buffer.alloc(32, 3).toString('base64');

const identity = (secretKey: string) => ({ scope: 'guild' as const, scopeId: GUILD, secretKey });

function activeKey(): string | undefined {
    return tenantSecretsRepository.getDecrypted(identity(SECRET_KEY))?.reveal();
}

function rotate(apiKey = 'sk-nuova-chiave') {
    return verifyAndScheduleCredentialChange({
        guildId: GUILD, provider: 'openai', activeSecretKey: SECRET_KEY,
        apiKey, probeModel: 'gpt-test', actorUserId: DM,
    });
}

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = MASTER_KEY;
    wipeDatabase();
    probeProviderCredentials.mockReset().mockResolvedValue(undefined);
    tenantSecretsRepository.put(identity(SECRET_KEY), 'sk-chiave-attiva', DM);
});

afterAll(() => { delete process.env.SECRETS_MASTER_KEY; });

/** A request already admitted somewhere else in the fleet, still running. */
function inFlightCall(): void {
    db.prepare('INSERT INTO ai_resource_use (id, guild_id, resource, expires_at) VALUES (?, ?, ?, ?)')
        .run('uso-1', GUILD, aiResource('openai'), Date.now() + 60_000);
}

/** A session the pipeline has not finished with: work still owed to this key. */
function sessionInProgress(): void {
    db.prepare("INSERT INTO sessions (session_id, guild_id, processing_phase) VALUES ('sess-1', ?, 'TRANSCRIBING')")
        .run(GUILD);
}

describe('replacing a provider key', () => {
    it('promotes the candidate only after it answered, and keeps the old one', async () => {
        const change = await rotate();

        expect(change.state).toBe('completed');
        expect(activeKey()).toBe('sk-nuova-chiave');
        // Retired rather than deleted: a batch job submitted under the old
        // identity is still the provider's, and an incident is still auditable.
        expect(tenantSecretsRepository.getDecrypted(identity(`retired.${change.id}.${SECRET_KEY}`))?.reveal())
            .toBe('sk-chiave-attiva');
    });

    it('leaves the working key in place when the candidate is rejected', async () => {
        probeProviderCredentials.mockRejectedValue(new ProviderCallError({
            provider: 'openai', status: 401, raw: 'Incorrect API key sk-nuova-chiave',
            kind: 'AUTH_FAILED', retryable: false, actionableByUser: true,
        }, 'probe'));

        const change = await rotate();

        expect(change.state).toBe('failed');
        expect(activeKey()).toBe('sk-chiave-attiva');
        // The rejected value must not survive anywhere, redacted or not.
        expect(tenantSecretsRepository.getMeta(identity(`candidate.${change.id}.${SECRET_KEY}`))).toBeUndefined();
        expect(change.error).not.toContain('sk-nuova-chiave');
    });

    it('waits for a call that is already in flight before swapping under it', async () => {
        inFlightCall();

        const change = await rotate();
        expect(change.state).not.toBe('completed');
        expect(activeKey()).toBe('sk-chiave-attiva');

        db.prepare('DELETE FROM ai_resource_use').run();
        const [promoted] = processPendingCredentialChanges(GUILD);

        expect(promoted.state).toBe('completed');
        expect(activeKey()).toBe('sk-nuova-chiave');
    });

    it('waits for the work already owed to the old key to finish', async () => {
        sessionInProgress();

        const change = await rotate();
        expect(change.state).toBe('waiting_for_drain');
        expect(change.dependencies).toBe(1);
        expect(activeKey()).toBe('sk-chiave-attiva');

        db.prepare("UPDATE sessions SET processing_phase = 'DONE'").run();
        const [promoted] = processPendingCredentialChanges(GUILD);

        expect(promoted.state).toBe('completed');
        expect(activeKey()).toBe('sk-nuova-chiave');
    });

    it('refuses a second change for the same provider', async () => {
        sessionInProgress();
        await rotate();

        await expect(rotate('sk-terza-chiave')).rejects.toThrow(ResourceChangeConflictError);
    });

    it('gives the candidate back when the change is cancelled', async () => {
        sessionInProgress();
        const change = await rotate();

        const cancelled = cancelCredentialChange(GUILD, change.id);

        expect(cancelled.state).toBe('cancelled');
        expect(activeKey()).toBe('sk-chiave-attiva');
        expect(tenantSecretsRepository.getMeta(identity(`candidate.${change.id}.${SECRET_KEY}`))).toBeUndefined();
    });

    it('promotes immediately when the active key is the thing that is broken', async () => {
        // Nothing can drain: the work waiting to drain is blocked on the very
        // credential being replaced, so waiting for it would deadlock repair.
        sessionInProgress();
        resourceProtection.openIncident(GUILD, aiResource('openai'), 'AUTH_FAILED');

        const change = await rotate();

        expect(change.state).toBe('completed');
        expect(activeKey()).toBe('sk-nuova-chiave');
        expect(resourceProtection.blocks(GUILD, aiResource('openai'))).toBe(false);
    });
});

describe('taking a provider key away', () => {
    it('removes it and says so, without touching anything already produced', () => {
        const change = scheduleCredentialRemoval({
            guildId: GUILD, provider: 'openai', activeSecretKey: SECRET_KEY, actorUserId: DM,
        });

        expect(change.state).toBe('completed');
        expect(activeKey()).toBeUndefined();
        expect(resourceProtection.blocks(GUILD, aiResource('openai'))).toBe(true);
        expect(resourceProtection.state(GUILD)).toBe('degraded');
    });

    it('keeps the encrypted key but blocks every new use when disabled in a hurry', () => {
        emergencyDisableCredential({
            guildId: GUILD, provider: 'openai', activeSecretKey: SECRET_KEY, actorUserId: DM,
        });

        expect(activeKey()).toBe('sk-chiave-attiva');
        expect(resourceProtection.blocksNewWork(GUILD, aiResource('openai'))).toBe(true);
    });
});
