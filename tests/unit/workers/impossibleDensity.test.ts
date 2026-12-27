/**
 * The deletion, and the line under it that keeps «Oh.» alive.
 *
 * A transcription longer than its audible seconds could carry is thrown away
 * rather than marked — the arithmetic is not a matter of opinion. But the rule
 * needs a length with it, and the session it was measured on says why: without
 * one it removes 32 fragments of that evening and the shortest is «Oh.», because
 * a three-character reaction over a tenth of an audible second is dense by the
 * numbers and perfectly real. With it, 13 go, every one of them a model filling a
 * void — a lip-balm advert, a language-course drill, a channel intro.
 *
 * Both cases live here because the boundary is the whole design: above it the
 * pipeline deletes without asking, below it the reader decides.
 */

const updateRecordingStatus = jest.fn();
const saveRawTranscription = jest.fn();
jest.mock('../../../src/db', () => ({
    updateRecordingStatus: (...args: unknown[]) => updateRecordingStatus(...args),
    saveRawTranscription: (...args: unknown[]) => saveRawTranscription(...args),
    getCampaignLocationById: jest.fn(),
    getUserProfile: jest.fn(),
}));

const getAudioProbe = jest.fn();
const markHallucinationSuspect = jest.fn();
jest.mock('../../../src/db/repositories/RecordingRepository', () => ({
    recordingRepository: {
        getAudioProbe: (...args: unknown[]) => getAudioProbe(...args),
        markHallucinationSuspect: (...args: unknown[]) => markHallucinationSuspect(...args),
        getRecording: (...args: unknown[]) => getRecording(...args),
    },
}));

// Nothing here is a fragment somebody typed by hand; the guard that checks for
// one is exercised in manualTranscription.test.ts.
const getRecording = jest.fn().mockReturnValue({ is_manual: 0 });

const add = jest.fn();
jest.mock('../../../src/services/queue', () => ({ correctionQueue: { add: (...a: unknown[]) => add(...a) } }));

import { finalizeTranscription } from '../../../src/workers/shared';

/** One utterance, as the engines hand it over. */
const said = (text: string) => [{ text, start: 0, end: 1 }];

const call = (text: string) => finalizeTranscription({
    sessionId: 'sess-1', fileName: 'frag.ogg', campaignId: 1, userId: 'u1', segments: said(text),
});

beforeEach(() => {
    jest.clearAllMocks();
    // 19.7 seconds of file, 0.7 of them audible: the shape of every invented line
    // in the measured session.
    getAudioProbe.mockReturnValue({ durationSec: 19.7, speechSec: 0.7, voicedSec: 0.13 });
});

describe('a transcription longer than its audio could carry', () => {
    it('is deleted when it is long enough that nobody said it', async () => {
        const result = await finalizeTranscription({
            sessionId: 'sess-1', fileName: 'frag.ogg', campaignId: 1, userId: 'u1',
            segments: said('La mia compagna di stanza al college aveva una scatola di biscotti nascosta sotto il letto, e la sentivo sgranocchiare nel buio.'),
        });

        expect(result).toEqual({ status: 'skipped', reason: 'impossible_density' });
        expect(updateRecordingStatus).toHaveBeenCalledWith(
            'frag.ogg', 'SKIPPED', null, "Trascrizione impossibile per la durata dell'audio",
        );
        // Thrown out of the transcript, but its words are kept for the hallucination
        // dataset (17-10-2026): they are the clearest example of an invention there is.
        expect(saveRawTranscription).toHaveBeenCalledWith('frag.ogg', expect.stringContaining('compagna di stanza'));
    });

    it('keeps the engine words of a fragment the word filter empties, and samples one in twenty to be heard', async () => {
        const amara = 'Sottotitoli creati dalla comunità Amara.org';
        const names = Array.from({ length: 200 }, (_, i) => `frag-${i}.ogg`);
        for (const fileName of names) {
            await finalizeTranscription({ sessionId: 'sess-1', fileName, campaignId: 1, userId: 'u1', segments: said(amara) });
        }
        expect(updateRecordingStatus).toHaveBeenCalledWith('frag-0.ogg', 'SKIPPED', null, 'Tutte allucinazioni');
        expect(saveRawTranscription).toHaveBeenCalledWith('frag-0.ogg', expect.stringContaining('Amara.org'));
        const sampled = markHallucinationSuspect.mock.calls.filter(([, reason]) => reason === 'skipped_sample').length;
        expect(sampled).toBeGreaterThan(2);
        expect(sampled).toBeLessThan(25);
    });

    it('survives when it is short, because a short reaction is what a person makes', async () => {
        // Same audio, same impossible density — 3 characters over 0.7 audible
        // seconds. Deleting this was the cost of the rule without a floor.
        const result = await call('Oh.');

        expect(result).not.toEqual({ status: 'skipped', reason: 'impossible_density' });
        expect(updateRecordingStatus).toHaveBeenCalledWith('frag.ogg', 'TRANSCRIBED', expect.any(String));
    });

    it('is left alone entirely when the audio was never measured', async () => {
        // No probe means no evidence: an unmeasured fragment is transcribed, never
        // deleted on a suspicion nobody can support.
        getAudioProbe.mockReturnValue(null);

        const result = await call('x'.repeat(500));

        expect(result).not.toEqual({ status: 'skipped', reason: 'impossible_density' });
        expect(markHallucinationSuspect).not.toHaveBeenCalled();
    });
});
