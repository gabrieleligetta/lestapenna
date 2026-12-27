import { db } from '../../../src/db/client';
import { initDatabase } from '../../../src/db/schema';
import { wipeDatabase } from '../../../src/db/maintenance';
import { aiJobRepository } from '../../../src/db/repositories/AiJobRepository';
import { recordingRepository } from '../../../src/db/repositories/RecordingRepository';
import { sessionPhaseManager } from '../../../src/services/SessionPhaseManager';
import { ownerWaitExpired } from '../../../src/services/sessionProcessing';
import { guildArchiveBacklog, sessionNextArchiveAttemptAt } from '../../../src/services/archiveUploadOutbox';
import { config } from '../../../src/config';

/** Assembled here, so that no scanner takes the example for a real key. */
const FAKE_KEY = ['sk', 'abc123def456ghi789jkl'].join('-');

const GUILD = 'guild-1';
const OTHER_GUILD = 'guild-2';

function seedCampaign(id: number, guildId: string): void {
    db.prepare('INSERT INTO campaigns (id, guild_id, name) VALUES (?, ?, ?)')
        .run(id, guildId, `campaign-${id}`);
}

function seedSession(sessionId: string, guildId: string): void {
    db.prepare('INSERT INTO sessions (session_id, guild_id, processing_phase) VALUES (?, ?, ?)')
        .run(sessionId, guildId, 'TRANSCRIBING');
}

function seedRecording(filename: string, sessionId: string, status: string): void {
    db.prepare(`INSERT INTO recordings (session_id, filename, filepath, user_id, timestamp, status, error_log)
        VALUES (?, ?, ?, 'user-1', ?, ?, 'something went wrong')`)
        .run(sessionId, filename, `/tmp/${filename}`, Date.now(), status);
}

function seedAiJob(id: string, fields: Partial<{
    campaignId: number;
    status: string;
    errorKind: string | null;
    usageRunId: string | null;
}> = {}): void {
    db.prepare(`INSERT INTO ai_job (
        id, campaign_id, kind, target_type, target_key, requested_by, status,
        params_json, attempts, error_kind, usage_run_id, created_at, updated_at
    ) VALUES (?, ?, 'image', 'npc', ?, 'user-1', ?, '{}', 4, ?, ?, ?, ?)`)
        .run(
            id,
            fields.campaignId ?? 1,
            // One active job per target is a unique index, so each row needs
            // its own target or the requeue collides on the way back to queued.
            `npc-${id}`,
            fields.status ?? 'failed',
            fields.errorKind === undefined ? 'provider' : fields.errorKind,
            fields.usageRunId ?? null,
            Date.now(),
            Date.now(),
        );
}

beforeAll(() => {
    initDatabase();
});

beforeEach(() => {
    wipeDatabase();
    initDatabase();
    seedCampaign(1, GUILD);
    seedCampaign(2, OTHER_GUILD);
});

describe('the deadline on a wait only the table can end', () => {
    it('does not expire before the wait has started', () => {
        // The stamp is written on the first refusal. Reading `undefined` as
        // «expired» would give up on the first failure of a long-lived job.
        expect(ownerWaitExpired(undefined)).toBe(false);
    });

    it('expires exactly once the configured wait has passed', () => {
        const now = 1_000_000_000_000;
        const wait = config.sessionLifecycle.ownerWaitMs;
        expect(ownerWaitExpired(now - wait + 1, now)).toBe(false);
        expect(ownerWaitExpired(now - wait, now)).toBe(true);
    });
});

describe('what a stopped session remembers', () => {
    it('keeps the reason it stopped, and drops it when it moves again', () => {
        seedSession('session-1', GUILD);

        sessionPhaseManager.markFailed('session-1', 'BLOCKED_GAVE_UP after 7d: storage degraded');
        expect(sessionPhaseManager.getPhase('session-1')).toMatchObject({
            phase: 'ERROR',
            lastError: 'BLOCKED_GAVE_UP after 7d: storage degraded',
        });

        sessionPhaseManager.setPhase('session-1', 'TRANSCRIBING');
        expect(sessionPhaseManager.getPhase('session-1')?.lastError).toBeNull();
    });

    it('never writes a provider key into the reason', () => {
        seedSession('session-1', GUILD);
        // Providers echo the key back inside their own refusal, and this is the
        // string that reaches the settings page and the session card.
        sessionPhaseManager.markFailed('session-1', 'Incorrect API key provided: ' + FAKE_KEY);
        expect(sessionPhaseManager.getPhase('session-1')?.lastError).not.toContain(FAKE_KEY);
    });
});

describe('resetting a session that stopped', () => {
    it('picks up QUEUED, which nothing else would ever move again', () => {
        // A fragment parked by a transient retry is QUEUED and nothing else.
        // Lose the delayed job and it is non-terminal forever: invisible to the
        // boot recovery, and pinning its own audio against retention.
        seedSession('session-1', GUILD);
        seedRecording('a.flac', 'session-1', 'QUEUED');
        seedRecording('b.flac', 'session-1', 'ERROR');
        seedRecording('c.flac', 'session-1', 'PROCESSED');

        recordingRepository.resetUnfinishedRecordings('session-1');
        const byName = new Map(recordingRepository.getSessionRecordings('session-1')
            .map(row => [row.filename, row]));

        expect(byName.get('a.flac')?.status).toBe('PENDING');
        expect(byName.get('a.flac')?.error_log).toBeNull();
        expect(byName.get('b.flac')?.status).toBe('PENDING');
        // Already paid for: a retry re-tries what failed, it does not re-buy.
        expect(byName.get('c.flac')?.status).toBe('PROCESSED');
    });
});

describe('resuming the jobs a broken dependency stopped', () => {
    it('requeues only unpaid jobs whose failure a repair actually fixes', () => {
        seedAiJob('provider-unpaid', { errorKind: 'provider' });
        seedAiJob('not-configured', { errorKind: 'not_configured' });
        seedAiJob('storage-unpaid', { errorKind: 'storage' });
        // Paid: the register knows only that *something* was bought, so no
        // automatic path may buy it a second time.
        seedAiJob('provider-paid', { errorKind: 'provider', usageRunId: 'run-1' });
        // A refusal is not repaired by topping up an account.
        seedAiJob('refused', { errorKind: 'refused' });
        seedAiJob('other-guild', { campaignId: 2, errorKind: 'provider' });

        expect(aiJobRepository.resumeBlockedJobs(GUILD)).toBe(3);

        const status = (id: string) => aiJobRepository.getById(id)?.status;
        expect(status('provider-unpaid')).toBe('queued');
        expect(status('not-configured')).toBe('queued');
        expect(status('storage-unpaid')).toBe('queued');
        expect(status('provider-paid')).toBe('failed');
        expect(status('refused')).toBe('failed');
        expect(status('other-guild')).toBe('failed');

        expect(aiJobRepository.getById('provider-unpaid')?.error_kind).toBeNull();
        expect(aiJobRepository.getById('provider-unpaid')?.attempts).toBe(0);
    });

    it('leaves a job that is still running alone', () => {
        seedAiJob('running', { status: 'running', errorKind: null });
        expect(aiJobRepository.resumeBlockedJobs(GUILD)).toBe(0);
        expect(aiJobRepository.getById('running')?.status).toBe('running');
    });
});

describe('how long to sleep while the archive waits on a counter', () => {
    it('reports the nearest due upload, and nothing when none is waiting', () => {
        seedSession('session-1', GUILD);
        const insert = (id: string, status: string, dueAt: number | null) =>
            db.prepare(`INSERT INTO archive_upload (
                id, guild_id, session_id, object_key, local_path, content_type, size,
                status, attempts, next_attempt_at, created_at, updated_at
            ) VALUES (?, ?, 'session-1', ?, '/tmp/x', 'audio/flac', 10, ?, 1, ?, ?, ?)`)
                .run(id, GUILD, `key-${id}`, status, dueAt, Date.now(), Date.now());

        expect(sessionNextArchiveAttemptAt('session-1')).toBeNull();

        insert('late', 'retry_wait', 5_000);
        insert('early', 'retry_wait', 2_000);
        // Not waiting on a clock: it is queued and about to run.
        insert('queued', 'queued', 1);

        expect(sessionNextArchiveAttemptAt('session-1')).toBe(2_000);
    });
});

describe('what the table is told its archive is holding', () => {
    function upload(id: string, status: string, kind: string | null, dueAt: number | null): void {
        db.prepare(`INSERT INTO archive_upload (
            id, guild_id, session_id, object_key, local_path, content_type, size,
            status, attempts, failure_kind, next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, 'session-1', ?, '/tmp/x', 'audio/flac', 10, ?, 1, ?, ?, ?, ?)`)
            .run(id, GUILD, `key-${id}`, status, kind, dueAt, Date.now(), Date.now());
    }

    beforeEach(() => {
        seedSession('session-1', GUILD);
    });

    it('reports nothing waiting once everything is filed', () => {
        upload('done', 'completed', null, null);
        expect(guildArchiveBacklog(GUILD)).toMatchObject({ waiting: 0, blocked: 0, reason: null });
    });

    it('names the commonest reason and when the nearest retry is due', () => {
        // A cap is not a fault, and telling the two apart is the whole point:
        // the same count under `authentication` is audio going nowhere.
        upload('cap-1', 'retry_wait', 'daily_cap', 9_000);
        upload('cap-2', 'retry_wait', 'daily_cap', 5_000);
        upload('blip', 'retry_wait', 'temporary', 7_000);
        upload('filed', 'completed', null, null);

        expect(guildArchiveBacklog(GUILD)).toEqual({
            waiting: 3, blocked: 0, reason: 'daily_cap', resumes_at: 5_000,
        });
    });

    it('counts what no retry will pick up separately', () => {
        upload('gone', 'blocked', 'bucket_missing', null);
        expect(guildArchiveBacklog(GUILD)).toMatchObject({
            waiting: 1, blocked: 1, reason: 'bucket_missing',
        });
    });

    it('does not count another guild\'s backlog', () => {
        db.prepare('INSERT INTO sessions (session_id, guild_id, processing_phase) VALUES (?, ?, ?)')
            .run('session-2', OTHER_GUILD, 'TRANSCRIBING');
        db.prepare(`INSERT INTO archive_upload (
            id, guild_id, session_id, object_key, local_path, content_type, size,
            status, attempts, created_at, updated_at
        ) VALUES ('other', ?, 'session-2', 'key-other', '/tmp/x', 'audio/flac', 10, 'blocked', 1, ?, ?)`)
            .run(OTHER_GUILD, Date.now(), Date.now());

        expect(guildArchiveBacklog(GUILD).waiting).toBe(0);
    });
});
