// No real Redis in the test environment: the same in-memory fake as the others.
jest.mock('ioredis', () => {
    const store = new Map<string, string>();
    return jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(undefined),
        get: jest.fn(async (key: string) => store.get(key) ?? null),
        set: jest.fn(async (key: string, value: string) => {
            store.set(key, value);
            return 'OK';
        }),
        del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
        ttl: jest.fn(async (key: string) => (store.has(key) ? 3600 : -2)),
    }));
});

// The probe would talk to the real provider: what matters here is how we classify
// its outcome, not OpenAI's answer.
const probeMock = jest.fn();
jest.mock('../../../src/bard/ai/providerFactory', () => ({
    ...jest.requireActual('../../../src/bard/ai/providerFactory'),
    probeProviderCredentials: (...args: unknown[]) => probeMock(...args),
}));

import http from 'http';
import type { AddressInfo } from 'net';
import { createNestApp } from '../../../src/api/main';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyInstance } from 'fastify';
import { campaignRepository } from '../../../src/db/repositories/CampaignRepository';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { ensureMembership } from '../../../src/services/campaignAccess';
import { pinEmbeddingModel } from '../../../src/bard/ai/embeddings';
import { configuredTranscription, remoteAsrCapacity } from '../../../src/bard/ai/transcription';
import { db } from '../../../src/db';
import { resourceProtection } from '../../../src/services/resourceProtection';
import { WebSessionData } from '../../../src/api/auth/webSession.store';
import { signIn } from '../../fixtures/signIn';
import { SESSION_COOKIE_NAME } from '../../../src/api/auth/session.guard';

const GUILD = 'ai-settings-guild';
const ADMIN = 'user-ai-admin';
const MEMBER = 'user-ai-member';
const MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

function fakeSession(userId: string, canManage: boolean): WebSessionData {
    return {
        discordUserId: userId,
        username: 'tester',
        globalName: null,
        avatar: null,
        accessToken: 'irrelevant',
        refreshToken: 'irrelevant',
        tokenExpiresAt: Date.now() + 999_999_999,
        guilds: [{ id: GUILD, name: 'AI Table', icon: null, canManage }],
        guildsFetchedAt: Date.now(),
    };
}

/**
 * A table's AI settings.
 *
 * The value of these tests is not the CRUD but the boundaries: that the key never
 * leaves through any route, that only a server administrator can write, and
 * that a provider error becomes the right state — because confusing
 * "out of credit" with "invalid key" sends the user off to regenerate a
 * perfectly good key instead of topping up.
 */
describe('The table\'s AI settings (web)', () => {
    let app: NestFastifyApplication;
    let fastify: FastifyInstance;
    let campaignId: number;
    let adminCookie: string;
    let memberCookie: string;

    beforeAll(async () => {
        process.env.SECRETS_MASTER_KEY = MASTER_KEY;
        app = await createNestApp();
        await app.init();
        fastify = app.getHttpAdapter().getInstance();

        campaignId = campaignRepository.createCampaign(GUILD, 'AI Campaign');

        adminCookie = 'ai-admin-session';
        await signIn(adminCookie, fakeSession(ADMIN, true));
        ensureMembership(campaignId, ADMIN, 'MASTER');

        memberCookie = 'ai-member-session';
        await signIn(memberCookie, fakeSession(MEMBER, false));
        ensureMembership(campaignId, MEMBER);
    });

    afterAll(async () => {
        await app.close();
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
        db.prepare('DELETE FROM tenant_secrets WHERE scope_id = ?').run(GUILD);
        db.prepare('DELETE FROM tenant_ai_settings WHERE scope_id = ?').run(GUILD);
        delete process.env.SECRETS_MASTER_KEY;
    });

    beforeEach(() => {
        probeMock.mockReset();
        db.prepare('DELETE FROM tenant_secrets WHERE scope_id = ?').run(GUILD);
        db.prepare('DELETE FROM tenant_ai_settings WHERE scope_id = ?').run(GUILD);
    });

    const base = `/api/v1/guilds/${GUILD}/ai-settings`;

    function get(url: string, cookie = adminCookie) {
        return fastify.inject({ method: 'GET', url, headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } });
    }

    function mutate(
        method: 'PUT' | 'POST' | 'DELETE',
        url: string,
        payload?: Record<string, unknown>,
        cookie = adminCookie,
    ) {
        return fastify.inject({
            method,
            url,
            headers: {
                cookie: `${SESSION_COOKIE_NAME}=${cookie}`,
                ...(payload ? { 'content-type': 'application/json' } : {}),
            },
            ...(payload ? { payload: JSON.stringify(payload) } : {}),
        });
    }

    describe('lettura', () => {
        it('says the table is not ready until it has keys', async () => {
            const response = await get(base);

            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.ready).toBe(false);
            expect(body.missing_providers.length).toBeGreaterThan(0);
            expect(body.credentials.every((c: any) => c.configured === false)).toBe(true);
        });

        it('expands the two groups across every phase', async () => {
            const body = JSON.parse((await get(base)).payload);

            const analyst = body.effective.find((p: any) => p.phase === 'analyst');
            const metadata = body.effective.find((p: any) => p.phase === 'metadata');
            expect(analyst.tier).toBe('quality');
            expect(metadata.tier).toBe('fast');
            // Embedding and transcription stay outside the groups: they have model
            // families of their own and a dedicated selection. Neither is a row
            // here at all — see the block below for embedding.
            expect(body.effective.find((p: any) => p.phase === 'transcription')).toBeUndefined();
        });

        it('an ordinary member, who does not administer, can read it too', async () => {
            expect((await get(base, memberCookie)).statusCode).toBe(200);
        });
    });

    describe('what the effective table says about indexing', () => {
        it('says nothing at all about it on the server page', async () => {
            // Two wrong answers have shipped here. The first read
            // `ai.config.json` and told every table «Ollama · nomic-embed-text»,
            // free and local, while its indexing was billed to a cloud provider.
            // The second stopped doing that but still answered, by replaying the
            // default resolution — which at guild scope, with no campaign, means
            // guessing what some future campaign might pick. A table holding both
            // keys was shown OpenAI purely because that array is iterated first,
            // while the cost panel on the same page named the model actually
            // pinned to its campaign.
            //
            // The pin is per campaign and cannot exist at guild scope, so the row
            // does not either.
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-per-indicizzare' });
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-per-indicizzare' });
            await mutate('PUT', `${base}/transcription`, { engine: 'cloud', cloud_model: 'gemini-3-flash-preview' });

            const body = JSON.parse((await get(base)).payload);

            expect(body.effective.find((p: any) => p.phase === 'embedding')).toBeUndefined();
        });

        it('stays silent even when the table has a machine of its own', async () => {
            // A reachable Ollama makes indexing free and local, which is a fine
            // guess and still a guess: until a campaign has indexed something,
            // nothing has been decided.
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-comunque' });
            await mutate('PUT', `${base}/transcription`, {
                engine: 'remote', remote_url: 'http://100.64.0.1:3001',
            });

            const body = JSON.parse((await get(base)).payload);

            expect(body.effective.find((p: any) => p.phase === 'embedding')).toBeUndefined();
        });
    });

    describe('la chiave non esce mai', () => {
        it('no route returns the value, only the last few digits', async () => {
            const testCredential = ['unit', 'test', 'credential', '1234'].join('-');
            const stored = await mutate('PUT', `${base}/credentials/gemini`, { api_key: testCredential });
            expect(stored.statusCode).toBe(204);
            expect(stored.payload).toBe('');

            const body = JSON.parse((await get(base)).payload);
            const gemini = body.credentials.find((c: any) => c.provider === 'gemini');

            expect(gemini.configured).toBe(true);
            expect(gemini.hint).toBe('1234');
            expect(JSON.stringify(body)).not.toContain(testCredential);
        });

        it('stores it encrypted: the plaintext is not in the database', () => {
            tenantSecretsRepository.put(
                { scope: 'guild', scopeId: GUILD, secretKey: 'gemini.apiKey' },
                'sk-in-chiaro-mai',
            );
            const row = db.prepare(
                'SELECT ciphertext FROM tenant_secrets WHERE scope_id = ? AND secret_key = ?',
            ).get(GUILD, 'gemini.apiKey') as { ciphertext: Buffer };

            expect(row.ciphertext.toString('utf8')).not.toContain('sk-in-chiaro-mai');
        });
    });

    describe('who may write', () => {
        it('a member without management permissions cannot save keys', async () => {
            const response = await mutate(
                'PUT', `${base}/credentials/gemini`, { api_key: 'sk-di-un-giocatore' }, memberCookie,
            );
            expect(response.statusCode).toBe(403);
        });

        it('a member without management permissions cannot change the models', async () => {
            const response = await mutate(
                'PUT', base, { quality: { provider: 'gemini', model: 'x' } }, memberCookie,
            );
            expect(response.statusCode).toBe(403);
        });
    });

    /**
     * The key in the vault.
     *
     * Choosing a model on a provider the table has no key for is refused, so a
     * test about *saving a choice* has to start from a table that could actually
     * make it. The `beforeEach` above wipes the secrets on purpose — the tests
     * about the absence of a key need that — so the seeding is local.
     *
     * It used to seed two, one per keyed provider. There is one now: Gemini is
     * the only key the settings page takes, so seeding it is seeding everything.
     */
    function seedKeys() {
        const gemini = { scope: 'guild' as const, scopeId: GUILD, secretKey: 'gemini.apiKey' };
        tenantSecretsRepository.put(gemini, 'AIza-seed');
        tenantSecretsRepository.markVerification(gemini, 'OK');
    }

    describe('scelta dei modelli', () => {
        beforeEach(seedKeys);

        it('refuses a provider this table has no key for', async () => {
            db.prepare('DELETE FROM tenant_secrets WHERE scope_id = ?').run(GUILD);

            const response = await mutate('PUT', base, {
                quality: { provider: 'gemini', model: 'un-modello-pro' },
            });

            // A configuration that looks saved and stops mid-session is worse
            // than a refusal at the moment of the choice.
            expect(response.statusCode).toBe(400);
            expect(response.payload).toContain('gemini');
        });

        it('accepts ollama with no key at all: it is the table\'s own hardware', async () => {
            db.prepare('DELETE FROM tenant_secrets WHERE scope_id = ?').run(GUILD);

            const response = await mutate('PUT', base, {
                fast: { provider: 'ollama', model: 'qwen3:8b' },
            });

            expect(response.statusCode).toBe(200);
        });

        it('saves the two groups and applies them to the phases', async () => {
            const response = await mutate('PUT', base, {
                quality: { provider: 'gemini', model: 'un-modello-pro' },
                fast: { provider: 'gemini', model: 'un-modello-flash' },
            });

            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.effective.find((p: any) => p.phase === 'summary').model).toBe('un-modello-pro');
            expect(body.effective.find((p: any) => p.phase === 'chat').model).toBe('un-modello-flash');
        });

        it('does not wipe the per-phase overrides saved from the campaign advanced settings', async () => {
            // The groups PUT only touches the groups: the overrides live elsewhere
            // in the UI, and losing them to a save here would be
            // a change nobody asked for.
            tenantAiSettingsRepository.put('guild', GUILD, {
                phases: { summary: { provider: 'anthropic', model: 'override-writer' } },
            });

            await mutate('PUT', base, { quality: { provider: 'gemini', model: 'gruppo' } });

            const body = JSON.parse((await get(base)).payload);
            expect(body.effective.find((p: any) => p.phase === 'summary').model).toBe('override-writer');
            expect(body.effective.find((p: any) => p.phase === 'analyst').model).toBe('gruppo');
        });

        it('null azzera la scelta e riporta ai default di istanza', async () => {
            await mutate('PUT', base, { quality: { provider: 'gemini', model: 'temporaneo' } });
            const cleared = await mutate('PUT', base, { quality: null });

            const body = JSON.parse(cleared.payload);
            expect(body.quality).toBeNull();
            expect(body.effective.find((p: any) => p.phase === 'analyst').model).not.toBe('temporaneo');
        });

        it('rejects a made-up provider', async () => {
            const response = await mutate('PUT', base, { fast: { provider: 'inventato', model: 'x' } });
            expect(response.statusCode).toBe(400);
        });

        it('keeps Anthropic outside the product provider list', async () => {
            const response = await mutate('PUT', base, {
                quality: { provider: 'anthropic', model: 'x' },
            });
            expect(response.statusCode).toBe(400);
        });




        it('accetta un modello non in catalogo', async () => {
            // The catalogue is curated, not exhaustive, and providers publish
            // new models every month: rejecting a valid id because we do not
            // know it would be worse than the typo the provider reports.
            const response = await mutate('PUT', base, {
                fast: { provider: 'gemini', model: 'gemini-uscito-domani' },
            });
            expect(response.statusCode).toBe(200);
        });
    });

    describe('testing the key', () => {
        beforeEach(async () => {
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-da-provare-9999' });
        });

        it('records OK and shows it on the next read', async () => {
            probeMock.mockResolvedValue(undefined);

            const response = await mutate('POST', `${base}/credentials/gemini/test`);
            expect(JSON.parse(response.payload).status).toBe('OK');

            const body = JSON.parse((await get(base)).payload);
            expect(body.credentials.find((c: any) => c.provider === 'gemini').verify_status).toBe('OK');
        });

        it('tells an exhausted balance apart from an invalid key', async () => {
            // It is the distinction that matters to the user: a dry key is
            // valid, and telling them it is not sends them to regenerate it instead
            // of topping up.
            probeMock.mockRejectedValue(Object.assign(new Error('You exceeded your current quota'), {
                status: 429, code: 'insufficient_quota',
            }));

            const response = await mutate('POST', `${base}/credentials/gemini/test`);
            expect(JSON.parse(response.payload).status).toBe('QUOTA_EXHAUSTED');
        });

        it('recognises a rejected key', async () => {
            probeMock.mockRejectedValue(Object.assign(new Error('Incorrect API key provided'), {
                status: 401, code: 'invalid_api_key',
            }));

            const response = await mutate('POST', `${base}/credentials/gemini/test`);
            expect(JSON.parse(response.payload).status).toBe('AUTH_FAILED');
        });

        it('lets a first key that never worked be typed again, without calling it an outage', async () => {
            const refused = Object.assign(new Error('Incorrect API key provided'), { status: 401, code: 'invalid_api_key' });
            probeMock.mockRejectedValueOnce(refused);
            await mutate('POST', `${base}/credentials/gemini/test`);
            expect(resourceProtection.openIncidents(GUILD)).toHaveLength(0);

            const again = await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-quella-giusta' });
            expect(again.statusCode).toBeLessThan(300);
            probeMock.mockResolvedValueOnce(undefined);
            expect(JSON.parse((await mutate('POST', `${base}/credentials/gemini/test`)).payload).status).toBe('OK');

            // From here on it is in use: losing it is an outage, and it is not overwritten in place.
            probeMock.mockRejectedValueOnce(refused);
            await mutate('POST', `${base}/credentials/gemini/test`);
            expect(resourceProtection.openIncidents(GUILD)).toHaveLength(1);
            expect((await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-un-altra' })).statusCode).toBe(409);
        });

        it('does not leak the key in the error detail', async () => {
            probeMock.mockRejectedValue(new Error('Incorrect API key provided: sk-da-provare-9999'));

            const response = await mutate('POST', `${base}/credentials/gemini/test`);
            expect(response.payload).not.toContain('sk-da-provare-9999');
        });
    });

    describe('rimozione', () => {
        it('deletes the key and the table goes back to unconfigured', async () => {
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-da-cancellare' });
            const removed = await mutate('DELETE', `${base}/credentials/gemini`);
            expect(removed.statusCode).toBe(204);

            const body = JSON.parse((await get(base)).payload);
            expect(body.credentials.find((c: any) => c.provider === 'gemini').configured).toBe(false);
        });

        it('rejects a key for local Ollama, which has none', async () => {
            const response = await mutate('PUT', `${base}/credentials/ollama`, { api_key: 'irrilevante' });
            expect(response.statusCode).toBe(400);
        });


        it('manages credentials through the provider registry, including Anthropic', async () => {
            const response = await mutate('PUT', `${base}/credentials/anthropic`, { api_key: 'sk-x' });
            expect(response.statusCode).toBe(204);
        });
    });

    describe('vista di campagna', () => {
        it('shows the master what will be used, without giving access to the keys', async () => {
            const response = await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`, memberCookie);

            expect(response.statusCode).toBe(200);
            const body = JSON.parse(response.payload);
            expect(body.guild_id).toBe(GUILD);
            expect(body.effective.length).toBeGreaterThan(0);
            // Someone who does not administer the server sees it, but cannot change it.
            expect(body.can_manage).toBe(false);
            expect(JSON.stringify(body)).not.toContain('apiKey');
        });

        it('names the embedding model this campaign really pinned', async () => {
            // Here the question has an answer, and it is not a default: it is the
            // column written at the first indexing. Gemini while `ai.config.json`
            // says Ollama, precisely to catch a fallback creeping back in.
            pinEmbeddingModel(campaignId, 'gemini-embedding-001', 3072);

            const body = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            const embedding = body.effective.find((p: any) => p.phase === 'embedding');

            expect(embedding.provider).toBe('gemini');
            expect(embedding.model).toBe('gemini-embedding-001');
            // Embedding belongs to no group: it has a model family of its own.
            expect(embedding.tier).toBeNull();
        });

        it('leaves the row out until the campaign has indexed something', async () => {
            const fresh = campaignRepository.createCampaign(GUILD, 'Mai indicizzata');
            ensureMembership(fresh, ADMIN, 'MASTER');

            const body = JSON.parse((await get(`/api/v1/campaigns/${fresh}/ai-settings/effective`)).payload);

            expect(body.effective.find((p: any) => p.phase === 'embedding')).toBeUndefined();
            // The other phases are configuration and answer regardless.
            expect(body.effective.find((p: any) => p.phase === 'analyst')).toBeDefined();
        });
    });

    describe('avanzate di campagna', () => {
        // A function, not a constant: `campaignId` is assigned in beforeAll,
        // after the describe body has already been evaluated.
        const phasesUrl = () => `/api/v1/campaigns/${campaignId}/ai-settings/phases`;

        // The key check on an override is the guild's, because the key is.
        beforeEach(seedKeys);

        it('the campaign override beats the guild\'s group', async () => {
            await mutate('PUT', base, { quality: { provider: 'gemini', model: 'gruppo-qualita' } });

            const saved = await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'summary', provider: 'gemini', model: 'solo-per-questa-campagna' }],
            });
            expect(saved.statusCode).toBe(200);

            const view = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            expect(view.effective.find((p: any) => p.phase === 'summary').model)
                .toBe('solo-per-questa-campagna');
            // The other phase of the same group is untouched.
            expect(view.effective.find((p: any) => p.phase === 'analyst').model).toBe('gruppo-qualita');
        });

        it('refuses to override the embedding model, and says where it is changed', async () => {
            // Nothing reads `phases.embedding`: embedding resolves from the model
            // pinned to the campaign. Accepting it would have written a setting
            // that changes nothing while making the effective table announce a
            // model that never runs.
            const response = await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'embedding', provider: 'gemini', model: 'gemini-3.1-pro-preview' }],
            });

            expect(response.statusCode).toBe(400);
            expect(response.payload).toMatch(/reindex/i);
        });

        it('hides a legacy embedding override instead of serving it back', async () => {
            // Written before the row was removed. Filtering it on read is what
            // lets it heal: the page never shows it, so the next save — which
            // replaces the set wholesale — drops it from storage.
            tenantAiSettingsRepository.put('campaign', String(campaignId), {
                phases: {
                    embedding: { provider: 'gemini', model: 'gemini-3.1-pro-preview' },
                    summary: { provider: 'gemini', model: 'un-modello' },
                },
            }, ADMIN);

            const view = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            expect(view.overrides.map((o: any) => o.phase)).toEqual(['summary']);
        });

        it('does not touch the other campaigns of the same guild', async () => {
            const other = campaignRepository.createCampaign(GUILD, 'Altra campagna');
            await mutate('PUT', base, { quality: { provider: 'gemini', model: 'gruppo' } });
            await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'summary', provider: 'gemini', model: 'solo-la-prima' }],
            });

            const view = JSON.parse((await get(`/api/v1/campaigns/${other}/ai-settings/effective`)).payload);
            expect(view.effective.find((p: any) => p.phase === 'summary').model).toBe('gruppo');

            db.prepare('DELETE FROM campaigns WHERE id = ?').run(other);
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ? AND scope_id = ?').run('campaign', String(other));
        });

        it('an empty array clears them all', async () => {
            await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'summary', provider: 'gemini', model: 'temporaneo' }],
            });
            const cleared = await mutate('PUT', phasesUrl(), { overrides: [] });

            expect(JSON.parse(cleared.payload)).toEqual([]);
        });

        it('rejects a made-up phase', async () => {
            const response = await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'fase-che-non-esiste', provider: 'gemini', model: 'x' }],
            });
            expect(response.statusCode).toBe(400);
        });

        it('does not switch the summary pipeline off while saving a model', async () => {
            const flowUrl = `/api/v1/campaigns/${campaignId}/ai-settings/flow`;
            await mutate('PUT', flowUrl, { agentic_summary: true });

            await mutate('PUT', phasesUrl(), {
                overrides: [{ phase: 'summary', provider: 'gemini', model: 'un-modello' }],
            });

            // Saving the phases used to replace the whole settings object, so
            // choosing a model for one phase quietly turned the agentic summary
            // back off — a setting the table had paid attention to, undone by an
            // unrelated action.
            const view = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            expect(view.agentic_summary).toBe(true);
        });

        afterEach(() => {
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ?').run('campaign');
        });
    });

    describe('stima di costo di una fase', () => {
        const estimateUrl = (query: string) =>
            `/api/v1/campaigns/${campaignId}/ai-settings/phase-estimate?${query}`;

        it('prices a candidate model on a typical session', async () => {
            const body = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-flash-lite'),
            )).payload);

            expect(body.phase).toBe('summary');
            expect(body.model).toBe('gemini-3.1-flash-lite');
            // Four hours: what a session usually is, when nobody says otherwise.
            expect(body.audio_minutes).toBe(240);
            expect(body.input_tokens).toBeGreaterThan(0);
            expect(body.cost_usd).toBeGreaterThan(0);
            expect(body.pricing_source).toBe('builtin');
            // No history on a fresh table: the figure comes from our constants,
            // and the UI has to be able to say so.
            expect(body.calibrated).toBe(false);
        });

        it('makes a cheaper model visibly cheaper', async () => {
            const dear = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-pro-preview'),
            )).payload);
            const cheap = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-flash-lite'),
            )).payload);

            // The whole reason the figure sits next to the select: seeing that
            // one option costs a fraction of the other, before choosing.
            expect(cheap.cost_usd).toBeLessThan(dear.cost_usd);
        });

        it('reports an unknown rate as no price, never as free', async () => {
            const body = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=un-modello-mai-visto'),
            )).payload);

            expect(body.pricing_source).toBe('unknown');
            expect(body.cost_usd).toBeNull();
            expect(body.cost_eur).toBeNull();
            // The tokens are still known: it is the rate we lack, not the volume.
            expect(body.input_tokens).toBeGreaterThan(0);
        });

        it('says zero for the table\'s own hardware, and that it costs something else', async () => {
            const body = JSON.parse((await get(
                estimateUrl('phase=summary&provider=ollama&model=qwen3:8b'),
            )).payload);

            expect(body.cost_usd).toBe(0);
            expect(body.pricing_source).toBe('free');
            expect(body.runs_on_your_hardware).toBe(true);
        });

        it('scales its input with the length of the session, but not its output', async () => {
            // `summary` writes one recap per session: its length answers to what
            // happened, not to how long the table talked about it. Only the input
            // side — re-reading a longer transcript — grows with the minutes.
            const short = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-flash-lite&minutes=60'),
            )).payload);
            const long = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-flash-lite&minutes=240'),
            )).payload);

            expect(long.input_tokens).toBeCloseTo(short.input_tokens * 4, 6);
            expect(long.output_tokens).toBe(short.output_tokens);
        });

        it('refuses a phase or a provider that does not exist', async () => {
            expect((await get(estimateUrl('phase=inventata&provider=gemini&model=x'))).statusCode).toBe(400);
            expect((await get(estimateUrl('phase=summary&provider=inventato&model=x'))).statusCode).toBe(400);
            expect((await get(estimateUrl('phase=summary&provider=gemini&model='))).statusCode).toBe(400);
        });

        it('does not let a query string ask for a year of audio', async () => {
            const body = JSON.parse((await get(
                estimateUrl('phase=summary&provider=gemini&model=gemini-3.1-flash-lite&minutes=999999'),
            )).payload);
            expect(body.audio_minutes).toBe(24 * 60);
        });
    });

    describe('trascrizione di campagna', () => {
        const campaignUrl = () => `/api/v1/campaigns/${campaignId}/ai-settings/transcription`;
        const guildUrl = `${base}/transcription`;

        afterEach(() => {
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ?').run('campaign');
        });

        it('follows the guild until the campaign says otherwise', async () => {
            await mutate('PUT', guildUrl, {
                engine: 'cloud', cloud_model: 'gemini-3.1-flash-lite',
            });

            const before = JSON.parse((await get(campaignUrl())).payload);
            expect(before.cloud_model).toBeNull();
            expect(before.effective_model).toBe('gemini-3.1-flash-lite');

            const saved = await mutate('PUT', campaignUrl(), { cloud_model: 'gemini-3-flash-preview' });
            const after = JSON.parse(saved.payload);
            expect(after.cloud_model).toBe('gemini-3-flash-preview');
            expect(after.effective_model).toBe('gemini-3-flash-preview');
            // The more accurate model costs twice as much, and that has to be
            // visible where it is chosen.
            expect(after.usd_per_minute).toBe(0.00192);
        });

        it('clearing the choice goes back to following the guild', async () => {
            await mutate('PUT', guildUrl, { engine: 'cloud', cloud_model: 'gemini-3.1-flash-lite' });
            await mutate('PUT', campaignUrl(), { cloud_model: 'gemini-3-flash-preview' });

            const cleared = JSON.parse((await mutate('PUT', campaignUrl(), { cloud_model: null })).payload);
            expect(cleared.cloud_model).toBeNull();
            expect(cleared.effective_model).toBe('gemini-3.1-flash-lite');
        });

        it('infers the provider from the model, so one key keeps covering the flow', async () => {
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-chiave' });
            await mutate('PUT', guildUrl, { engine: 'cloud', cloud_model: 'gemini-3.1-flash-lite' });

            const saved = JSON.parse(
                (await mutate('PUT', campaignUrl(), { cloud_model: 'gemini-3-flash-preview' })).payload,
            );
            expect(saved.effective_provider).toBe('gemini');
        });

        it('moves which model, never who pays or whose machine', async () => {
            await mutate('PUT', guildUrl, {
                engine: 'remote', remote_url: 'http://100.64.0.1:3001', remote_model: 'large-v3',
            });
            await mutate('PUT', campaignUrl(), { remote_model: 'distil-large-v3' });

            const campaign = JSON.parse((await get(campaignUrl())).payload);
            expect(campaign.effective_model).toBe('distil-large-v3');

            // The guild keeps its own model, its PC and its engine: a campaign
            // cannot redirect the work onto another machine or another payer.
            const guild = JSON.parse((await get(guildUrl)).payload);
            expect(guild.remote.model).toBe('large-v3');
            expect(guild.remote.url).toBe('http://100.64.0.1:3001');
            expect(campaign.engine).toBe('remote');
        });

        it('cannot change the engine, which is who pays', async () => {
            await mutate('PUT', guildUrl, { engine: 'remote', remote_url: 'http://100.64.0.1:3001' });

            // The field simply does not exist in the body: an attempt to switch
            // the table onto a paid route is ignored, not obeyed.
            await mutate('PUT', campaignUrl(), { engine: 'cloud', cloud_model: 'gemini-3-flash-preview' } as any);

            expect(JSON.parse((await get(campaignUrl())).payload).engine).toBe('remote');
        });

        it('does not touch the other campaigns of the same guild', async () => {
            const other = campaignRepository.createCampaign(GUILD, 'Altro tavolo');
            await mutate('PUT', guildUrl, { engine: 'cloud', cloud_model: 'gemini-3.1-flash-lite' });
            await mutate('PUT', campaignUrl(), { cloud_model: 'gemini-3-flash-preview' });

            const view = JSON.parse(
                (await get(`/api/v1/campaigns/${other}/ai-settings/transcription`)).payload,
            );
            expect(view.effective_model).toBe('gemini-3.1-flash-lite');

            db.prepare('DELETE FROM campaigns WHERE id = ?').run(other);
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ? AND scope_id = ?')
                .run('campaign', String(other));
        });
    });

    describe('trascrizione', () => {
        const url = `${base}/transcription`;

        it('a brand new table cannot transcribe', async () => {
            const body = JSON.parse((await get(url)).payload);
            expect(body.engine).toBeNull();
            expect(body.usable).toBe(false);
            expect(body.reason).toBe('NOT_CONFIGURED');
        });

        it('the table\'s own PC is enough by itself, with no keys', async () => {
            const saved = await mutate('PUT', url, {
                engine: 'remote', remote_url: 'http://100.64.0.1:3001/',
            });

            const body = JSON.parse(saved.payload);
            expect(body.usable).toBe(true);
            // The trailing slash is normalized: the bot appends /health and
            // /transcribe to it, and a double slash is a 404 nobody understands.
            expect(body.remote.url).toBe('http://100.64.0.1:3001');
            expect(body.cloud_usd_per_minute).toBeNull();
        });

        it('remembers which of the PC\'s models to use, and lets the PC decide by default', async () => {
            const byDefault = await mutate('PUT', url, {
                engine: 'remote', remote_url: 'http://100.64.0.1:3001',
            });
            // No choice: the PC keeps using whatever its own WHISPER_MODEL says,
            // which is how every install behaved before there was a choice.
            expect(JSON.parse(byDefault.payload).remote.model).toBeNull();

            const chosen = await mutate('PUT', url, { remote_model: 'large-v3' });
            expect(JSON.parse(chosen.payload).remote.model).toBe('large-v3');

            const cleared = await mutate('PUT', url, { remote_model: null });
            expect(JSON.parse(cleared.payload).remote.model).toBeNull();
        });

        it('reads a machine saved before it had a block of its own', async () => {
            // Written the way every install before the `remoteMachine` block
            // wrote it. Nothing rewrites these rows behind a table's back, so
            // the reader has to keep understanding them.
            tenantAiSettingsRepository.put('guild', GUILD, {
                transcription: {
                    engine: 'remote',
                    remote: {
                        url: 'http://100.64.0.9:3001',
                        model: 'large-v3',
                        wake: { macAddress: 'aa:bb:cc:dd:ee:ff', method: 'udp' },
                    },
                    power: { shutdownEnabled: true },
                },
            }, 'test');

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.url).toBe('http://100.64.0.9:3001');
            expect(body.remote.model).toBe('large-v3');
            expect(body.remote.wake.mac_address).toBe('aa:bb:cc:dd:ee:ff');
            expect(body.remote.shutdown_enabled).toBe(true);
            expect(body.usable).toBe(true);
        });

        it('moves the machine into its own block on the next save, and keeps the old copy so a rollback survives', async () => {
            tenantAiSettingsRepository.put('guild', GUILD, {
                transcription: {
                    engine: 'remote',
                    remote: { url: 'http://100.64.0.9:3001', model: 'large-v3' },
                    power: { shutdownEnabled: true },
                },
            }, 'test');

            // Any save migrates the row into the new block.
            await mutate('PUT', url, { remote_model: 'distil-large-v3' });

            const stored: any = tenantAiSettingsRepository.get('guild', GUILD)?.settings;
            expect(stored.remoteMachine.url).toBe('http://100.64.0.9:3001');
            expect(stored.remoteMachine.power).toEqual({ shutdownEnabled: true });
            // …and deliberately leaves the old copy in place for one release.
            // Deleting it would make the migration a one-way door: a rollback
            // would read the old field, not find it, and report a perfectly
            // configured computer as absent. Reading has a strict precedence,
            // so the duplicate is redundant, never ambiguous.
            expect(stored.transcription.remote.url).toBe('http://100.64.0.9:3001');
            expect(stored.transcription.power).toEqual({ shutdownEnabled: true });
            // The model is not the machine's: it stays where transcription lives.
            expect(stored.transcription.remote.model).toBe('distil-large-v3');

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.url).toBe('http://100.64.0.9:3001');
            expect(body.remote.shutdown_enabled).toBe(true);
        });

        it('does not refuse a model just because the PC is asleep', async () => {
            await mutate('PUT', url, { engine: 'remote', remote_url: 'http://100.64.0.1:3001' });

            // The machine is unreachable here, and that must not stop someone
            // preparing for tonight's session from saving the choice.
            const saved = await mutate('PUT', url, { remote_model: 'distil-large-v3' });
            expect(saved.statusCode).toBe(200);
            expect(JSON.parse(saved.payload).remote.model).toBe('distil-large-v3');
        });

        it('says why it cannot list the PC\'s models instead of failing', async () => {
            // No machine at all: there is nothing to ask, and saying so is not
            // the same as saying it did not answer.
            await mutate('PUT', url, { engine: 'cloud', cloud_model: 'gemini-3-flash-preview', remote_url: '' });
            const noMachine = JSON.parse((await get(`${url}/models`)).payload);
            expect(noMachine).toEqual({ models: [], current: null, reason: 'NOT_CONFIGURED' });

            // A configured machine is asked even while the audio is set to go to
            // the cloud: this list is precisely what a table reads *before*
            // moving it back, so gating it on the saved engine kept it empty at
            // the only moment it was wanted.
            await mutate('PUT', url, { remote_url: 'http://127.0.0.1:9/' });
            const offline = JSON.parse((await get(`${url}/models`)).payload);
            expect(offline.reason).toBe('UNREACHABLE');
            expect(offline.models).toEqual([]);
        });

        it('the cloud path requires the key of the provider doing the transcription', async () => {
            const withoutKey = await mutate('PUT', url, {
                engine: 'cloud', cloud_provider: 'gemini', cloud_model: 'gemini-3.1-flash-lite',
            });
            expect(JSON.parse(withoutKey.payload).reason).toBe('NO_CLOUD_KEY');

            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'sk-per-trascrivere' });
            const body = JSON.parse((await get(url)).payload);
            expect(body.usable).toBe(true);
            // The price is known before recording, not after the fact.
            expect(body.cloud_usd_per_minute).toBe(0.00096);
        });

        it('keeps Batch unavailable until this guild confirms a paid Gemini project', async () => {
            const initial = JSON.parse((await get(url)).payload);
            expect(initial.batch_paid_confirmed).toBe(false);

            const rejected = await mutate('PUT', url, { engine: 'batch' });
            expect(rejected.statusCode).toBe(400);
            expect(JSON.parse((await get(url)).payload).engine).toBeNull();

            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-guild-batch-key' });

            const confirmed = await mutate('PUT', url, {
                engine: 'batch', batch_paid_confirmed: true,
            });
            expect(confirmed.statusCode).toBe(200);
            expect(JSON.parse(confirmed.payload).batch_paid_confirmed).toBe(true);

            const disableWhileSelected = await mutate('PUT', url, { batch_paid_confirmed: false });
            expect(disableWhileSelected.statusCode).toBe(400);

            const direct = await mutate('PUT', url, {
                engine: 'cloud', cloud_provider: 'gemini', batch_paid_confirmed: false,
            });
            expect(direct.statusCode).toBe(200);
            expect(JSON.parse(direct.payload).batch_paid_confirmed).toBe(false);
        });

        it('drops Batch access when the guild replaces its Gemini key', async () => {
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-paid-project' });
            await mutate('PUT', url, { engine: 'batch', batch_paid_confirmed: true });

            tenantSecretsRepository.put(
                { scope: 'guild', scopeId: GUILD, secretKey: 'gemini.apiKey' },
                'AIza-another-project', ADMIN,
            );

            const afterRotation = JSON.parse((await get(url)).payload);
            expect(afterRotation.batch_paid_confirmed).toBe(false);
            expect(afterRotation.engine).toBe('cloud');
            expect(afterRotation.cloud.provider).toBe('gemini');
            expect(configuredTranscription({ guildId: GUILD }).engine).toBe('cloud');
            expect((await mutate('PUT', url, { engine: 'batch' })).statusCode).toBe(400);
        });

        it('preserves a previously selected Batch engine without a new confirmation field', async () => {
            tenantAiSettingsRepository.put('guild', GUILD, {
                transcription: { engine: 'batch', batch: { model: 'gemini-3.7-flash' } },
            }, ADMIN);

            const existing = JSON.parse((await get(url)).payload);
            expect(existing.engine).toBe('batch');
            expect(existing.batch_paid_confirmed).toBe(true);
            expect(configuredTranscription({ guildId: GUILD }).engine).toBe('batch');
        });

        it('with Gemini a single key covers the whole flow', async () => {
            // The reason the Gemini path was built, and now the reason it is the
            // only one: one key turns audio into text, writes the recap and
            // embeds it, so nothing about this flow asks for a second account.
            await mutate('PUT', `${base}/credentials/gemini`, { api_key: 'AIza-una-sola-chiave' });
            const saved = await mutate('PUT', url, {
                engine: 'cloud', cloud_provider: 'gemini', cloud_model: 'gemini-3-flash-preview',
            });

            expect(JSON.parse(saved.payload).usable).toBe(true);
        });



        it('rejects an address that is not http', async () => {
            // file:// would open file-reading paths on the server; a table's PC
            // needs nothing that is not HTTP.
            const response = await mutate('PUT', url, { engine: 'remote', remote_url: 'file:///etc/passwd' });
            expect(response.statusCode).toBe(400);
        });

        it('accepts private and Tailscale addresses, which are the normal case', async () => {
            for (const address of ['http://192.168.1.50:3001', 'http://pc.tail1234.ts.net:3001']) {
                const response = await mutate('PUT', url, { engine: 'remote', remote_url: address });
                expect(response.statusCode).toBe(200);
            }
        });

        it('the PC\'s token never comes back out', async () => {
            const stored = await mutate('PUT', `${url}/auth-token`, { value: 'token-del-mio-pc' });
            expect(stored.statusCode).toBe(204);

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.auth_token_configured).toBe(true);
            expect(JSON.stringify(body)).not.toContain('token-del-mio-pc');
        });

        it('exposes the wake methods, leaving the opt-in ones out', async () => {
            const methods = JSON.parse((await get(`${base}/wake-methods`)).payload);

            expect(methods.some((m: any) => m.id === 'udp')).toBe(true);
            // Registered and working — the test below still configures it — but
            // not offered: its price is the router's administrator password, and
            // that is not something to put in a menu.
            expect(methods.some((m: any) => m.id === 'iliadbox')).toBe(false);
        });

        it('offers an opt-in method once the host names it, fields and all', async () => {
            const previous = process.env.WAKE_METHODS_OPT_IN;
            process.env.WAKE_METHODS_OPT_IN = 'iliadbox';
            try {
                const methods = JSON.parse((await get(`${base}/wake-methods`)).payload);
                const iliadbox = methods.find((m: any) => m.id === 'iliadbox');

                // The router password is declared as a secret: it goes into the
                // vault, not into the settings in clear.
                expect(iliadbox.fields.find((f: any) => f.name === 'password').secret).toBe(true);
            } finally {
                if (previous === undefined) delete process.env.WAKE_METHODS_OPT_IN;
                else process.env.WAKE_METHODS_OPT_IN = previous;
            }
        });

        it('saves a wake-method secret without returning it', async () => {
            await mutate('PUT', url, {
                engine: 'remote',
                remote_url: 'http://pc:3001',
                wake: { mac_address: 'AA:BB:CC:DD:EE:FF', method: 'iliadbox', options: { iliadboxUrl: 'https://192.168.1.254' } },
            });
            const stored = await mutate('PUT', `${base}/wake-secrets/iliadbox/password`, { value: 'password-del-router' });
            expect(stored.statusCode).toBe(204);

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.wake.configured_secrets).toContain('password');
            expect(JSON.stringify(body)).not.toContain('password-del-router');
        });

        it('rejects a field the method does not declare', async () => {
            const response = await mutate('PUT', `${base}/wake-secrets/udp/password`, { value: 'x' });
            expect(response.statusCode).toBe(400);
        });

        it('rejects a wake method that does not exist', async () => {
            const response = await mutate('PUT', url, {
                engine: 'remote', remote_url: 'http://pc:3001', wake: { method: 'router-inventato' },
            });
            expect(response.statusCode).toBe(400);
        });
    });

    describe('the state of the table\'s own machine', () => {
        const url = `${base}/transcription`;

        /** A stand-in for lesta-penna-ai-server, answering only what is asked of it. */
        async function fakeMachine(routes: Record<string, { code: number; body?: unknown }>) {
            const server = http.createServer((request, response) => {
                const route = routes[request.url ?? ''];
                if (!route) {
                    response.writeHead(404).end();
                    return;
                }
                response.writeHead(route.code, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify(route.body ?? {}));
            });
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            const port = (server.address() as AddressInfo).port;
            return {
                origin: `http://127.0.0.1:${port}`,
                close: () => new Promise<void>(resolve => { server.close(() => resolve()); }),
            };
        }

        it('reports the accelerator, the loaded model and the uptime', async () => {
            // The probe already called /health and threw the body away: «on» and
            // «on, running the model you chose, since this afternoon» are not
            // the same answer to somebody checking before a session.
            const machine = await fakeMachine({
                '/health': {
                    code: 200,
                    body: {
                        status: 'ok',
                        capabilities: {
                            app: { ok: true },
                            asr: { ok: true },
                            ollama: { ok: true, proxied: true, detail: null },
                        },
                        hardware: { cpu: 'Ryzen 7', cpuCores: 16, totalMemory: '32GB', freeMemory: '20GB' },
                        whisper: { gpu: true, model: 'large-v3', accelerator: 'RTX 5060 TI (CUDA)' },
                        process: { uptime: '4200s' },
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/status`)).payload);
            expect(body.status).toBe('OK');
            expect(body.health).toMatchObject({
                gpu: true,
                accelerator: 'RTX 5060 TI (CUDA)',
                model: 'large-v3',
                cpu_cores: 16,
                uptime_seconds: 4200,
            });
            expect(body.checked_at).toBeGreaterThan(0);
            // The answers only that machine can give. `image` is false because
            // this one declared no image runtime — which is not the same as the
            // question not being asked.
            expect(body.capabilities).toEqual({
                app: true, asr: true, ollama: true, ollama_detail: null, image: false,
            });

            await machine.close();
        });

        it('carries the card and its free memory as numbers, so a size can be compared to them', async () => {
            // `accelerator` used to be the literal string 'RTX 5060 TI (CUDA)'
            // on every machine, and the memory arrived as "32GB". Neither can
            // answer «does this model fit», which is the question somebody
            // choosing a model for their own computer is actually asking.
            const machine = await fakeMachine({
                '/health': {
                    code: 200,
                    body: {
                        status: 'ok',
                        capabilities: {
                            app: { ok: true },
                            asr: { ok: true },
                            ollama: { ok: false, proxied: false, detail: null },
                        },
                        hardware: {
                            cpu: 'Intel i5-9400F', cpuCores: 6,
                            totalMemory: '32GB', freeMemory: '20GB',
                            os: 'linux', arch: 'x64',
                            ramTotalMB: 32_768, ramFreeMB: 20_480, diskFreeMB: 410_000,
                            gpu: {
                                vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4070',
                                vramTotalMB: 12_282, vramFreeMB: 11_900,
                            },
                        },
                        whisper: { gpu: true, model: 'large-v3', accelerator: 'NVIDIA GeForce RTX 4070 (CUDA)' },
                        process: { uptime: '90s' },
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/status`)).payload);
            expect(body.health).toMatchObject({
                accelerator: 'NVIDIA GeForce RTX 4070 (CUDA)',
                gpu_name: 'NVIDIA GeForce RTX 4070',
                vram_total_mb: 12_282,
                vram_free_mb: 11_900,
                ram_free_mb: 20_480,
                disk_free_mb: 410_000,
                os: 'linux',
            });

            await machine.close();
        });

        it('leaves the hardware numbers null for a machine that does not report them', async () => {
            // A companion app older than the probe. Not knowing is a state the
            // page renders; a zero would be read as "no memory left".
            const machine = await fakeMachine({
                '/health': {
                    code: 200,
                    body: {
                        status: 'ok',
                        capabilities: {
                            app: { ok: true },
                            asr: { ok: true },
                            ollama: { ok: false, proxied: false, detail: null },
                        },
                        hardware: { cpu: 'Ryzen 7', cpuCores: 16, totalMemory: '32GB', freeMemory: '20GB' },
                        whisper: { gpu: true, model: 'large-v3', accelerator: 'CPU' },
                        process: { uptime: '10s' },
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/status`)).payload);
            expect(body.status).toBe('OK');
            expect(body.health.gpu_name).toBeNull();
            expect(body.health.vram_free_mb).toBeNull();
            expect(body.health.disk_free_mb).toBeNull();
            // The old string fields still arrive: this machine is not broken.
            expect(body.health.cpu_cores).toBe(16);

            await machine.close();
        });

        it('refuses a machine answering an older contract instead of half-using it', async () => {
            // No capabilities block means a companion app that predates this
            // contract. It is not used in a degraded mode: half-working and
            // silent about it is the failure this contract exists to end — the
            // model select once offered a curated list of models the machine
            // did not have, and said nothing.
            const machine = await fakeMachine({ '/health': { code: 200, body: { status: 'ok' } } });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/status`)).payload);
            expect(body.status).toBe('INCOMPATIBLE');
            expect(body.detail).toMatch(/lesta-penna-ai-server/);
            expect(body.health).toBeNull();

            await machine.close();
        });

        it('reports Ollama separately from speech-to-text, with the reason it is not there', async () => {
            // A machine can transcribe perfectly and have no Ollama running,
            // and until now nothing could say which of the two was missing.
            const machine = await fakeMachine({
                '/health': {
                    code: 200,
                    body: {
                        status: 'ok',
                        capabilities: {
                            app: { ok: true },
                            asr: { ok: true },
                            ollama: { ok: false, proxied: true, detail: 'connect ECONNREFUSED 127.0.0.1:11434' },
                        },
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/status`)).payload);
            expect(body.status).toBe('OK');
            expect(body.capabilities).toEqual({
                app: true, asr: true, ollama: false,
                ollama_detail: 'connect ECONNREFUSED 127.0.0.1:11434',
                image: false,
            });

            await machine.close();
        });

        it('a switched-off machine is a state, not an error', async () => {
            await mutate('PUT', url, { engine: 'remote', remote_url: 'http://127.0.0.1:9' });

            const response = await get(`${url}/status`);
            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.payload)).toMatchObject({ status: 'UNREACHABLE', health: null });
        });

        it('distinguishes a refused token from a machine that is off', async () => {
            const machine = await fakeMachine({ '/health': { code: 401 } });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            expect(JSON.parse((await get(`${url}/status`)).payload).status).toBe('UNAUTHORIZED');

            await machine.close();
        });

        it('waking returns as soon as the request has left, not when the PC is up', async () => {
            // A boot takes minutes; a request held open that long dies to a
            // proxy timeout and leaves the page unable to say what happened.
            await mutate('PUT', url, {
                engine: 'remote',
                remote_url: 'http://127.0.0.1:9',
                wake: { mac_address: 'AA:BB:CC:DD:EE:FF', method: 'udp', options: { targetHost: '127.0.0.1' } },
            });

            const response = await mutate('POST', `${url}/wake`);
            expect(response.statusCode).toBe(202);
            const body = JSON.parse(response.payload);
            expect(body.status).toBe('WAKING');
            expect(body.boot_timeout_ms).toBeGreaterThan(0);
        });

        it('refuses to wake a table that has no MAC to wake', async () => {
            await mutate('PUT', url, { engine: 'remote', remote_url: 'http://127.0.0.1:9' });

            const body = JSON.parse((await mutate('POST', `${url}/wake`)).payload);
            expect(body.status).toBe('NOT_CONFIGURED');
        });

        it('remembers how many files that machine takes at once, and forgets it on a move', async () => {
            // The pinned «one file at a time» was never about the card being
            // full — it was that nothing on this side could know how full it
            // was. The machine says now, and the answer is kept so the first
            // session of the evening already runs at the right number.
            const machine = await fakeMachine({
                '/health': {
                    code: 200,
                    body: {
                        status: 'ok',
                        capabilities: { app: { ok: true }, asr: { ok: true }, ollama: { ok: false } },
                        asr: { gpu: true, model: 'large-v3', maxConcurrency: 3 },
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });
            await get(`${url}/status`);

            expect(remoteAsrCapacity(GUILD, machine.origin)).toBe(3);
            // A different machine has a different card: the number must not
            // travel with the setting.
            expect(remoteAsrCapacity(GUILD, 'http://100.64.0.77:3001')).toBe(1);

            await machine.close();
        });

        it('lists only the speech models, now that the machine holds other kinds', async () => {
            // The companion app answers one list for every kind of model on that
            // disk — speech, and images once somebody installs a runtime for
            // them. This select chooses what transcribes: an image model landing
            // in it would be offered as a transcription engine.
            const machine = await fakeMachine({
                '/models': {
                    code: 200,
                    body: {
                        current: 'large-v3',
                        models: [
                            { id: 'large-v3', kind: 'asr', engine: 'faster-whisper', sizeOnDiskMB: 2948 },
                            { id: 'klein', kind: 'image', engine: 'comfyui', file: 'klein.safetensors' },
                            // No `kind` at all: a companion app older than the
                            // field, which had only speech to list.
                            { id: 'small', sizeOnDiskMB: 464 },
                        ],
                    },
                },
            });
            await mutate('PUT', url, { engine: 'remote', remote_url: machine.origin });

            const body = JSON.parse((await get(`${url}/models`)).payload);
            expect(body.models).toEqual([
                { id: 'large-v3', size_on_disk_mb: 2948 },
                { id: 'small', size_on_disk_mb: 464 },
            ]);
            expect(body.current).toBe('large-v3');

            await machine.close();
        });
    });

    describe('shutting the machine down by hand', () => {
        const url = `${base}/transcription`;

        it('refuses when the table did not opt in', async () => {
            await mutate('PUT', url, { engine: 'remote', remote_url: 'http://127.0.0.1:9' });

            // Switching off somebody's home computer is an effect that has to be
            // asked for, not inferred — same rule as the automatic one.
            const body = JSON.parse((await mutate('POST', `${url}/shutdown`)).payload);
            expect(body.status).toBe('DISABLED');
        });

        it('refuses when no shutdown token is stored', async () => {
            await mutate('PUT', url, {
                engine: 'remote', remote_url: 'http://127.0.0.1:9', shutdown_enabled: true,
            });

            const body = JSON.parse((await mutate('POST', `${url}/shutdown`)).payload);
            expect(body.status).toBe('NO_TOKEN');
        });

        it('stores the shutdown token, and never gives it back', async () => {
            // Read from the vault since the post-session shutdown existed, and
            // writable from nowhere until this route: remote shutdown was, in
            // practice, unconfigurable from the web.
            const stored = await mutate('PUT', `${url}/shutdown-token`, { value: 'token-di-spegnimento' });
            expect(stored.statusCode).toBe(204);

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.shutdown_token_configured).toBe(true);
            expect(JSON.stringify(body)).not.toContain('token-di-spegnimento');
        });

        it('is a separate permission from reading: one token does not imply the other', async () => {
            await mutate('PUT', `${url}/auth-token`, { value: 'solo-lettura' });

            const body = JSON.parse((await get(url)).payload);
            expect(body.remote.auth_token_configured).toBe(true);
            expect(body.remote.shutdown_token_configured).toBe(false);
        });

        it('refuses an empty token instead of storing one', async () => {
            const response = await mutate('PUT', `${url}/shutdown-token`, { value: '   ' });
            expect(response.statusCode).toBe(400);
        });
    });

    describe('the recap flow', () => {
        const flowUrl = () => `/api/v1/campaigns/${campaignId}/ai-settings/flow`;

        it('it is the campaign\'s choice, not the guild\'s', async () => {
            const saved = await mutate('PUT', flowUrl(), { agentic_summary: true });
            expect(JSON.parse(saved.payload).agentic_summary).toBe(true);

            const view = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            expect(view.agentic_summary).toBe(true);
        });

        it('two campaigns on the same server can choose differently', async () => {
            const other = campaignRepository.createCampaign(GUILD, 'One-shot');
            await mutate('PUT', flowUrl(), { agentic_summary: true });
            await mutate('PUT', `/api/v1/campaigns/${other}/ai-settings/flow`, { agentic_summary: false });

            const first = JSON.parse((await get(`/api/v1/campaigns/${campaignId}/ai-settings/effective`)).payload);
            const second = JSON.parse((await get(`/api/v1/campaigns/${other}/ai-settings/effective`)).payload);
            expect([first.agentic_summary, second.agentic_summary]).toEqual([true, false]);

            db.prepare('DELETE FROM campaigns WHERE id = ?').run(other);
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ?').run('campaign');
        });

        afterEach(() => {
            db.prepare('DELETE FROM tenant_ai_settings WHERE scope = ?').run('campaign');
        });
    });

    describe('catalogo modelli', () => {
        it('propone modelli diversi per i due gruppi, col prezzo di listino', async () => {
            const body = JSON.parse((await get(`${base}/models?provider=gemini`)).payload);

            expect(body.quality.length).toBeGreaterThan(0);
            expect(body.fast.length).toBeGreaterThan(0);
            expect(body.quality.some((m: any) => m.recommended)).toBe(true);
            // The price is seen at the moment of choosing, not only afterwards —
            // as figures the UI can lay out and compare, not spelled into the label.
            expect(body.fast[0].input_per_million).toBeGreaterThan(0);
            expect(body.fast[0].output_per_million).toBeGreaterThan(0);
        });

        it('declares zero cost for local Ollama', async () => {
            const body = JSON.parse((await get(`${base}/models?provider=ollama`)).payload);
            // Not a price of zero: a different kind of cost, which the UI has to
            // word differently — it still takes time and electricity.
            expect(body.quality[0].runs_on_your_hardware).toBe(true);
            expect(body.quality[0].input_per_million).toBeNull();
        });


        it('offers the transcription models, priced per minute of audio', async () => {
            const body = JSON.parse((await get(`${base}/models?provider=gemini`)).payload);

            expect(body.transcription.length).toBeGreaterThan(0);
            // A different billing unit from everything else, and it must not be
            // reported in the per-token fields.
            expect(body.transcription[0].per_minute_usd).toBeGreaterThan(0);
            expect(body.transcription[0].input_per_million).toBeNull();
        });

        it('has no transcription models for a provider that cannot hear', async () => {
            const body = JSON.parse((await get(`${base}/models?provider=ollama`)).payload);
            expect(body.transcription).toEqual([]);
        });

        it('falls back to the last Ollama snapshot when the home PC is off', async () => {
            // Pin the Ollama URL to a port nobody is listening on, simulating
            // the home machine being asleep — the common state of a desktop.
            const remoteUrl = 'http://127.0.0.1:1';
            tenantAiSettingsRepository.put('guild', GUILD, { ollama: { remoteUrl } });
            // Seed the cache with what the PC reported last time it answered.
            tenantAiSettingsRepository.put('guild', GUILD, {
                ...tenantAiSettingsRepository.get('guild', GUILD)?.settings,
                ollamaCache: {
                    models: [
                        { name: 'qwen3:14b', sizeMb: 8583 },
                        { name: 'llama3.2:3b', sizeMb: 1900 },
                    ],
                    fetchedAt: Date.now(),
                    url: remoteUrl,
                },
            });

            const body = JSON.parse((await get(`${base}/models?provider=ollama`)).payload);
            const ids = body.quality.map((m: { id: string }) => m.id);

            // The select now shows what was really on the machine, not a
            // curated guess: an empty home PC + an empty cache is the only
            // case where the curated list stands in.
            expect(ids).toEqual(['qwen3:14b', 'llama3.2:3b']);
        });

        it('discards a cached snapshot if the Ollama URL has changed', async () => {
            const previousUrl = 'http://127.0.0.1:1';
            // Another instant-refusal port, not a routable address: a real unreachable
            // host would hang until listOllamaModels' own 5s abort fires, racing Jest's
            // default 5s test timeout.
            const newUrl = 'http://127.0.0.1:2';
            tenantAiSettingsRepository.put('guild', GUILD, { ollama: { remoteUrl: newUrl } });
            tenantAiSettingsRepository.put('guild', GUILD, {
                ...tenantAiSettingsRepository.get('guild', GUILD)?.settings,
                ollamaCache: {
                    models: [{ name: 'qwen3:14b', sizeMb: 8583 }],
                    fetchedAt: Date.now(),
                    url: previousUrl,
                },
            });

            const body = JSON.parse((await get(`${base}/models?provider=ollama`)).payload);
            // New machine, no answer: the curated list steps in, the stale
            // snapshot does not pretend to know the new node.
            expect(body.quality[0].runs_on_your_hardware).toBe(true);
            expect(body.quality[0].input_per_million).toBeNull();
        });

        it('discards a snapshot written before the entries carried sizes', async () => {
            // `tenant_ai_settings` is one JSON blob and nothing reads its
            // `schema_version` to branch, so there is no migration hook: a row
            // saved by an older version still holds bare strings. Handing those
            // to code that expects objects renders every id as `undefined`, and
            // because it is a cache the only symptom is a quietly wrong list.
            // The old shape must read as no cache at all.
            const remoteUrl = 'http://127.0.0.1:9/ollama/v1';
            tenantAiSettingsRepository.put('guild', GUILD, {
                ollama: { remoteUrl },
                ollamaCache: {
                    models: ['qwen3:14b', 'llama3.2:3b'] as unknown as { name: string; sizeMb: number | null }[],
                    fetchedAt: Date.now(),
                    url: remoteUrl,
                },
            }, 'test');

            const body = JSON.parse((await get(`${base}/models?provider=ollama`)).payload);
            expect(body.quality.every((m: { id: string }) => typeof m.id === 'string')).toBe(true);
            expect(body.quality.some((m: { id: string }) => m.id === undefined)).toBe(false);
            // The node is unreachable and the snapshot was refused, so the
            // curated list stands in — the honest answer, not a list of holes.
            expect(body.source).toBe('unreachable');
        });
    });

    /**
     * Checking a machine before its address is saved.
     *
     * The button used to check the STORED address, so someone who typed theirs and
     * pressed it first — the natural order — was told «not configured» about a
     * computer that was on and answering. Nothing had been asked of it.
     *
     * The fix has a boundary, and the boundary is the point: probing a stored
     * address tells a member what an administrator already chose to store, while
     * probing an arbitrary one is «make this server connect wherever I say and
     * describe what happened». That reach stays with the people who could have
     * saved the address in the first place.
     */
    describe('checking an address that is not saved yet', () => {
        const statusUrl = (candidate?: string) =>
            `/api/v1/guilds/${GUILD}/ai-settings/transcription/status`
            + (candidate ? `?url=${encodeURIComponent(candidate)}` : '');

        it('lets a member check the stored address, as before', async () => {
            const response = await get(statusUrl(), memberCookie);
            expect(response.statusCode).toBe(200);
        });

        it('refuses a member an address of their choosing', async () => {
            const response = await get(statusUrl('http://10.0.0.1:3001'), memberCookie);
            expect(response.statusCode).toBe(403);
        });

        it('lets whoever could save it check it first', async () => {
            const response = await get(statusUrl('http://127.0.0.1:9/'), adminCookie);
            // Nothing listens there, so the answer is UNREACHABLE — a real answer
            // about a real attempt, which is the whole point: not NOT_CONFIGURED,
            // which is what the stored (empty) address would still say.
            expect(response.statusCode).toBe(200);
            expect(JSON.parse(response.body).status).toBe('UNREACHABLE');
        });

        it('applies the same validation the save path does', async () => {
            const response = await get(statusUrl('ftp://somewhere/'), adminCookie);
            expect(response.statusCode).toBe(400);
        });
    });

});
