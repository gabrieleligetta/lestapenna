import { randomUUID } from 'crypto';
import { db } from '../client';
import type { CampaignMediaEntry, CampaignMediaSubject } from '../types';

/**
 * Pictures of the campaign that belong to no one entity.
 *
 * A scene has several subjects, so it has no owner. What it *shows* is kept
 * beside it, one row per subject, because the only question a gallery is ever
 * asked — «everything with Kishot in it» — is a join, and answering it by
 * parsing a JSON column per row stops working at exactly the size where a
 * gallery starts being worth having.
 */
export const campaignMediaRepository = {
    list(campaignId: number, filter?: { entityType: string; entityKey: string }): CampaignMediaEntry[] {
        if (!filter) {
            return db.prepare(
                'SELECT * FROM campaign_media WHERE campaign_id = ? ORDER BY created_at DESC',
            ).all(campaignId) as CampaignMediaEntry[];
        }
        return db.prepare(`
            SELECT m.* FROM campaign_media m
            JOIN campaign_media_subject s ON s.media_id = m.id
            WHERE m.campaign_id = ? AND s.entity_type = ? AND s.entity_key = ?
            ORDER BY m.created_at DESC
        `).all(campaignId, filter.entityType, filter.entityKey) as CampaignMediaEntry[];
    },

    getById(campaignId: number, id: string): CampaignMediaEntry | null {
        return (db.prepare('SELECT * FROM campaign_media WHERE campaign_id = ? AND id = ?')
            .get(campaignId, id) as CampaignMediaEntry | undefined) ?? null;
    },

    /** Every scene's subjects in one query, for a gallery that shows them as chips. */
    subjectsOf(mediaIds: string[]): Map<string, CampaignMediaSubject[]> {
        const byMedia = new Map<string, CampaignMediaSubject[]>();
        if (mediaIds.length === 0) return byMedia;

        const rows = db.prepare(
            `SELECT * FROM campaign_media_subject WHERE media_id IN (${mediaIds.map(() => '?').join(',')})`,
        ).all(...mediaIds) as CampaignMediaSubject[];
        for (const row of rows) {
            const existing = byMedia.get(row.media_id);
            if (existing) existing.push(row);
            else byMedia.set(row.media_id, [row]);
        }
        return byMedia;
    },

    add(
        entry: Omit<CampaignMediaEntry, 'id' | 'created_at' | 'updated_at'>,
        subjects: Array<Omit<CampaignMediaSubject, 'media_id'>>,
    ): CampaignMediaEntry {
        return db.transaction(() => {
            const now = Date.now();
            const row: CampaignMediaEntry = {
                ...entry,
                id: randomUUID(),
                created_at: now,
                updated_at: now,
            };
            db.prepare(`
                INSERT INTO campaign_media (
                    id, campaign_id, title, display_object_key, thumbnail_object_key,
                    width, height, size_bytes, prompt, generation_request_json,
                    created_by, created_at, updated_at
                ) VALUES (
                    @id, @campaign_id, @title, @display_object_key, @thumbnail_object_key,
                    @width, @height, @size_bytes, @prompt, @generation_request_json,
                    @created_by, @created_at, @updated_at
                )
            `).run(row);

            const insert = db.prepare(`
                INSERT OR IGNORE INTO campaign_media_subject (media_id, entity_type, entity_key, name)
                VALUES (?, ?, ?, ?)
            `);
            for (const subject of subjects) {
                insert.run(row.id, subject.entity_type, subject.entity_key, subject.name);
            }
            return row;
        })();
    },

    rename(campaignId: number, id: string, title: string | null): CampaignMediaEntry | null {
        db.prepare('UPDATE campaign_media SET title = ?, updated_at = ? WHERE campaign_id = ? AND id = ?')
            .run(title, Date.now(), campaignId, id);
        return this.getById(campaignId, id);
    },

    /** Returns the row so the caller can delete its objects; rows alone leave orphans. */
    deleteById(campaignId: number, id: string): CampaignMediaEntry | null {
        const row = this.getById(campaignId, id);
        if (!row) return null;
        db.prepare('DELETE FROM campaign_media WHERE campaign_id = ? AND id = ?').run(campaignId, id);
        return row;
    },
};
