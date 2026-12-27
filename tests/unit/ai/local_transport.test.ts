import * as http from 'http';
import { fetchWithoutDeadline, postJsonWithoutDeadline } from '../../../src/bard/ai/localTransport';
import { createOllamaNativeChatCompletion } from '../../../src/bard/ai/ollamaNativeChat';
import { runWithGpuLease } from '../../../src/bard/ai/gpuLease';

/**
 * The transport that talks to the table's own model.
 *
 * What it must not do is what `fetch` does: impose a deadline of its own. That cannot be asserted
 * here without a five-minute test, so what is pinned instead is everything a substitute for the
 * global `fetch` has to get right — status, headers, body, and an abort that still works, since
 * dropping the caller's signal would leave a hung request with nothing to stop it.
 */

let server: http.Server;
let origin: string;
let lastHeaders: http.IncomingHttpHeaders = {};
let lastNativeRequest: { url: string | undefined; body: any } | null = null;
let lastLlamaCppRequest: { url: string | undefined; body: any } | null = null;

beforeAll(async () => {
    server = http.createServer((request, response) => {
        if (request.url === '/slow') return; // never answers: only an abort ends this
        const chunks: Buffer[] = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', () => {
            lastHeaders = request.headers;
            const body = Buffer.concat(chunks).toString('utf8');
            const parsed = body ? JSON.parse(body) : null;
            if (request.url === '/api/chat' && parsed?.model === 'qwen-native') {
                lastNativeRequest = { url: request.url, body: parsed };
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({
                    message: { role: 'assistant', content: '{"ok":true}' },
                    done_reason: 'stop',
                    prompt_eval_count: 123,
                    eval_count: 7
                }));
                return;
            }
            if (request.url === '/api/chat' && parsed?.model === 'qwen-stream') {
                lastNativeRequest = { url: request.url, body: parsed };
                response.writeHead(200, { 'content-type': 'application/x-ndjson' });
                response.write(JSON.stringify({ message: { role: 'assistant', thinking: 'checking ' }, done: false }) + '\n');
                response.write(JSON.stringify({ message: { role: 'assistant', content: '{"ok":' }, done: false }) + '\n');
                response.write(JSON.stringify({
                    message: {
                        role: 'assistant',
                        content: 'true}',
                        tool_calls: [{ function: { name: 'lookup', arguments: { id: 7 } } }]
                    },
                    done: false
                }) + '\n');
                response.end(JSON.stringify({
                    message: { role: 'assistant', content: '' },
                    done: true,
                    done_reason: 'stop',
                    prompt_eval_count: 321,
                    eval_count: 9
                }) + '\n');
                return;
            }
            if (request.url === '/api/chat' && parsed?.model === 'qwen-stream-error') {
                response.writeHead(200, { 'content-type': 'application/x-ndjson' });
                response.write(JSON.stringify({ message: { role: 'assistant', content: 'partial' }, done: false }) + '\n');
                response.end(JSON.stringify({ error: 'runner stopped' }) + '\n');
                return;
            }
            if (request.url === '/api/chat' && parsed?.model === 'qwen-stream-slow') {
                response.writeHead(200, { 'content-type': 'application/x-ndjson' });
                response.write(JSON.stringify({ message: { role: 'assistant', content: 'still running' }, done: false }) + '\n');
                return;
            }
            if (request.url === '/v1/chat/completions') {
                lastLlamaCppRequest = { url: request.url, body: parsed };
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({
                    choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 456, completion_tokens: 8 }
                }));
                return;
            }
            response.writeHead(request.url === '/boom' ? 500 : 200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ method: request.method, echoed: parsed }));
        });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
});

describe('fetchWithoutDeadline', () => {
    it('sends the measured context and keep-alive through native /api/chat', async () => {
        const result = await createOllamaNativeChatCompletion({
            baseUrl: `${origin}/v1`,
            model: 'qwen-native',
            messages: [{ role: 'user', content: 'hello' }],
            numCtx: 262_144,
            numPredict: 8_000,
            format: 'json',
            keepAlive: '60m'
        });

        expect(lastNativeRequest).toEqual({
            url: '/api/chat',
            body: {
                model: 'qwen-native',
                messages: [{ role: 'user', content: 'hello' }],
                stream: false,
                options: { num_ctx: 262_144, num_predict: 8_000 },
                keep_alive: '60m',
                format: 'json'
            }
        });
        expect(result.choices[0].message.content).toBe('{"ok":true}');
        expect(result.choices[0].finish_reason).toBe('stop');
        expect(result.usage).toEqual({ prompt_tokens: 123, completion_tokens: 7 });
    });

    it('streams diagnostics but preserves the buffered completion contract', async () => {
        const result = await createOllamaNativeChatCompletion({
            baseUrl: `${origin}/v1`,
            model: 'qwen-stream',
            messages: [{ role: 'user', content: 'hello' }],
            numCtx: 262_144,
            numPredict: 32_768,
            diagnosticStream: true
        });

        expect(lastNativeRequest?.body.stream).toBe(true);
        expect(result.choices[0]).toEqual({
            message: {
                role: 'assistant',
                content: '{"ok":true}',
                thinking: 'checking ',
                tool_calls: [{ function: { name: 'lookup', arguments: { id: 7 } } }]
            },
            finish_reason: 'stop'
        });
        expect(result.usage).toEqual({ prompt_tokens: 321, completion_tokens: 9 });
    });

    it('adapts the native request to a directly configured llama.cpp endpoint', async () => {
        process.env.LLAMA_CPP_CHAT_BASE_URL = `${origin}/v1`;
        try {
            const result = await createOllamaNativeChatCompletion({
                baseUrl: 'http://unused-ollama.invalid/v1',
                model: 'qwen-fork',
                messages: [{ role: 'user', content: 'hello' }],
                numCtx: 131_072,
                numPredict: 8_000,
                temperature: 0,
                think: 'medium',
                tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                toolChoice: 'required'
            });

            expect(lastLlamaCppRequest).toEqual({
                url: '/v1/chat/completions',
                body: {
                    model: 'qwen-fork',
                    messages: [{ role: 'user', content: 'hello' }],
                    stream: false,
                    cache_prompt: true,
                    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
                    tool_choice: 'required',
                    temperature: 0,
                    max_tokens: 8_000,
                    reasoning_effort: 'medium'
                }
            });
            expect(result.usage).toEqual({ prompt_tokens: 456, completion_tokens: 8 });
        } finally {
            delete process.env.LLAMA_CPP_CHAT_BASE_URL;
        }
    });

    it('maps the shared high level to the xhigh spelling required by Bonsai on llama.cpp', async () => {
        process.env.LLAMA_CPP_CHAT_BASE_URL = origin;
        try {
            await createOllamaNativeChatCompletion({
                baseUrl: 'http://unused-ollama.invalid/v1',
                model: 'bonsai-2',
                messages: [{ role: 'user', content: 'hello' }],
                numCtx: 262_144,
                think: 'high',
            });

            expect(lastLlamaCppRequest?.body.reasoning_effort).toBe('xhigh');
        } finally {
            delete process.env.LLAMA_CPP_CHAT_BASE_URL;
        }
    });

    it('maps a JSON schema and disabled thinking for llama.cpp', async () => {
        process.env.LLAMA_CPP_CHAT_BASE_URL = origin;
        try {
            await createOllamaNativeChatCompletion({
                baseUrl: 'http://unused-ollama.invalid/v1',
                model: 'qwen-fork',
                messages: [{ role: 'user', content: 'hello' }],
                numCtx: 131_072,
                think: false,
                format: { type: 'object', properties: { ok: { type: 'boolean' } } }
            });

            expect(lastLlamaCppRequest?.body.reasoning_effort).toBe('none');
            expect(lastLlamaCppRequest?.body.response_format).toEqual({
                type: 'json_schema',
                json_schema: {
                    name: 'output',
                    strict: true,
                    schema: { type: 'object', properties: { ok: { type: 'boolean' } } }
                }
            });
        } finally {
            delete process.env.LLAMA_CPP_CHAT_BASE_URL;
        }
    });

    it('logs a bounded, escaped thinking preview only when explicitly enabled', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await createOllamaNativeChatCompletion({
                baseUrl: `${origin}/v1`,
                model: 'qwen-stream',
                messages: [{ role: 'user', content: 'hello' }],
                numCtx: 262_144,
                diagnosticStream: true,
                streamThinkingPreviewChars: 7
            });

            expect(log.mock.calls.map(call => call.join(' '))).toContain(
                '[Ollama/Thinking] Δ 9 chars (2 iniziali omessi): "ecking "'
            );
        } finally {
            log.mockRestore();
        }
    });

    it('fails loudly when Ollama reports an error inside an HTTP 200 stream', async () => {
        await expect(createOllamaNativeChatCompletion({
            baseUrl: `${origin}/v1`,
            model: 'qwen-stream-error',
            messages: [{ role: 'user', content: 'hello' }],
            numCtx: 262_144,
            diagnosticStream: true
        })).rejects.toThrow('Ollama native chat stream error: runner stopped');
    });

    it('stops an active stream at the configured absolute wall-clock limit', async () => {
        await expect(createOllamaNativeChatCompletion({
            baseUrl: `${origin}/v1`,
            model: 'qwen-stream-slow',
            messages: [{ role: 'user', content: 'hello' }],
            numCtx: 262_144,
            diagnosticStream: true,
            streamHeartbeatMs: 1_000,
            streamMaxMs: 100
        })).rejects.toThrow('exceeded absolute limit of 100ms');
    });

    it('posts JSON and reads the answer back', async () => {
        const response = await postJsonWithoutDeadline(`${origin}/api/chat`, { model: 'qwen', numCtx: 262144 });
        expect(response.ok).toBe(true);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)).toEqual({ method: 'POST', echoed: { model: 'qwen', numCtx: 262144 } });
    });

    it('reports a failure as a status rather than throwing', async () => {
        const response = await postJsonWithoutDeadline(`${origin}/boom`, {});
        expect(response.ok).toBe(false);
        expect(response.status).toBe(500);
    });

    it('carries the response headers, which an SDK reads', async () => {
        const response = await fetchWithoutDeadline(`${origin}/api/tags`);
        expect(response.headers.get('content-type')).toBe('application/json');
    });

    it("honours the caller's abort, so an SDK timeout still bites", async () => {
        await expect(
            fetchWithoutDeadline(`${origin}/slow`, { signal: AbortSignal.timeout(150) })
        ).rejects.toBeDefined();
    });

    it('keeps the socket alive, so a long silent generation is not dropped from under it', async () => {
        const applied: Array<[boolean, number]> = [];
        const original = require('net').Socket.prototype.setKeepAlive;
        require('net').Socket.prototype.setKeepAlive = function (enable: boolean, delay: number) {
            applied.push([enable, delay]);
            return original.call(this, enable, delay);
        };
        try {
            await fetchWithoutDeadline(`${origin}/api/tags`);
        } finally {
            require('net').Socket.prototype.setKeepAlive = original;
        }
        expect(applied).toContainEqual([true, 30_000]);
    });

    // The deadlock this closes: the SDK's fetch was wrapped, these two paths were not, so the
    // summary phase presented no lease and queued behind the lease of the session it was ending.
    it('carries the card lease on the buffered path', async () => {
        await runWithGpuLease('session-holding-the-card', () =>
            postJsonWithoutDeadline(`${origin}/api/chat`, { model: 'qwen' }));
        expect(lastHeaders['x-gpu-lease']).toBe('session-holding-the-card');
    });

    it('carries the card lease on the streaming path', async () => {
        await runWithGpuLease('session-holding-the-card', () => createOllamaNativeChatCompletion({
            baseUrl: origin,
            model: 'qwen-stream',
            messages: [{ role: 'user', content: 'ping' }],
            numCtx: 262_144
        }));
        expect(lastHeaders['x-gpu-lease']).toBe('session-holding-the-card');
    });

    // The regression that cost a week of silent RAG: the SDK hands `fetch` a
    // `Headers` instance, and the lease used to be added by spreading it into an
    // object literal — which drops every header there is. The node then had no
    // content-type, could not parse the body, and Ollama answered `invalid
    // input` to an embedding it never received.
    it("keeps the caller's headers when they arrive as a Headers instance, lease included", async () => {
        await runWithGpuLease('session-holding-the-card', () => fetchWithoutDeadline(`${origin}/api/chat`, {
            method: 'POST',
            headers: new Headers({ 'content-type': 'application/json' }),
            body: JSON.stringify({ model: 'qwen' })
        }));
        expect(lastHeaders['content-type']).toBe('application/json');
        expect(lastHeaders['x-gpu-lease']).toBe('session-holding-the-card');
    });

    it('sends no lease header when none is in scope, so a cloud call stays anonymous', async () => {
        await postJsonWithoutDeadline(`${origin}/api/chat`, { model: 'qwen' });
        expect(lastHeaders['x-gpu-lease']).toBeUndefined();
    });

    it('refuses a Request instead of half-supporting it', async () => {
        await expect(fetchWithoutDeadline(new Request(`${origin}/api/tags`))).rejects.toThrow(/takes a URL/);
    });
});

/**
 * Where a table's Ollama node lives.
 *
 * `tenantOllamaUrl` used to skip the field that declares it and infer the address from the
 * *transcription* settings — which holds only while the table also runs Whisper on that machine.
 * A table with `transcription.engine: "cloud"` and a perfectly good `ollama.remoteUrl` got no base
 * URL at all, and the OpenAI-compatible client then fell back to OpenAI's own endpoint carrying
 * Ollama's placeholder key: `401 Incorrect API key provided: ollama`. A local arm reaching for a
 * paid provider, and the only trace a failed RAG search.
 */
/**
 * The same bug, in the three places that ask *about* the machine rather than
 * about transcription: its status, waking it, switching it off. All three read
 * `resolveTranscription`, whose `remote` branch only exists while the table is
 * transcribing there — so a table that moved to a batch was told its perfectly
 * configured PC was "not configured", and could neither wake nor stop it.
 */
describe('resolveRemoteMachine', () => {
    const load = () => {
        jest.resetModules();
        const repo = require('../../../src/db/repositories/TenantAiSettingsRepository');
        // The machine's tokens are not what this is about, and reading them
        // would want a database this suite does not stand up.
        const secrets = require('../../../src/db/repositories/TenantSecretsRepository');
        jest.spyOn(secrets.tenantSecretsRepository, 'getDecrypted').mockReturnValue(null);
        return { repo, mod: require('../../../src/bard/ai/transcription') };
    };

    it.each(['remote', 'batch', 'cloud'])('finds the machine with engine %s', (engine) => {
        const { repo, mod } = load();
        jest.spyOn(repo.tenantAiSettingsRepository, 'get').mockReturnValue({
            settings: { transcription: { engine, remote: { url: 'http://10.0.0.5:3001/' } } }
        } as any);
        // The trailing slash goes, as it does for the transcription path.
        expect(mod.resolveRemoteMachine({ guildId: 'g1' })?.url).toBe('http://10.0.0.5:3001');
    });

    it('is null only when there is genuinely no address', () => {
        const { repo, mod } = load();
        jest.spyOn(repo.tenantAiSettingsRepository, 'get').mockReturnValue({
            settings: { transcription: { engine: 'cloud' } }
        } as any);
        expect(mod.resolveRemoteMachine({ guildId: 'g1' })).toBeNull();
    });
});

describe('tenantOllamaUrl', () => {
    const load = () => {
        jest.resetModules();
        const repo = require('../../../src/db/repositories/TenantAiSettingsRepository');
        return { repo, mod: require('../../../src/bard/ai/embeddings') };
    };

    it('reads the declared node before guessing from anything else', () => {
        const { repo, mod } = load();
        jest.spyOn(repo.tenantAiSettingsRepository, 'get').mockReturnValue({
            settings: {
                ollama: { remoteUrl: 'http://100.64.0.16:11434/v1' },
                transcription: { engine: 'cloud' }
            }
        } as any);
        expect(mod.tenantOllamaUrl({ guildId: 'g1' })).toBe('http://100.64.0.16:11434/v1');
    });

    it('still falls back to the Whisper machine when no node is declared', () => {
        const { repo, mod } = load();
        jest.spyOn(repo.tenantAiSettingsRepository, 'get').mockReturnValue({
            settings: { transcription: { engine: 'remote', remote: { url: 'http://10.0.0.5:3001' } } }
        } as any);
        expect(mod.tenantOllamaUrl({ guildId: 'g1' })).toBe('http://10.0.0.5:3001/ollama/v1');
    });

    /**
     * The second half of the same bug, found the same way — by a table looking
     * at a select full of models its machine did not have.
     *
     * The fallback read the *resolved* engine, so it only produced an address
     * while the table was actually transcribing on that PC. Move transcription
     * to a batch or to the cloud and the address vanished, though the machine
     * was still there with Ollama on it. The address is stored; whether it is
     * currently transcribing is a different question.
     */
    it.each(['batch', 'cloud'])('keeps the address when transcription moved to %s', (engine) => {
        const { repo, mod } = load();
        jest.spyOn(repo.tenantAiSettingsRepository, 'get').mockReturnValue({
            settings: { transcription: { engine, remote: { url: 'http://10.0.0.5:3001' } } }
        } as any);
        expect(mod.tenantOllamaUrl({ guildId: 'g1' })).toBe('http://10.0.0.5:3001/ollama/v1');
    });
});
