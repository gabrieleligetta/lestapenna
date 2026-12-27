import { db } from '../client';
import type { EntityMediaEntry, EntityMediaType } from '../types';

export interface EntityMediaRef {
    entityType: EntityMediaType;
    entityKey: string;
}

export type NewEntityMedia = Omit<
    EntityMediaEntry,
    | 'created_at'
    | 'updated_at'
    | 'is_primary'
    | 'generation_request_json'
    | 'reference_roles_json'
    | 'reference_instruction'
    | 'reference_auto_select'
    | 'is_reference_sheet'
> & Partial<Pick<
    EntityMediaEntry,
    | 'generation_request_json'
    | 'reference_roles_json'
    | 'reference_instruction'
    | 'reference_auto_select'
    | 'is_reference_sheet'
>>;

/** How many pictures one entity may hold. Enough for a gallery, short of a folder. */
export const MAX_IMAGES_PER_ENTITY = 12;

function refKey(entityType: EntityMediaType, entityKey: string): string {
    return `${entityType}:${entityKey}`;
}

export const entityMediaRepository = {
    getById(campaignId: number, id: string): EntityMediaEntry | null {
        return (
            db.prepare('SELECT * FROM entity_media WHERE campaign_id = ? AND id = ?').get(campaignId, id) as
                | EntityMediaEntry
                | undefined
        ) ?? null;
    },

    /**
     * The picture the card shows. Falls back to the oldest if none is marked.
     *
     * `preferSheet` asks a different question — «which picture should a model be
     * given to draw this subject again from» — and that is the reference sheet
     * when there is one: full body, several views, flat light, neutral ground.
     * Only the scene composer passes it (`promptCast.ts#pictureOf`). Cards,
     * lists and the bot's thumbnails keep the portrait, which is what they are
     * for, and `getForEntities` below is left alone for the same reason.
     */
    getForEntity(
        campaignId: number,
        entityType: EntityMediaType,
        entityKey: string,
        options: { preferSheet?: boolean } = {},
    ): EntityMediaEntry | null {
        const order = options.preferSheet
            ? 'is_reference_sheet DESC, is_primary DESC, created_at ASC'
            : 'is_primary DESC, created_at ASC';
        return (
            db.prepare(`
                SELECT * FROM entity_media
                WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?
                ORDER BY ${order}
                LIMIT 1
            `).get(campaignId, entityType, entityKey) as EntityMediaEntry | undefined
        ) ?? null;
    },

    /** Every picture of one entity, the main one first. */
    listForEntity(campaignId: number, entityType: EntityMediaType, entityKey: string): EntityMediaEntry[] {
        return db.prepare(`
            SELECT * FROM entity_media
            WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?
            ORDER BY is_primary DESC, created_at ASC
        `).all(campaignId, entityType, entityKey) as EntityMediaEntry[];
    },

    /**
     * Resolves a page/session worth of images in one query. Callers pass only
     * canonical, server-resolved keys; no user input is interpolated into SQL.
     *
     * One row per entity — the main picture — because this feeds lists and
     * cards, which show one thumbnail each.
     */
    getForEntities(campaignId: number, refs: EntityMediaRef[]): Map<string, EntityMediaEntry> {
        const unique = [...new Map(refs.map((ref) => [refKey(ref.entityType, ref.entityKey), ref])).values()];
        if (unique.length === 0) return new Map();
        if (unique.length > 500) throw new Error('Too many entity media references');

        const clauses = unique.map(() => '(entity_type = ? AND entity_key = ?)').join(' OR ');
        const params = unique.flatMap((ref) => [ref.entityType, ref.entityKey]);
        const rows = db.prepare(
            `SELECT * FROM entity_media WHERE campaign_id = ? AND (${clauses})
             ORDER BY is_primary DESC, created_at ASC`,
        ).all(campaignId, ...params) as EntityMediaEntry[];

        const byEntity = new Map<string, EntityMediaEntry>();
        for (const row of rows) {
            const key = refKey(row.entity_type, row.entity_key);
            if (!byEntity.has(key)) byEntity.set(key, row);
        }
        return byEntity;
    },

    /**
     * Adds a picture to an entity's gallery, after its objects are durable.
     *
     * It **adds**. Replacing was the old behaviour, when an entity could hold
     * one picture, and it meant a generated portrait quietly destroyed an
     * uploaded one — the wrong way round, since the uploaded one is the more
     * deliberate statement of what a character looks like.
     *
     * The first picture an entity gets is its main one. Later ones are not
     * promoted: which picture represents a character is a decision, not a
     * side-effect of being newest.
     *
     * Returns any row evicted by the ceiling, so its objects can be swept.
     */
    add(entry: NewEntityMedia): EntityMediaEntry[] {
        return db.transaction(() => {
            const existing = entityMediaRepository.listForEntity(
                entry.campaign_id,
                entry.entity_type,
                entry.entity_key,
            );
            const now = Date.now();
            db.prepare(`
                INSERT INTO entity_media (
                    id, campaign_id, entity_type, entity_key,
                    display_object_key, thumbnail_object_key,
                    width, height, size_bytes, focal_x, focal_y, alt_text,
                    source, generation_mode, generation_prompt, generation_user_prompt,
                    generation_request_json, reference_roles_json, reference_instruction,
                    reference_auto_select, is_reference_sheet,
                    is_primary, uploaded_by, created_at, updated_at
                ) VALUES (
                    @id, @campaign_id, @entity_type, @entity_key,
                    @display_object_key, @thumbnail_object_key,
                    @width, @height, @size_bytes, @focal_x, @focal_y, @alt_text,
                    @source, @generation_mode, @generation_prompt, @generation_user_prompt,
                    @generation_request_json, @reference_roles_json, @reference_instruction,
                    @reference_auto_select, @is_reference_sheet,
                    @is_primary, @uploaded_by, @created_at, @updated_at
            )`).run({
                generation_request_json: null,
                reference_roles_json: null,
                reference_instruction: null,
                reference_auto_select: 0,
                is_reference_sheet: 0,
                ...entry,
                is_primary: existing.length === 0 ? 1 : 0,
                created_at: now,
                updated_at: now,
            });

            // Oldest first, and never the main one: the picture the sheet shows
            // is not something a ceiling should take away.
            const evictable = [...existing, ]
                .filter(row => row.is_primary !== 1)
                .sort((a, b) => a.created_at - b.created_at);
            const overflow = existing.length + 1 - MAX_IMAGES_PER_ENTITY;
            const evicted = overflow > 0 ? evictable.slice(0, overflow) : [];
            for (const row of evicted) {
                db.prepare('DELETE FROM entity_media WHERE id = ?').run(row.id);
            }
            return evicted;
        })();
    },

    /**
     * Moves every picture of one entity onto another, for a merge.
     *
     * The survivor keeps the picture its sheet already shows and the absorbed
     * ones join its gallery — losing a face to a merge is not something the
     * absorbing entity should be able to do. When the survivor has none, the
     * absorbed main picture stays main, because an entity with pictures and no
     * main one renders as though it had none.
     *
     * Deliberately does not enforce MAX_IMAGES_PER_ENTITY. Deleting here would
     * have to happen inside the caller's synchronous transaction, which cannot
     * await the bucket, and a row dropped without its objects is the orphan this
     * whole method exists to prevent. The ceiling guards a gallery filling up by
     * upload, not a merge someone confirmed; `add` trims the surplus — objects
     * and all — the next time a picture is added.
     */
    transferTo(
        campaignId: number,
        entityType: EntityMediaType,
        fromKey: string,
        toKey: string,
    ): { moved: number } {
        if (fromKey === toKey) return { moved: 0 };

        return db.transaction(() => {
            const incoming = entityMediaRepository.listForEntity(campaignId, entityType, fromKey);
            if (incoming.length === 0) return { moved: 0 };

            const survivorKeepsPrimary = entityMediaRepository
                .listForEntity(campaignId, entityType, toKey)
                .some((row) => row.is_primary === 1);

            db.prepare(`
                UPDATE entity_media
                SET entity_key = ?, is_primary = CASE WHEN ? = 1 THEN 0 ELSE is_primary END, updated_at = ?
                WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?
            `).run(toKey, survivorKeepsPrimary ? 1 : 0, Date.now(), campaignId, entityType, fromKey);

            return { moved: incoming.length };
        })();
    },

    /** Promotes one picture to the one the sheet shows. */
    setPrimary(campaignId: number, id: string): EntityMediaEntry | null {
        return db.transaction(() => {
            const row = entityMediaRepository.getById(campaignId, id);
            if (!row) return null;
            db.prepare(`
                UPDATE entity_media SET is_primary = 0, updated_at = ?
                WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?
            `).run(Date.now(), campaignId, row.entity_type, row.entity_key);
            db.prepare('UPDATE entity_media SET is_primary = 1, updated_at = ? WHERE id = ?')
                .run(Date.now(), id);
            return entityMediaRepository.getById(campaignId, id);
        })();
    },

    /**
     * Removes one picture, handing the main role on if it held it.
     *
     * An entity left with pictures but no main one would render as though it
     * had none.
     */
    deleteById(campaignId: number, id: string): EntityMediaEntry | null {
        return db.transaction(() => {
            const row = entityMediaRepository.getById(campaignId, id);
            if (!row) return null;
            db.prepare('DELETE FROM entity_media WHERE id = ?').run(id);
            if (row.is_primary === 1) {
                const next = entityMediaRepository.getForEntity(campaignId, row.entity_type, row.entity_key);
                if (next) {
                    db.prepare('UPDATE entity_media SET is_primary = 1 WHERE id = ?').run(next.id);
                }
            }
            return row;
        })();
    },

    updatePresentation(
        campaignId: number,
        id: string,
        fields: Partial<Pick<EntityMediaEntry, 'focal_x' | 'focal_y' | 'alt_text'>>,
    ): EntityMediaEntry | null {
        const assignments: string[] = [];
        const params: Record<string, unknown> = { campaignId, id, updatedAt: Date.now() };
        if (fields.focal_x !== undefined) {
            assignments.push('focal_x = @focalX');
            params.focalX = fields.focal_x;
        }
        if (fields.focal_y !== undefined) {
            assignments.push('focal_y = @focalY');
            params.focalY = fields.focal_y;
        }
        if (fields.alt_text !== undefined) {
            assignments.push('alt_text = @altText');
            params.altText = fields.alt_text;
        }
        if (assignments.length === 0) return entityMediaRepository.getById(campaignId, id);

        db.prepare(`
            UPDATE entity_media
            SET ${assignments.join(', ')}, updated_at = @updatedAt
            WHERE campaign_id = @campaignId AND id = @id
        `).run(params);
        return entityMediaRepository.getById(campaignId, id);
    },

    updateReferenceMetadata(
        campaignId: number,
        id: string,
        fields: Pick<EntityMediaEntry, 'reference_roles_json' | 'reference_instruction' | 'reference_auto_select'>,
    ): EntityMediaEntry | null {
        db.prepare(`
            UPDATE entity_media
            SET reference_roles_json = ?, reference_instruction = ?,
                reference_auto_select = ?, updated_at = ?
            WHERE campaign_id = ? AND id = ?
        `).run(
            fields.reference_roles_json,
            fields.reference_instruction,
            fields.reference_auto_select,
            Date.now(),
            campaignId,
            id,
        );
        return entityMediaRepository.getById(campaignId, id);
    },

    /** Every picture of an entity, for a cascade deletion. */
    deleteForEntity(campaignId: number, entityType: EntityMediaType, entityKey: string): EntityMediaEntry[] {
        return db.transaction(() => {
            const existing = entityMediaRepository.listForEntity(campaignId, entityType, entityKey);
            if (existing.length === 0) return [];
            db.prepare(
                'DELETE FROM entity_media WHERE campaign_id = ? AND entity_type = ? AND entity_key = ?',
            ).run(campaignId, entityType, entityKey);
            return existing;
        })();
    },
};

export function entityMediaRefKey(entityType: EntityMediaType, entityKey: string): string {
    return refKey(entityType, entityKey);
}
