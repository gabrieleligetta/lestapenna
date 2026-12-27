/**
 * BYOB: the table's own bucket, and the deletion policy that comes with it.
 *
 * Two things are being guarded here. The first is the same rule the provider
 * keys follow — the secret goes in and never comes back out — applied to a
 * credential that is new and whose *endpoint* is supplied by the same person.
 * The second is the janitor switch, which is not a preference: turning it off
 * means taking on the retention of other people's voices, so it is recorded,
 * and turning it on means authorising this software to delete from an account
 * that is not ours, so it is asked for deliberately.
 */

import { wipeDatabase } from '../../../src/db/maintenance';

import { tenantSecretsRepository } from '../../../src/db/repositories/TenantSecretsRepository';
import { db } from '../../../src/db/client';
import { AiSettingsService } from '../../../src/api/aiSettings/aiSettings.service';
import { STORAGE_SECRET_KEY } from '../../../src/services/storageProviders';
import { ensureActiveStorageProfile, storageProfiles } from '../../../src/services/storageProfiles';
import {
    belongsToGuild,
    normalizedObjectKey,
    resolveTenantStorage,
    hasTenantStorage,
    StorageNotConfiguredError,
} from '../../../src/services/tenantStorage';

const GUILD = 'gilda-byob';
const OTHER_GUILD = 'altra-gilda';
const DM = 'utente-dm';
const CO_DM = 'utente-co-dm';
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

const service = new AiSettingsService();

const VALID = {
    provider: 'backblaze',
    endpoint_fields: { region: 'eu-central-003' },
    bucket: 'registrazioni-del-tavolo',
    access_key_id: '0035f00d',
    janitor: { enabled: true, quota_gb: 10, raw_audio_retention_days: 30 },
} as any;

beforeEach(() => {
    process.env.SECRETS_MASTER_KEY = MASTER_KEY;
    wipeDatabase();
});

afterAll(() => { delete process.env.SECRETS_MASTER_KEY; });

function configure(guildId = GUILD, patch: Record<string, unknown> = {}) {
    service.putStorage(guildId, { ...VALID, ...patch }, DM);
    service.putStorageSecret(guildId, 'una-secret-access-key-vera', DM);
}

describe('connecting a bucket', () => {
    it('builds the endpoint from the registry instead of storing one', () => {
        const saved = service.putStorage(GUILD, VALID, DM);
        expect(saved.endpoint).toBe('https://s3.eu-central-003.backblazeb2.com');
        expect(saved.bucket).toBe('registrazioni-del-tavolo');
    });

    it('keeps a half-filled configuration without letting it count as a bucket', () => {
        // The wizard asks for the bucket on one step and the key on the next.
        // Refusing everything until it is whole lost the first step to a closed
        // tab, while the key wizard two boxes up stores each key as it is
        // pasted. Nothing downstream is fooled: the table still cannot record.
        const draft = service.putStorage(GUILD, { ...VALID, bucket: '', access_key_id: '' }, DM);
        expect(draft.provider).toBe('backblaze');
        expect(draft.endpoint_fields).toEqual({ region: 'eu-central-003' });
        expect(hasTenantStorage(GUILD)).toBe(false);

        const withBucket = service.putStorage(GUILD, { ...VALID, access_key_id: '' }, DM);
        expect(withBucket.bucket).toBe('registrazioni-del-tavolo');
        expect(hasTenantStorage(GUILD)).toBe(false);

        // A bad name is still a bad name, whole configuration or not.
        expect(() => service.putStorage(GUILD, { ...VALID, bucket: 'due parole', access_key_id: '' }, DM))
            .toThrow();
    });

    it('is not usable until the secret half is there too', () => {
        service.putStorage(GUILD, VALID, DM);
        expect(hasTenantStorage(GUILD)).toBe(false);

        service.putStorageSecret(GUILD, 'una-secret-access-key-vera', DM);
        expect(hasTenantStorage(GUILD)).toBe(true);
    });

    it('never gives the secret back, only that it exists and how it ends', () => {
        configure();
        const read = service.readStorage(GUILD);

        expect(read.secret_configured).toBe(true);
        expect(read.secret_hint).toBe('vera');
        expect(JSON.stringify(read)).not.toContain('una-secret-access-key-vera');
    });

    it('refuses a bucket name that would address something else', () => {
        // It goes into a URL path on every single request.
        expect(() => service.putStorage(GUILD, { ...VALID, bucket: 'a/../b' }, DM)).toThrow();
        // An empty one is not a bad name, it is «not chosen yet»: the wizard
        // saves the step it is on, and the row it leaves behind makes no table
        // able to record — asserted just above.
        expect(service.putStorage(GUILD, { ...VALID, bucket: '' }, DM).bucket).toBeNull();
    });

    it('refuses values that walk the endpoint onto another host', () => {
        expect(() => service.putStorage(GUILD, {
            ...VALID,
            provider: 'r2',
            endpoint_fields: { accountId: 'x.evil.example.com/' },
        }, DM)).toThrow();
    });

    it('refuses a provider that is not in the registry', () => {
        expect(() => service.putStorage(GUILD, { ...VALID, provider: 'inventato' }, DM)).toThrow();
    });

    it('keeps one table\'s bytes out of another\'s bucket', () => {
        configure(GUILD);
        configure(OTHER_GUILD, { bucket: 'il-bucket-dell-altra' });

        expect(resolveTenantStorage(GUILD).bucket).toBe('registrazioni-del-tavolo');
        expect(resolveTenantStorage(OTHER_GUILD).bucket).toBe('il-bucket-dell-altra');
    });

    it('refuses to fall back to anybody else\'s bucket', () => {
        // The whole point: no operator bucket behind this, so «not configured»
        // is an error with a remedy and never somebody else's storage.
        expect(() => resolveTenantStorage(GUILD)).toThrow(StorageNotConfiguredError);
    });

    it('picks up the first key without anybody invalidating a cache', () => {
        service.putStorage(GUILD, VALID, DM);
        expect(() => resolveTenantStorage(GUILD)).toThrow(StorageNotConfiguredError);

        service.putStorageSecret(GUILD, 'una-secret-access-key-vera', DM);
        expect(resolveTenantStorage(GUILD).bucket).toBe('registrazioni-del-tavolo');
    });

    it('will not swap the key of a bucket that already holds recordings', () => {
        // Overwriting it in place would leave the objects written with the old
        // identity unreachable and nothing would say so. Replacing an archive
        // is a migration — copy, verify, cut over — not a field edit.
        configure();

        expect(() => service.putStorageSecret(GUILD, 'un-altra-secret-access-key', DM))
            .toThrow(/managed archive change/);
    });
});

it('lets a first bucket that never answered be corrected in place', () => {
    configure();
    const identity = { scope: 'guild' as const, scopeId: GUILD, secretKey: STORAGE_SECRET_KEY };
    tenantSecretsRepository.markVerification(identity, 'BUCKET_INVALID', 'NoSuchBucket');
    const wrong = ensureActiveStorageProfile(GUILD)!;
    expect(service.readStorage(GUILD).managed_change_required).toBe(false);

    service.putStorage(GUILD, { ...VALID, bucket: 'il-bucket-giusto' }, DM);
    service.putStorageSecret(GUILD, 'un-altra-secret-access-key', DM);

    expect(resolveTenantStorage(GUILD).bucket).toBe('il-bucket-giusto');
    expect(ensureActiveStorageProfile(GUILD)).toMatchObject({ bucket: 'il-bucket-giusto' });
    expect(storageProfiles.get(wrong.id)).toBeNull();
});

it('does not mistake an archive in use for an unused one when a check finds no network', () => {
    configure();
    const identity = { scope: 'guild' as const, scopeId: GUILD, secretKey: STORAGE_SECRET_KEY };
    tenantSecretsRepository.markVerification(identity, 'OK');
    const active = ensureActiveStorageProfile(GUILD)!;
    tenantSecretsRepository.markVerification(identity, 'UNREACHABLE', 'timeout');

    expect(service.readStorage(GUILD).managed_change_required).toBe(true);
    expect(() => service.putStorage(GUILD, { ...VALID, bucket: 'un-altro-bucket' }, DM)).toThrow();
    expect(() => service.putStorageSecret(GUILD, 'un-altra-secret-access-key', DM)).toThrow(/managed archive change/);
    expect(storageProfiles.get(active.id)).not.toBeNull();
});

describe('changing an established archive', () => {
    it('requires an explicit decision for the old bucket', async () => {
        configure();
        await expect(service.migrateStorage(GUILD, {
            ...VALID,
            bucket: 'nuovo-bucket',
            secret_access_key: 'nuova-secret',
        } as any, DM)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'STORAGE_MODE_REQUIRED' }),
        });
    });

    it('rejects an unknown archive mode before contacting a provider', async () => {
        configure();
        await expect(service.migrateStorage(GUILD, {
            ...VALID,
            bucket: 'nuovo-bucket',
            secret_access_key: 'nuova-secret',
            mode: 'delete_everything',
        } as any, DM)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'STORAGE_MODE_REQUIRED' }),
        });
    });
});

describe('how much of the bucket the table is told about', () => {
    it('serves usage from the durable index and queues a missing rebuild', async () => {
        configure();
        expect(await service.storageUsage(GUILD)).toMatchObject({
            bytes: 0, objects: 0, error: 'INVENTORY_NOT_READY',
        });
        const profile = storageProfiles.byStatus(GUILD, 'active')[0];
        const scan = db.prepare('SELECT id, reason FROM storage_inventory_scan WHERE profile_id = ?')
            .get(profile.id) as { id: string; reason: string };
        expect(scan.reason).toBe('manual');

        const oneGiB = 1024 ** 3;
        db.prepare(`UPDATE storage_inventory_scan
            SET state = 'completed', object_count = 1, byte_count = ?, completed_at = ? WHERE id = ?`)
            .run(oneGiB, Date.now(), scan.id);
        db.prepare(`INSERT INTO storage_inventory_object
            (scan_id, profile_id, object_key, normalized_key, size, owned_by_guild, category)
            VALUES (?, ?, ?, ?, ?, 1, 'logs')`)
            .run(scan.id, profile.id, `logs/${GUILD}/events.json`, `logs/${GUILD}/events.json`, oneGiB);

        expect(await service.storageUsage(GUILD)).toMatchObject({
            bytes: oneGiB, objects: 1, percent_used: 10, error: null,
        });
    });

    it('counts the session-named layout too, which is where the audio is', () => {
        // Measured on a real table: the page said 9 MB of 109 objects while the
        // bucket held 2 GB of 204, because every raw session recording is under
        // `recordings/<sessionId>/`. Three things believed it — the page, the
        // quota the pressure pass deletes against, and the estimate shown before
        // a transfer the table pays for.
        const sessions = new Set(['sess-1']);

        expect(belongsToGuild(`recordings/${GUILD}/small.flac`, GUILD, sessions)).toBe(true);
        expect(belongsToGuild('recordings/sess-1/session_sess-1_master.mp3', GUILD, sessions)).toBe(true);
        // Somebody else's table on the same bucket still stays out of the number.
        expect(belongsToGuild('recordings/altra-gilda/nope.flac', GUILD, sessions)).toBe(false);
        expect(belongsToGuild('transcripts/sess-di-un-altro/raw.txt', GUILD, sessions)).toBe(false);
    });
});

describe('bringing an old key to the shape everything writes today', () => {
    const sessions = new Set(['sess-1']);

    it('gives the guild to the layouts that named only the session', () => {
        expect(normalizedObjectKey('recordings/sess-1/session_sess-1_master.mp3', GUILD, sessions))
            .toBe(`recordings/${GUILD}/sess-1/session_sess-1_master.mp3`);
        expect(normalizedObjectKey('transcripts/sess-1/transcript_raw.txt', GUILD, sessions))
            .toBe(`transcripts/${GUILD}/sess-1/transcript_raw.txt`);
    });

    it('does not rename a key twice', () => {
        // A pass interrupted halfway has to agree with itself when run again,
        // or it files the same object one level deeper every time.
        const once = normalizedObjectKey('recordings/sess-1/a.flac', GUILD, sessions);
        expect(normalizedObjectKey(once, GUILD, sessions)).toBe(once);
    });

    it('leaves alone what is not this table\'s to move', () => {
        // Another table's session on a shared bucket, and a layout with no
        // session in it at all: renaming either would be inventing an owner.
        expect(normalizedObjectKey('recordings/sess-di-un-altro/a.flac', GUILD, sessions))
            .toBe('recordings/sess-di-un-altro/a.flac');
        expect(belongsToGuild(`personal/${GUILD}/private.txt`, GUILD, sessions)).toBe(false);
        expect(normalizedObjectKey('logs/qualcosa.json', GUILD, sessions))
            .toBe('logs/qualcosa.json');
        expect(normalizedObjectKey('recordings/sess-1', GUILD, sessions)).toBe('recordings/sess-1');
    });
});

describe('the janitor switch is a decision, not a preference', () => {
    it('will not be turned on without the free space the plan includes', () => {
        // Without it the pressure pass has nothing to aim below, and asking here
        // is what makes «yes, delete for me» a considered answer.
        expect(() => service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: true, decided: true },
        }, DM)).toThrow();
    });

    it('does not refuse the bucket of a first draft over a cleanup nobody was asked about', () => {
        // A provider with no free plan prefills no quota: the whole draft was turned away and
        // the page said it was saved.
        const draft = service.putStorage(GUILD, { ...VALID, janitor: { enabled: true, quota_gb: null } }, DM);
        expect(draft.bucket).toBe(VALID.bucket);
        expect(draft.janitor.decided_at).toBeNull();

        service.putStorage(GUILD, VALID, DM);
        expect(() => service.putStorage(GUILD, { ...VALID, janitor: { enabled: true, quota_gb: null } }, DM)).toThrow();
    });

    it('records who switched deletion off, and when', () => {
        configure();
        const saved = service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: false },
        }, CO_DM);

        expect(saved.janitor.enabled).toBe(false);
        expect(saved.janitor.decided_by).toBe(CO_DM);
        expect(saved.janitor.decided_at).toBeGreaterThan(0);
    });

    it('does not renew the record when only the quota is edited', () => {
        configure();
        const first = service.readStorage(GUILD).janitor;

        const after = service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: true, quota_gb: 75 },
        }, CO_DM);

        // Editing a number is housekeeping; the responsibility was taken on
        // earlier and by somebody else.
        expect(after.janitor.quota_gb).toBe(75);
        expect(after.janitor.decided_by).toBe(first.decided_by);
        expect(after.janitor.decided_at).toBe(first.decided_at);
    });

    it('does not silently switch deletion back on when the request omits it', () => {
        // A table rotating a key must not have its retention choice undone by a
        // form that simply did not send that section.
        configure();
        service.putStorage(GUILD, { ...VALID, janitor: { enabled: false } }, DM);

        const { provider, endpoint_fields, bucket, access_key_id } = VALID;
        const after = service.putStorage(
            GUILD, { provider, endpoint_fields, bucket, access_key_id } as any, DM,
        );
        expect(after.janitor.enabled).toBe(false);
    });

    it('refuses a retention that would overflow into a cutoff in the past', () => {
        expect(() => service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: true, quota_gb: 10, raw_audio_retention_days: 99_999_999 },
        }, DM)).toThrow();
        expect(() => service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: true, quota_gb: 10, raw_audio_retention_days: -1 },
        }, DM)).toThrow();
    });

    it('accepts zero days, which means «only the pressure pass»', () => {
        // The meaning `RAW_AUDIO_RETENTION_DAYS` has always had, kept for a
        // self-hoster who deliberately wants to hold on to their own stems.
        const saved = service.putStorage(GUILD, {
            ...VALID,
            janitor: { enabled: true, quota_gb: 10, raw_audio_retention_days: 0 },
        }, DM);
        expect(saved.janitor.raw_audio_retention_days).toBe(0);
    });
});

describe('removing the credential', () => {
    it('leaves the table unable to store, and says so', () => {
        configure();
        service.removeStorageSecret(GUILD, DM);

        expect(hasTenantStorage(GUILD)).toBe(false);
        expect(service.readStorage(GUILD).secret_configured).toBe(false);
        expect(tenantSecretsRepository.getMeta({
            scope: 'guild', scopeId: GUILD, secretKey: STORAGE_SECRET_KEY,
        })).toBeUndefined();
    });
});
