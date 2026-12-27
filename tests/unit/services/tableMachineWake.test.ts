/**
 * Waking the table's PC used to be the transcription worker's private business,
 * because transcription was the only thing that ran there. The analyst, the
 * writer, the reconciliation, the portraits and the chat reach the same machine
 * and used to report a connection error at it instead — worst of all on a
 * retry, which is precisely when it has had time to go back to sleep.
 */

const get = jest.fn();
jest.mock('axios', () => {
    const stub = { get: (...args: unknown[]) => get(...args), create: () => stub };
    return stub;
});

const wakeAndWait = jest.fn();
jest.mock('../../../src/services/wake', () => ({
    wakeAndWait: (...args: unknown[]) => wakeAndWait(...args),
}));

const openIncident = jest.fn();
const resolveIncident = jest.fn();
jest.mock('../../../src/services/resourceProtection', () => ({
    aiResource: (provider: string) => `ai:${provider}`,
    resourceProtection: {
        openIncident: (...args: unknown[]) => openIncident(...args),
        resolveIncident: (...args: unknown[]) => resolveIncident(...args),
    },
}));

import { ensureTableMachineAwake, probeTableMachine, resetTableMachineState } from '../../../src/services/wake/machine';

const machine = {
    url: 'http://table.local:8080',
    connectTimeoutMs: 1000,
    authHeaders: { 'x-auth-token': 'shhh' },
    wake: {
        macAddress: 'aa:bb:cc:dd:ee:ff',
        method: 'udp',
        options: {},
        secrets: {},
        bootTimeoutMs: 180_000,
        pollIntervalMs: 5_000,
    },
};

beforeEach(() => {
    jest.clearAllMocks();
    resetTableMachineState();
});

describe('the table machine gate', () => {
    it('does not wake a machine that is already answering', async () => {
        get.mockResolvedValue({ data: { asr: 'ready' } });

        await expect(ensureTableMachineAwake(machine)).resolves.toEqual({ awake: true, health: { asr: 'ready' } });
        expect(wakeAndWait).not.toHaveBeenCalled();
    });

    it('switches it on when it is asleep, and reports it awake', async () => {
        get.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValueOnce({ data: { asr: 'ready' } });
        wakeAndWait.mockResolvedValue({ success: true, elapsedMs: 42_000 });

        await expect(ensureTableMachineAwake(machine)).resolves.toEqual({ awake: true, health: { asr: 'ready' } });
        expect(wakeAndWait).toHaveBeenCalledWith(expect.objectContaining({
            macAddress: 'aa:bb:cc:dd:ee:ff', healthUrl: 'http://table.local:8080/health',
        }));
    });

    it('tells the guild to switch it on when there is no way to do it remotely', async () => {
        get.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(ensureTableMachineAwake({ ...machine, wake: { ...machine.wake, macAddress: null } }, 'guild-1'))
            .resolves.toMatchObject({ awake: false, reason: 'MACHINE_OFFLINE_NO_WOL' });

        expect(wakeAndWait).not.toHaveBeenCalled();
        expect(openIncident).toHaveBeenCalledWith('guild-1', 'ai:ollama', 'MACHINE_OFFLINE_NO_WOL', machine.url);
    });

    it('tells the guild when the wake-up itself did not bring it back', async () => {
        get.mockRejectedValue(new Error('ECONNREFUSED'));
        wakeAndWait.mockResolvedValue({ success: false, reason: 'boot_timeout' });

        await expect(ensureTableMachineAwake(machine, 'guild-1'))
            .resolves.toMatchObject({ awake: false, reason: 'MACHINE_WAKE_FAILED' });

        expect(openIncident).toHaveBeenCalledWith(
            'guild-1', 'ai:ollama', 'MACHINE_WAKE_FAILED', expect.stringContaining('boot_timeout'));
    });

    it('takes the warning back down as soon as the machine answers', async () => {
        get.mockResolvedValue({ data: {} });

        await ensureTableMachineAwake(machine, 'guild-1');

        expect(resolveIncident).toHaveBeenCalledWith('guild-1', 'ai:ollama');
        expect(openIncident).not.toHaveBeenCalled();
    });

    it('boots once however many callers are waiting for it', async () => {
        get.mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValue({ data: {} });
        wakeAndWait.mockResolvedValue({ success: true, elapsedMs: 1 });

        const [a, b, c] = await Promise.all([
            ensureTableMachineAwake(machine),
            ensureTableMachineAwake(machine),
            ensureTableMachineAwake(machine),
        ]);

        expect([a, b, c].every(r => r.awake)).toBe(true);
        expect(wakeAndWait).toHaveBeenCalledTimes(1);
    });

    it('does not charge every later call a full boot timeout after a failure', async () => {
        get.mockRejectedValue(new Error('ECONNREFUSED'));
        wakeAndWait.mockResolvedValue({ success: false, reason: 'boot_timeout' });
        let now = 1_000_000;

        await expect(ensureTableMachineAwake(machine, undefined, () => now))
            .resolves.toMatchObject({ awake: false, reason: 'MACHINE_WAKE_FAILED' });
        now += 30_000;
        await expect(ensureTableMachineAwake(machine, undefined, () => now))
            .resolves.toMatchObject({ awake: false, reason: 'MACHINE_WAKE_FAILED' });
        expect(wakeAndWait).toHaveBeenCalledTimes(1);

        // Past the cooldown it tries again: the table may have switched it on.
        now += 40_000;
        await ensureTableMachineAwake(machine, undefined, () => now);
        expect(wakeAndWait).toHaveBeenCalledTimes(2);
    });
});

describe('the recheck of a machine that came back on its own', () => {
    it('closes the incident and clears the cooldown when the machine answers', async () => {
        // A failed wake leaves a cooldown behind.
        get.mockRejectedValue(new Error('ECONNREFUSED'));
        wakeAndWait.mockResolvedValue({ success: false, reason: 'boot_timeout' });
        await ensureTableMachineAwake(machine, 'guild-1');

        get.mockResolvedValue({ data: { asr: 'ready' } });
        await expect(probeTableMachine(machine, 'guild-1')).resolves.toBe(true);
        expect(resolveIncident).toHaveBeenCalledWith('guild-1', 'ai:ollama');

        // The next real call goes straight through instead of answering from the cooldown.
        await expect(ensureTableMachineAwake(machine, 'guild-1')).resolves.toMatchObject({ awake: true });
    });

    it('leaves the incident open while the machine is still off', async () => {
        get.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(probeTableMachine(machine, 'guild-1')).resolves.toBe(false);
        expect(resolveIncident).not.toHaveBeenCalled();
    });

    it('never switches the machine on', async () => {
        get.mockRejectedValue(new Error('ECONNREFUSED'));
        await probeTableMachine(machine, 'guild-1');
        get.mockResolvedValue({ data: {} });
        await probeTableMachine(machine, 'guild-1', () => Date.now() + 120_000);

        expect(wakeAndWait).not.toHaveBeenCalled();
    });

    it('probes a machine at most once per cooldown', async () => {
        let now = 1_000_000;
        get.mockRejectedValue(new Error('ECONNREFUSED'));
        await probeTableMachine(machine, 'guild-1', () => now);
        now += 15_000;
        await probeTableMachine(machine, 'guild-1', () => now);
        expect(get).toHaveBeenCalledTimes(1);

        now += 60_000;
        await probeTableMachine(machine, 'guild-1', () => now);
        expect(get).toHaveBeenCalledTimes(2);
    });
});
