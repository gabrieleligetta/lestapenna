import { db } from '../client';
import { getByShortId, getById, findByName, historyOf, clearDirty, EntityNameConflictError, NO_LIMIT } from './shared';
import { INVENTORY_CATEGORIES, InventoryCategory, InventoryItem } from '../types';
import { withShortIdRetry } from '../utils/idGenerator';
import { guessInventoryCategory } from '../../utils/inventoryCategory';
import { likePattern } from '../utils';

/** The list filters, shared by the page and its count so the pagination footer cannot lie. */
function inventoryFilters(
    alias: string,
    category?: InventoryCategory,
    sessionId?: string,
    includeDepleted: boolean = false,
    search?: string,
): { clause: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (!includeDepleted) clauses.push(`${alias}quantity > 0`);
    if (category) { clauses.push(`${alias}category = ?`); params.push(category); }
    if (sessionId) { clauses.push(`${alias}session_id = ?`); params.push(sessionId); }
    if (search) {
        const pattern = likePattern(search);
        clauses.push(`(${alias}item_name LIKE ? ESCAPE '\\' OR ${alias}description LIKE ? ESCAPE '\\')`);
        params.push(pattern, pattern);
    }
    return { clause: clauses.map((clause) => ` AND ${clause}`).join(''), params };
}

export type InventoryWithArtifactInfo = InventoryItem & {
    is_artifact: boolean;
    /** Internal join key used for bulk media lookup; never projected to clients. */
    artifact_id: number | null;
    artifact_status: string | null;
    artifact_short_id: string | null;
    is_cursed: boolean | null;
    artifact_description: string | null;
};

function mapInventoryWithArtifactInfo(item: any): InventoryWithArtifactInfo {
    return {
        ...item,
        is_artifact: item.is_artifact === 1,
        is_cursed: item.is_cursed == null ? null : item.is_cursed === 1,
    };
}

export const inventoryRepository = {
    /**
     * The party gains `qty` of an item, named as the narrator named it: the boundary write by
     * name. Find-or-create in one immediate transaction — the bot and the worker both write —
     * and answers the id of the row it added to.
     */
    addLoot: (campaignId: number, itemName: string, qty: number = 1, sessionId?: string, description?: string, isManual: boolean = false, timestamp?: number, aiCategory?: InventoryCategory): number => db.transaction((): number => {
        const cleanName = itemName.trim();

        // Check if exists
        const existing = findByName<InventoryItem>('inventory', campaignId, [cleanName]);

        if (existing) {
            const finalDesc = description ? (existing.description ? existing.description + '\n' + description : description) : existing.description;
            // Legacy Parity: Update session_id to current one if provided
            // Use named params for cleaner update of is_manual
            db.prepare(`
                UPDATE inventory 
                SET quantity = quantity + $qty, 
                    last_updated = $timestamp, 
                    description = $desc, 
                    session_id = COALESCE(session_id, $sessionId), 
                    rag_sync_needed = 1,
                    is_manual = CASE WHEN $isManual = 1 THEN 1 ELSE is_manual END,
                    manual_description = CASE WHEN $isManual = 1 THEN $desc ELSE manual_description END
                WHERE id = $id
            `).run({
                qty,
                timestamp: timestamp || Date.now(),
                desc: finalDesc,
                sessionId: sessionId || null,
                id: existing.id,
                isManual: isManual ? 1 : 0
            });
            return existing.id;
        } else {
            const category = aiCategory && (INVENTORY_CATEGORIES as readonly string[]).includes(aiCategory)
                ? aiCategory
                : guessInventoryCategory(cleanName, description);
            const insert = db.prepare(`
                INSERT INTO inventory (campaign_id, item_name, quantity, acquired_at, last_updated, session_id, description, rag_sync_needed, is_manual, short_id, manual_description, category)
                VALUES ($campaignId, $name, $qty, $timestamp, $timestamp, $sessionId, $desc, 1, $isManual, $shortId, CASE WHEN $isManual = 1 THEN $desc ELSE NULL END, $category)
            `);
            const baseParams = {
                campaignId,
                name: cleanName,
                qty,
                timestamp: timestamp || Date.now(),
                sessionId: sessionId || null,
                desc: description || null,
                isManual: isManual ? 1 : 0,
                category
            };
            // The DB unique index on (campaign_id, lower(short_id)) guarantees
            // uniqueness; retry recovers the rare insert race.
            let id = 0;
            const shortId = withShortIdRetry('inventory', sid => {
                id = Number(insert.run({ ...baseParams, shortId: sid }).lastInsertRowid);
            });
            console.log(`[Inventory] 📦 Nuovo oggetto: ${cleanName} [#${shortId}]`);
            return id;
        }
    }).immediate(),

    /**
     * Spends an item. The row is never deleted, not even at zero: the party used
     * the thing, it did not stop having existed, and `inventory_history` keeps the
     * occasion. A depleted item is `quantity = 0` and is hidden from the lists
     * unless they are asked for it (`includeDepleted`).
     *
     * Outright removal is `deleteInventoryItem`.
     *
     * A boundary by name, like `addLoot`: answers the id of the item it spent, or null when the
     * party never had it.
     */
    removeLoot: (campaignId: number, itemName: string, qty: number = 1): number | null => db.transaction((): number | null => {
        // Legacy Parity: Use LIKE for looser matching (e.g. "pozione" matches "Pozione di Guarigione")
        const existing = db.prepare('SELECT id, quantity FROM inventory WHERE campaign_id = ? AND lower(item_name) LIKE lower(?)')
            .get(campaignId, `%${itemName}%`) as { id: number, quantity: number } | undefined;

        if (!existing) return null;

        db.prepare('UPDATE inventory SET quantity = MAX(0, quantity - ?), last_updated = ?, rag_sync_needed = 1 WHERE id = ?')
            .run(qty, Date.now(), existing.id);
        return existing.id;
    }).immediate(),

    /**
     * Deletes the item, whatever its quantity, with its history.
     *
     * Different from `removeLoot`, which is the game's "consumption": quantity decrement.
     * This is the outright deletion of the entity — the web CRUD, or an artifact leaving
     * the party's hands.
     */
    deleteInventoryItem: (id: number): boolean => db.transaction(() => {
        db.prepare('DELETE FROM inventory_history WHERE entity_id = ?').run(id);
        return db.prepare('DELETE FROM inventory WHERE id = ?').run(id).changes > 0;
    })(),

    getInventory: (campaignId: number, limit: number = NO_LIMIT, offset: number = 0, includeDepleted: boolean = false): InventoryItem[] => {
        return db.prepare(
            `SELECT * FROM inventory WHERE campaign_id = ?${includeDepleted ? '' : ' AND quantity > 0'} ORDER BY item_name LIMIT ? OFFSET ?`,
        ).all(campaignId, limit, offset) as InventoryItem[];
    },

    countInventory: (campaignId: number, category?: InventoryCategory, sessionId?: string, includeDepleted: boolean = false, search?: string): number => {
        const { clause, params } = inventoryFilters('', category, sessionId, includeDepleted, search);
        const result = db.prepare(
            `SELECT COUNT(*) as count FROM inventory WHERE campaign_id = ?${clause}`,
        ).get(campaignId, ...params) as { count: number };
        return result.count;
    },

    getSessionInventory: (sessionId: string): any[] => {
        return db.prepare('SELECT * FROM inventory WHERE session_id = ?').all(sessionId);
    },

    getSessionInventoryWithArtifactInfo: (sessionId: string): InventoryWithArtifactInfo[] => {
        const items = db.prepare(`
            SELECT
                i.*,
                CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END as is_artifact,
                a.id as artifact_id,
                a.status as artifact_status,
                a.short_id as artifact_short_id,
                a.is_cursed,
                a.description as artifact_description
            FROM inventory i
            LEFT JOIN artifacts a ON a.id = i.artifact_id
            WHERE i.session_id = ?
            ORDER BY i.item_name
        `).all(sessionId);
        return items.map(mapInventoryWithArtifactInfo);
    },

    listAllInventory: (campaignId: number): InventoryItem[] => {
        return db.prepare('SELECT * FROM inventory WHERE campaign_id = ? ORDER BY item_name').all(campaignId) as InventoryItem[];
    },

    getInventoryItem: (id: number): InventoryItem | null => getById<InventoryItem>('inventory', id),

    /** Exact, case-insensitive. For what a model wrote or a person typed — never as a key. */
    findInventoryItemByName: (campaignId: number, itemName: string): InventoryItem | null =>
        findByName<InventoryItem>('inventory', campaignId, [itemName]),

    /**
     * The inventory row that is this artifact in the party's hands. Paired by key: the
     * triggers of migration 1008 link the two by exact name whenever either is written.
     */
    getArtifactTwin: (artifactId: number): InventoryItem | null =>
        (db.prepare('SELECT * FROM inventory WHERE artifact_id = ?').get(artifactId) as InventoryItem | undefined) ?? null,

    getInventoryItemByShortId: (campaignId: number, shortId: string): InventoryItem | null =>
        getByShortId<InventoryItem>('inventory', campaignId, shortId),

    updateInventoryCategory: (
        campaignId: number,
        shortId: string,
        category: InventoryCategory,
    ): boolean => {
        const item = inventoryRepository.getInventoryItemByShortId(campaignId, shortId);
        if (!item) return false;
        // The category is on the card, so the card is stale until something rewrites it.
        // No `is_manual` here, deliberately: reconciliation assigns a category too, and
        // raising the manual flag for a dropdown would freeze the item's whole description
        // against the AI as a side effect.
        const result = db.prepare(`
            UPDATE inventory
            SET category = ?, last_updated = ?, rag_sync_needed = 1
            WHERE id = ?
        `).run(category, Date.now(), item.id);
        return result.changes > 0;
    },

    /** Folds `sourceId` into `targetId` — a stack split in two: quantities add, history follows. */
    mergeInventoryItems: (sourceId: number, targetId: number): boolean => {
        const source = getById<InventoryItem>('inventory', sourceId);
        const target = getById<InventoryItem>('inventory', targetId);
        if (!source || !target || source.id === target.id) return false;

        db.transaction(() => {
            const newDesc = (target.description ? target.description + '\n' : '') + (source.description || '');
            const newNotes = (target.notes ? target.notes + '\n' : '') + (source.notes || '');
            // Preserve an explicit classification when the merge target is
            // still on the default bucket.
            const category = target.category === 'OTHER' ? source.category : target.category;

            db.prepare(`
                UPDATE inventory
                SET quantity = ?, description = ?, notes = ?, category = ?, last_updated = ?, rag_sync_needed = 1
                WHERE id = ?
            `).run(source.quantity + target.quantity, newDesc.trim() || null, newNotes.trim() || null, category, Date.now(), target.id);

            db.prepare('UPDATE inventory_history SET item_name = ?, entity_id = ? WHERE entity_id = ?')
                .run(target.item_name, target.id, source.id);
            db.prepare('DELETE FROM inventory WHERE id = ?').run(source.id);
        })();

        console.log(`[Inventory] 🔀 Merged: ${source.item_name} -> ${target.item_name}`);
        return true;
    },

    /**
     * `item` is the item's id — or, for an item the party spent without it ever being declared,
     * the name the narrator used: the inventory is the one family whose history may hold a row
     * with no key (migration 1009 holds every other one to it).
     */
    addInventoryEvent: (campaignId: number, item: number | string, sessionId: string, description: string, type: string, isManual: boolean = false, timestamp?: number) => {
        const values = [sessionId || null, description, type, timestamp || Date.now(), isManual ? 1 : 0];
        if (typeof item === 'number') {
            db.prepare(`
                INSERT INTO inventory_history (campaign_id, entity_id, item_name, session_id, description, event_type, timestamp, is_manual)
                SELECT campaign_id, id, item_name, ?, ?, ?, ?, ? FROM inventory WHERE id = ?
            `).run(...values, item);
        } else {
            db.prepare(`
                INSERT INTO inventory_history (campaign_id, entity_id, item_name, session_id, description, event_type, timestamp, is_manual)
                VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
            `).run(campaignId, item, ...values);
        }
    },

    getInventoryHistory: (itemId: number): any[] => historyOf('inventory', itemId),

    updateInventoryDescription: (id: number, description: string) => {
        // "AND is_manual = 0" is the guarantee, not the convention: every caller of this helper is
        // the AI bio pipeline, and a row the DM wrote by hand must survive regeneration even when a
        // future call site forgets to check first.
        db.prepare(`
            UPDATE inventory
            SET description = ?, rag_sync_needed = 1
            WHERE id = ? AND is_manual = 0
        `).run(description, id);
    },

    getDirtyInventoryItems: (campaignId: number): InventoryItem[] => {
        return db.prepare('SELECT * FROM inventory WHERE campaign_id = ? AND rag_sync_needed = 1').all(campaignId) as InventoryItem[];
    },

    clearInventoryDirtyFlag: (id: number): void => clearDirty('inventory', id),

    /** A rename refuses a name another item has: two stacks become one only through a merge. */
    updateInventoryFields: (
        id: number,
        fields: Partial<{
            quantity: number;
            description: string;
            notes: string;
            item_name: string;
            session_id: string | null;
        }>,
        isManual: boolean = false
    ): boolean => db.transaction((): boolean => {
        const item = getById<InventoryItem>('inventory', id);
        if (!item) return false;
        if (fields.item_name !== undefined) {
            const other = findByName<InventoryItem>('inventory', item.campaign_id, [fields.item_name]);
            if (other && other.id !== id) throw new EntityNameConflictError('inventory', fields.item_name);
        }

        const updates: string[] = [];
        const params: any = { id: item.id };

        if (fields.quantity !== undefined) {
            updates.push('quantity = $quantity');
            params.quantity = fields.quantity;
        }
        if (fields.description !== undefined) {
            updates.push('description = $description');
            params.description = fields.description;
        }
        if (fields.notes !== undefined) {
            updates.push('notes = $notes');
            params.notes = fields.notes;
        }
        if (fields.item_name !== undefined) {
            updates.push('item_name = $itemName');
            params.itemName = fields.item_name;
        }
        if (fields.session_id !== undefined) {
            updates.push('session_id = $sessionId');
            params.sessionId = fields.session_id;
        }

        if (updates.length === 0) return false;

        updates.push('rag_sync_needed = 1');
        updates.push('last_updated = $timestamp');
        params.timestamp = Date.now();
        if (isManual) updates.push('is_manual = 1');
        if (fields.description && isManual) {
            updates.push('manual_description = $description');
        }

        db.prepare(`UPDATE inventory SET ${updates.join(', ')} WHERE id = $id`).run(params);
        return true;
    }).immediate(),

    /**
     * Returns the inventory with information about linked artifacts
     * LEFT JOINs artifacts to identify which items are artifacts
     */
    getInventoryWithArtifactInfo: (
        campaignId: number,
        limit: number = NO_LIMIT,
        offset: number = 0,
        category?: InventoryCategory,
        /** The session an item was picked up in — `inventory.session_id`. */
        sessionId?: string,
        /** Also list what the party has used up (`quantity = 0`). */
        includeDepleted: boolean = false,
        /** Matched against name and description. */
        search?: string,
    ): InventoryWithArtifactInfo[] => {
        const { clause: filterClause, params: filterParams } = inventoryFilters('i.', category, sessionId, includeDepleted, search);
        const params: Array<number | string> = [campaignId, ...filterParams, limit, offset];
        const items = db.prepare(`
            SELECT
                i.*,
                CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END as is_artifact,
                a.id as artifact_id,
                a.status as artifact_status,
                a.short_id as artifact_short_id,
                a.is_cursed,
                a.description as artifact_description
            FROM inventory i
            LEFT JOIN artifacts a ON a.id = i.artifact_id
            WHERE i.campaign_id = ?${filterClause}
            ORDER BY i.quantity > 0 DESC, i.last_updated DESC, i.id DESC
            LIMIT ? OFFSET ?
        `).all(...params);

        return items.map(mapInventoryWithArtifactInfo);
    },

    getInventoryItemWithArtifactInfoByShortId: (
        campaignId: number,
        shortId: string,
    ): InventoryWithArtifactInfo | null => {
        const cleanId = shortId.trim().replace(/^#/, '').toLowerCase();
        const item = db.prepare(`
            SELECT
                i.*,
                CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END as is_artifact,
                a.id as artifact_id,
                a.status as artifact_status,
                a.short_id as artifact_short_id,
                a.is_cursed,
                a.description as artifact_description
            FROM inventory i
            LEFT JOIN artifacts a ON a.id = i.artifact_id
            WHERE i.campaign_id = ? AND lower(i.short_id) = ?
            LIMIT 1
        `).get(campaignId, cleanId);

        return item ? mapInventoryWithArtifactInfo(item) : null;
    },
};
