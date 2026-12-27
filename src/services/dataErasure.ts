import * as fs from 'fs';
import * as path from 'path';
import { db, deleteCampaign, getSessionTranscript } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';
import { deleteByPrefix, rewriteTranscripts, sessionMasterNames } from './backup';
import { EntityMediaStorage } from './entityMediaStorage';
import { withdrawRecordingConsent } from './recordingConsent';
import { forgetTenantStorage } from './tenantStorage';
import { withoutSpeaker, type SpeakerTraces } from '../utils/transcriptRedaction';

const log = logger('Erasure');

/**
 * Deleting, for real.
 *
 * Discord's Developer Terms are specific about this — §5(b) requires the API
 * Data to be deleted «promptly» when it is no longer needed for the stated
 * functionality, when the application stops operating, and **when the user asks
 * for it**, and requires users be given «an easily accessible way» to ask.
 *
 * Before this file there was no such way. There was `$wipe`, which is operator
 * only and destroys the whole instance, and `deleteCampaign()`, which ran a
 * single `DELETE FROM campaigns` and trusted cascades that do not exist:
 * `recordings` has no foreign key at all and `sessions.campaign_id` is
 * `ON DELETE SET NULL`, so transcripts and session logs outlived the campaign
 * they belonged to, and nothing at all was removed from object storage.
 *
 * Three scopes, one implementation, because «delete» has to mean the same thing
 * whoever asks:
 *
 *  - {@link eraseGuildData} — a server's whole footprint (bot removed, or asked)
 *  - {@link eraseUserData} — one person's voice and words
 *  - {@link eraseCampaignData} — what `deleteCampaign` always claimed to do
 *
 * Three facts about the storage layout shape everything below:
 *
 *  1. **`recordings` is only reachable through `sessions`.** It carries no
 *     `guild_id` and no foreign key, so every guild-scoped query has to join
 *     `sessions` on `session_id` first.
 *  2. **The object keys are not uniformly scoped.** Raw FLAC lives under
 *     `recordings/{guildId}/{sessionId}/`, but masters and transcripts live
 *     under `recordings/{sessionId}/` and `transcripts/{sessionId}/` with no
 *     guild in the path. Of the picture prefixes, `media/{guildId}/` and
 *     `ai-jobs/{guildId}/` are guild-scoped and `references/{campaignId}/` is
 *     not — so reference images can only be reached by reading the guild's
 *     campaign ids first. So a guild erasure cannot sweep one prefix: it has to
 *     read the guild's session and campaign ids out of the database *first*,
 *     and delete per session and per campaign across all of them. Which is also
 *     why every target is written to `pending_erasure` in the **same transaction**
 *     that removes the rows — lose the ids and the objects become unreachable
 *     orphans forever.
 *  3. **There are two buckets, and the pictures are in the other one.** Audio,
 *     masters and transcripts live in `OCI_BUCKET_NAME`, which is what
 *     `backup.ts#deleteByPrefix` resolves and the only bucket it can address.
 *     Every picture — uploaded, generated or held for review — lives in
 *     `OCI_MEDIA_BUCKET_NAME`, and is reached through
 *     {@link EntityMediaStorage}. Sweeping a `media/` prefix with the wrong one
 *     silently deletes nothing, which is precisely what this file used to do:
 *     the rows went, the pictures stayed. The two sweep helpers below are kept
 *     separate for that reason, and calling the wrong one is the failure mode to
 *     watch for.
 */

export interface ErasureResult {
    /** Rows removed from the database, per table. Only non-zero entries. */
    rows: Record<string, number>;
    /** Objects removed from OCI. */
    objects: number;
    /** Local files removed. */
    localFiles: number;
    /**
     * Object-storage prefixes that could not be swept. Non-empty means data
     * survives: the caller must say so rather than report a clean deletion.
     */
    failedPrefixes: string[];
}

function emptyResult(): ErasureResult {
    return { rows: {}, objects: 0, localFiles: 0, failedPrefixes: [] };
}

function countRow(result: ErasureResult, table: string, changes: number): void {
    if (changes > 0) result.rows[table] = (result.rows[table] ?? 0) + changes;
}

/**
 * Session ids belonging to a guild. The entry point for everything else.
 *
 * Exported because {@link ../services/dataExport} needs the identical scoping:
 * an export that reached rows the erasure cannot reach — or the reverse — would
 * mean the two disagree about what «your data» is.
 */
export function sessionIdsForGuild(guildId: string): string[] {
    return db.prepare('SELECT session_id FROM sessions WHERE guild_id = ?')
        .all(guildId)
        .map(r => (r as { session_id: string }).session_id);
}

function sessionIdsForCampaign(campaignId: number): string[] {
    return db.prepare('SELECT session_id FROM sessions WHERE campaign_id = ?')
        .all(campaignId)
        .map(r => (r as { session_id: string }).session_id);
}

/**
 * Every prefix under which a session's objects may live.
 *
 * The guild-scoped and the legacy session-scoped raw paths are both listed
 * because both are in the bucket: `backup.ts#getPreferredKey` writes the first
 * when it can resolve the guild and falls back to the second when it cannot.
 * An erasure that only swept the current layout would leave the older uploads
 * behind, which is the failure mode this whole file exists to prevent.
 */
function objectPrefixesForSession(sessionId: string, guildId?: string): string[] {
    // The two flat forms are what everything was written under before the
    // prefixes carried a guild; the guild-scoped pair is what is written now.
    // Both, because a table that has been running a while has some of each, and
    // S3 prefix matching is strict — `transcripts/{sessionId}/` does not reach
    // `transcripts/{guildId}/{sessionId}/`, so a missing line here is a
    // transcript that survives somebody asking to be forgotten.
    const prefixes = [
        `recordings/${sessionId}/`,
        `transcripts/${sessionId}/`,
    ];
    if (guildId) {
        prefixes.unshift(
            `recordings/${guildId}/${sessionId}/`,
            `transcripts/${guildId}/${sessionId}/`,
        );
    }
    return prefixes;
}

function batchResultPrefix(guildId: string, sessionId: string): string {
    return `batch-results/${guildId}/${sessionId}/`;
}

/** What one line of `pending_erasure` asks for. */
type ErasureKind =
    /** Everything under a prefix, on the recordings bucket. */
    | 'prefix'
    /** Named files, or one person's files, under a prefix that holds other people's too. */
    | 'files'
    /** One person's lines out of the transcripts of a session. */
    | 'transcripts'
    | 'media_prefix'
    | 'media_key'
    /** The table's storage credentials: last, because everything above needs them. */
    | 'credentials';

interface ErasureTarget {
    kind: ErasureKind;
    target: string;
    payload?: FileMatch | SpeakerTraces;
}

interface FileMatch {
    names: string[];
    /** The recorder names a fragment `{userId}-{timestamp}`: catches files whose row is gone. */
    userId?: string;
}

interface PendingRow {
    id: number;
    guild_id: string;
    scope: string;
    kind: ErasureKind;
    target: string;
    payload: string | null;
    created_at: number;
    attempts: number;
}

/** Must run inside the transaction that deletes the rows the targets were read from. */
function enqueue(guildId: string, scope: string, targets: ErasureTarget[]): void {
    const insert = db.prepare(
        'INSERT INTO pending_erasure (guild_id, scope, kind, target, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const now = Date.now();
    for (const { kind, target, payload } of targets) {
        insert.run(guildId, scope, kind, target, payload ? JSON.stringify(payload) : null, now);
    }
}

async function carryOut(row: PendingRow, isRetry: boolean): Promise<number> {
    const guildId = row.guild_id || undefined;
    // On a retry, what was written after the request is not what was asked to go: a server
    // that added the bot back must not lose its new sessions to its old deletion.
    const isNewer = isRetry
        ? (_key: string, lastModified?: Date) => (lastModified?.getTime() ?? 0) > row.created_at
        : undefined;

    switch (row.kind) {
        case 'prefix':
            return deleteByPrefix(guildId, row.target, isNewer);
        case 'files': {
            const match = JSON.parse(row.payload!) as FileMatch;
            const names = new Set(match.names);
            return deleteByPrefix(guildId, row.target, (key: string, lastModified?: Date) => {
                const name = key.slice(key.lastIndexOf('/') + 1);
                const isTheirs = names.has(name)
                    || (match.userId !== undefined && name.startsWith(`${match.userId}-`));
                return !isTheirs || (isNewer?.(key, lastModified) ?? false);
            });
        }
        case 'transcripts': {
            const traces = JSON.parse(row.payload!) as SpeakerTraces;
            await rewriteTranscripts(guildId, row.target, text => withoutSpeaker(text, traces));
            return 0;
        }
        case 'media_prefix':
            return await mediaStorageOrNull()?.deleteByPrefix(
                row.target, isRetry ? row.created_at : undefined,
            ) ?? 0;
        case 'media_key': {
            const storage = mediaStorageOrNull();
            if (!storage) return 0;
            await storage.delete(row.target);
            return 1;
        }
        case 'credentials':
            forgetGuildCredentials(row);
            return 0;
    }
}

/**
 * Works through what is still owed for a guild, one line at a time.
 *
 * A failure must not abort the rest: partial deletion beats none, and what is left stays in
 * the table for {@link retryPendingErasures}. Without a `scope`, everything the guild owes.
 */
async function settle(
    guildId: string,
    scope: string | null,
    result: ErasureResult,
    isRetry = false,
): Promise<void> {
    const rows = db.prepare(
        `SELECT * FROM pending_erasure WHERE guild_id = ? AND (? IS NULL OR scope = ?)
         ORDER BY kind = 'credentials', id`,
    ).all(guildId, scope, scope) as PendingRow[];

    for (const row of rows) {
        // Asked of the table and not of this loop: another scope of the same guild may still
        // need the credentials to reach its files.
        if (row.kind === 'credentials' && db.prepare(
            "SELECT 1 FROM pending_erasure WHERE guild_id = ? AND kind <> 'credentials' LIMIT 1",
        ).get(guildId)) continue;

        try {
            result.objects += await carryOut(row, isRetry || row.attempts > 0);
            db.prepare('DELETE FROM pending_erasure WHERE id = ?').run(row.id);
        } catch (error) {
            const names = row.kind === 'files' ? (JSON.parse(row.payload!) as FileMatch).names : [];
            result.failedPrefixes.push(...(names.length > 0 ? names.map(n => row.target + n) : [row.target]));
            db.prepare(
                'UPDATE pending_erasure SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE id = ?',
            ).run(Date.now(), (error as Error).message.slice(0, 500), row.id);
            log.error(`Could not erase ${row.target} (${row.kind}): it stays queued`, error as Error);
        }
    }
}

/** Tries again whatever an earlier erasure could not finish. Run by the janitor. */
export async function retryPendingErasures(): Promise<ErasureResult> {
    const result = emptyResult();
    const guilds = db.prepare('SELECT DISTINCT guild_id FROM pending_erasure').all() as { guild_id: string }[];
    for (const { guild_id } of guilds) await settle(guild_id, null, result, true);
    if (guilds.length > 0) {
        log.info(`Pending erasures: ${result.objects} object(s) removed, ${result.failedPrefixes.length} still owed`);
    }
    return result;
}

/**
 * The AI and storage credentials of a guild that no longer exists are a liability, not an
 * asset: keeping ciphertext nobody can use again is the «no longer necessary» case of §5(b).
 * Unless the table came back and saved them again in the meantime — then they are in use.
 */
function forgetGuildCredentials({ guild_id: guildId, created_at: requestedAt }: PendingRow): void {
    db.transaction(() => {
        db.prepare("DELETE FROM tenant_secrets WHERE scope = 'guild' AND scope_id = ? AND updated_at <= ?")
            .run(guildId, requestedAt);
        db.prepare(`DELETE FROM tenant_ai_settings WHERE scope = 'guild' AND scope_id = ? AND NOT EXISTS (
            SELECT 1 FROM tenant_secrets WHERE scope = 'guild' AND scope_id = ?)`).run(guildId, guildId);
    })();
    forgetTenantStorage(guildId);
}

/** The review copies a verdict leaves behind, which no other prefix reaches. */
const reviewCopies = (guildId: string, sessionId = ''): string =>
    `datasets/${guildId}/hallucination/${sessionId ? `${sessionId}/` : ''}`;

/**
 * The media bucket, or `null` when this instance stores no pictures at all.
 *
 * A disabled or unconfigured media storage is not a failure to report: nothing
 * was ever written there, so nothing survives the erasure.
 */
function mediaStorageOrNull(): EntityMediaStorage | null {
    let storage: EntityMediaStorage;
    try {
        storage = new EntityMediaStorage();
    } catch {
        return null;
    }
    return storage.isEnabled() ? storage : null;
}

/** Deletes the local FLAC files recorded at the given paths. */
function deleteLocalFiles(filepaths: string[], result: ErasureResult): void {
    for (const filepath of filepaths) {
        if (!filepath) continue;
        // The recorder writes inside recordingsDir and nowhere else. A stored
        // path outside it means a corrupted or hand-edited row, and following it
        // would turn an erasure into an arbitrary file delete.
        const resolved = path.resolve(filepath);
        if (!resolved.startsWith(path.resolve(config.paths.recordingsDir) + path.sep)) {
            log.warn(`Skipping ${filepath}: outside the recordings directory`);
            continue;
        }
        try {
            fs.unlinkSync(resolved);
            result.localFiles++;
        } catch {
            // Already gone: that is the desired state, not an error.
        }
    }
}

/**
 * Erases everything belonging to a guild.
 *
 * Used both by the `guildDelete` handler (the bot was removed) and by the
 * explicit admin command. The objects to remove are queued with the rows — see
 * the file header.
 */
export async function eraseGuildData(guildId: string): Promise<ErasureResult> {
    const result = emptyResult();
    const sessionIds = sessionIdsForGuild(guildId);

    log.info(`Erasing guild ${guildId}: ${sessionIds.length} session(s)`);

    // 1. Local audio, read from the rows while they still exist.
    const localPaths = sessionIds.length === 0 ? [] : db.prepare(
        `SELECT filepath FROM recordings WHERE session_id IN (${sessionIds.map(() => '?').join(',')})`,
    ).all(...sessionIds).map(r => (r as { filepath: string }).filepath);
    deleteLocalFiles(localPaths, result);

    // 2. Object storage, on the recordings bucket: per session across every prefix.
    const prefixes: string[] = [];
    for (const sessionId of sessionIds) {
        prefixes.push(...objectPrefixesForSession(sessionId, guildId));
        prefixes.push(batchResultPrefix(guildId, sessionId));
    }
    // Whole-guild prefixes, for what is filed by server rather than by session:
    // the run metrics have no session segment at all.
    prefixes.push(`recordings/${guildId}/`, `transcripts/${guildId}/`, `logs/${guildId}/`, reviewCopies(guildId));

    // 3. The pictures, on the media bucket. References carry no guild in their
    // key, so the campaign ids have to be read while the rows still exist.
    const campaignIds = db.prepare('SELECT id FROM campaigns WHERE guild_id = ?')
        .all(guildId).map(row => (row as { id: number }).id);
    // `references/{guildId}/` covers everything written since the layout gained
    // the guild; the per-campaign form below is what the older objects are still
    // filed under, and dropping it would leave them behind.
    const mediaPrefixes = [`media/${guildId}/`, `ai-jobs/${guildId}/`, `references/${guildId}/`];
    for (const campaignId of campaignIds) mediaPrefixes.push(`references/${campaignId}/`);

    // 4. Database, in one transaction: either the guild is gone or it is not.
    db.transaction(() => {
        enqueue(guildId, 'guild', [
            ...prefixes.map(target => ({ kind: 'prefix' as const, target })),
            ...mediaPrefixes.map(target => ({ kind: 'media_prefix' as const, target })),
            { kind: 'credentials', target: 'tenant_secrets' },
        ]);
        if (sessionIds.length > 0) {
            const placeholders = sessionIds.map(() => '?').join(',');
            countRow(result, 'archive_upload', db.prepare(`DELETE FROM archive_upload WHERE session_id IN (${placeholders})`).run(...sessionIds).changes);
            countRow(result, 'recordings', db.prepare(`DELETE FROM recordings WHERE session_id IN (${placeholders})`).run(...sessionIds).changes);
            countRow(result, 'hallucination_label', db.prepare(`DELETE FROM hallucination_label WHERE session_id IN (${placeholders})`).run(...sessionIds).changes);
            countRow(result, 'session_notes', db.prepare(`DELETE FROM session_notes WHERE session_id IN (${placeholders})`).run(...sessionIds).changes);
            // session_logs cascades from sessions, which is deleted just below.
        }

        // Campaigns cascade into characters, members, quests, inventory, RAG
        // fragments, entity media, every *_history table and the ask threads
        // (foreign_keys is ON in db/client.ts, so the cascades really do fire).
        countRow(result, 'campaigns', db.prepare('DELETE FROM campaigns WHERE guild_id = ?').run(guildId).changes);
        countRow(result, 'sessions', db.prepare('DELETE FROM sessions WHERE guild_id = ?').run(guildId).changes);
        countRow(result, 'ai_usage_log', db.prepare('DELETE FROM ai_usage_log WHERE guild_id = ?').run(guildId).changes);
        // Two shapes, because the keys have two shapes: `setGuildConfig` writes
        // `<guildId>_<key>` and has done since the beginning, so the namespaced
        // pattern on its own matched nothing and left every channel this guild
        // had configured behind — a server the bot was thrown out of came back
        // still knowing where to post.
        // `ESCAPE`, because that second pattern carries the underscore LIKE reads
        // as «any one character»: without it the delete would reach the keys of
        // any guild whose id merely starts the same way.
        countRow(result, 'config', db.prepare("DELETE FROM config WHERE key LIKE ? OR key LIKE ? ESCAPE '\\'")
            .run(`guild:${guildId}:%`, `${guildId}\\_%`).changes);
        countRow(result, 'tenants', db.prepare('DELETE FROM tenants WHERE guild_id = ?').run(guildId).changes);
    })();

    // 5. The objects, now that nothing about them can be lost. Whatever an earlier
    // request on this guild still owed goes with them.
    await settle(guildId, null, result);

    log.info(
        `Guild ${guildId} erased: ${result.objects} object(s), ${result.localFiles} local file(s), ` +
        `rows ${JSON.stringify(result.rows)}${result.failedPrefixes.length ? ` — FAILED: ${result.failedPrefixes.join(', ')}` : ''}`,
    );
    return result;
}

/**
 * Erases one person's data within a guild.
 *
 * What goes: their voice, in every form it takes — the audio files, the
 * transcript columns derived from them, their notes, their `$ask` exchanges,
 * their character sheet, the images they uploaded.
 *
 * What stays: the recap, the chronicle and the campaign's world. Those are the
 * table's collective work, they no longer contain anyone's verbatim speech, and
 * erasing them would delete other people's data in order to honour one person's
 * request. `legal_acceptances` also stays — it is the evidence of what was
 * accepted and when, which is the one thing a deletion request cannot be
 * allowed to rewrite.
 */
export async function eraseUserData(guildId: string, userId: string): Promise<ErasureResult> {
    const result = emptyResult();
    const scope = `user:${userId}`;
    const sessionIds = sessionIdsForGuild(guildId);

    log.info(`Erasing user ${userId} on guild ${guildId}`);

    // First, so that a session being recorded right now stops hearing them and the
    // fragment it was writing is a row like the others by the time they are read.
    await withdrawRecordingConsent(guildId, userId);

    const placeholders = sessionIds.map(() => '?').join(',');

    // 1. Their audio: local files and objects, located from their own rows.
    const rows = db.prepare(
        `SELECT filename, filepath, session_id FROM recordings
         WHERE user_id = ? AND session_id IN (${placeholders})`,
    ).all(userId, ...sessionIds) as { filename: string; filepath: string; session_id: string }[];
    const sessionsHeard = [...new Set(rows.map(row => row.session_id))];

    const targets: ErasureTarget[] = [
        // Filed by server and reachable without a session: a fragment somebody rejected has
        // lost its row, and its copy is found by the name the recorder gave it.
        { kind: 'files', target: reviewCopies(guildId), payload: { names: [], userId } },
    ];
    for (const sessionId of sessionsHeard) {
        // A batch archive contains the provider responses for every recording
        // in one gzip object. It cannot be filtered by filename like the audio
        // prefixes below, so forgetting one speaker must discard the whole
        // temporary recovery artifact for every session in which they appear.
        targets.push({ kind: 'prefix', target: batchResultPrefix(guildId, sessionId) });

        // Named files, not the prefix: it holds the whole table's audio, and this person
        // asked about their own. The master is the exception — their voice cannot be taken
        // out of a mix, and the table can mix again from the tracks that stay.
        const names = [
            ...rows.filter(row => row.session_id === sessionId).map(row => row.filename),
            ...sessionMasterNames(sessionId),
        ];
        const traces = speakerTraces(sessionId, userId);
        for (const prefix of objectPrefixesForSession(sessionId, guildId)) {
            targets.push(prefix.startsWith('transcripts/')
                ? { kind: 'transcripts', target: prefix, payload: traces }
                : { kind: 'files', target: prefix, payload: { names, userId } });
        }
    }

    // 2. Their uploaded pictures, on the media bucket: rows carry the object
    // keys, so read before delete. Both tables, because someone who asks to be
    // forgotten means the reference images they uploaded too — those are the
    // ones most likely to be a photograph of something real.
    const mediaKeys = db.prepare(
        `SELECT display_object_key, thumbnail_object_key FROM entity_media
         WHERE uploaded_by = ? AND campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)`,
    ).all(userId, guildId) as { display_object_key: string; thumbnail_object_key: string }[];
    const referenceKeys = db.prepare(
        `SELECT object_key FROM reference_image
         WHERE uploaded_by = ? AND campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)`,
    ).all(userId, guildId) as { object_key: string }[];
    const scratchKeys = db.prepare(
        `SELECT object_key FROM image_reference_scratch
         WHERE uploaded_by = ? AND campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)`,
    ).all(userId, guildId) as { object_key: string }[];
    targets.push(...[
        ...mediaKeys.flatMap(media => [media.display_object_key, media.thumbnail_object_key]),
        ...referenceKeys.map(reference => reference.object_key),
        ...scratchKeys.map(reference => reference.object_key),
    ].filter(Boolean).map(target => ({ kind: 'media_key' as const, target })));

    deleteLocalFiles(rows.map(r => r.filepath), result);
    deleteLocalMasters(sessionsHeard, result);

    // 3. The rows, together with the list of what they pointed at.
    db.transaction(() => {
        enqueue(guildId, scope, targets);

        // An upload still queued would put the file back after it was deleted.
        const dropUpload = db.prepare(
            'DELETE FROM archive_upload WHERE session_id = ? AND (recording_filename = ? OR object_key LIKE ?)',
        );
        for (const row of rows) dropUpload.run(row.session_id, row.filename, `%/${row.filename}`);
        for (const sessionId of sessionsHeard) {
            for (const name of sessionMasterNames(sessionId)) dropUpload.run(sessionId, name, `%/${name}`);
        }

        countRow(result, 'recordings', db.prepare(
            `DELETE FROM recordings WHERE user_id = ? AND session_id IN (${placeholders})`,
        ).run(userId, ...sessionIds).changes);
        countRow(result, 'hallucination_label', db.prepare(
            `DELETE FROM hallucination_label WHERE session_id IN (${placeholders})
             AND (filename LIKE ? OR filename IN (SELECT value FROM json_each(?)))`,
        ).run(...sessionIds, `${userId}-%`, JSON.stringify(rows.map(row => row.filename))).changes);
        countRow(result, 'session_notes', db.prepare(
            `DELETE FROM session_notes WHERE user_id = ? AND session_id IN (${placeholders})`,
        ).run(userId, ...sessionIds).changes);

        for (const table of [
            'characters', 'campaign_members',
            // ask_messages cascades from ask_conversations.
            'ask_conversations',
        ]) {
            countRow(result, table, db.prepare(
                `DELETE FROM ${table} WHERE user_id = ? AND campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)`,
            ).run(userId, guildId).changes);
        }
        countRow(result, 'users', db.prepare('DELETE FROM users WHERE discord_id = ?').run(userId).changes);
        for (const table of ['entity_media', 'reference_image', 'image_reference_scratch']) {
            countRow(result, table, db.prepare(
                `DELETE FROM ${table} WHERE uploaded_by = ? AND campaign_id IN (SELECT id FROM campaigns WHERE guild_id = ?)`,
            ).run(userId, guildId).changes);
        }
    })();

    // 4. The objects, including any a previous request by the same person still owes.
    await settle(guildId, scope, result);

    log.info(
        `User ${userId} erased on guild ${guildId}: ${result.objects} object(s), ` +
        `${result.localFiles} local file(s), rows ${JSON.stringify(result.rows)}`,
    );
    return result;
}

/** How this person appears in the session's archived transcripts, and who else is in them. */
function speakerTraces(sessionId: string, userId: string): SpeakerTraces {
    const entries = getSessionTranscript(sessionId) as Array<{
        user_id?: string; character_name: string | null; timestamp: number;
    }>;
    const side = (theirs: boolean) => {
        const own = entries.filter(entry => (entry.user_id === userId) === theirs);
        return {
            names: [...new Set(own.map(entry => entry.character_name || 'Sconosciuto'))],
            timestamps: own.map(entry => entry.timestamp),
        };
    };
    return { speaker: side(true), others: side(false) };
}

/** A mix waiting for its upload holds the same voices as the one on the bucket. */
function deleteLocalMasters(sessionIds: string[], result: ErasureResult): void {
    for (const sessionId of sessionIds) {
        for (const name of sessionMasterNames(sessionId)) {
            try {
                fs.unlinkSync(path.join(config.paths.mixedSessionsDir, path.basename(name)));
                result.localFiles++;
            } catch {
                // Not there: that is the desired state.
            }
        }
    }
}

/**
 * Erases a campaign, including the parts `deleteCampaign()` used to leave behind.
 *
 * The campaign row itself cascades widely, but `recordings` and `sessions` do
 * not follow it — `sessions.campaign_id` is `ON DELETE SET NULL`, which turned
 * every deleted campaign's sessions into orphans that no later cleanup could
 * attribute to anyone.
 */
export async function eraseCampaignData(campaignId: number): Promise<ErasureResult> {
    const result = emptyResult();
    const guildRow = db.prepare('SELECT guild_id FROM campaigns WHERE id = ?').get(campaignId) as { guild_id: string } | undefined;
    const guildId = guildRow?.guild_id;
    const scope = `campaign:${campaignId}`;
    const sessionIds = sessionIdsForCampaign(campaignId);
    const prefixes: string[] = [];

    log.info(`Erasing campaign ${campaignId}: ${sessionIds.length} session(s)`);

    if (sessionIds.length > 0) {
        const placeholders = sessionIds.map(() => '?').join(',');
        const localPaths = db.prepare(
            `SELECT filepath FROM recordings WHERE session_id IN (${placeholders})`,
        ).all(...sessionIds).map(r => (r as { filepath: string }).filepath);
        deleteLocalFiles(localPaths, result);

        for (const sessionId of sessionIds) {
            prefixes.push(...objectPrefixesForSession(sessionId, guildId));
            if (guildId) prefixes.push(batchResultPrefix(guildId, sessionId), reviewCopies(guildId, sessionId));
        }
    }

    // The pictures, on the media bucket, before the rows go: the cascade takes
    // `entity_media` and `reference_image` with the campaign, and an object
    // whose row no longer exists is an orphan nothing can ever reach again.
    const mediaPrefixes = [`references/${campaignId}/`];
    if (guildRow) {
        mediaPrefixes.push(
            `media/${guildRow.guild_id}/${campaignId}/`,
            `ai-jobs/${guildRow.guild_id}/${campaignId}/`,
            `references/${guildRow.guild_id}/${campaignId}/`,
        );
    }

    // The row deletion lives in the repository, which is where the schema's
    // missing cascades are documented and fixed. Duplicating it here would mean
    // two definitions of «delete a campaign», free to drift apart.
    db.transaction(() => {
        enqueue(guildId ?? '', scope, [
            ...prefixes.map(target => ({ kind: 'prefix' as const, target })),
            ...mediaPrefixes.map(target => ({ kind: 'media_prefix' as const, target })),
        ]);
        countRow(result, 'hallucination_label', db.prepare(
            `DELETE FROM hallucination_label WHERE session_id IN (${sessionIds.map(() => '?').join(',')})`,
        ).run(...sessionIds).changes);
        deleteCampaign(campaignId);
    })();
    countRow(result, 'campaigns', 1);
    countRow(result, 'sessions', sessionIds.length);

    await settle(guildId ?? '', scope, result);

    log.info(
        `Campaign ${campaignId} erased: ${result.objects} object(s), ` +
        `${result.localFiles} local file(s), rows ${JSON.stringify(result.rows)}`,
    );
    return result;
}
