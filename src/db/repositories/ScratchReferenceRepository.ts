import { randomUUID } from 'crypto';
import { db } from '../client';
import type { ScratchReferenceEntry } from '../types';

export type NewScratchReference = Omit<ScratchReferenceEntry, 'id' | 'job_id' | 'created_at'>;

export const scratchReferenceRepository = {
    add(entry: NewScratchReference): ScratchReferenceEntry {
        const id = randomUUID();
        const createdAt = Date.now();
        db.prepare(`
            INSERT INTO image_reference_scratch (
                id, campaign_id, object_key, mime_type, width, height, size_bytes,
                label, roles_json, instruction, uploaded_by, job_id, expires_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        `).run(
            id,
            entry.campaign_id,
            entry.object_key,
            entry.mime_type,
            entry.width,
            entry.height,
            entry.size_bytes,
            entry.label,
            entry.roles_json,
            entry.instruction,
            entry.uploaded_by,
            entry.expires_at,
            createdAt,
        );
        return scratchReferenceRepository.getById(entry.campaign_id, id)!;
    },

    getById(campaignId: number, id: string): ScratchReferenceEntry | null {
        return (db.prepare(`
            SELECT * FROM image_reference_scratch WHERE campaign_id = ? AND id = ?
        `).get(campaignId, id) as ScratchReferenceEntry | undefined) ?? null;
    },

    /**
     * All-or-nothing attachment: one missing input must not strand the rest.
     *
     * A reference may be attached again, to a later job: «generate again» is the
     * ordinary next click after looking at a picture, and asking for the same
     * file to be uploaded once per attempt made that button a dead end. What
     * bounds the upload is the expiry, refreshed here, and the decision that
     * ends the flow — not a one-shot flag. `job_id` therefore names the job
     * currently using the bytes, which is the job entitled to delete them.
     */
    attachManyToJob(campaignId: number, ids: string[], jobId: string, expiresAt: number): boolean {
        if (ids.length === 0) return true;
        return db.transaction(() => {
            const now = Date.now();
            for (const id of ids) {
                const row = scratchReferenceRepository.getById(campaignId, id);
                if (!row || row.expires_at <= now) return false;
            }
            const statement = db.prepare(`
                UPDATE image_reference_scratch SET job_id = ?, expires_at = ?
                WHERE campaign_id = ? AND id = ? AND expires_at > ?
            `);
            for (const id of ids) {
                if (statement.run(jobId, expiresAt, campaignId, id, now).changes !== 1) {
                    // Throwing rolls the transaction back. It is caught just
                    // outside so callers still receive a simple false.
                    throw new Error('SCRATCH_REFERENCE_ATTACH_RACE');
                }
            }
            return true;
        })();
    },

    /**
     * Shortens the lease on inputs whose job ended without a decision to take.
     *
     * A failed generation is usually followed by another attempt with the same
     * pictures, so they are kept; but nobody will ever press keep or discard on
     * that job, so they must not hold the job-length lease either.
     */
    refreshExpiry(campaignId: number, ids: string[], expiresAt: number): void {
        if (ids.length === 0) return;
        const statement = db.prepare(`
            UPDATE image_reference_scratch SET expires_at = ?
            WHERE campaign_id = ? AND id = ?
        `);
        db.transaction(() => {
            for (const id of ids) statement.run(expiresAt, campaignId, id);
        })();
    },

    updateMetadata(
        campaignId: number,
        id: string,
        rolesJson: string,
        instruction: string | null,
    ): ScratchReferenceEntry | null {
        db.prepare(`
            UPDATE image_reference_scratch SET roles_json = ?, instruction = ?
            WHERE campaign_id = ? AND id = ? AND job_id IS NULL
        `).run(rolesJson, instruction, campaignId, id);
        return scratchReferenceRepository.getById(campaignId, id);
    },

    listExpired(now: number): ScratchReferenceEntry[] {
        return db.prepare(`
            SELECT * FROM image_reference_scratch WHERE expires_at <= ? ORDER BY expires_at ASC
        `).all(now) as ScratchReferenceEntry[];
    },

    remove(campaignId: number, id: string): ScratchReferenceEntry | null {
        return db.transaction(() => {
            const row = scratchReferenceRepository.getById(campaignId, id);
            if (!row) return null;
            db.prepare('DELETE FROM image_reference_scratch WHERE id = ?').run(id);
            return row;
        })();
    },

    removeById(id: string): void {
        db.prepare('DELETE FROM image_reference_scratch WHERE id = ?').run(id);
    },
};
