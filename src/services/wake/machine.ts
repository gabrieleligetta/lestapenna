/**
 * The table's PC, awake — for whoever is about to use it.
 *
 * Waking it used to be the transcription worker's private business, because
 * transcription was the only thing that ran there. It is not any more: the
 * analyst, the writer, the reconciliation, the portraits and the chat all reach
 * the same machine through the companion app, and every one of them found it
 * asleep and reported a connection error instead of switching it on. Worse on a
 * retry, which is exactly when the machine has had time to go back to sleep.
 *
 * So the gate lives here, once, and every path goes through it.
 *
 * Two guards make it safe to call from a hot path. Concurrent callers share one
 * attempt, because a machine boots once however many callers are waiting; and a
 * failed attempt is remembered for a cooldown, because otherwise a machine that
 * is genuinely gone would charge every single call the full boot timeout.
 */

import { localNodeAxios as localNode } from '../../bard/ai/localTransport';
import { wakeAndWait } from './index';
import { logger } from '../../utils/logger';
import { aiResource, resourceProtection } from '../resourceProtection';

const log = logger('TableMachine');

/** The shape `resolveRemoteMachine()` returns, named structurally to avoid a cycle. */
export interface TableMachine {
    url: string;
    connectTimeoutMs: number;
    authHeaders: Record<string, string>;
    wake: {
        macAddress: string | null;
        method: string;
        options: Record<string, string | number | undefined>;
        secrets: Record<string, string | undefined>;
        bootTimeoutMs: number;
        pollIntervalMs: number;
    };
}

export type MachineOfflineReason =
    /** It is not answering and the table gave us no way to switch it on. */
    | 'MACHINE_OFFLINE_NO_WOL'
    /** We sent the magic packet (or the router request) and it did not come back. */
    | 'MACHINE_WAKE_FAILED';

export type MachineAwake =
    | { awake: true; health: unknown }
    | { awake: false; reason: MachineOfflineReason; detail: string };

/** Long enough that a dead machine is not re-dialled per call, short enough that a table that just switched it on is not kept waiting. */
const FAILURE_COOLDOWN_MS = 60_000;

const inFlight = new Map<string, Promise<MachineAwake>>();
const lastFailure = new Map<string, { at: number; reason: string }>();
const lastProbe = new Map<string, number>();

async function health(machine: TableMachine): Promise<unknown> {
    const response = await localNode.get(`${machine.url}/health`, {
        timeout: machine.connectTimeoutMs,
        headers: machine.authHeaders,
    });
    return response.data;
}

/**
 * `guildId` is what turns a log line into something the table can act on: a
 * machine nobody can wake remotely is not a failure to swallow, it is a person
 * who has to walk over and press a button, and they only learn that if we say
 * so where they look. The incident closes by itself the next time it answers.
 */
export async function ensureTableMachineAwake(
    machine: TableMachine,
    guildId?: string,
    now: () => number = Date.now,
): Promise<MachineAwake> {
    const running = inFlight.get(machine.url);
    if (running) return running;

    const offline = (reason: MachineOfflineReason, detail: string): MachineAwake => {
        if (guildId) resourceProtection.openIncident(guildId, aiResource('ollama'), reason, detail);
        return { awake: false, reason, detail };
    };
    const online = <T extends MachineAwake>(result: T): T => {
        if (guildId) resourceProtection.resolveIncident(guildId, aiResource('ollama'));
        return result;
    };

    const attempt = (async (): Promise<MachineAwake> => {
        try {
            return online({ awake: true, health: await health(machine) });
        } catch {
            // Nothing to wake: a table that configured no MAC has told us this
            // machine is either on or unavailable, and insisting only adds delay.
            // It still has to be told, or the session simply stops with nobody
            // knowing that switching a computer on is all it needed.
            if (!machine.wake.macAddress) {
                return offline('MACHINE_OFFLINE_NO_WOL', machine.url);
            }
            const failed = lastFailure.get(machine.url);
            if (failed && now() - failed.at < FAILURE_COOLDOWN_MS) {
                return offline('MACHINE_WAKE_FAILED', `${machine.url}: ${failed.reason}`);
            }

            log.info('Table machine offline — switching it on', { url: machine.url });
            const result = await wakeAndWait({
                macAddress: machine.wake.macAddress,
                method: machine.wake.method,
                options: machine.wake.options,
                secrets: machine.wake.secrets,
                healthUrl: `${machine.url}/health`,
                healthHeaders: machine.authHeaders,
                bootTimeoutMs: machine.wake.bootTimeoutMs,
                pollIntervalMs: machine.wake.pollIntervalMs,
            });
            if (!result.success) {
                lastFailure.set(machine.url, { at: now(), reason: result.reason });
                return offline('MACHINE_WAKE_FAILED', `${machine.url}: ${result.reason}`);
            }
            lastFailure.delete(machine.url);
            try {
                return online({ awake: true, health: await health(machine) });
            } catch {
                // It answered the wake poll a moment ago, so it is up; only this
                // one read failed, and the caller's own call will say if it matters.
                return online({ awake: true, health: null });
            }
        }
    })().finally(() => {
        if (inFlight.get(machine.url) === attempt) inFlight.delete(machine.url);
    });

    inFlight.set(machine.url, attempt);
    return attempt;
}

/**
 * Closes a machine incident once the machine answers again by itself.
 *
 * `ensureTableMachineAwake` resolves the incident only when something calls it,
 * and between sessions nothing does: a PC that came back on its own left the
 * guild on «degraded» until the next session happened to wake it. The
 * incident notifier calls this on its tick instead.
 *
 * It never wakes anything. Switching on a machine the table left off is not
 * ours to do on a timer, so this is the health read and nothing else, at most
 * once per cooldown per machine.
 */
export async function probeTableMachine(
    machine: TableMachine,
    guildId: string,
    now: () => number = Date.now,
): Promise<boolean> {
    if (inFlight.has(machine.url)) return false;
    const at = now();
    const previous = lastProbe.get(machine.url);
    if (previous !== undefined && at - previous < FAILURE_COOLDOWN_MS) return false;
    lastProbe.set(machine.url, at);
    try {
        await health(machine);
    } catch {
        return false;
    }
    // Otherwise the next real call would still answer WAKE_FAILED from the cooldown.
    lastFailure.delete(machine.url);
    resourceProtection.resolveIncident(guildId, aiResource('ollama'));
    return true;
}

/** Test seam: the cooldown and the in-flight map are process-wide. */
export function resetTableMachineState(): void {
    inFlight.clear();
    lastFailure.clear();
    lastProbe.clear();
}
