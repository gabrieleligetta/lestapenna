/**
 * The worker standing down while a table is recording.
 *
 * The filter chain left the capture and landed here, which is the whole point —
 * but it also means the worker now has real CPU work to do at the exact moment
 * the gateway is most fragile. The container's cap rose from one core to three
 * to make room for it, and this is what keeps those extra cores from being taken
 * while somebody is speaking into a microphone.
 *
 * The cgroup cannot do this: `cpus` bounds what the worker may take and
 * `cpu_shares` decides who wins a contended core, but neither makes a worker
 * that is already busy step back when a recording starts.
 */

const mockActiveRecordings = jest.fn();
jest.mock('../../../src/state/sessionState', () => ({
    getActiveRecordingCount: () => mockActiveRecordings(),
}));

import { withAudioSlot, audioSlotState } from '../../../src/services/audioWorkSlot';

/** A job that parks until the test lets it finish. */
function pending() {
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    return { done, release };
}

beforeEach(() => mockActiveRecordings.mockReset());

describe('the audio slot', () => {
    it('lets several passes run when nobody is recording', async () => {
        mockActiveRecordings.mockResolvedValue(0);

        const jobs = [pending(), pending(), pending()];
        const started: number[] = [];
        const running = jobs.map((job, i) => withAudioSlot(async () => {
            started.push(i);
            await job.done;
        }));

        await Promise.resolve();
        await new Promise(setImmediate);
        expect(started).toEqual([0, 1, 2]);

        jobs.forEach(j => j.release());
        await Promise.all(running);
    });

    it('collapses to one the moment a table starts recording', async () => {
        mockActiveRecordings.mockResolvedValue(1);

        const first = pending();
        const second = pending();
        const started: string[] = [];

        const a = withAudioSlot(async () => { started.push('a'); await first.done; });
        await new Promise(setImmediate);
        const b = withAudioSlot(async () => { started.push('b'); await second.done; });
        await new Promise(setImmediate);

        // The second pass is not merely slower: it has not begun.
        expect(started).toEqual(['a']);

        first.release();
        await a;
        await new Promise(setImmediate);
        expect(started).toEqual(['a', 'b']);

        second.release();
        await b;
    });

    it('treats a Redis it cannot reach as «someone is recording»', async () => {
        // The cost of being wrong is not symmetric: a slow queue catches up, a
        // hole in somebody's session does not.
        mockActiveRecordings.mockRejectedValue(new Error('redis down'));
        expect((await audioSlotState()).limit).toBe(1);
    });

    it('gives the slot back when the work throws', async () => {
        mockActiveRecordings.mockResolvedValue(1);

        await expect(withAudioSlot(async () => { throw new Error('ffmpeg exploded'); }))
            .rejects.toThrow('ffmpeg exploded');

        // A leaked slot would deadlock every later pass, and it would look like
        // a hung queue rather than like this.
        expect((await audioSlotState()).inFlight).toBe(0);
        await expect(withAudioSlot(async () => 'through')).resolves.toBe('through');
    });
});
