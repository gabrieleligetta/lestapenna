/**
 * Moving a table's data off the system bucket, in the three steps it is done in.
 *
 * The database stores object **keys**, never a bucket — the bucket is resolved
 * from the guild when the object is read — so moving the bytes needs no row
 * touched. With one exception, and it is the one that fails silently:
 * `references/{campaignId}/…` predates the rule that a key names its guild, and
 * `EntityMediaStorage` decides which bucket to look in from the key. Copied
 * unchanged, such an object is searched for on the operator's bucket for ever:
 * present, paid for, invisible, and raising nothing.
 *
 * The other thing asserted here is what makes a three-step migration worth the
 * extra commands: the step that deletes accounts for every object itself, so it
 * is safe run alone, run twice, or run out of order.
 */

/** The source lives on the operator's bucket; no SDK client is ever built. */
jest.mock('../../../src/services/storageAdapters/s3', () => ({
    operatorObjectStore: () => source,
    configuredS3ObjectStore: jest.fn(),
    getS3Client: jest.fn(),
}));

import { FakeObjectStore } from '../../helpers/fakeObjectStore';
import { guildFromMediaKey } from '../../../src/services/entityMediaStorage';
import {
    checkArrived,
    destinationKey,
    isRenamed,
    type LegacyObject,
} from '../../../src/services/legacyStorageMigration';

const source = new FakeObjectStore('bucket-di-sistema');
const GUILD = '123456789012345678';

/** Bytes of a given length, identical on both sides unless a test says otherwise. */
function bytes(size: number, fill = 7): Buffer {
    return Buffer.alloc(size, fill);
}

/** A destination holding exactly the objects it was given, and nothing else. */
function storageHolding(sizes: Record<string, number>) {
    const objectStore = new FakeObjectStore('bucket-del-tavolo');
    for (const [key, size] of Object.entries(sizes)) objectStore.objects.set(key, bytes(size));
    return {
        bucket: 'bucket-del-tavolo',
        endpoint: 'https://s3.eu-central-003.backblazeb2.com',
        provider: {} as never,
        objectStore,
    } as never;
}

function object(key: string, size = 10): LegacyObject {
    source.objects.set(key, bytes(size));
    return { sourceBucket: 'bucket-di-sistema', key, destinationKey: destinationKey(key, GUILD), size };
}

describe('what a migrated key is called on the other side', () => {
    it('leaves every layout that already names its guild alone', () => {
        for (const key of [
            `recordings/${GUILD}/sess/1.flac`,
            `transcripts/${GUILD}/sess/transcript_cleaned.txt`,
            `media/${GUILD}/7/npc/42-display.webp`,
            `scenes/${GUILD}/7/abc-display.webp`,
            `ai-jobs/${GUILD}/7/91-original`,
            `references/${GUILD}/7/entity/abc.webp`,
        ]) {
            expect(destinationKey(key, GUILD)).toBe(key);
            expect(isRenamed(key, GUILD)).toBe(false);
        }
    });

    it('gives the guild to the one layout that never had it', () => {
        expect(destinationKey('references/7/entity/abc.webp', GUILD))
            .toBe(`references/${GUILD}/7/entity/abc.webp`);
        expect(isRenamed('references/7/entity/abc.webp', GUILD)).toBe(true);
    });

    it('produces a key the reader can actually resolve', () => {
        // The whole point: before, the reader cannot tell whose it is and looks
        // only on the operator's bucket; after, it looks on the table's.
        const before = 'references/7/entity/abc.webp';
        expect(guildFromMediaKey(before)).toBeUndefined();
        expect(guildFromMediaKey(destinationKey(before, GUILD))).toBe(GUILD);
    });

    it('does not rename a key twice', () => {
        // Resumability: a second pass over an object already moved has to agree
        // with the first, or it files it one level deeper every time.
        const once = destinationKey('references/7/entity/abc.webp', GUILD);
        expect(destinationKey(once, GUILD)).toBe(once);
    });

    it('leaves the session-scoped layouts as they are', () => {
        // Those resolve differently: `findS3Object` tries the guild-scoped form
        // of a full key *and* the flat one, on both stores, so a same-key copy
        // is found. Renaming them would be work with nothing behind it.
        expect(destinationKey('recordings/sess/session_sess_master.mp3', GUILD))
            .toBe('recordings/sess/session_sess_master.mp3');
        expect(destinationKey('transcripts/sess/transcript_raw.txt', GUILD))
            .toBe('transcripts/sess/transcript_raw.txt');
    });
});

describe('what the deletion step is allowed to believe', () => {
    it('accounts for an object that arrived at its full size', async () => {
        const key = `media/${GUILD}/7/npc/1-display.webp`;
        const storage = storageHolding({ [key]: 10 });

        await expect(checkArrived(storage, object(key))).resolves.toEqual({ state: 'arrived' });
    });

    it('refuses one that is not there', async () => {
        const storage = storageHolding({});

        await expect(checkArrived(storage, object(`media/${GUILD}/7/npc/1-display.webp`)))
            .resolves.toEqual({ state: 'missing' });
    });

    it('refuses one that arrived truncated', async () => {
        // A copy that stopped halfway is the case where «it exists» and «it is
        // there» are different statements, and only the second may license a
        // deletion.
        const key = `media/${GUILD}/7/npc/1-display.webp`;
        const storage = storageHolding({ [key]: 4 });

        await expect(checkArrived(storage, object(key, 10)))
            .resolves.toEqual({ state: 'mismatch', found: 4 });
    });

    it('looks under the renamed key, not the old one', async () => {
        // A reference is checked where it was actually put. Looking under the
        // source key would report «missing» for something that arrived, and the
        // purge would keep it for ever.
        const old = 'references/7/entity/abc.webp';
        const storage = storageHolding({ [`references/${GUILD}/7/entity/abc.webp`]: 10 });

        await expect(checkArrived(storage, object(old))).resolves.toEqual({ state: 'arrived' });
    });
});
