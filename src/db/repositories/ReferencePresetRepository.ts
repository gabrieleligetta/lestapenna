import { randomUUID } from 'crypto';
import { db } from '../client';
import type { EntityMediaType, ReferencePresetEntry } from '../types';

/**
 * Named reference selections.
 *
 * Small on purpose: a preset is a list of ids with their tags, and everything
 * that gives it meaning — whether those pictures still exist, what the model can
 * take — is decided when it is applied, by the code that already decides it for
 * a hand-made selection.
 */
const MAX_PRESETS_PER_CAMPAIGN = 25;

/**
 * How many pictures one look may hold.
 *
 * Three, and it is a quality rule rather than a storage one: every guide to
 * reference images says the same thing — start with two to four, one job per
 * picture, and remove the ones that fight over the same job. A look that names
 * six pictures is not a more precise look, it is a muddier one, and it also
 * eats a budget the cast needs when several subjects are in the same scene.
 */
const MAX_PRESET_ENTRIES = 1;

export const referencePresetRepository = {
    list(campaignId: number): ReferencePresetEntry[] {
        return db.prepare(`
            SELECT * FROM reference_preset WHERE campaign_id = ? ORDER BY name COLLATE NOCASE
        `).all(campaignId) as ReferencePresetEntry[];
    },

    getById(campaignId: number, id: string): ReferencePresetEntry | null {
        return (db.prepare('SELECT * FROM reference_preset WHERE campaign_id = ? AND id = ?')
            .get(campaignId, id) as ReferencePresetEntry | undefined) ?? null;
    },

    /** Saving under a name that exists replaces it: it is the same recipe, corrected. */
    /** The looks catalogued for one subject, for the mention list. */
    listForEntities(campaignId: number): ReferencePresetEntry[] {
        return db.prepare(`
            SELECT * FROM reference_preset
            WHERE campaign_id = ? AND entity_type IS NOT NULL AND entity_key IS NOT NULL
            ORDER BY name COLLATE NOCASE
        `).all(campaignId) as ReferencePresetEntry[];
    },

    save(entry: {
        campaignId: number;
        name: string;
        entityType: EntityMediaType | null;
        entityKey: string | null;
        entriesJson: string;
        createdBy: string;
    }): ReferencePresetEntry {
        const existing = db.prepare(
            'SELECT * FROM reference_preset WHERE campaign_id = ? AND name = ?',
        ).get(entry.campaignId, entry.name) as ReferencePresetEntry | undefined;

        if (existing) {
            db.prepare(`
                UPDATE reference_preset SET entries_json = ?, entity_type = ?, entity_key = ?
                WHERE id = ?
            `).run(entry.entriesJson, entry.entityType, entry.entityKey, existing.id);
            return {
                ...existing,
                entries_json: entry.entriesJson,
                entity_type: entry.entityType,
                entity_key: entry.entityKey,
            };
        }

        if (this.list(entry.campaignId).length >= MAX_PRESETS_PER_CAMPAIGN) {
            throw new Error('PRESET_LIMIT_REACHED');
        }

        const row: ReferencePresetEntry = {
            id: randomUUID(),
            campaign_id: entry.campaignId,
            name: entry.name,
            entity_type: entry.entityType,
            entity_key: entry.entityKey,
            entries_json: entry.entriesJson,
            created_by: entry.createdBy,
            created_at: Date.now(),
        };
        db.prepare(`
            INSERT INTO reference_preset (
                id, campaign_id, name, entity_type, entity_key, entries_json, created_by, created_at
            ) VALUES (
                @id, @campaign_id, @name, @entity_type, @entity_key, @entries_json, @created_by, @created_at
            )
        `).run(row);
        return row;
    },

    remove(campaignId: number, id: string): boolean {
        return db.prepare('DELETE FROM reference_preset WHERE campaign_id = ? AND id = ?')
            .run(campaignId, id).changes > 0;
    },
};

export { MAX_PRESETS_PER_CAMPAIGN, MAX_PRESET_ENTRIES };
