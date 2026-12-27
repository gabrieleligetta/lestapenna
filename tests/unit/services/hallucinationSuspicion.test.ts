/**
 * The three rules that raise a doubt, checked against the session they were measured on.
 *
 * Each case below is a real fragment from the evening of 2026-09-01: five a person
 * flagged by hand after listening, and four ordinary lines from the same session.
 * The numbers are what the probes actually returned. They are here because a
 * threshold with no case behind it drifts on the next edit, and because these are
 * the only examples anyone has of the failure this code exists for — a model handed
 * near-silence writing a fluent page about something that never happened.
 */

import { hallucinationSuspicion, isRandomSample, listenReason } from '../../../src/services/audioConvert';

/** As the probes return them: level in dB matters to other gates, not to this one. */
const audio = (durationSec: number, speechSec: number, voicedSec: number, vadMax?: number) => ({
    levels: { durationSec, speechSec, maxDb: -2 },
    voice: { voicedSec, ...(vadMax !== undefined ? { vadMax } : {}) },
});

const invented = [
    // «Buongiorno a tutti e benvenuti su questo nuovo canale…» — 951 characters
    // over ten audible seconds.
    { name: 'a channel intro over a near-silent minute', text: 'x'.repeat(951), ...audio(61.6, 10.2, 0.51), reason: 'impossible_density' },
    // «La mia compagna di stanza al college…» — 368 characters over 0.7s.
    { name: 'a monologue over less than a second of sound', text: 'x'.repeat(368), ...audio(19.7, 0.7, 0.13), reason: 'impossible_density' },
    { name: 'a passport anecdote nobody told', text: 'x'.repeat(984), ...audio(55.4, 5.0, 0.42), reason: 'impossible_density' },
    // «Ma che c'hai il cane che canta?» — silencedetect heard silence end to end.
    { name: 'words over audio measured as silence throughout', text: 'x'.repeat(269), ...audio(20.0, 0.0, 0.10), reason: 'no_audible_speech' },
    // A tennis lesson over three minutes of unbroken room noise: not dense, and it
    // does carry half a second of voice somewhere. Only the shape of its silence
    // gives it away — there is none, and people breathe.
    { name: 'a tennis lesson over three minutes of open microphone', text: 'x'.repeat(360), ...audio(180.0, 180.0, 0.51), reason: 'unbroken_noise' },
    // The grey zone (2026-10-17): «Che cosa c'è?», 13 characters over 0.7 audible
    // seconds — under the density threshold, and invented. Raised to be listened to.
    { name: 'a plausible short question on under a second of voice', text: "Che cosa c'è?", ...audio(2.0, 0.7, 0.3), reason: 'uncertain_density' },
    // An ordinary reply, under the density threshold and too short for the other rules,
    // over sound the voice network never hears a person in (30-11-2026: 95 of 96 such
    // judged lines were invented). Only a network gives it away.
    { name: 'an ordinary reply nobody gave', text: 'Eh sì, esatto.', ...audio(1.6, 1.2, 0.16, 0.12), reason: 'no_voice_heard' },
    // The grey zone itself steps aside when the network hears nobody: delete, not listen.
    { name: 'a short dense question with no voice under it', text: "Che cosa c'è?", ...audio(2.0, 0.7, 0.3, 0.2), reason: 'no_voice_heard' },
];

const real = [
    // The floor that keeps two of the rules honest: a player whose microphone
    // stayed open on a constant sound had every «Mhm.» doubted before it existed —
    // seven of nine marks were ordinary speech, and the rule was describing a
    // microphone rather than a hallucination. A void produces a paragraph.
    { name: 'a hum with a monosyllable on top', text: 'Mhm.', ...audio(180.0, 180.0, 0.51) },
    { name: 'a quiet «Eh» under the silence floor', text: 'Eh', ...audio(1.9, 0.0, 0.03) },
    // Real lines from the same evening, at their measured density. The last one is
    // the boundary itself, at exactly the threshold: people do talk this fast.
    { name: 'a room filling with gas', text: 'x'.repeat(159), ...audio(9.3, 6.8, 0.51) },
    { name: 'a name being spelled out at the table', text: 'x'.repeat(128), ...audio(10.4, 5.5, 0.51) },
    { name: 'someone asking whose turn it is, right on the threshold', text: 'x'.repeat(35), ...audio(3.2, 1.4, 0.51) },
    // Short is not enough for the grey zone: a «Sì.» said slowly is not dense.
    { name: 'a slow «Sì.» on under a second', text: 'Sì.', ...audio(1.5, 0.9, 0.4) },
    // A quiet «Sì» the pitch probe barely catches is still a voice to the network.
    { name: 'a quiet «Sì» the network is sure of', text: 'Sì.', ...audio(0.6, 0.3, 0.05, 0.99) },
];


describe('the doubt raised about a fragment', () => {
    for (const c of invented) {
        it(`names ${c.reason} for ${c.name}`, () => {
            expect(hallucinationSuspicion(c.text, c.levels, c.voice)).toBe(c.reason);
        });
    }

    for (const c of real) {
        it(`stays quiet about ${c.name}`, () => {
            expect(hallucinationSuspicion(c.text, c.levels, c.voice)).toBeNull();
        });
    }

    it('says nothing when there is nothing to say it about', () => {
        // A probe that failed is not evidence of anything: no measurement, no doubt.
        expect(hallucinationSuspicion('some words', null, { voicedSec: 0 })).toBeNull();
        expect(hallucinationSuspicion('   ', { durationSec: 10, speechSec: 0, maxDb: -2 }, null)).toBeNull();
    });

    it('is tunable, because one table is not every table', () => {
        const previous = process.env.TRANSCRIBE_MAX_CHARS_PER_SEC;
        process.env.TRANSCRIBE_MAX_CHARS_PER_SEC = '1000';
        try {
            expect(hallucinationSuspicion('x'.repeat(951), { durationSec: 61.6, speechSec: 10.2, maxDb: -2 }, { voicedSec: 0.51 })).toBeNull();
        } finally {
            if (previous === undefined) delete process.env.TRANSCRIBE_MAX_CHARS_PER_SEC;
            else process.env.TRANSCRIBE_MAX_CHARS_PER_SEC = previous;
        }
    });
});

describe('the random sample of lines the rule passed', () => {
    it('picks about one fragment in twenty, and always the same ones', () => {
        const names = Array.from({ length: 4000 }, (_, i) => `100000000000000003-${1792004632815 + i * 7}.ogg`);
        const picked = names.filter(isRandomSample).length / names.length;
        expect(picked).toBeGreaterThan(0.035);
        expect(picked).toBeLessThan(0.065);
        expect(names.filter(isRandomSample)).toEqual(names.filter(isRandomSample));
    });
});

describe('the fragments the rules passed that are still worth a listen', () => {
    const names = Array.from({ length: 200 }, (_, i) => `100000000000000003-${1792004632815 + i * 7}.ogg`);
    const sampled = names.find(isRandomSample)!;
    const plain = names.find(name => !isRandomSample(name))!;

    it('raises every short fragment, the census of where the quiet inventions hide', () => {
        expect(listenReason(plain, 3.3)).toBe('short_fragment');
        expect(listenReason(plain, 5)).toBeNull();
        expect(listenReason(plain, 27)).toBeNull();
    });

    it('lets the random sample win, so it stays a draw of everything the rules passed', () => {
        expect(listenReason(sampled, 3.3)).toBe('random_sample');
        expect(listenReason(sampled, 27)).toBe('random_sample');
    });
});
