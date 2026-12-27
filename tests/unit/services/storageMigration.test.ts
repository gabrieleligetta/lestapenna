/**
 * Moving a table's archive to another bucket while the table keeps playing.
 *
 * The migration is online, so every guarantee here is about what must remain
 * true at any instant it is interrupted: the source is never deleted, the
 * destination is never assumed, every object is verified by its SHA-256 rather
 * than by its size, and the cutover — the single moment the guild's settings
 * change — happens only when the copy is provably complete and nothing is
 * writing. A crash is therefore always a repeat of a pass, never a hole.
 *
 * Everything is driven through two in-memory stores: what is under test is the
 * choreography, and an S3 client would only prove that AWS answers.
 */

const stores = new Map<string, FakeObjectStore>();
jest.mock('../../../src/services/storageProfiles', () => ({
    ...jest.requireActual('../../../src/services/storageProfiles'),
    objectStoreForProfile: (profile: { bucket: string }) => stores.get(profile.bucket) ?? null,
}));

import { FakeObjectStore } from '../../helpers/fakeObjectStore';
import { wipeDatabase } from '../../../src/db/maintenance';
import { tenantAiSettingsRepository } from '../../../src/db/repositories/TenantAiSettingsRepository';
import { db } from '../../../src/db/client';
import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { STORAGE_SECRET_KEY } from '../../../src/services/storageProviders';
import { storageProfiles } from '../../../src/services/storageProfiles';
import { withArchiveOperation } from '../../../src/services/archiveOperations';
import {
    controlStorageMigration,
    processStorageMigration,
    scheduleStorageMigration,
    scheduleStorageRemoval,
} from '../../../src/services/storageMigration';
import { OBJECT_STORAGE_RESOURCE, resourceProtection } from '../../../src/services/resourceProtection';
import { fallbackObjectStores } from '../../../src/services/storageProfiles';
import { AiSettingsService } from '../../../src/api/aiSettings/aiSettings.service';
import { processStorageInventoryScans } from '../../../src/services/storageInventory';

const GUILD = 'gilda-archivio';
const DM = 'utente-dm';
const MASTER_KEY = Buffer.alloc(32, 5).toString('base64');
const OLD_BUCKET = 'bucket-vecchio';
const NEW_BUCKET = 'bucket-nuovo';
const KEYS = [`recordings/${GUILD}/1.flac`, `recordings/${GUILD}/2.flac`];

function settingsFor(bucket: string) {
    return {
        provider: 'backblaze', endpointFields: { region: 'eu-central-003' },
        bucket, accessKeyId: `chiave-${bucket}`,
    };
}

function migrate(mode: 'copy' | 'keep_readonly' | 'detach' = 'copy') {
    return scheduleStorageMigration({
        guildId: GUILD, settings: settingsFor(NEW_BUCKET),
        secretAccessKey: 'secret-del-bucket-nuovo', actorUserId: DM, mode,
    });
}

function activeBucket(): string | undefined {
    return tenantAiSettingsRepository.get<{ storage?: { bucket: string } }>('guild', GUILD)?.settings?.storage?.bucket;
}

let source: FakeObjectStore;
let destination: FakeObjectStore;

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = MASTER_KEY;
    wipeDatabase();
    stores.clear();
    source = new FakeObjectStore(OLD_BUCKET);
    destination = new FakeObjectStore(NEW_BUCKET);
    stores.set(OLD_BUCKET, source);
    stores.set(NEW_BUCKET, destination);
    for (const key of KEYS) source.objects.set(key, Buffer.from(`audio di ${key}`));

    tenantAiSettingsRepository.put('guild', GUILD, { storage: settingsFor(OLD_BUCKET) }, DM);
    tenantSecretsRepository.put(
        { scope: 'guild', scopeId: GUILD, secretKey: STORAGE_SECRET_KEY }, 'secret-del-bucket-vecchio', DM,
    );
});

afterAll(() => { delete process.env.SECRETS_MASTER_KEY; });

describe('migrating an archive while the table keeps playing', () => {
    it('copies every object, verifies it, and only then changes the address', async () => {
        const otherGuildKey = 'recordings/altra-gilda/sessione/audio.flac';
        const unrelatedKey = `personal/${GUILD}/private.txt`;
        source.objects.set(otherGuildKey, Buffer.from('audio di un altro tavolo'));
        source.objects.set(unrelatedKey, Buffer.from('file non gestito da lestapenna'));
        const scheduled = await migrate();
        expect(scheduled.state).toBe('copying');
        // Nothing has moved yet: the table is still reading from its old bucket.
        expect(activeBucket()).toBe(OLD_BUCKET);

        const done = await processStorageMigration(scheduled.id);

        expect(done?.state).toBe('completed');
        expect(activeBucket()).toBe(NEW_BUCKET);
        for (const key of KEYS) expect(destination.objects.get(key)).toEqual(source.objects.get(key));
        expect(destination.objects.has(otherGuildKey)).toBe(false);
        expect(destination.objects.has(unrelatedKey)).toBe(false);
        // Moving never deletes the source, but after a verified copy it no
        // longer needs to answer reads for this guild.
        expect(source.objects.size).toBe(4);
        expect(storageProfiles.byStatus(GUILD, 'detached')[0]?.bucket).toBe(OLD_BUCKET);
        expect(storageProfiles.byStatus(GUILD, 'active')[0]?.bucket).toBe(NEW_BUCKET);
    });

    it('can switch writes while retaining the old bucket only for reads', async () => {
        const done = await processStorageMigration((await migrate('keep_readonly')).id);
        expect(done?.state).toBe('completed');
        expect(destination.objects.size).toBe(0);
        expect(storageProfiles.byStatus(GUILD, 'fallback')[0]?.bucket).toBe(OLD_BUCKET);
    });

    it('can switch writes and detach without copying or deleting', async () => {
        const done = await processStorageMigration((await migrate('detach')).id);
        expect(done?.state).toBe('completed');
        expect(destination.objects.size).toBe(0);
        expect(source.objects.size).toBe(2);
        expect(storageProfiles.byStatus(GUILD, 'detached')[0]?.bucket).toBe(OLD_BUCKET);
    });

    it('refuses a candidate that cannot hold what it is given', async () => {
        destination.putBytes = async () => { throw new Error('403 Forbidden'); };

        const scheduled = await migrate();

        expect(scheduled.state).toBe('failed');
        expect(activeBucket()).toBe(OLD_BUCKET);
        expect(resourceProtection.activeChanges(GUILD)).toHaveLength(0);
    });

    it('pauses safely when the source provider fails during its listing', async () => {
        const scheduled = await migrate();
        source.list = async () => { throw new Error('503 listing unavailable'); };

        const paused = await processStorageMigration(scheduled.id);

        expect(paused).toMatchObject({ state: 'paused', error: '503 listing unavailable' });
        expect(activeBucket()).toBe(OLD_BUCKET);
        expect(destination.objects.size).toBe(0);
    });

    it('does not loop forever on a broken provider continuation token', async () => {
        const scheduled = await migrate();
        source.list = async () => ({ objects: [], continuationToken: 'same-page' });

        const paused = await processStorageMigration(scheduled.id);

        expect(paused).toMatchObject({ state: 'paused', error: 'archivePaginationLoop' });
        expect(activeBucket()).toBe(OLD_BUCKET);
    });

    it('stops rather than overwrite something already on the destination', async () => {
        destination.objects.set(KEYS[0], Buffer.from('un altro tavolo ha scritto qui'));
        const scheduled = await migrate();

        const paused = await processStorageMigration(scheduled.id);

        expect(paused?.state).toBe('paused');
        // A key, not prose: the browser says it in the reader's language.
        expect(paused?.error).toBe('archiveDestinationOccupied');
        expect(destination.objects.get(KEYS[0])?.toString()).toBe('un altro tavolo ha scritto qui');
        expect(activeBucket()).toBe(OLD_BUCKET);
    });

    it('resumes from the journal after a crash, without recopying what arrived', async () => {
        const scheduled = await migrate();
        destination.beforeWrite = async key => {
            if (key === KEYS[1]) throw new Error('connection reset');
        };

        expect((await processStorageMigration(scheduled.id))?.state).toBe('paused');
        expect(destination.objects.has(KEYS[0])).toBe(true);

        destination.beforeWrite = undefined;
        const resumed = controlStorageMigration(GUILD, scheduled.id, 'resume');
        expect(resumed.state).toBe('copying');
        destination.writes.length = 0;

        expect((await processStorageMigration(scheduled.id))?.state).toBe('completed');
        // The object verified on the first pass is not paid for a second time.
        expect(destination.writes).toEqual([KEYS[1]]);
        expect(activeBucket()).toBe(NEW_BUCKET);
    });

    it('leaves both buckets alone when the change is cancelled', async () => {
        const scheduled = await migrate();

        const cancelled = controlStorageMigration(GUILD, scheduled.id, 'cancel');

        expect(cancelled.state).toBe('cancelled');
        expect(activeBucket()).toBe(OLD_BUCKET);
        expect(source.objects.size).toBe(2);
        // The verification object is the only thing that ever touched the
        // candidate, and it removes itself.
        expect(destination.objects.size).toBe(0);
        // A worker pass that arrives after the cancellation copies nothing.
        expect((await processStorageMigration(scheduled.id))?.state).toBe('cancelled');
    });

    it('refuses a second archive change while one is running', async () => {
        await migrate();

        await expect(scheduleStorageMigration({
            guildId: GUILD, settings: settingsFor('bucket-terzo'),
            secretAccessKey: 'secret-terzo', actorUserId: DM,
        })).rejects.toThrow('already in progress');
    });

    it('does not cut over while something is writing to the archive', async () => {
        const scheduled = await migrate();

        const state = await withArchiveOperation(GUILD, () => processStorageMigration(scheduled.id));

        expect(state?.state).not.toBe('completed');
        expect(activeBucket()).toBe(OLD_BUCKET);
    });
});

describe('disconnecting an archive', () => {
    it('stops new recordings and keeps the old bucket readable', () => {
        const change = scheduleStorageRemoval(GUILD, DM);

        expect(change.state).toBe('completed');
        expect(tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: GUILD, secretKey: STORAGE_SECRET_KEY,
        })).toBeUndefined();
        expect(resourceProtection.blocks(GUILD, OBJECT_STORAGE_RESOURCE)).toBe(true);
        expect(storageProfiles.byStatus(GUILD, 'fallback')[0]?.bucket).toBe(OLD_BUCKET);
    });
});

describe('the buckets a table used to write to', () => {
    // The gap this closes: after a migration the old bucket keeps answering
    // reads — and being billed for them — and nothing in the application named
    // it. A cap on that bucket therefore looked like missing files.
    const service = new AiSettingsService();

    it('lists the replaced bucket next to the one in use', async () => {
        await processStorageMigration((await migrate()).id);

        const profiles = service.storageProfileList(GUILD);

        expect(profiles.map(p => [p.bucket, p.status])).toEqual(
            expect.arrayContaining([[NEW_BUCKET, 'active'], [OLD_BUCKET, 'detached']]),
        );
    });

    it('counts what only the old bucket still has, by listing rather than probing', async () => {
        await processStorageMigration((await migrate()).id);
        const onlyHere = `recordings/${GUILD}/mai-copiato.flac`;
        source.objects.set(onlyHere, Buffer.from('otto byte'));
        await processStorageInventoryScans();

        const fallbackId = storageProfiles.byStatus(GUILD, 'detached')[0].id;
        const exclusive = await service.storageProfileExclusive(GUILD, fallbackId);

        expect(exclusive).toMatchObject({ objects: 1, samples: [onlyHere], error: null });
        // The two migrated objects are on the active store: detaching would not
        // lose them, and counting them would scare somebody out of a safe choice.
        expect(exclusive.bytes).toBe(9);
    });

    it('does not call an object missing because the new bucket names it differently', async () => {
        await processStorageMigration((await migrate()).id);
        // The layout that predates the guild segment, and where the newer one
        // puts the same bytes. Comparing the raw strings called 93 objects
        // exclusive on a bucket that had in fact been copied whole.
        const legacy = `recordings/una-sessione/audio.flac`;
        const scoped = `recordings/${GUILD}/una-sessione/audio.flac`;
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run('una-sessione', GUILD);
        source.objects.set(legacy, Buffer.from('gli stessi byte'));
        destination.objects.set(scoped, Buffer.from('gli stessi byte'));
        await processStorageInventoryScans();

        const fallbackId = storageProfiles.byStatus(GUILD, 'detached')[0].id;

        expect(await service.storageProfileExclusive(GUILD, fallbackId))
            .toMatchObject({ objects: 0, bytes: 0, error: null });
    });

    it('still counts a counterpart that is not the same length', async () => {
        await processStorageMigration((await migrate()).id);
        // What the equivalence must not paper over: a regeneration overwrote an
        // archived transcript with a shorter rebuild, and the full one survived
        // only on the old bucket. Same key, same layout, different object.
        const legacy = `transcripts/una-sessione/transcript_raw.txt`;
        const scoped = `transcripts/${GUILD}/una-sessione/transcript_raw.txt`;
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run('una-sessione', GUILD);
        source.objects.set(legacy, Buffer.from('la trascrizione intera'));
        destination.objects.set(scoped, Buffer.from('troncata'));
        await processStorageInventoryScans();

        const fallbackId = storageProfiles.byStatus(GUILD, 'detached')[0].id;

        expect(await service.storageProfileExclusive(GUILD, fallbackId))
            .toMatchObject({ objects: 1, samples: [legacy], error: null });
    });

    it('detaches an old bucket without deleting it, and takes it back', async () => {
        await processStorageMigration((await migrate()).id);
        const fallbackId = storageProfiles.byStatus(GUILD, 'detached')[0].id;

        service.setStorageProfileStatus(GUILD, fallbackId, 'detached');

        expect(storageProfiles.byStatus(GUILD, 'fallback')).toHaveLength(0);
        expect(fallbackObjectStores(GUILD)).toHaveLength(0);
        // Detaching is about where this software looks, not about the bytes.
        expect(source.objects.size).toBe(2);

        service.setStorageProfileStatus(GUILD, fallbackId, 'fallback');
        expect(fallbackObjectStores(GUILD)).toHaveLength(1);
    });

    it('refuses to relabel the bucket currently being written to', async () => {
        await processStorageMigration((await migrate()).id);
        const activeId = storageProfiles.byStatus(GUILD, 'active')[0].id;

        // Relabelling the active store would point writes at a bucket nothing
        // had copied anything to. Changing where writes go is what a migration is.
        expect(() => service.setStorageProfileStatus(GUILD, activeId, 'detached'))
            .toThrow(/cannot be relabelled/);
    });
});
