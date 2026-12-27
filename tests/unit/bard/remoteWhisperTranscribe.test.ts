const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => {
    const stub: any = { get: mockGet, post: mockPost };
    stub.create = () => stub;
    return { __esModule: true, default: stub };
});

const rememberRemoteAsrCapacity = jest.fn();
jest.mock('../../../src/bard/ai/transcription', () => ({
    rememberRemoteAsrCapacity: (...args: unknown[]) => rememberRemoteAsrCapacity(...args),
    // The real one: the link's lifetime is derived from this request's deadline,
    // and the assertion below is on that number.
    presignedTtlSeconds: (timeoutMs: number) => Math.ceil(timeoutMs / 1000) + 60,
}));

/**
 * Upload, signature and cleanup now belong to one helper shared with the Scriba
 * worker, so what this file checks is that the fallback *uses* it rather than
 * keeping a second copy of the flow — the second copy being how one of the two
 * ends up writing somewhere the other does not. That the object is always
 * removed is the helper's own guarantee, asserted where it lives.
 */
const withTemporaryAudioLink = jest.fn(
    async (_path: string, _session: string, _ttl: number, use: (url: string) => Promise<unknown>) =>
        use('https://signed.test/audio'),
);
jest.mock('../../../src/services/backup', () => ({
    withTemporaryAudioLink: (...args: unknown[]) => (withTemporaryAudioLink as never as Function)(...args),
}));

jest.mock('../../../src/i18n', () => ({
    speechContextPrompt: () => 'Dungeons and dragons',
}));

// Waking is this module's decision to delegate, not to reimplement: whether a
// MAC gets a magic packet, what a failed boot reports and how often it retries
// all belong to `tableMachineWake.test.ts`. What matters here is that nothing
// is uploaded until that call says the machine is up.
const ensureTableMachineAwake = jest.fn();
jest.mock('../../../src/services/wake/machine', () => ({
    ensureTableMachineAwake: (...args: unknown[]) => ensureTableMachineAwake(...args),
}));

import { transcribeWithRemoteWhisper } from '../../../src/bard/remoteWhisperTranscribe';

const remote = {
    url: 'https://pc.test',
    model: 'large-v3',
    connectTimeoutMs: 100,
    timeoutMs: 1000,
    authHeaders: { 'x-auth-token': 'secret' },
} as any;

beforeEach(() => {
    jest.clearAllMocks();
    ensureTableMachineAwake.mockResolvedValue({ awake: true, health: { asr: { maxConcurrency: 2 } } });
    withTemporaryAudioLink.mockImplementation(
        async (_path: string, _session: string, _ttl: number, use: (url: string) => Promise<unknown>) =>
            use('https://signed.test/audio'),
    );
});

it('asks for the machine to be switched on rather than requiring it to be up', async () => {
    await transcribeWithRemoteWhisper(remote, '/tmp/a.flac', 'session-1', 'a.flac', 'it', 'it', 'guild-1')
        .catch(() => undefined);

    expect(ensureTableMachineAwake).toHaveBeenCalledWith(remote, 'guild-1');
});

it('uploads nothing when the machine cannot be brought up', async () => {
    ensureTableMachineAwake.mockResolvedValue({
        awake: false, reason: 'MACHINE_WAKE_FAILED', detail: 'https://pc.test: no answer',
    });

    await expect(transcribeWithRemoteWhisper(
        remote, '/tmp/a.flac', 'session-1', 'a.flac', 'it', 'it', 'guild-1',
    )).rejects.toThrow('REMOTE_WHISPER_OFFLINE: MACHINE_WAKE_FAILED');

    expect(withTemporaryAudioLink).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
});

it('transcribes through a short-lived object and always removes it', async () => {
    mockPost.mockResolvedValue({
        data: { segments: [{ start: 0.2, end: 1.4, text: '  ciao  ', avgLogprob: -0.3, noSpeechProb: 0.1, compressionRatio: 1.4 }] },
    });

    await expect(transcribeWithRemoteWhisper(
        remote, '/tmp/a.flac', 'session-1', 'a.flac', 'it', 'it', 'guild-1',
    )).resolves.toEqual({
        segments: [{ start: 0.2, end: 1.4, text: 'ciao', engine: 'whisper', avgLogprob: -0.3, noSpeechProb: 0.1, compressionRatio: 1.4 }],
        usage: { input: 0, output: 0 },
    });

    expect(mockPost).toHaveBeenCalledWith(
        'https://pc.test/transcribe',
        expect.objectContaining({
            fileUrl: 'https://signed.test/audio', language: 'it', model: 'large-v3',
        }),
        expect.objectContaining({ headers: expect.objectContaining({ 'x-auth-token': 'secret' }) }),
    );
    // The session travels with it: inside one table's own bucket two sessions
    // can still record a file with the same name, and the key has to separate them.
    // The lifetime is this request's own deadline plus a minute — not a constant
    // of its own, which used to die while the machine still had the request in
    // its queue.
    expect(withTemporaryAudioLink).toHaveBeenCalledWith(
        '/tmp/a.flac', 'session-1', 61, expect.any(Function),
    );
});
