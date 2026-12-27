/**
 * Which open incidents the notifier's tick rechecks against the table's PC.
 */

const openIncidentsFor = jest.fn();
jest.mock('../../../src/services/resourceProtection', () => {
    const actual = jest.requireActual('../../../src/services/resourceProtection');
    return {
        ...actual,
        resourceProtection: {
            ...actual.resourceProtection,
            openIncidentsFor: (...args: unknown[]) => openIncidentsFor(...args),
        },
    };
});

const probeTableMachine = jest.fn().mockResolvedValue(true);
jest.mock('../../../src/services/wake/machine', () => ({
    probeTableMachine: (...args: unknown[]) => probeTableMachine(...args),
}));

const resolveRemoteMachine = jest.fn();
jest.mock('../../../src/bard/ai/transcription', () => ({
    resolveRemoteMachine: (...args: unknown[]) => resolveRemoteMachine(...args),
}));

import { recheckTableMachines } from '../../../src/services/resourceIncidentNotifier';

const incident = (guildId: string, reason: string) => ({ guildId, reason, resource: 'ai:ollama' });
const machine = { url: 'http://table.local:3001' };

beforeEach(() => jest.clearAllMocks());

describe('the table machine recheck', () => {
    it('probes only incidents a machine answering again repairs', async () => {
        openIncidentsFor.mockReturnValue([
            incident('guild-1', 'MACHINE_WAKE_FAILED'),
            incident('guild-2', 'MACHINE_OFFLINE_NO_WOL'),
            incident('guild-3', 'AUTH_FAILED'),
        ]);
        resolveRemoteMachine.mockReturnValue(machine);

        await recheckTableMachines();

        expect(openIncidentsFor).toHaveBeenCalledWith('ai:ollama');
        expect(probeTableMachine.mock.calls.map(call => call[1])).toEqual(['guild-1', 'guild-2']);
    });

    it('skips a guild that no longer has a machine configured', async () => {
        openIncidentsFor.mockReturnValue([incident('guild-1', 'MACHINE_WAKE_FAILED')]);
        resolveRemoteMachine.mockReturnValue(null);

        await recheckTableMachines();

        expect(probeTableMachine).not.toHaveBeenCalled();
    });
});
