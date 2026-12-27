/**
 * Reconstructing what the worker did, on a session that is already over.
 *
 * The filter chain became the worker's job, so the worker now competes with live
 * recordings and is supposed to stand down when one starts. That behaviour
 * happens at 22:00 on a Saturday inside a container nobody is watching: without
 * a trace, «it stands down» is a claim, and a session that came back with holes
 * in it has nothing to be diagnosed from.
 */

import * as fs from 'fs';
import * as path from 'path';

const mockActiveRecordings = jest.fn();
jest.mock('../../../src/state/sessionState', () => ({
    getActiveRecordingCount: () => mockActiveRecordings(),
}));

import { withAudioSlot } from '../../../src/services/audioWorkSlot';
import { readWorkSlotDiagnostics, summarizeWorkSlot } from '../../../src/services/audioDiagnostics';
import { config } from '../../../src/config';

const sessionId = 'workslot-diag-session';
const traceFile = path.join(config.paths.audioDiagnosticsDir, `session_${sessionId}_workslot.jsonl`);

beforeEach(() => {
    mockActiveRecordings.mockReset();
    try { fs.unlinkSync(traceFile); } catch { /* not there yet */ }
});
afterAll(() => { try { fs.unlinkSync(traceFile); } catch { } });

describe('the work-slot trace', () => {
    it('records what each pass cost and what the machine was doing at the time', async () => {
        mockActiveRecordings.mockResolvedValue(2);

        await withAudioSlot(async () => 'done', { sessionId, kind: 'clean', file: 'a.flac' });

        const [entry] = readWorkSlotDiagnostics(sessionId);
        expect(entry.kind).toBe('clean');
        expect(entry.file).toBe('a.flac');
        expect(entry.ok).toBe(true);
        // The two fields that make a peak reconstructable across sessions.
        expect(entry.activeRecordings).toBe(2);
        expect(entry.limit).toBe(1);
        expect(entry.requestedAt).toBeGreaterThan(0);
    });

    it('records the wait, which is the number that shows contention', async () => {
        mockActiveRecordings.mockResolvedValue(1);

        let releaseFirst!: () => void;
        const first = withAudioSlot(
            () => new Promise<void>(resolve => { releaseFirst = resolve; }),
            { sessionId, kind: 'clean', file: 'first.flac' },
        );
        await new Promise(setImmediate);

        const second = withAudioSlot(async () => { /* queued behind the first */ },
            { sessionId, kind: 'clean', file: 'second.flac' });
        await new Promise(setImmediate);

        setTimeout(() => releaseFirst(), 20);
        await Promise.all([first, second]);

        const entries = readWorkSlotDiagnostics(sessionId);
        const queued = entries.find(e => e.file === 'second.flac')!;
        expect(queued.waitedMs).toBeGreaterThan(0);
        // It waited for the slot, not because three were already running.
        expect(queued.inFlight).toBe(0);
    });

    it('records a failed pass rather than losing it', async () => {
        mockActiveRecordings.mockResolvedValue(0);

        await expect(withAudioSlot(
            async () => { throw new Error('ffmpeg exploded'); },
            { sessionId, kind: 'mix' },
        )).rejects.toThrow('ffmpeg exploded');

        const summary = summarizeWorkSlot(sessionId)!;
        expect(summary.passes).toBe(1);
        expect(summary.failed).toBe(1);
    });

    it('summarises a session into the pair worth reading first', async () => {
        // A long wait with zero passes while recording means the session was
        // queued behind other sessions, not behind a microphone — a different
        // problem with a different fix.
        mockActiveRecordings.mockResolvedValue(0);
        await withAudioSlot(async () => { }, { sessionId, kind: 'clean', file: 'x.flac' });
        mockActiveRecordings.mockResolvedValue(3);
        await withAudioSlot(async () => { }, { sessionId, kind: 'clean', file: 'y.flac' });

        const summary = summarizeWorkSlot(sessionId)!;
        expect(summary.passes).toBe(2);
        expect(summary.passesWhileRecording).toBe(1);
        expect(summary.maxInFlight).toBe(1);
    });

    it('answers nothing for a session the worker never touched', () => {
        expect(summarizeWorkSlot('a-session-that-never-ran')).toBeNull();
    });
});
