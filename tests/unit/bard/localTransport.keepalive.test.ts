import * as net from 'net';
import { fetchWithoutDeadline, localNodeAxios } from '../../../src/bard/ai/localTransport';

/**
 * A keep-alive server that behaves like the ones this transport actually talks to: it does NOT
 * advertise `Keep-Alive: timeout=N` — cpp-httplib (llama-server) and Go (Ollama) do not — and it
 * closes a connection that has been idle for `idleMs`.
 */
function hintlessKeepAliveServer(idleMs: number): Promise<{ port: number; close: () => void }> {
    const server = net.createServer(socket => {
        let timer: NodeJS.Timeout;
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => socket.end(), idleMs);
        };
        socket.on('data', chunk => {
            if (!chunk.toString().includes('\r\n\r\n')) return;
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\n{}');
            arm();
        });
        socket.on('error', () => { /* the peer hanging up is the point of this fixture */ });
        arm();
    });
    return new Promise(resolve => server.listen(0, () => resolve({
        port: (server.address() as net.AddressInfo).port,
        close: () => server.close(),
    })));
}

/** Blocks the event loop, the way a synchronous better-sqlite3 pass or a RAG scan does. */
function blockEventLoop(ms: number): void {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* deliberately busy */ }
}

describe('local transport connection policy', () => {
    it('survives a request whose predecessor was left idle while the event loop was busy', async () => {
        const idleMs = 300;
        const server = await hintlessKeepAliveServer(idleMs);
        try {
            const url = `http://127.0.0.1:${server.port}/api/chat`;
            const first = await fetchWithoutDeadline(url, { method: 'POST', body: '{}' });
            expect(first.status).toBe(200);

            // The server drops the connection during this window and the loop cannot notice.
            // A pooled socket would be handed to the next request and fail with ECONNRESET.
            blockEventLoop(idleMs * 2);

            const second = await fetchWithoutDeadline(url, { method: 'POST', body: '{}' });
            expect(second.status).toBe(200);
        } finally {
            server.close();
        }
    });

    it('sends the axios calls addressed to the table machine down an unpooled connection too', () => {
        expect(localNodeAxios.defaults.httpAgent?.options?.keepAlive).toBe(false);
        expect(localNodeAxios.defaults.httpsAgent?.options?.keepAlive).toBe(false);
    });
});
