import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const generateContent = jest.fn();
jest.mock('../../../src/bard/geminiNativeGenerate', () => ({
    getGeminiAi: () => ({ models: { generateContent: (...args: unknown[]) => generateContent(...args) } }),
}));
jest.mock('../../../src/bard/ai/resolver', () => ({
    geminiTransport: () => 'generate',
    serviceTierFor: () => null,
}));

import {
    TRANSCRIPT_SCHEMA, parseClockTime, parseTranscriptSegments,
    transcriptionPrompt, transcriptionThinkingLevel, transcribeWithGemini,
} from '../../../src/bard/geminiNativeTranscribe';

describe('Gemini audio transcription contract', () => {
    it('asks for verbatim timed speech and an explicit empty list for silence', () => {
        const prompt = transcriptionPrompt('Italian');
        expect(prompt).toContain('verbatim in Italian');
        expect(prompt).toContain('start and end time as MM:SS');
        expect(prompt).toContain('do not translate');
        expect(prompt).toContain('do not invent speech during silence');
        expect(prompt).toContain('return an empty list');
        expect(TRANSCRIPT_SCHEMA.required).toEqual(['segments']);
        expect(TRANSCRIPT_SCHEMA.properties.segments.items.required).toEqual(['start', 'end', 'text']);
    });

    it('sends the audio, prompt and schema together and parses the response', async () => {
        const filePath = path.join(os.tmpdir(), `lestapenna-contract-${process.pid}.flac`);
        fs.writeFileSync(filePath, Buffer.from([1, 2, 3]));
        generateContent.mockResolvedValue({
            text: '{"segments":[{"start":"00:01","end":"00:02","text":" ciao "}]}',
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 7 },
        });
        try {
            await expect(transcribeWithGemini({ scope: { guildId: 'guild-1' } } as any,
                filePath, 'gemini-3.8-flash', 'Italian')).resolves.toEqual({
                    segments: [{ start: 1, end: 2, text: 'ciao', engine: 'gemini' }],
                    usage: { input: 4, output: 9 },
                });
            const request = generateContent.mock.calls[0][0];
            expect(request.contents[0].parts).toEqual([
                { inlineData: { mimeType: 'audio/flac', data: 'AQID' } },
                { text: transcriptionPrompt('Italian') },
            ]);
            expect(request.config).toEqual({
                responseMimeType: 'application/json', responseSchema: TRANSCRIPT_SCHEMA,
                thinkingConfig: { thinkingLevel: 'low' },
            });
        } finally {
            fs.rmSync(filePath, { force: true });
        }
    });

    it.each([
        ['gemini-3.8-flash', 'low'], ['gemini-4-argon', 'low'], ['gemini-3.1-pro-preview', 'low'],
        ['gemini-2.5-flash', 'low'], ['gemini-9-unknown', 'low'],
        ['gemini-3.6-flash', 'minimal'], ['gemini-3.1-flash-lite', 'minimal'],
        ['gemini-3.5-flash-lite', 'minimal'], ['gemini-3-flash-preview', 'minimal'],
        ['gemini-2.0-flash', undefined],
    ])('asks %s for the least thinking it accepts: %s', (model, level) => {
        expect(transcriptionThinkingLevel(model)).toBe(level);
    });

    it('accepts only an explicit empty segment list as silence', () => {
        expect(parseTranscriptSegments('{"segments":[]}')).toEqual([]);
        for (const answer of [undefined, '', '{}', '[]', '{"segments":null}', '{"segments":"none"}']) {
            expect(() => parseTranscriptSegments(answer)).toThrow();
        }
    });

    it.each([
        '{"segments":[null]}',
        '{"segments":[{"start":"00:01","end":"00:02","text":" "}]}',
        '{"segments":[{"start":"00:60","end":"01:02","text":"ciao"}]}',
        '{"segments":[{"start":"00:03","end":"00:02","text":"ciao"}]}',
        '{"segments":[{"start":"00:01","end":"00:02","text":"ciao"},null]}',
    ])('rejects malformed segments instead of silently dropping speech: %s', answer => {
        expect(() => parseTranscriptSegments(answer)).toThrow('GEMINI_TRANSCRIPTION_INVALID_SEGMENTS');
    });

    it('rejects negative and impossible timestamps', () => {
        expect(parseClockTime('01:02')).toBe(62);
        expect(parseClockTime('01:02:03.5')).toBe(3723.5);
        for (const time of [-1, '1', '-1:02', '1:99', '1:60:00', '1:2:3:4']) {
            expect(parseClockTime(time)).toBeNull();
        }
    });
});
