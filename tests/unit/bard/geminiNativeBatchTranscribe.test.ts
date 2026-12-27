/**
 * The Gemini Batch API pipeline: uploading files, submitting one job for all
 * of them, and mapping results back by position. What matters most here is
 * the positional correlation (`keys[i]` ↔ `dest.inlinedResponses[i]`) and
 * that a single bad upload doesn't take the whole batch down with it.
 */

import { FileState } from '@google/genai';
import { TRANSCRIPT_SCHEMA, transcriptionPrompt } from '../../../src/bard/geminiNativeTranscribe';

const mockUpload: any = jest.fn();
const mockGet: any = jest.fn();
const mockFilesDelete: any = jest.fn();
const mockBatchesCreate: any = jest.fn();
const mockBatchesDelete: any = jest.fn();
const mockBatchesList: any = jest.fn();

jest.mock('../../../src/bard/geminiNativeGenerate', () => ({
    getGeminiAi: () => ({
        files: {
            upload: (...a: unknown[]) => mockUpload(...a),
            get: (...a: unknown[]) => mockGet(...a),
            delete: (...a: unknown[]) => mockFilesDelete(...a),
        },
        batches: {
            create: (...a: unknown[]) => mockBatchesCreate(...a),
            get: () => Promise.resolve({}),
            delete: (...a: unknown[]) => mockBatchesDelete(...a),
            list: (...a: unknown[]) => mockBatchesList(...a),
        },
    }),
}));

import {
    submitBatch,
    parseBatchResults,
    cleanupBatch,
    findBatchByDisplayName,
} from '../../../src/bard/geminiNativeBatchTranscribe';

const creds = { provider: 'gemini', apiKey: null, source: 'tenant', secretKey: 'gemini.apiKey', scope: { guildId: 'g1' } } as any;

beforeEach(() => {
    jest.clearAllMocks();
});

describe('submitBatch', () => {
    it('uploads every file, submits one job, and keeps files/keys in the same order', async () => {
        mockUpload.mockImplementation((params: any) =>
            Promise.resolve({ name: `files/${params.file}`, uri: `uri://${params.file}`, mimeType: 'audio/flac', state: FileState.ACTIVE }));
        mockBatchesCreate.mockResolvedValue({ name: 'batches/abc' });

        const result = await submitBatch(
            creds,
            [{ key: 'a.flac', filePath: 'a.flac' }, { key: 'b.flac', filePath: 'b.flac' }],
            'gemini-3.7-flash',
            'Italian',
        );

        expect(result.batchJobName).toBe('batches/abc');
        expect(result.keys).toEqual(['a.flac', 'b.flac']);
        expect(result.uploadedFileNames).toEqual(['files/a.flac', 'files/b.flac']);
        expect(result.failedKeys).toEqual([]);

        const [{ src }] = mockBatchesCreate.mock.calls[0];
        expect(src.inlinedRequests).toHaveLength(2);
        // Each request references the uploaded file by URI, not by re-sending the audio.
        expect(src.inlinedRequests[0].contents[0].parts[0].fileData.fileUri).toBe('uri://a.flac');
        expect(src.inlinedRequests[0].contents[0].parts[1].text).toBe(transcriptionPrompt('Italian'));
        expect(src.inlinedRequests[0].config.responseSchema).toBe(TRANSCRIPT_SCHEMA);
        expect(src.inlinedRequests[0].config.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    });

    it('skips a file that fails to upload instead of failing the whole batch', async () => {
        mockUpload
            .mockImplementationOnce(() => Promise.resolve({ name: 'files/a', uri: 'uri://a', mimeType: 'audio/flac', state: FileState.ACTIVE }))
            .mockImplementationOnce(() => Promise.resolve({ name: 'files/b', uri: 'uri://b', mimeType: 'audio/flac', state: FileState.FAILED }));
        mockBatchesCreate.mockResolvedValue({ name: 'batches/abc' });

        const result = await submitBatch(
            creds,
            [{ key: 'a.flac', filePath: 'a.flac' }, { key: 'b.flac', filePath: 'b.flac' }],
            'gemini-3.7-flash',
            'Italian',
        );

        expect(result.keys).toEqual(['a.flac']);
        expect(result.failedKeys).toEqual(['b.flac']);
        expect(mockBatchesCreate.mock.calls[0][0].src.inlinedRequests).toHaveLength(1);
    });

    it('throws rather than submitting an empty batch when every upload fails', async () => {
        mockUpload.mockResolvedValue({ name: 'files/a', uri: 'uri://a', mimeType: 'audio/flac', state: FileState.FAILED });

        await expect(submitBatch(
            creds, [{ key: 'a.flac', filePath: 'a.flac' }], 'gemini-3.7-flash', 'Italian',
        )).rejects.toThrow('GEMINI_BATCH_NO_FILES');
        expect(mockBatchesCreate).not.toHaveBeenCalled();
    });

    it('stops uploading on a project quota and cleans files that were already uploaded', async () => {
        mockUpload
            .mockResolvedValueOnce({ name: 'files/a', uri: 'uri://a', mimeType: 'audio/flac', state: FileState.ACTIVE })
            .mockRejectedValueOnce(new Error(JSON.stringify({ error: { code: 429,
                message: 'You exceeded your current quota',
                details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }],
            } })));
        mockFilesDelete.mockResolvedValue(undefined);

        await expect(submitBatch(creds,
            [{ key: 'a.flac', filePath: 'a.flac' }, { key: 'b.flac', filePath: 'b.flac' },
                { key: 'c.flac', filePath: 'c.flac' }],
            'gemini-3.7-flash', 'Italian'))
            .rejects.toMatchObject({ kind: 'RATE_LIMITED' });

        expect(mockUpload).toHaveBeenCalledTimes(2);
        expect(mockFilesDelete).toHaveBeenCalledWith({ name: 'files/a' });
        expect(mockBatchesCreate).not.toHaveBeenCalled();
    });
});

describe('parseBatchResults', () => {
    it('maps each key to its response by position', () => {
        const job = {
            dest: {
                inlinedResponses: [
                    {
                        metadata: { key: 'a.flac' },
                        response: {
                            candidates: [{ content: { parts: [{ text: '{"segments":[{"start":"00:01","end":"00:02","text":"ciao"}]}' }] } }],
                            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 40 },
                        },
                    },
                    { error: { message: 'quota exceeded' } },
                ],
            },
        } as any;

        const results = parseBatchResults(job, ['a.flac', 'b.flac']);

        expect(results.get('a.flac')).toEqual({
            ok: true,
            result: { segments: [{ start: 1, end: 2, text: 'ciao', engine: 'gemini' }], usage: { input: 10, output: 45 } },
        });
        expect(results.get('b.flac')).toEqual({ ok: false, error: 'quota exceeded' });
    });

    it('does not turn a plain batch response with no generated text into silence', () => {
        const job = {
            dest: {
                inlinedResponses: [{
                    response: {
                        candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
                        usageMetadata: { promptTokenCount: 10 },
                    },
                }],
            },
        } as any;

        const results = parseBatchResults(job, ['a.flac']);

        expect(results.get('a.flac')).toEqual({
            ok: false,
            error: 'Risposta Gemini senza contenuto testuale (SAFETY)',
        });
    });

    it('accepts an explicit empty transcript while preserving the difference from a missing response', () => {
        const job = {
            dest: {
                inlinedResponses: [{
                    response: { candidates: [{ content: { parts: [{ text: '{"segments":[]}' }] } }] },
                }],
            },
        } as any;

        expect(parseBatchResults(job, ['a.flac']).get('a.flac')).toEqual({
            ok: true,
            result: { segments: [], usage: { input: 0, output: 0 } },
        });
    });

    it('treats malformed structured output as a failed file, not silence', () => {
        const job = { dest: { inlinedResponses: [{ response: {
            candidates: [{ content: { parts: [{ text: '{"other":[]}' }] } }],
        } }] } } as any;

        expect(parseBatchResults(job, ['a.flac']).get('a.flac')).toEqual({
            ok: false, error: 'Risposta Gemini non conforme al JSON di trascrizione',
        });
    });

    it('rejects a response whose echoed metadata key no longer matches its position', () => {
        const job = {
            dest: {
                inlinedResponses: [{
                    metadata: { key: 'other.flac' },
                    response: { candidates: [{ content: { parts: [{ text: '{"segments":[]}' }] } }] },
                }],
            },
        } as any;

        expect(parseBatchResults(job, ['a.flac']).get('a.flac')).toEqual({
            ok: false,
            error: 'Correlazione batch non valida: atteso a.flac, ricevuto other.flac',
        });
    });

    it('reports a missing response rather than silently dropping the file', () => {
        const job = { dest: { inlinedResponses: [] } } as any;
        const results = parseBatchResults(job, ['a.flac']);
        expect(results.get('a.flac')).toEqual({ ok: false, error: 'Nessuna risposta per questo file nel batch' });
    });
});

describe('cleanupBatch', () => {
    it('deletes every uploaded file and the batch job, and never throws on a partial failure', async () => {
        mockFilesDelete.mockRejectedValueOnce(new Error('already gone')).mockResolvedValueOnce(undefined);
        mockBatchesDelete.mockResolvedValue(undefined);

        await expect(cleanupBatch(creds, {
            batchJobName: 'batches/abc',
            uploadedFileNames: ['files/a', 'files/b'],
        })).resolves.toBeUndefined();

        expect(mockFilesDelete).toHaveBeenCalledTimes(2);
        expect(mockBatchesDelete).toHaveBeenCalledWith({ name: 'batches/abc' });
    });

    it('survives a delete that throws synchronously (the protected client\'s SQLITE_BUSY)', async () => {
        mockFilesDelete.mockImplementationOnce(() => { throw new Error('database is locked'); })
            .mockResolvedValueOnce(undefined);
        mockBatchesDelete.mockImplementationOnce(() => { throw new Error('database is locked'); });

        await expect(cleanupBatch(creds, {
            batchJobName: 'batches/abc',
            uploadedFileNames: ['files/a', 'files/b'],
        })).resolves.toBeUndefined();

        expect(mockFilesDelete).toHaveBeenCalledTimes(2);
    });
});

describe('findBatchByDisplayName', () => {
    async function* jobs(list: Array<{ name: string; displayName?: string }>) {
        for (const job of list) yield job;
    }

    it('finds the batch a lost create call made', async () => {
        mockBatchesList.mockResolvedValue(jobs([
            { name: 'batches/other', displayName: 'lestapenna-s-1' },
            { name: 'batches/mine', displayName: 'lestapenna-s-2' },
        ]));

        await expect(findBatchByDisplayName(creds, 'lestapenna-s-2')).resolves.toBe('batches/mine');
    });

    it('answers null past the scan limit, which means submitting again', async () => {
        mockBatchesList.mockResolvedValue(jobs([
            { name: 'batches/a', displayName: 'x' },
            { name: 'batches/mine', displayName: 'lestapenna-s-2' },
        ]));

        await expect(findBatchByDisplayName(creds, 'lestapenna-s-2', 1)).resolves.toBeNull();
    });
});
