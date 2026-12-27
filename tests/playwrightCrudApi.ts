import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// A browser test must never fall through to data/dnd_bot.db or a paid provider.
const testDb = process.env.DB_PATH;
if (!testDb || ![tmpdir(), '/private/tmp', '/tmp'].some((root) =>
    resolve(testDb).startsWith(resolve(root) + '/'))) {
    throw new Error('Playwright CRUD requires DB_PATH under the temporary directory');
}
process.env.NODE_ENV = 'test';
process.env.DISABLE_REDIS = 'true';
process.env.WEB_STANDALONE_PREVIEW = 'true';
process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:4173';
process.env.DISCORD_BOT_TOKEN = 'playwright-test-token';
process.env.AI_CONFIG_LOCAL = resolve(__dirname, 'fixtures/ai.config.test.json');
process.env.MEDIA_STORAGE_DRIVER = 'local';
process.env.MEDIA_LOCAL_DIR = resolve(dirname(testDb), 'media');
process.env.REPORTS_STORAGE_DRIVER = 'local';
process.env.REPORTS_LOCAL_DIR = resolve(dirname(testDb), 'reports');
process.env.EMAIL_DRY_RUN = 'true';
process.env.EMAIL_DRY_RUN_DIR = resolve(dirname(testDb), 'email');
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
for (const key of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY']) process.env[key] = '';

const guildId = 'playwright-crud-guild';
const userId = 'playwright-crud-user';

async function main() {
    // Exercises the same native Ollama route as a table PC, without external calls.
    const ollama = createServer((request, response) => {
        response.setHeader('content-type', 'application/json');
        if (request.url === '/api/ps') return response.end('{"models":[]}');
        if (request.url !== '/api/embed' || request.method !== 'POST') {
            response.statusCode = 404;
            return response.end('{}');
        }
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            const input = JSON.parse(body).input as string[];
            const embeddings = input.map((text) => {
                const vector = Array<number>(1024).fill(0);
                for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
                    let hash = 0;
                    for (const char of word) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
                    vector[hash % vector.length] += 1;
                }
                return vector;
            });
            response.end(JSON.stringify({ embeddings, prompt_eval_count: input.length }));
        });
    });
    await new Promise<void>((done) => ollama.listen(4175, '127.0.0.1', done));

    const { campaignRepository, db } = await import('../src/db');
    const { tenantAiSettingsRepository } = await import('../src/db/repositories/TenantAiSettingsRepository');
    const { signIn } = await import('./fixtures/signIn');
    const { createNestApp } = await import('../src/api/main');

    const campaignId = campaignRepository.createCampaign(guildId, 'Playwright CRUD table');
    tenantAiSettingsRepository.put('guild', guildId, {
        ollama: { remoteUrl: 'http://127.0.0.1:4175/v1' },
        embedding: { provider: 'ollama', model: 'qwen3-embedding:0.6b' },
    });
    await signIn('playwright-crud-session', {
        discordUserId: userId,
        username: 'tester',
        globalName: 'Playwright Tester',
        avatar: null,
        accessToken: 'unused',
        refreshToken: 'unused',
        tokenExpiresAt: Date.now() + 86_400_000,
        guilds: [{ id: guildId, name: 'Playwright CRUD guild', icon: null, canManage: true }],
        guildsFetchedAt: Date.now(),
    });

    const app = await createNestApp();
    await app.listen(4174, '127.0.0.1');
    console.log(`Playwright CRUD API ready on campaign ${campaignId}, DB ${db.name}`);
    const close = async () => { await app.close(); ollama.close(); };
    process.once('SIGTERM', () => { void close().then(() => process.exit(0)); });
    process.once('SIGINT', () => { void close().then(() => process.exit(0)); });
}

void main().catch((error) => { console.error(error); process.exit(1); });
