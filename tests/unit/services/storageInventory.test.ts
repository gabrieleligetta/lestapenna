const stores = new Map<string, FakeObjectStore>();
const throwingProfiles = new Set<string>();
jest.mock('../../../src/services/storageProfiles', () => ({
    ...jest.requireActual('../../../src/services/storageProfiles'),
    objectStoreForProfile: (profile: { id: string }) => {
        if (throwingProfiles.has(profile.id)) throw new Error('invalid provider endpoint');
        return stores.get(profile.id) ?? null;
    },
}));

import { FakeObjectStore } from '../../helpers/fakeObjectStore';
import { wipeDatabase } from '../../../src/db/maintenance';
import { db } from '../../../src/db/client';
import { storageProfiles } from '../../../src/services/storageProfiles';
import {
    indexedLocations,
    indexedRecordingNames,
    processStorageInventoryScans,
    recordStorageObject,
    recoverInterruptedStorageInventoryScans,
    scheduleGuildInventory,
    scheduleStorageInventory,
    storageInventorySummary,
} from '../../../src/services/storageInventory';

const SETTINGS = {
    provider: 'backblaze', endpointFields: { region: 'eu-central-003' },
    bucket: 'bucket-condiviso', accessKeyId: 'key-id',
};

function profile(guildId: string, status: 'active' | 'fallback' | 'detached' = 'active') {
    const created = storageProfiles.create({ guildId, settings: SETTINGS, status });
    stores.set(created.id, new FakeObjectStore(created.id, 'memory://bucket-condiviso'));
    return created;
}

beforeEach(() => {
    wipeDatabase();
    stores.clear();
    throwingProfiles.clear();
});

describe('inventory of a bucket shared by several guilds', () => {
    it('indexes the whole visible bucket but routes and reports only each guild own data', async () => {
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?), (?, ?)')
            .run('session-a', 'guild-a', 'session-b', 'guild-b');
        const a = profile('guild-a');
        const b = profile('guild-b');
        const shared = stores.get(a.id)!;
        stores.set(b.id, shared);
        shared.objects.set('recordings/guild-a/session-a/a.flac', Buffer.from('audio-a'));
        shared.objects.set('recordings/guild-b/session-b/b.flac', Buffer.from('audio-b'));
        shared.objects.set('personal/notes.txt', Buffer.from('not lestapenna'));
        shared.objects.set('personal/guild-a/private.txt', Buffer.from('same path shape, foreign data'));

        scheduleStorageInventory(a.id, 'guild-a', 'manual');
        scheduleStorageInventory(b.id, 'guild-b', 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(a)).toMatchObject({
            state: 'completed', objects: 4, ownedObjects: 1, unassignedObjects: 3,
        });
        expect(storageInventorySummary(b)).toMatchObject({
            state: 'completed', objects: 4, ownedObjects: 1, unassignedObjects: 3,
        });
        expect(indexedLocations('guild-a', ['recordings/guild-a/session-a/a.flac']).map(item => item.key))
            .toEqual(['recordings/guild-a/session-a/a.flac']);
        expect(indexedLocations('guild-a', ['recordings/guild-b/session-b/b.flac'])).toEqual([]);

        storageProfiles.setStatus(a.id, 'detached');
        expect(indexedLocations('guild-a', ['recordings/guild-a/session-a/a.flac'])).toEqual([]);
        expect(indexedLocations('guild-b', ['recordings/guild-b/session-b/b.flac'])).toHaveLength(1);
    });

    it('recognizes legacy copies and reports a different-sized version as a conflict', async () => {
        const guild = 'guild-one';
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run('session-one', guild);
        const active = profile(guild, 'active');
        const fallback = profile(guild, 'fallback');
        stores.get(active.id)!.objects.set(
            `recordings/${guild}/session-one/audio.flac`, Buffer.from('same-size'),
        );
        stores.get(fallback.id)!.objects.set(
            'recordings/session-one/audio.flac', Buffer.from('same-size'),
        );
        stores.get(active.id)!.objects.set(
            `transcripts/${guild}/session-one/transcript_raw.txt`, Buffer.from('short'),
        );
        stores.get(fallback.id)!.objects.set(
            'transcripts/session-one/transcript_raw.txt', Buffer.from('a complete transcript'),
        );

        scheduleStorageInventory(active.id, guild, 'manual');
        scheduleStorageInventory(fallback.id, guild, 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(fallback)).toMatchObject({
            ownedObjects: 2, probableDuplicates: 1, conflicts: 1, exclusiveObjects: 0,
        });
    });

    it('keeps credential views separate and lets one provider fail without blocking another guild', async () => {
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?), (?, ?)')
            .run('session-a', 'guild-a', 'session-b', 'guild-b');
        const a = profile('guild-a');
        const b = profile('guild-b');
        stores.delete(a.id); // revoked/undecryptable profile
        stores.get(b.id)!.objects.set('recordings/guild-b/session-b/ok.flac', Buffer.from('ok'));

        scheduleStorageInventory(a.id, 'guild-a', 'manual');
        scheduleStorageInventory(b.id, 'guild-b', 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(a)).toMatchObject({ state: 'failed', error: 'PROFILE_UNRESOLVED' });
        expect(storageInventorySummary(b)).toMatchObject({ state: 'completed', ownedObjects: 1 });
    });

    it('continues to a fallback when the active provider can no longer be constructed', async () => {
        const guild = 'guild-fallback';
        const key = `logs/${guild}/events.json`;
        const active = profile(guild, 'active');
        const fallback = profile(guild, 'fallback');
        stores.get(active.id)!.objects.set(key, Buffer.from('active'));
        stores.get(fallback.id)!.objects.set(key, Buffer.from('fallback'));
        scheduleStorageInventory(active.id, guild, 'manual');
        scheduleStorageInventory(fallback.id, guild, 'manual');
        await processStorageInventoryScans();

        throwingProfiles.add(active.id);

        expect(indexedLocations(guild, [key]).map(item => item.profile.id)).toEqual([fallback.id]);
    });

    it('follows provider pagination and keeps the previous complete generation after a later error', async () => {
        const guild = 'guild-pages';
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run('session-pages', guild);
        const current = profile(guild);
        const store = stores.get(current.id)!;
        const keys = [
            `recordings/${guild}/session-pages/one.flac`,
            `recordings/${guild}/session-pages/two.flac`,
        ];
        let calls = 0;
        store.list = async (_prefix: string, token?: string) => {
            calls++;
            const key = token ? keys[1] : keys[0];
            return {
                objects: [{ key, size: store.objects.get(key)?.length ?? 3 }],
                continuationToken: token ? undefined : 'page-2',
            };
        };
        for (const key of keys) store.objects.set(key, Buffer.from('one'));
        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();
        expect(calls).toBe(2);
        expect(storageInventorySummary(current)).toMatchObject({ state: 'completed', ownedObjects: 2 });

        store.list = async () => { throw new Error('503 provider unavailable'); };
        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();
        expect(storageInventorySummary(current)).toMatchObject({
            state: 'completed', ownedObjects: 2, error: '503 provider unavailable',
        });
    });

    it('does not publish a partial generation when a later provider page fails', async () => {
        const guild = 'guild-partial';
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run('session-partial', guild);
        const current = profile(guild);
        const store = stores.get(current.id)!;
        const oldKey = `recordings/${guild}/session-partial/old.flac`;
        const newKey = `recordings/${guild}/session-partial/new.flac`;
        store.objects.set(oldKey, Buffer.from('old'));
        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();

        store.list = async (_prefix: string, token?: string) => {
            if (token) throw new Error('429 daily listing cap reached');
            return { objects: [{ key: newKey, size: 3 }], continuationToken: 'next' };
        };
        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(current)).toMatchObject({
            state: 'completed', ownedObjects: 1, error: '429 daily listing cap reached',
        });
        expect(indexedLocations(guild, [oldKey]).map(item => item.key)).toEqual([oldKey]);
        expect(indexedLocations(guild, [newKey])).toEqual([]);
    });

    it('fails safely when a provider repeats a continuation token', async () => {
        const guild = 'guild-loop';
        const current = profile(guild);
        stores.get(current.id)!.list = async () => ({ objects: [], continuationToken: 'same-page' });

        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(current)).toMatchObject({
            state: 'failed', objects: 0, error: 'PROVIDER_PAGINATION_LOOP',
        });
    });

    it('rejects malformed provider objects without publishing them', async () => {
        const guild = 'guild-malformed';
        const current = profile(guild);
        stores.get(current.id)!.list = async () => ({
            objects: [{ key: '', size: -1 }],
        });

        scheduleStorageInventory(current.id, guild, 'manual');
        await processStorageInventoryScans();

        expect(storageInventorySummary(current)).toMatchObject({
            state: 'failed', objects: 0, ownedObjects: 0, error: 'PROVIDER_INVALID_OBJECT',
        });
    });

    it('recovers a scan interrupted by a process crash', async () => {
        const guild = 'guild-restart';
        const current = profile(guild);
        const key = `logs/${guild}/events.json`;
        stores.get(current.id)!.objects.set(key, Buffer.from('events'));
        const scan = scheduleStorageInventory(current.id, guild, 'manual');
        db.prepare("UPDATE storage_inventory_scan SET state = 'running', started_at = ? WHERE id = ?")
            .run(Date.now(), scan.id);
        db.prepare(`INSERT INTO storage_inventory_object
            (scan_id, profile_id, object_key, normalized_key, size, owned_by_guild, category)
            VALUES (?, ?, 'partial', 'partial', 1, 0, 'other')`).run(scan.id, current.id);

        recoverInterruptedStorageInventoryScans();
        await processStorageInventoryScans();

        expect(storageInventorySummary(current)).toMatchObject({ state: 'completed', objects: 1, ownedObjects: 1 });
        expect(indexedLocations(guild, [key]).map(item => item.key)).toEqual([key]);
    });
});

describe('scheduleGuildInventory after a bucket cutover', () => {
    it('rescans only the active profile, leaving a migrated-away fallback or detached bucket alone', () => {
        const guild = 'guild-cutover';
        const active = profile(guild, 'active');
        const fallback = profile(guild, 'fallback');
        const detached = profile(guild, 'detached');

        scheduleGuildInventory(guild, 'janitor');

        const queued = db.prepare("SELECT profile_id FROM storage_inventory_scan WHERE state = 'queued'")
            .all() as { profile_id: string }[];
        expect(queued.map(row => row.profile_id)).toEqual([active.id]);
        expect(queued.map(row => row.profile_id)).not.toContain(fallback.id);
        expect(queued.map(row => row.profile_id)).not.toContain(detached.id);
    });
});

describe('indexedRecordingNames', () => {
    it('returns null when the guild has never completed a scan', () => {
        const guild = 'guild-cold';
        profile(guild, 'active');
        expect(indexedRecordingNames(guild, 'some-session')).toBeNull();
    });

    it('answers from the index without listing the bucket once every expected fragment is indexed', async () => {
        const guild = 'guild-indexed';
        const session = 'session-indexed';
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run(session, guild);
        const active = profile(guild, 'active');
        const store = stores.get(active.id)!;
        store.objects.set(`recordings/${guild}/${session}/speaker-a.flac`, Buffer.from('a'));
        store.objects.set(`recordings/${guild}/${session}/speaker-b.flac`, Buffer.from('b'));

        scheduleStorageInventory(active.id, guild, 'manual');
        await processStorageInventoryScans();

        const listSpy = jest.spyOn(store, 'list');
        const indexed = indexedRecordingNames(guild, session);
        expect(indexed).toEqual(new Set(['speaker-a.flac', 'speaker-b.flac']));
        expect(listSpy).not.toHaveBeenCalled();
    });

    it('reports a fragment uploaded after the last scan via the write hint, not as missing', async () => {
        const guild = 'guild-hinted';
        const session = 'session-hinted';
        db.prepare('INSERT INTO sessions (session_id, guild_id) VALUES (?, ?)').run(session, guild);
        const active = profile(guild, 'active');
        const store = stores.get(active.id)!;
        store.objects.set(`recordings/${guild}/${session}/speaker-a.flac`, Buffer.from('a'));
        scheduleStorageInventory(active.id, guild, 'manual');
        await processStorageInventoryScans();

        // Uploaded after the scan completed: only a hint knows about it.
        store.objects.set(`recordings/${guild}/${session}/speaker-b.flac`, Buffer.from('b'));
        recordStorageObject(guild, `recordings/${guild}/${session}/speaker-b.flac`, 1);

        expect(indexedRecordingNames(guild, session)).toEqual(new Set(['speaker-a.flac', 'speaker-b.flac']));
    });
});
