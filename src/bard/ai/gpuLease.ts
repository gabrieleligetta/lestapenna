import { AsyncLocalStorage } from 'async_hooks';
import { localNodeAxios as localNode } from './localTransport';
import { resolveRemoteMachine } from './transcription';
import { logger } from '../../utils/logger';

const log = logger('GpuLease');

/**
 * The table's graphics card, taken for the whole of an activity.
 *
 * One lock lives on that machine (`gpu-lease.ts` there): a session pipeline
 * takes it when it starts transcribing and returns it when the chronicle is
 * published, a lone transcription takes it for itself, a portrait takes it for
 * itself. Whoever arrives while it is busy joins a queue and waits. This is the
 * client side of that, plus the ambient storage that carries the key to the
 * calls which actually use the card.
 *
 * **The key is ours to choose, and it is the lease.** A session uses its session
 * id, an image job its job id. Asking again with a key that already holds it
 * renews rather than deadlocks — which is what makes it safe for the worker that
 * transcribes and the one that summarises to both ask, knowing only the session.
 *
 * **Nothing here is fatal.** A table with no machine configured, or one that is
 * switched off, must not stop a cloud transcription or a Gemini portrait: every
 * function degrades to "no lease" and the work goes on. The lock exists to order
 * access to one card, not to gate the product.
 */

const storage = new AsyncLocalStorage<string>();

/** The lease key in scope, if any. Read by the calls that touch the card. */
export function currentGpuLease(): string | undefined {
    return storage.getStore();
}

export function runWithGpuLease<T>(holder: string, fn: () => T): T {
    return storage.run(holder, fn);
}

/** The header the node reads. One place, so the two call sites cannot drift. */
export function gpuLeaseHeaders(): Record<string, string> {
    const holder = currentGpuLease();
    return holder ? { 'x-gpu-lease': holder } : {};
}

/**
 * Takes the card for this table, waiting in line if somebody has it.
 *
 * The wait is unbounded on purpose: the callers are background work — a session,
 * a queued portrait — and a picture that waits an hour for a long session is the
 * intended behaviour rather than a fault. What is bounded is the *connection*,
 * by the machine's own timeout, and a failure there simply means no lease.
 */
export async function acquireGpuLease(guildId: string, holder: string, ttlMs?: number): Promise<boolean> {
    const machine = resolveRemoteMachine({ guildId });
    if (!machine) return false;
    try {
        const response = await localNode.post(
            `${machine.url}/gpu/lease`,
            { holder, ...(ttlMs ? { ttlMs } : {}) },
            { timeout: machine.timeoutMs, headers: machine.authHeaders },
        );
        const waited = response.data?.waitedMs ?? 0;
        if (waited > 1000) log.info(`Scheda ottenuta dopo ${Math.round(waited / 1000)}s di attesa`, { guildId });
        return true;
    } catch (error: any) {
        // A machine that is off or older than this contract simply has no lock.
        // Refusing to work because we could not take one would be worse than the
        // contention it prevents.
        log.warn(`Nessun lease sulla scheda (${String(error?.message ?? '').slice(0, 120)})`, { guildId });
        return false;
    }
}

/** Pushes the expiry out, for the gaps an agentic pass leaves while it runs tools. */
export async function renewGpuLease(guildId: string, holder: string): Promise<boolean> {
    const machine = resolveRemoteMachine({ guildId });
    if (!machine) return false;
    try {
        await localNode.post(`${machine.url}/gpu/lease/${encodeURIComponent(holder)}/renew`, null, {
            timeout: machine.connectTimeoutMs,
            headers: machine.authHeaders,
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Gives the card back.
 *
 * Never throws: this runs in the `finally` of work that has already succeeded or
 * failed, and an exception here would replace the real outcome with a network
 * error. A release that does not arrive is covered by the lease expiring.
 */
export async function releaseGpuLease(guildId: string, holder: string): Promise<void> {
    const machine = resolveRemoteMachine({ guildId });
    if (!machine) return;
    try {
        await localNode.delete(`${machine.url}/gpu/lease/${encodeURIComponent(holder)}`, {
            timeout: machine.connectTimeoutMs,
            headers: machine.authHeaders,
        });
    } catch (error: any) {
        log.warn(`Rilascio del lease non riuscito, scadrà da sé: ${String(error?.message ?? '').slice(0, 120)}`, { guildId });
    }
}

/*
 * There used to be a `withGpuLease(fetch)` wrapper here, injected into the SDK
 * client. It was removed rather than fixed: `localTransport.ts` attaches the
 * header itself, at the one point every call to the table's machine passes
 * through, and it reads the caller's headers with `headerRecord()` instead of
 * spreading them.
 *
 * That distinction was the bug. `{ ...init.headers }` on the `Headers` instance
 * the OpenAI SDK builds yields `{}`, so a wrapped call arrived at the node with
 * no content-type — and since the wrapper stood aside when no lease was in
 * scope, it corrupted requests only inside a session. Embeddings failed with
 * `400 invalid input` exactly while a chronicle was being written, and nowhere
 * else. Its unit test passed throughout, because it handed the wrapper a plain
 * object.
 */
