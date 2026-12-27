/**
 * The card lock, seen from the bot.
 *
 * The property that matters most here is not the locking: it is that **nothing
 * about it is fatal**. A table with no computer configured, or one that is
 * switched off, must still transcribe in the cloud and still draw with Gemini.
 * A lock that refused to let work happen when it could not be taken would break
 * every table that does not own the hardware it exists to arbitrate.
 */

import { AddressInfo } from 'net';
import http from 'http';
import {
    acquireGpuLease,
    releaseGpuLease,
    renewGpuLease,
    runWithGpuLease,
    currentGpuLease,
    gpuLeaseHeaders,
} from '../../../src/bard/ai/gpuLease';
import { runWithSessionScope } from '../../../src/bard/ai/scope';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { db } from '../../../src/db';

const GUILD = 'gpu-lease-guild';

function configureMachine(url: string): void {
    tenantAiSettingsRepository.put('guild', GUILD, { remoteMachine: { url } } as any, null);
}

describe('the lease on the table\'s card', () => {
    afterEach(() => {
        db.prepare('DELETE FROM tenant_ai_settings WHERE scope_id = ?').run(GUILD);
    });

    it('is simply absent when the table has no computer', async () => {
        // Not an error, and not a refusal to work: a table transcribing in the
        // cloud has no card to share and must never wait for one.
        expect(await acquireGpuLease(GUILD, 'session-1')).toBe(false);
        expect(await renewGpuLease(GUILD, 'session-1')).toBe(false);
        await expect(releaseGpuLease(GUILD, 'session-1')).resolves.toBeUndefined();
    });

    it('does not fail the work when the machine is off', async () => {
        // A home computer being off is its normal state. Asking for the lock has
        // to degrade to "no lock", never to a thrown error that fails a session.
        configureMachine('http://127.0.0.1:9');
        expect(await acquireGpuLease(GUILD, 'session-1')).toBe(false);
        await expect(releaseGpuLease(GUILD, 'session-1')).resolves.toBeUndefined();
    });

    it('takes and gives back the card when the machine answers', async () => {
        const seen: Array<{ method: string; url: string }> = [];
        const server = http.createServer((request, response) => {
            seen.push({ method: request.method ?? '', url: request.url ?? '' });
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ holder: 'session-1', waitedMs: 0, queue: [] }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        configureMachine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);

        expect(await acquireGpuLease(GUILD, 'session-1')).toBe(true);
        await releaseGpuLease(GUILD, 'session-1');

        expect(seen).toEqual([
            { method: 'POST', url: '/gpu/lease' },
            { method: 'DELETE', url: '/gpu/lease/session-1' },
        ]);
        await new Promise<void>(resolve => { server.close(() => resolve()); });
    });

    it('carries the key only inside its own scope', () => {
        // The OpenAI client is pooled and built once, while the lease changes per
        // session — so the key has to be read at call time, not baked in.
        expect(currentGpuLease()).toBeUndefined();
        expect(gpuLeaseHeaders()).toEqual({});

        runWithGpuLease('session-9', () => {
            expect(currentGpuLease()).toBe('session-9');
            expect(gpuLeaseHeaders()).toEqual({ 'x-gpu-lease': 'session-9' });
        });

        expect(currentGpuLease()).toBeUndefined();
    });

    it('is back in scope on the far side of the queue, where the worker runs', () => {
        // A BullMQ job restarts in a fresh async context and the ambient key is
        // gone with it. If it is not re-entered here, every call the worker makes
        // presents nothing, takes an implicit lease of its own, and queues behind
        // the lease the session itself is holding: the session waits for a card
        // that only the waiting work can give back.
        expect(runWithSessionScope('session-across-the-queue', () => gpuLeaseHeaders()))
            .toEqual({ 'x-gpu-lease': 'session-across-the-queue' });
    });

    // The wrapper this used to cover is gone: the header is attached by
    // localTransport, and it is asserted there — against a `Headers` instance,
    // which is the shape the SDK actually sends and the shape that broke.
});
