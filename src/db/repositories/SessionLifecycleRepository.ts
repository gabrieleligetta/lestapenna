import { createHash } from 'crypto';
import { db } from '../client';
import { parseStoredJson } from '../../utils/storedJson';

export const SESSION_PIPELINE_STEPS = [
    'SUMMARY_READY',
    'DOMAIN_APPLIED',
    'RAG_SYNCED',
    'TRANSCRIPTS_ARCHIVED',
    'DISCORD_PUBLISHED',
    'EMAIL_ATTEMPTED',
    // The operator's session report: an AI call, an email and an upload, which
    // for a long time ran after the last guarded block and so replayed in full
    // on every resume that got this far.
    'METRICS_REPORTED',
    'DONE',
] as const;

export type SessionPipelineStep = typeof SESSION_PIPELINE_STEPS[number];
export type SessionStepStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'RETRYABLE_FAILED' | 'TERMINAL_FAILED';

export interface SessionStepRecord {
    sessionId: string;
    step: SessionPipelineStep;
    status: SessionStepStatus;
    attemptCount: number;
    metadata: Record<string, unknown> | null;
}

export interface PublicationMessageRecord {
    sessionId: string;
    blockKey: string;
    channelId: string;
    nonce: string;
    payloadHash: string;
    payloadJson: string;
    status: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
    messageId: string | null;
}

function parseMetadata(value: string | null): Record<string, unknown> | null {
    return parseStoredJson<Record<string, unknown>>(value, 'session_pipeline_steps.metadata_json');
}

export const sessionLifecycleRepository = {
    getStep(sessionId: string, step: SessionPipelineStep): SessionStepRecord | null {
        const row = db.prepare(`SELECT session_id, step, status, attempt_count, metadata_json
            FROM session_pipeline_steps WHERE session_id = ? AND step = ?`).get(sessionId, step) as any;
        return row ? {
            sessionId: row.session_id,
            step: row.step,
            status: row.status,
            attemptCount: row.attempt_count,
            metadata: parseMetadata(row.metadata_json),
        } : null;
    },

    isComplete(sessionId: string, step: SessionPipelineStep): boolean {
        return db.prepare(`SELECT 1 FROM session_pipeline_steps
            WHERE session_id = ? AND step = ? AND status = 'COMPLETED'`).get(sessionId, step) !== undefined;
    },

    beginStep(sessionId: string, step: SessionPipelineStep, metadata?: Record<string, unknown>): void {
        const now = Date.now();
        db.prepare(`INSERT INTO session_pipeline_steps
            (session_id, step, status, attempt_count, started_at, metadata_json)
            VALUES (?, ?, 'RUNNING', 1, ?, ?)
            ON CONFLICT(session_id, step) DO UPDATE SET
                status = CASE WHEN status = 'COMPLETED' THEN status ELSE 'RUNNING' END,
                attempt_count = CASE WHEN status = 'COMPLETED' THEN attempt_count ELSE attempt_count + 1 END,
                started_at = CASE WHEN status = 'COMPLETED' THEN started_at ELSE excluded.started_at END,
                last_error = CASE WHEN status = 'COMPLETED' THEN last_error ELSE NULL END,
                metadata_json = COALESCE(excluded.metadata_json, metadata_json)`)
            .run(sessionId, step, now, metadata ? JSON.stringify(metadata) : null);
    },

    completeStep(sessionId: string, step: SessionPipelineStep, metadata?: Record<string, unknown>): void {
        const now = Date.now();
        db.prepare(`INSERT INTO session_pipeline_steps
            (session_id, step, status, attempt_count, started_at, completed_at, metadata_json)
            VALUES (?, ?, 'COMPLETED', 1, ?, ?, ?)
            ON CONFLICT(session_id, step) DO UPDATE SET
                status = 'COMPLETED', completed_at = excluded.completed_at,
                last_error = NULL, metadata_json = COALESCE(excluded.metadata_json, metadata_json)`)
            .run(sessionId, step, now, now, metadata ? JSON.stringify(metadata) : null);
    },

    /**
     * A finished step stays finished.
     *
     * The guard is not defensive dressing: the orchestrator reports a failure
     * against whichever step it last entered, and the work that runs after the
     * last guarded block belongs to no step at all. A failure there used to
     * flip `DISCORD_PUBLISHED` — already COMPLETED — to failed, and the next
     * resume published the session's recap to the table a second time.
     */
    failStep(sessionId: string, step: SessionPipelineStep, error: unknown, retryable: boolean): void {
        db.prepare(`UPDATE session_pipeline_steps SET status = ?, last_error = ?
            WHERE session_id = ? AND step = ? AND status <> 'COMPLETED'`).run(
            retryable ? 'RETRYABLE_FAILED' : 'TERMINAL_FAILED',
            error instanceof Error ? error.message : String(error),
            sessionId,
            step,
        );
    },

    /*
     * Sub-steps: named checkpoints inside one step, in the same table.
     *
     * A step whose work is a long chain of paid calls and appends — the domain
     * update is the case — cannot be one checkpoint without a failure near its
     * end replaying the whole chain. The key is `<STEP>:<name>`; `step` carries
     * no CHECK, and nothing enumerates the table, so these rows sit beside the
     * steps without being mistaken for one. The value a sub-step produced is
     * kept, because the sub-steps after it consume it.
     */
    getSubstep(sessionId: string, key: string): { value: unknown } | null {
        const row = db.prepare(`SELECT metadata_json FROM session_pipeline_steps
            WHERE session_id = ? AND step = ? AND status = 'COMPLETED'`).get(sessionId, key) as
            { metadata_json: string | null } | undefined;
        if (!row) return null;
        return { value: (parseMetadata(row.metadata_json) as { value?: unknown } | null)?.value };
    },

    completeSubstep(sessionId: string, key: string, value: unknown): void {
        const now = Date.now();
        db.prepare(`INSERT INTO session_pipeline_steps
            (session_id, step, status, attempt_count, started_at, completed_at, metadata_json)
            VALUES (?, ?, 'COMPLETED', 1, ?, ?, ?)
            ON CONFLICT(session_id, step) DO UPDATE SET
                status = 'COMPLETED', completed_at = excluded.completed_at,
                last_error = NULL, metadata_json = excluded.metadata_json`)
            .run(sessionId, key, now, now, JSON.stringify({ value: value ?? null }));
    },

    hasSubsteps(sessionId: string, step: SessionPipelineStep): boolean {
        return db.prepare(`SELECT 1 FROM session_pipeline_steps
            WHERE session_id = ? AND step LIKE ? ESCAPE '\\'`)
            .get(sessionId, `${step.replace(/_/g, '\\_')}:%`) !== undefined;
    },

    preparePublicationMessage(
        sessionId: string,
        blockKey: string,
        channelId: string,
        payloadJson: string,
    ): PublicationMessageRecord {
        const payloadHash = createHash('sha256').update(payloadJson).digest('hex');
        // A stable 24-char nonce stays under Discord's 25-char limit. With
        // enforceNonce Discord returns the original message if a retry crosses
        // the send/SQLite-commit boundary.
        const nonceHex = createHash('sha256').update(`${sessionId}:${blockKey}:${payloadHash}`).digest('hex').slice(0, 15);
        const nonce = BigInt(`0x${nonceHex}`).toString(10);
        const now = Date.now();
        db.prepare(`INSERT INTO session_publication_messages
            (session_id, block_key, channel_id, nonce, payload_hash, payload_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
            ON CONFLICT(session_id, block_key) DO NOTHING`).run(
            sessionId, blockKey, channelId, nonce, payloadHash, payloadJson, now, now,
        );
        return sessionLifecycleRepository.getPublicationMessage(sessionId, blockKey)!;
    },

    getPublicationMessage(sessionId: string, blockKey: string): PublicationMessageRecord | null {
        const row = db.prepare(`SELECT * FROM session_publication_messages
            WHERE session_id = ? AND block_key = ?`).get(sessionId, blockKey) as any;
        return row ? {
            sessionId: row.session_id,
            blockKey: row.block_key,
            channelId: row.channel_id,
            nonce: row.nonce,
            payloadHash: row.payload_hash,
            payloadJson: row.payload_json,
            status: row.status,
            messageId: row.message_id,
        } : null;
    },

    markPublicationSending(sessionId: string, blockKey: string): void {
        db.prepare(`UPDATE session_publication_messages
            SET status = 'SENDING', updated_at = ?, last_error = NULL
            WHERE session_id = ? AND block_key = ?`).run(Date.now(), sessionId, blockKey);
    },

    markPublicationSent(sessionId: string, blockKey: string, messageId: string): void {
        db.prepare(`UPDATE session_publication_messages
            SET status = 'SENT', message_id = ?, updated_at = ?, last_error = NULL
            WHERE session_id = ? AND block_key = ?`).run(messageId, Date.now(), sessionId, blockKey);
    },

    markPublicationFailed(sessionId: string, blockKey: string, error: unknown): void {
        db.prepare(`UPDATE session_publication_messages SET status = 'FAILED', updated_at = ?, last_error = ?
            WHERE session_id = ? AND block_key = ?`).run(
            Date.now(), error instanceof Error ? error.message : String(error), sessionId, blockKey,
        );
    },

    assignSessionNumber(sessionId: string, campaignId: number): number {
        return db.transaction(() => {
            const existing = db.prepare('SELECT session_number FROM sessions WHERE session_id = ?')
                .get(sessionId) as { session_number: number | null } | undefined;
            if (!existing) throw new Error(`Unknown session ${sessionId}`);
            if (existing.session_number !== null) return existing.session_number;
            const campaign = db.prepare('SELECT last_session_number FROM campaigns WHERE id = ?')
                .get(campaignId) as { last_session_number: number | null } | undefined;
            if (!campaign) throw new Error(`Unknown campaign ${campaignId}`);
            const row = db.prepare('SELECT MAX(session_number) AS n FROM sessions WHERE campaign_id = ?')
                .get(campaignId) as { n: number | null };
            const next = Math.max(campaign.last_session_number || 0, row.n || 0) + 1;
            db.prepare('UPDATE sessions SET session_number = ? WHERE session_id = ? AND session_number IS NULL')
                .run(next, sessionId);
            db.prepare(`UPDATE campaigns SET last_session_number = MAX(COALESCE(last_session_number, 0), ?)
                WHERE id = ?`).run(next, campaignId);
            return next;
        })();
    },
};
