import * as fs from 'fs';
import * as path from 'path';

// Mock ffmpeg: creates a placeholder file at the output path (the second-to-last argument, by
// convention the last is always '-y' in this codebase) and resolves successfully right away.
jest.mock('child_process', () => {
    const { EventEmitter } = require('events');
    const fsMock = require('fs');
    return {
        spawn: jest.fn().mockImplementation((_cmd: string, args: string[]) => {
            const proc: any = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.kill = jest.fn();
            const outputPath = args[args.length - 2];
            setImmediate(() => {
                try { fsMock.writeFileSync(outputPath, Buffer.alloc(16)); } catch { }
                proc.emit('close', 0);
            });
            return proc;
        }),
    };
});

const mockDbRun = jest.fn();
jest.mock('../../../src/db', () => ({
    getSessionRecordings: jest.fn(),
    // Undefined by default — the remote-mix attempt is skipped whenever no
    // guildId is resolvable, which is exactly what every test below except
    // the ones that opt in (mockReturnValue) wants: zero behavior change.
    getSessionGuildId: jest.fn(),
}));
jest.mock('../../../src/db/client', () => ({
    db: { prepare: jest.fn(() => ({ run: mockDbRun })) },
}));
// The mixer also writes down the master's own zero. Mocked apart from the warning
// so each assertion below still counts only the writes it is about.
const setMasterStartsAt = jest.fn();
jest.mock('../../../src/db/repositories/SessionRepository', () => ({
    sessionRepository: { setMasterStartsAt: (...args: unknown[]) => setMasterStartsAt(...args) },
}));
jest.mock('../../../src/services/backup', () => ({
    downloadFromOracle: jest.fn().mockResolvedValue(false),
    uploadToOracle: jest.fn().mockResolvedValue('ok'),
    deleteFromOracle: jest.fn(),
    getPresignedUrl: jest.fn(),
}));
jest.mock('../../../src/bard/ai/transcription', () => ({
    resolveRemoteMachine: jest.fn(),
}));
jest.mock('../../../src/services/wake/machine', () => ({
    ensureTableMachineAwake: jest.fn(),
}));
jest.mock('../../../src/bard/ai/localTransport', () => ({
    fetchWithoutDeadline: jest.fn(),
}));
jest.mock('../../../src/bard/ai/gpuLease', () => ({
    acquireGpuLease: jest.fn().mockResolvedValue(true),
    releaseGpuLease: jest.fn().mockResolvedValue(undefined),
    runWithGpuLease: jest.fn().mockImplementation((_holder: string, fn: () => unknown) => fn()),
}));

import { mixSessionAudio } from '../../../src/services/sessionMixer';
import { getSessionRecordings, getSessionGuildId } from '../../../src/db';
import { getPresignedUrl } from '../../../src/services/backup';
import { resolveRemoteMachine } from '../../../src/bard/ai/transcription';
import { ensureTableMachineAwake } from '../../../src/services/wake/machine';
import { fetchWithoutDeadline } from '../../../src/bard/ai/localTransport';
import { acquireGpuLease, releaseGpuLease } from '../../../src/bard/ai/gpuLease';
import { spawn } from 'child_process';

const RECORDINGS_DIR = path.join(__dirname, '../../../src/recordings');

describe('sessionMixer — audio loss is no longer silent', () => {
    const sessionId = 'test-session-mix';
    const validFile = `valid-${sessionId}.flac`;
    const corruptFile = `corrupt-${sessionId}.flac`;
    const missingFile = `missing-${sessionId}.flac`;

    beforeAll(() => {
        if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
        fs.writeFileSync(path.join(RECORDINGS_DIR, validFile), Buffer.alloc(2048, 1)); // >1024 bytes: valido
        fs.writeFileSync(path.join(RECORDINGS_DIR, corruptFile), Buffer.alloc(10, 1)); // <1024 bytes: corrotto
        // missingFile: nessun file locale creato, e downloadFromOracle è mockato per fallire
    });

    afterAll(() => {
        for (const f of [validFile, corruptFile]) {
            try { fs.unlinkSync(path.join(RECORDINGS_DIR, f)); } catch { }
        }
    });

    beforeEach(() => {
        mockDbRun.mockClear();
        setMasterStartsAt.mockClear();
        // No guildId resolved here → the remote-mix attempt is skipped before
        // it can call anything, so these tests exercise the exact local path
        // that ran before remote mixing existed.
        (getSessionGuildId as jest.Mock).mockReset();
    });

    it('does not abort the mix over missing or corrupt files, and persists the warning to the DB', async () => {
        (getSessionRecordings as jest.Mock).mockReturnValue([
            { filename: validFile, timestamp: 1000 },
            { filename: corruptFile, timestamp: 2000 },
            { filename: missingFile, timestamp: 3000 },
        ]);

        const result = await mixSessionAudio(sessionId, true);
        expect(result).toContain(sessionId);

        expect(mockDbRun).toHaveBeenCalledTimes(1);
        const [warningJson, dbSessionId] = mockDbRun.mock.calls[0];
        expect(dbSessionId).toBe(sessionId);

        const skipped = JSON.parse(warningJson);
        const byFilename = Object.fromEntries(skipped.map((s: any) => [s.filename, s.reason]));
        expect(byFilename[missingFile]).toBe('missing');
        expect(byFilename[corruptFile]).toBe('corrupt');
        expect(Object.keys(byFilename)).not.toContain(validFile);

        // The master's zero is the earliest fragment that actually went into it —
        // not the earliest on record. Here the 1000 one is the only valid file, and
        // a transcript line pointed into the mix is measured from that instant.
        expect(setMasterStartsAt).toHaveBeenCalledWith(sessionId, 1000);
    });

    it('writes no warning when every file is valid', async () => {
        (getSessionRecordings as jest.Mock).mockReturnValue([
            { filename: validFile, timestamp: 1000 },
        ]);

        await mixSessionAudio(sessionId, true);
        expect(mockDbRun).not.toHaveBeenCalled();
    });
});

describe('sessionMixer — remote mix on the table companion', () => {
    const sessionId = 'test-session-remote-mix';
    const guildId = 'guild-1';
    const fileA = `a-${sessionId}.flac`;
    const fileB = `b-${sessionId}.flac`;

    const machine = {
        url: 'https://companion.example',
        connectTimeoutMs: 5000,
        timeoutMs: 60000,
        authHeaders: { 'x-auth-token': 'secret-token' },
        wake: { macAddress: null, method: 'udp', options: {}, secrets: {}, bootTimeoutMs: 60000, pollIntervalMs: 2000 },
    };

    beforeAll(() => {
        if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
        fs.writeFileSync(path.join(RECORDINGS_DIR, fileA), Buffer.alloc(2048, 1));
        fs.writeFileSync(path.join(RECORDINGS_DIR, fileB), Buffer.alloc(2048, 1));
    });

    afterAll(() => {
        for (const f of [fileA, fileB]) {
            try { fs.unlinkSync(path.join(RECORDINGS_DIR, f)); } catch { }
        }
    });

    beforeEach(() => {
        mockDbRun.mockClear();
        setMasterStartsAt.mockClear();
        (spawn as jest.Mock).mockClear();
        (getSessionGuildId as jest.Mock).mockReset().mockReturnValue(guildId);
        (getSessionRecordings as jest.Mock).mockReturnValue([
            { filename: fileA, timestamp: 1000 },
            { filename: fileB, timestamp: 2000 },
        ]);
        (resolveRemoteMachine as jest.Mock).mockReset();
        (ensureTableMachineAwake as jest.Mock).mockReset();
        (getPresignedUrl as jest.Mock).mockReset();
        (fetchWithoutDeadline as jest.Mock).mockReset();
        (acquireGpuLease as jest.Mock).mockClear().mockResolvedValue(true);
        (releaseGpuLease as jest.Mock).mockClear().mockResolvedValue(undefined);
    });

    it('skips the remote attempt and mixes locally when no companion is configured', async () => {
        (resolveRemoteMachine as jest.Mock).mockReturnValue(null);

        await mixSessionAudio(sessionId, true);

        expect(ensureTableMachineAwake).not.toHaveBeenCalled();
        expect(acquireGpuLease).not.toHaveBeenCalled();
        expect(spawn).toHaveBeenCalled(); // local ffmpeg path ran
    });

    it('mixes locally, without ever calling the companion, when it does not wake', async () => {
        (resolveRemoteMachine as jest.Mock).mockReturnValue(machine);
        (ensureTableMachineAwake as jest.Mock).mockResolvedValue({
            awake: false, reason: 'MACHINE_OFFLINE_NO_WOL', detail: '',
        });

        await mixSessionAudio(sessionId, true);

        expect(fetchWithoutDeadline).not.toHaveBeenCalled();
        expect(acquireGpuLease).not.toHaveBeenCalled();
        expect(spawn).toHaveBeenCalled();
    });

    it('mixes locally when one stem has no presigned URL yet (all-or-nothing)', async () => {
        (resolveRemoteMachine as jest.Mock).mockReturnValue(machine);
        (ensureTableMachineAwake as jest.Mock).mockResolvedValue({ awake: true, health: {} });
        (getPresignedUrl as jest.Mock)
            .mockResolvedValueOnce('https://bucket.example/a')
            .mockResolvedValueOnce(null);

        await mixSessionAudio(sessionId, true);

        expect(fetchWithoutDeadline).not.toHaveBeenCalled();
        expect(spawn).toHaveBeenCalled();
    });

    it('mixes locally when the companion answers non-ok, and still releases the lease', async () => {
        (resolveRemoteMachine as jest.Mock).mockReturnValue(machine);
        (ensureTableMachineAwake as jest.Mock).mockResolvedValue({ awake: true, health: {} });
        (getPresignedUrl as jest.Mock).mockResolvedValue('https://bucket.example/x');
        (fetchWithoutDeadline as jest.Mock).mockResolvedValue({ ok: false, status: 500 });

        await mixSessionAudio(sessionId, true);

        expect(acquireGpuLease).toHaveBeenCalledWith(guildId, sessionId);
        expect(releaseGpuLease).toHaveBeenCalledWith(guildId, sessionId);
        expect(spawn).toHaveBeenCalled();
    });

    it('uses the remote master, takes/releases the machine lease, and skips local ffmpeg entirely on success', async () => {
        (resolveRemoteMachine as jest.Mock).mockReturnValue(machine);
        (ensureTableMachineAwake as jest.Mock).mockResolvedValue({ awake: true, health: {} });
        (getPresignedUrl as jest.Mock).mockResolvedValue('https://bucket.example/x');
        const masterBytes = Buffer.alloc(4096, 7);
        (fetchWithoutDeadline as jest.Mock).mockResolvedValue({
            ok: true,
            status: 200,
            arrayBuffer: async () => masterBytes.buffer.slice(
                masterBytes.byteOffset, masterBytes.byteOffset + masterBytes.byteLength,
            ),
        });

        const result = await mixSessionAudio(sessionId, true);

        expect(acquireGpuLease).toHaveBeenCalledWith(guildId, sessionId);
        expect(releaseGpuLease).toHaveBeenCalledWith(guildId, sessionId);
        expect(spawn).not.toHaveBeenCalled(); // local ffmpeg tree-mix never ran
        expect(fs.readFileSync(result)).toEqual(masterBytes);
    });
});
