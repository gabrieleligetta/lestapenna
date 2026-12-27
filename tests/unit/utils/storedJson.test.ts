import {
    CORRUPT_STORED_JSON,
    corruptStoredJsonStats,
    parseStoredJson,
    parseStoredJsonArray,
    resetCorruptStoredJsonStats,
} from '../../../src/utils/storedJson';

describe('parseStoredJson', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
        resetCorruptStoredJsonStats();
        warn = jest.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => warn.mockRestore());

    it('parses a well-formed value without recording anything', () => {
        expect(parseStoredJson<{ a: number }>('{"a":1}', 'test.col')).toEqual({ a: 1 });
        expect(corruptStoredJsonStats().total).toBe(0);
        expect(warn).not.toHaveBeenCalled();
    });

    it('treats an absent value as absent, not as corruption', () => {
        expect(parseStoredJson(null, 'test.col')).toBeNull();
        expect(parseStoredJson(undefined, 'test.col')).toBeNull();
        expect(parseStoredJson('', 'test.col')).toBeNull();
        expect(corruptStoredJsonStats().total).toBe(0);
    });

    it('logs the greppable tag and counts the site when the value is corrupt', () => {
        expect(parseStoredJson('{oops', 'recordings.audio_probe', { filename: 'x.flac' })).toBeNull();

        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls[0][0] as string;
        expect(line).toContain(CORRUPT_STORED_JSON);
        expect(line).toContain('recordings.audio_probe');

        const stats = corruptStoredJsonStats();
        expect(stats.total).toBe(1);
        expect(stats.sites['recordings.audio_probe']).toBe(1);
        expect(stats.lastWhere).toBe('recordings.audio_probe');
    });

    it('keeps counting past the first log instead of logging every row', () => {
        for (let i = 0; i < 50; i++) parseStoredJson('{oops', 'loop.col');

        expect(corruptStoredJsonStats().total).toBe(50);
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe('parseStoredJsonArray', () => {
    beforeEach(() => {
        resetCorruptStoredJsonStats();
        jest.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => jest.restoreAllMocks());

    it('returns the array when the column holds one', () => {
        expect(parseStoredJsonArray<string>('["a","b"]', 'test.col')).toEqual(['a', 'b']);
        expect(corruptStoredJsonStats().total).toBe(0);
    });

    it('records a value that parses into something that is not an array', () => {
        expect(parseStoredJsonArray<string>('{"a":1}', 'test.col')).toEqual([]);
        expect(corruptStoredJsonStats().sites['test.col']).toBe(1);
    });

    it('records unparsable input once, not twice', () => {
        expect(parseStoredJsonArray<string>('[oops', 'test.col')).toEqual([]);
        expect(corruptStoredJsonStats().total).toBe(1);
    });
});
