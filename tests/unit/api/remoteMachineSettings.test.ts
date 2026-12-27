import {
    parseRemoteCapabilities,
    parseRemoteHealth,
    validateCloudConcurrency,
    validateRemoteMachineUrl,
} from '../../../src/api/aiSettings/remoteMachineSettings';

const originalRequirePublic = process.env.REMOTE_MACHINE_REQUIRE_PUBLIC;
const originalTrustedGuilds = process.env.REMOTE_MACHINE_TRUSTED_GUILDS;

afterEach(() => {
    if (originalRequirePublic === undefined) delete process.env.REMOTE_MACHINE_REQUIRE_PUBLIC;
    else process.env.REMOTE_MACHINE_REQUIRE_PUBLIC = originalRequirePublic;
    if (originalTrustedGuilds === undefined) delete process.env.REMOTE_MACHINE_TRUSTED_GUILDS;
    else process.env.REMOTE_MACHINE_TRUSTED_GUILDS = originalTrustedGuilds;
});

describe('remote machine settings', () => {
    it('normalises capability and health payloads without trusting their shape', () => {
        expect(parseRemoteCapabilities({ capabilities: {
            app: { ok: true },
            asr: { ok: false },
            ollama: { ok: true, detail: 'ready' },
            image: { ok: true },
        } })).toEqual({ app: true, asr: false, ollama: true, ollama_detail: 'ready', image: true });
        expect(parseRemoteCapabilities({})).toBeNull();

        expect(parseRemoteHealth({
            whisper: { gpu: true, accelerator: 'cuda', model: 'large-v3' },
            hardware: { cpuCores: 8, ramFreeMB: Number.NaN, os: 'linux' },
            process: { uptime: '42 s' },
        })).toMatchObject({
            gpu: true,
            accelerator: 'cuda',
            model: 'large-v3',
            cpu_cores: 8,
            ram_free_mb: null,
            os: 'linux',
            uptime_seconds: 42,
        });
        expect(parseRemoteHealth(null)).toBeNull();
    });

    it('keeps private HTTP machines valid for self-hosting', () => {
        process.env.REMOTE_MACHINE_REQUIRE_PUBLIC = 'false';
        expect(validateRemoteMachineUrl(' http://192.168.1.50:3000/// ')).toBe('http://192.168.1.50:3000');
    });

    it('requires public HTTPS on shared instances, except for trusted guilds', () => {
        process.env.REMOTE_MACHINE_REQUIRE_PUBLIC = 'true';
        process.env.REMOTE_MACHINE_TRUSTED_GUILDS = 'trusted';

        expect(() => validateRemoteMachineUrl('http://example.com', 'other')).toThrow('requires https://');
        expect(() => validateRemoteMachineUrl('https://127.0.0.1', 'other')).toThrow('private or reserved');
        expect(validateRemoteMachineUrl('https://8.8.8.8/', 'other')).toBe('https://8.8.8.8');
        expect(validateRemoteMachineUrl('http://127.0.0.1/', 'trusted')).toBe('http://127.0.0.1');
    });

    it('accepts only integer concurrency within the configured limit', () => {
        expect(validateCloudConcurrency(undefined, 4)).toBeUndefined();
        expect(validateCloudConcurrency(4, 4)).toBe(4);
        expect(() => validateCloudConcurrency(0, 4)).toThrow('between 1 and 4');
        expect(() => validateCloudConcurrency(1.5, 4)).toThrow('between 1 and 4');
    });
});
