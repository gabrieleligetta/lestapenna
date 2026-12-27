/**
 * The mix and the batch transcription each get a phase of their own.
 *
 * On 2026-09-30 a session sat at RECORDING through a 30-minute local mix and
 * the whole Gemini batch upload after it: from outside it looked exactly like a
 * stuck recording, and `sessions_stuck` paged the moment it stopped, because
 * RECORDING's clock had started with the recording two hours before.
 */

import Database from 'better-sqlite3';

const memory = new Database(':memory:');
memory.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, guild_id TEXT, processing_phase TEXT,
        phase_started_at INTEGER, last_error TEXT);
    CREATE TABLE recordings (session_id TEXT, status TEXT);
`);
jest.mock('../../../src/db/client', () => ({ db: memory }));

import { sessionPhaseManager } from '../../../src/services/SessionPhaseManager';

function sessionAt(phase: string, startedAt = 1): string {
    const id = `s-${phase}-${Math.random()}`;
    memory.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, NULL)').run(id, 'g', phase, startedAt);
    return id;
}

beforeAll(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });

describe('the mix phase', () => {
    it('is entered from RECORDING, and restarts the phase clock', () => {
        const id = sessionAt('RECORDING');
        sessionPhaseManager.enterMixing(id);
        const info = sessionPhaseManager.getPhase(id)!;
        expect(info.phase).toBe('MIXING');
        expect(info.startedAt).toBeGreaterThan(1);
    });

    it('never moves a session back from a later phase', () => {
        const id = sessionAt('SUMMARIZING');
        sessionPhaseManager.enterMixing(id);
        expect(sessionPhaseManager.getPhase(id)!.phase).toBe('SUMMARIZING');
    });

    it('is recovered from the transcription step, which mixes first', () => {
        const id = sessionAt('MIXING');
        expect(sessionPhaseManager.isRecoverable('MIXING')).toBe(true);
        expect(sessionPhaseManager.getRecoveryStartPhase(id, 'MIXING')).toBe('TRANSCRIBING');
    });
});

describe('entering transcription', () => {
    it.each(['RECORDING', 'MIXING', 'IDLE'])('moves on from %s', phase => {
        const id = sessionAt(phase);
        sessionPhaseManager.enterTranscribing(id);
        expect(sessionPhaseManager.getPhase(id)!.phase).toBe('TRANSCRIBING');
    });

    it('does not reset the clock of a session already transcribing', () => {
        const id = sessionAt('TRANSCRIBING', 42);
        sessionPhaseManager.enterTranscribing(id);
        expect(sessionPhaseManager.getPhase(id)!.startedAt).toBe(42);
    });

    it('never moves a session back from correction', () => {
        const id = sessionAt('CORRECTING');
        sessionPhaseManager.enterTranscribing(id);
        expect(sessionPhaseManager.getPhase(id)!.phase).toBe('CORRECTING');
    });
});
