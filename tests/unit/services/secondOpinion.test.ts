/**
 * The second opinion: the table's Whisper lowers the doubts it agrees with, and nothing else (30-11-2026).
 *
 * The lines and the numbers are from the blind test session 28 (0dbefddf) in ml-study.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const rows: any[] = [];
const probes = new Map<string, any>();
const marks = new Map<string, string | null>();
jest.mock('../../../src/db/repositories/RecordingRepository', () => ({
    recordingRepository: {
        getSessionRecordings: () => rows,
        getAudioProbe: (file: string) => probes.get(file) ?? null,
        saveAudioProbe: (file: string, probe: any) => probes.set(file, probe),
        markHallucinationSuspect: (file: string, reason: string | null) => marks.set(file, reason),
    },
}));
const transcribeWithRemoteWhisper = jest.fn();
jest.mock('../../../src/bard/remoteWhisperTranscribe', () => ({
    transcribeWithRemoteWhisper: (...args: unknown[]) => transcribeWithRemoteWhisper(...args),
}));

import { askForSecondOpinion, wordSimilarity } from '../../../src/services/secondOpinion';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-opinion-'));
const remote = { url: 'http://table' } as any;
const said = (text: string) => JSON.stringify([{ start: 0, end: 1, text }]);
const heard = (text: string) => ({ segments: text ? [{ start: 0, end: 1, text }] : [], usage: { input: 0, output: 0 } });

function line(name: string, reason: string, vadMax: number, text: string) {
    const filepath = path.join(dir, name);
    fs.writeFileSync(filepath, 'audio');
    rows.push({ filename: name, filepath, hallucination_reason: reason, raw_transcription_text: said(text), transcription_text: said(text) });
    probes.set(name, { durationSec: 2, speechSec: 1, voicedSec: 0.5, vadMax });
}

beforeEach(() => {
    rows.length = 0; probes.clear(); marks.clear(); transcribeWithRemoteWhisper.mockReset();
    delete process.env.TRANSCRIBE_SECOND_OPINION;
});

describe('word similarity', () => {
    it('ignores case and punctuation, as the study did', () => {
        expect(wordSimilarity('Eh sì, esatto.', 'eh sì esatto')).toBe(1);
    });
    it('is zero when one side heard nothing', () => {
        expect(wordSimilarity('Soprattutto', '')).toBe(0);
    });
    it('counts the shared words in order', () => {
        // 2·4 / (5 + 5): one word in five misheard.
        expect(wordSimilarity('ci vediamo alle due domani', 'ci vediamo alle tre domani')).toBeCloseTo(0.8);
    });
});

describe('the second opinion on a session', () => {
    it('lowers a doubt when Whisper wrote the same words, and keeps the answer for the dataset', async () => {
        line('a.ogg', 'short_fragment', 0.99, 'Restiamo vicini alla porta di pietra');
        transcribeWithRemoteWhisper.mockResolvedValue(heard('Restiamo vicini alla porta di pietra.'));
        await askForSecondOpinion('s', remote, 'it', 'g');
        expect(marks.get('a.ogg')).toBeNull();
        expect(probes.get('a.ogg').secondOpinion).toEqual({ text: 'Restiamo vicini alla porta di pietra.', similarity: 1 });
        expect(probes.get('a.ogg').vadMax).toBe(0.99);
    });

    it('keeps it to listen to when the words differ, or Whisper heard nothing, saying the words are disputed', async () => {
        line('b.ogg', 'short_fragment', 0.99, 'Due brand');
        line('c.ogg', 'uncertain_density', 0.98, 'Adesso');
        transcribeWithRemoteWhisper
            .mockResolvedValueOnce(heard('Lo prendi?'))
            .mockRejectedValueOnce(new Error('REMOTE_WHISPER_EMPTY: nessun segmento restituito'));
        await askForSecondOpinion('s', remote, 'it', 'g');
        expect(marks.get('b.ogg')).toBe('words_disputed');
        expect(marks.get('c.ogg')).toBe('words_disputed');
        expect(probes.get('c.ogg').secondOpinion).toEqual({ text: '', similarity: 0 });
    });

    it('never asks about the random sample, deletion candidates or voices the network doubts', async () => {
        line('sample.ogg', 'random_sample', 0.99, 'Sì');
        line('dense.ogg', 'impossible_density', 0.99, 'x'.repeat(300));
        line('unsure.ogg', 'short_fragment', 0.8, 'Sì');
        await askForSecondOpinion('s', remote, 'it', 'g');
        expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
    });

    it('stops at a machine that will not wake, leaving every doubt in place', async () => {
        line('d.ogg', 'short_fragment', 0.99, 'Sì');
        line('e.ogg', 'short_fragment', 0.99, 'No');
        transcribeWithRemoteWhisper.mockRejectedValue(new Error('REMOTE_WHISPER_OFFLINE: asleep'));
        await askForSecondOpinion('s', remote, 'it', 'g');
        expect(transcribeWithRemoteWhisper).toHaveBeenCalledTimes(1);
        expect(marks.size).toBe(0);
    });

    it('does nothing without a companion, or when switched off', async () => {
        line('f.ogg', 'short_fragment', 0.99, 'Sì');
        await askForSecondOpinion('s', null, 'it', 'g');
        process.env.TRANSCRIBE_SECOND_OPINION = 'false';
        await askForSecondOpinion('s', remote, 'it', 'g');
        expect(transcribeWithRemoteWhisper).not.toHaveBeenCalled();
    });
});
