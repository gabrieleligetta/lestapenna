/**
 * Who owns an entity's prose — the one question, asked and answered in one place.
 *
 * It used to be answered by the act of saving: every repository raises `is_manual` and copies
 * the description into `manual_description` when a write says a human did it, and the web said
 * so on every single save. Correcting a typo therefore took the entity away from the model for
 * good, with no indication and no route back.
 *
 * Two columns, two different claims, and keeping them apart is the whole point:
 *
 *   - `is_manual` says **a person made this row**. `$rebuild` reads it to skip an entity
 *     *whole*, in six queries. Nothing here lowers it: a checkbox about a description must not
 *     decide the fate of the record.
 *   - `manual_description` says **a person wrote these words**. That is what stops a
 *     regeneration, and that is what this writes.
 *
 * An empty value is not an answer to either. A DM who types NPC names during a session — so
 * the pipeline finds them already in the database — creates rows carrying a name and nothing
 * else, and the create paths store that empty description here too. «Hand-written, and the
 * hand wrote nothing» is not a state anybody chose, and the editor cannot even express it:
 * clearing the field and never filling it are the same gesture.
 */

import { db } from '../db/client';
import { ENTITY_GRAPH, columnExists, type GraphFamily } from './entityGraph';
import { logger } from '../utils/logger';

const log = logger('Ownership');

/** The DM's own words for this row, or nothing. Blank and whitespace count as nothing. */
export function handWrittenProse(row: unknown): string | null {
    const manual = (row as { manual_description?: unknown } | null | undefined)?.manual_description;
    if (manual == null) return null;
    const text = String(manual);
    return text.trim() === '' ? null : text;
}

/** The same fact as a flag, for a client that needs to show it without receiving the text. */
export const isHandWritten = (row: unknown): boolean => handWrittenProse(row) !== null;

/**
 * Records the answer a person gave when they saved.
 *
 * The table comes from `ENTITY_GRAPH`, so a family added later is covered by declaring it
 * there rather than by remembering this function exists — and `characters` is reachable the
 * same way as the eight CRUD families, which is why this lives here and not inside the CRUD
 * service that first needed it.
 */
export function setDescriptionOwnership(
    family: GraphFamily,
    rowId: number,
    byHand: boolean,
    description: string | null | undefined,
): void {
    const table = ENTITY_GRAPH[family]?.table;
    if (!table || !columnExists(table, 'manual_description')) return;

    const prose = byHand ? String(description ?? '').trim() || null : null;
    db.prepare(`UPDATE ${table} SET manual_description = ? WHERE id = ?`).run(prose, rowId);
    log.info(`${family} #${rowId}: description is ${prose === null ? "the model's to keep" : "the DM's, not to be rewritten"}`);
}
