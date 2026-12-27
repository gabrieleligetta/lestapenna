/**
 * HTTP towards a local model, without the deadline nobody chose.
 *
 * `fetch` cannot do this. Undici gives it a 300s headers timeout and a 300s body timeout, and
 * neither is reachable from the standard options: no `signal` disables them, and the `timeout`
 * declared on an SDK client does not either — that one only arms the SDK's own abort, while the
 * transport underneath keeps its five minutes. So `new OpenAI({ timeout: 1_800_000 })` against
 * Ollama promises thirty minutes and delivers five.
 *
 * On a paid provider the distinction is academic: a cloud model answers in seconds, and a socket
 * silent for five minutes really is a broken socket. On the table's own PC it is the opposite — a
 * 27B model spilling into system RAM generates at 3.5 tok/s, so a full session's prefill alone
 * passes five minutes, and the run dies with «Headers Timeout Error» having done nothing wrong.
 * This pipeline deliberately has no client-side deadline (the real one is the BullMQ lock, two
 * hours), so the socket must not invent one.
 *
 * Hence `timeout: 0` on a plain `http.request`. The node is the table's own machine on a LAN or
 * Tailscale — no redirects, no auth, no content negotiation — so the standard library covers it
 * and nothing has to be added to package.json.
 *
 * `fetchWithoutDeadline` buffers the whole response for SDK compatibility. Native Ollama chat can
 * opt into the NDJSON helper at the bottom of this file instead: it exposes complete lines as they
 * arrive without changing the response contract seen by the agent runtime.
 *
 * Every request from here carries the card lease in scope, because everything from here goes to
 * the table's own machine — the cloud adapters keep the global `fetch` on purpose, so the header
 * cannot leak a session id to a provider. Wrapping only the SDK's fetch was not enough: the
 * native chat path and the `num_ctx` probe bypass the SDK entirely, presented no lease, took an
 * implicit one each and queued the session behind itself. That is the summary phase never
 * starting, and it is what the lease was introduced to prevent.
 */

import axios from 'axios';
import * as http from 'http';
import * as https from 'https';
import { StringDecoder } from 'string_decoder';
import { gpuLeaseHeaders } from './gpuLease';

/**
 * A fresh connection per request, because the pooled one is a trap here.
 *
 * Node's global agent has kept `keepAlive: true` since v19, so a finished request leaves its
 * socket in the pool. `llama-server` closes an idle keep-alive connection on its own schedule, and
 * the next POST picks the dead socket out of the pool and writes into it: `ECONNRESET`, three
 * retries deep, while the server sits healthy having received nothing. Buffered replies hid this —
 * the socket was reused immediately — and the diagnostic stream, which leaves the connection idle
 * for as long as the model thinks, exposed it.
 *
 * Measured rather than assumed (`tests/unit/bard/localTransport.keepalive.test.ts`), and the
 * measurement says the trap needs two halves:
 *
 *  - the server must not advertise `Keep-Alive: timeout=N`. Node's client honours that hint and
 *    drops the socket a second early, which is why the companion app — Express, so it sends
 *    `timeout=5` — mostly gets away with it. `llama-server` (cpp-httplib) and Ollama (Go) send no
 *    hint, so Node keeps the socket for its own 5s against the server's own 5s: a dead heat;
 *  - the event loop must be busy when the close arrives. Idle, Node processes the `close` and the
 *    pool is clean every time. Busy, it cannot, and reuse hits a socket that is already gone —
 *    which is this process's normal state between two model calls, because better-sqlite3 is
 *    synchronous and so is the vector arithmetic of a RAG search.
 *
 * A NAT that drops the flow without a FIN — the tailnet, after a long generation — is the case
 * neither half covers: the pooled socket then looks alive forever.
 *
 * The cost is one TCP handshake per call against a machine on the LAN or the tailnet, next to a
 * request that occupies a GPU for minutes. TCP keep-alive probes (below) are a different thing and
 * still needed: they hold the NAT mapping open while a long generation says nothing.
 */
const NO_POOL_HTTP = new http.Agent({ keepAlive: false });
const NO_POOL_HTTPS = new https.Agent({ keepAlive: false });
const unpooledAgent = (target: URL): http.Agent | https.Agent =>
    (target.protocol === 'https:' ? NO_POOL_HTTPS : NO_POOL_HTTP);

/**
 * The same connection policy for the calls that speak to the table's machine through axios —
 * the card lease, transcription, the image node, the settings probes.
 *
 * They are short, so the window is narrower, but the consequence is not: a `renewGpuLease` lost to
 * a dead socket returns `false` in silence, the lease expires mid-run and something else takes the
 * card. Use this instead of the bare `axios` for anything addressed to that machine; the module
 * name is the rule — one door, one transport.
 */
export const localNodeAxios = axios.create({ httpAgent: NO_POOL_HTTP, httpsAgent: NO_POOL_HTTPS });

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
    if (!headers) return {};
    const collected: Record<string, string> = {};
    if (headers instanceof Headers) {
        headers.forEach((value, name) => { collected[name] = value; });
        return collected;
    }
    if (Array.isArray(headers)) {
        for (const [name, value] of headers) collected[name] = value;
        return collected;
    }
    return { ...headers as Record<string, string> };
}

/**
 * `fetch`-shaped, so it can be handed to an SDK that expects the global one.
 *
 * The caller's `signal` is honoured: dropping it would disarm the SDK's own timeout and leave a
 * hung request with nothing at all to stop it.
 */
export function fetchWithoutDeadline(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    return new Promise((resolve, reject) => {
        // The signature has to admit a `Request` to stand in for the global `fetch`, but no caller
        // builds one — the SDK passes a URL string — and reading a Request's body here would have
        // to be async. Refuse it plainly rather than half-supporting it.
        if (typeof input === 'object' && 'url' in input && !(input instanceof URL)) {
            return reject(new Error('fetchWithoutDeadline takes a URL, not a Request'));
        }
        const target = new URL(String(input));
        const transport = target.protocol === 'https:' ? https : http;
        const body = typeof init.body === 'string' ? init.body : init.body ? String(init.body) : undefined;
        const headers = { ...gpuLeaseHeaders(), ...headerRecord(init.headers) };
        if (body !== undefined && !Object.keys(headers).some(name => name.toLowerCase() === 'content-length')) {
            headers['content-length'] = String(Buffer.byteLength(body));
        }

        const request = transport.request(target, {
            method: (init.method || 'GET').toUpperCase(),
            headers,
            agent: unpooledAgent(target),
            timeout: 0
        }, response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
                status: response.statusCode ?? 0,
                statusText: response.statusMessage || '',
                headers: Object.entries(response.headers)
                    .filter(([, value]) => value !== undefined)
                    .map(([name, value]): [string, string] => [name, Array.isArray(value) ? value.join(', ') : String(value)])
            })));
            response.on('error', reject);
        });

        // `timeout: 0` removes Node's deadline, not the network's. A 27B model generating a full
        // narration answers in one non-streaming response: twenty minutes at 3.4 tok/s with not a
        // single byte on the socket. Tailscale, and any NAT in between, drops a flow that quiet,
        // and the next write comes back `read ETIMEDOUT`. Probes every 30s keep the mapping alive.
        request.on('socket', socket => socket.setKeepAlive(true, 30_000));

        const signal = init.signal;
        if (signal) {
            if (signal.aborted) { request.destroy(); return reject(signal.reason); }
            signal.addEventListener('abort', () => {
                request.destroy();
                reject(signal.reason);
            }, { once: true });
        }

        request.on('error', reject);
        request.end(body);
    });
}

/** The same transport for Ollama's own API, which speaks JSON in and JSON out. */
export async function postJsonWithoutDeadline(url: string, payload: unknown): Promise<{ ok: boolean; status: number; text: string }> {
    const response = await fetchWithoutDeadline(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
    });
    return { ok: response.ok, status: response.status, text: await response.text() };
}

export interface JsonLineRequestOptions {
    signal?: AbortSignal;
}

/**
 * POST JSON and expose an Ollama NDJSON response one complete UTF-8 line at a time.
 *
 * Successful bodies are not retained here: the caller can accumulate only the fields it needs.
 * Error bodies are retained so HTTP failures remain as useful as in the buffered path.
 */
export function postJsonLinesWithoutDeadline(
    url: string,
    payload: unknown,
    onLine: (line: string) => void,
    options: JsonLineRequestOptions = {}
): Promise<{ ok: boolean; status: number; text: string }> {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const transport = target.protocol === 'https:' ? https : http;
        const body = JSON.stringify(payload);
        let settled = false;

        const finishReject = (error: unknown) => {
            if (settled) return;
            settled = true;
            reject(error instanceof Error ? error : new Error(String(error)));
        };
        const finishResolve = (value: { ok: boolean; status: number; text: string }) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };

        const request = transport.request(target, {
            method: 'POST',
            headers: {
                ...gpuLeaseHeaders(),
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body))
            },
            agent: unpooledAgent(target),
            timeout: 0
        }, response => {
            const status = response.statusCode ?? 0;
            const ok = status >= 200 && status < 300;

            if (!ok) {
                const chunks: Buffer[] = [];
                response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
                response.on('end', () => finishResolve({ ok, status, text: Buffer.concat(chunks).toString('utf8') }));
                response.on('aborted', () => finishReject(new Error('Ollama NDJSON response aborted')));
                response.on('error', finishReject);
                return;
            }

            const decoder = new StringDecoder('utf8');
            let pending = '';
            const emitLines = (flush: boolean) => {
                let newline: number;
                while ((newline = pending.indexOf('\n')) >= 0) {
                    const line = pending.slice(0, newline).trim();
                    pending = pending.slice(newline + 1);
                    if (line) onLine(line);
                }
                if (flush) {
                    const line = pending.trim();
                    pending = '';
                    if (line) onLine(line);
                }
            };

            response.on('data', chunk => {
                try {
                    pending += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    emitLines(false);
                } catch (error) {
                    // Reject through the Promise only. Passing the same Error to destroy() emits
                    // a second `error` event on the socket and can surface as an unhandled error.
                    finishReject(error);
                    response.destroy();
                    request.destroy();
                }
            });
            response.on('end', () => {
                try {
                    pending += decoder.end();
                    emitLines(true);
                    finishResolve({ ok, status, text: '' });
                } catch (error) {
                    finishReject(error);
                }
            });
            response.on('aborted', () => finishReject(new Error('Ollama NDJSON response aborted')));
            response.on('error', finishReject);
        });

        request.on('socket', socket => socket.setKeepAlive(true, 30_000));

        const signal = options.signal;
        if (signal) {
            if (signal.aborted) {
                request.destroy();
                return finishReject(signal.reason || new Error('Ollama NDJSON request aborted'));
            }
            signal.addEventListener('abort', () => {
                const reason = signal.reason instanceof Error
                    ? signal.reason
                    : new Error('Ollama NDJSON request aborted');
                finishReject(reason);
                request.destroy();
            }, { once: true });
        }

        request.on('error', finishReject);
        request.end(body);
    });
}
