import {
    BadRequestException,
    ConflictException,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import { db } from '../../../db/client';
import { eventRepository, knowledgeRepository } from '../../../db';
import {
    EntityDeleteBlockedError,
    type EntityDeleteReport,
    deleteEntityCascade,
} from '../../../services/entityDeletion';
import type { EntityFragmentRow } from '../../../db/repositories/KnowledgeRepository';
import { EntityNameConflictError, isAlignmentHistoryTable } from '../../../db/repositories/shared';
import { MANUAL_EVENT_TYPES } from './entity-crud.enums';
import { parseCrudInput } from './entity-crud.fields';
import { renameEntityCascade } from '../../../services/entityRename';
import { ENTITY_GRAPH } from '../../../services/entityGraph';
import { setDescriptionOwnership } from '../../../services/descriptionOwnership';
import {
    CrudEntityType,
    CrudRow,
    ENTITY_CRUD_SPECS,
    ENTITY_EVENT_SPECS,
    EntityCrudSpec,
    type EventEditableType,
} from './entity-crud.registry';
import { logger } from '../../../utils/logger';

const log = logger('CRUD');

export type { EntityDeleteReport };

export interface EventMutation {
    description?: string;
    event_type?: string;
    moral_weight?: number;
    ethical_weight?: number;
    reputation_change_value?: number;
}

const WEIGHT_MIN = -10;
const WEIGHT_MAX = 10;
const REPUTATION_MIN = -50;
const REPUTATION_MAX = 50;

function parseWeight(value: unknown, field: string): number {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+$/.test(value.trim()))) {
        throw new BadRequestException(`${field} must be an integer between ${WEIGHT_MIN} and ${WEIGHT_MAX}`);
    }
    const weight = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(weight) || weight < WEIGHT_MIN || weight > WEIGHT_MAX) {
        throw new BadRequestException(`${field} must be an integer between ${WEIGHT_MIN} and ${WEIGHT_MAX}`);
    }
    return weight;
}

@Injectable()
export class EntityCrudService {
    spec(entityType: CrudEntityType): EntityCrudSpec {
        return ENTITY_CRUD_SPECS[entityType];
    }

    /** The entity, or a 404. Used by every route that starts from a short-id. */
    require(entityType: CrudEntityType, campaignId: number, shortId: string): CrudRow {
        const row = this.spec(entityType).find(campaignId, shortId);
        if (!row) throw new NotFoundException(`${entityType} entry not found`);
        return row;
    }

    /**
     * The entity, for the routes that only correct its history. Wider than `require`: a player
     * character has no record CRUD but its chronicle is fixable, so it resolves here and nowhere
     * else.
     */
    requireForEvents(entityType: EventEditableType, campaignId: number, shortId: string): CrudRow {
        const row = ENTITY_EVENT_SPECS[entityType].find(campaignId, shortId);
        if (!row) throw new NotFoundException(`${entityType} entry not found`);
        return row;
    }

    async create(entityType: CrudEntityType, campaignId: number, body: unknown): Promise<CrudRow> {
        const spec = this.spec(entityType);
        const input = parseCrudInput(spec.fields, body, 'create');

        const existing = spec.findByInput(campaignId, input);
        if (existing) {
            throw new ConflictException(`${spec.label(existing)} already exists`);
        }
        const created = spec.create(campaignId, input);
        // The repositories claim the prose on every human write; the person saving decides
        // instead, and the default is that the model keeps it. See `descriptionOwnership`.
        setDescriptionOwnership(
            entityType, Number(created.id), input.description_is_manual === true, input.description as string,
        );
        // An entity written by hand is a record like any other: it gets its card now rather
        // than at the end of whatever session happens to run next.
        await this.refreshCard(entityType, campaignId, created);
        return created;
    }

    /**
     * Applies the change, then takes the RAG with it.
     *
     * The repositories move the entity row and its history; nothing used to move what the
     * memory holds. Renaming a place therefore left the Bard answering from a card that
     * named somewhere the atlas no longer had — measured on «Pestum | Livelli di
     * Superficie», six fragments and the official card left behind in silence.
     */
    async update(entityType: CrudEntityType, campaignId: number, shortId: string, body: unknown): Promise<CrudRow> {
        const spec = this.spec(entityType);
        const current = this.require(entityType, campaignId, shortId);
        const input = parseCrudInput(spec.fields, body, 'update');

        // A name already taken is a 409: merging is the explicit merge flow, with its preview.
        // Checked here for the message, and again inside the write (`EntityNameConflictError`),
        // where a name taken in between is caught atomically.
        const clash = spec.findByInput(campaignId, input);
        if (clash && clash.id !== current.id) {
            throw new ConflictException(`${spec.label(clash)} already exists`);
        }
        let updated: CrudRow;
        try {
            updated = spec.update(campaignId, current, input);
        } catch (error) {
            if (error instanceof EntityNameConflictError) throw new ConflictException(error.message);
            throw error;
        }
        // Only when the save carried a description: changing a status must not quietly release
        // prose somebody wrote by hand.
        if (input.description !== undefined) {
            setDescriptionOwnership(
                entityType, Number(updated.id), input.description_is_manual === true, input.description as string,
            );
        }
        const moved = await renameEntityCascade(campaignId, entityType, current, updated);
        // An edit that changed the words rather than the name still leaves the card saying
        // the old ones. `rag_sync_needed` was the answer on paper and nobody lowered it from
        // here, so the card is simply written again — from the text just saved, with no
        // model call, because whoever typed it has already written the words.
        if (!moved.card_rebuilt) await this.refreshCard(entityType, campaignId, updated);
        return updated;
    }

    /**
     * Writes the entity's RAG card from what is stored. Never fails the mutation.
     *
     * The edit is already committed when this runs: an embedding that cannot be computed —
     * no key configured, provider down — must not turn a saved change into an error the user
     * sees. The dirty flag stays up in that case, which is exactly what it is for.
     */
    private async refreshCard(entityType: CrudEntityType, campaignId: number, row: CrudRow): Promise<void> {
        const rebuild = ENTITY_GRAPH[entityType]?.rebuildCard;
        if (!rebuild) return;
        const label = ENTITY_GRAPH[entityType].nameColumns.map(column => String(row[column] ?? '')).join(' | ')
            || `#${row.id}`;
        try {
            /*
             * Three outcomes, and they used to look identical from outside: a card written, a
             * card deliberately not written because there is nothing worth indexing, and a card
             * that could not be written at all. Only the last one leaves `rag_sync_needed` up,
             * and only the hourly sweep will come back for it — so it is worth a line saying
             * so, rather than a silence that reads like success.
             */
            if (await rebuild(campaignId, row)) {
                log.info(`${entityType} ${label}: card rewritten`, { campaignId });
            } else {
                log.info(`${entityType} ${label}: no card to write, or left for the sweep`, { campaignId });
            }
        } catch (error) {
            log.warn(`${entityType} ${label}: card not rewritten, the sweep will retry`,
                { campaignId, reason: String(error) });
        }
    }

    /**
     * Deletes the entity and everything that names it.
     *
     * Stopping at the entity row would leave the history orphaned and — worse —
     * the RAG card intact: the Bardo would keep answering about an NPC that the
     * site shows as deleted. The sequence follows `deleteQuest`, which is the
     * only cascade that already existed.
     *
     * Media live on object storage: the metadata row falls within the
     * transaction, deleting the object is best-effort and delegated to the caller.
     */
    remove(entityType: CrudEntityType, campaignId: number, shortId: string): {
        entity: CrudRow;
        report: EntityDeleteReport;
        /** Keys of the storage objects left to delete outside the transaction. */
        mediaObjectKeys: string[];
    } {
        const current = this.require(entityType, campaignId, shortId);
        try {
            const outcome = deleteEntityCascade(campaignId, entityType, current);
            return { entity: current, ...outcome };
        } catch (error) {
            // The only case today is the party faction, structural to the campaign.
            if (error instanceof EntityDeleteBlockedError) {
                throw new BadRequestException(error.message);
            }
            throw error;
        }
    }

    // --- History events ------------------------------------------------------

    /**
     * The event, verified as belonging to that entity and that campaign.
     * Without this check a numeric event id would allow editing another
     * entity's history by going through this one's route.
     */
    requireEvent(
        entityType: EventEditableType,
        campaignId: number,
        entity: CrudRow,
        eventId: number,
    ): { table: string; row: Record<string, unknown> } {
        const spec = ENTITY_EVENT_SPECS[entityType];
        if (!spec.history) throw new NotFoundException('This entity type has no editable history');

        const row = db.prepare(
            `SELECT * FROM ${spec.history.table} WHERE id = ? AND campaign_id = ?`,
        ).get(eventId, campaignId) as Record<string, unknown> | undefined;
        if (!row) throw new NotFoundException('Event not found');

        // The event is this entity's when its key says so — never because a name happens to match.
        if (row[spec.history.key] !== entity.id) throw new NotFoundException('Event not found');

        return { table: spec.history.table, row };
    }

    parseEventMutation(table: string, body: unknown): EventMutation {
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            throw new BadRequestException('Request body must be an object');
        }
        const source = body as Record<string, unknown>;
        const mutation: EventMutation = {};

        const known = new Set(['description', 'event_type', 'moral_weight', 'ethical_weight', 'reputation_change_value']);
        const unknown = Object.keys(source).filter((key) => !known.has(key));
        if (unknown.length > 0) throw new BadRequestException(`Unknown fields: ${unknown.join(', ')}`);

        if (source.description !== undefined) {
            if (typeof source.description !== 'string') throw new BadRequestException('description must be a string');
            const description = source.description.trim();
            if (!description) throw new BadRequestException('description is required');
            if (description.length > 12000) {
                throw new BadRequestException('description must be at most 12000 characters');
            }
            mutation.description = description;
        }

        if (source.event_type !== undefined) {
            if (typeof source.event_type !== 'string') throw new BadRequestException('event_type must be a string');
            const type = source.event_type.trim();
            if (!type || type.length > 40) {
                throw new BadRequestException('event_type must be between 1 and 40 characters');
            }
            mutation.event_type = type;
        }

        const weighted = isAlignmentHistoryTable(table);
        for (const field of ['moral_weight', 'ethical_weight'] as const) {
            if (source[field] === undefined) continue;
            if (!weighted) {
                throw new BadRequestException(`${field} is not available on this entity's history`);
            }
            mutation[field] = parseWeight(source[field], field);
        }
        if (source.reputation_change_value !== undefined) {
            if (table !== 'faction_history') {
                throw new BadRequestException('reputation_change_value is available only on faction history');
            }
            if (typeof source.reputation_change_value !== 'number' &&
                (typeof source.reputation_change_value !== 'string' ||
                    !/^-?\d+$/.test(source.reputation_change_value.trim()))) {
                throw new BadRequestException(`reputation_change_value must be an integer between ${REPUTATION_MIN} and ${REPUTATION_MAX}`);
            }
            const value = Number(source.reputation_change_value);
            if (!Number.isInteger(value) || value < REPUTATION_MIN || value > REPUTATION_MAX) {
                throw new BadRequestException(`reputation_change_value must be an integer between ${REPUTATION_MIN} and ${REPUTATION_MAX}`);
            }
            mutation.reputation_change_value = value;
        }

        if (Object.keys(mutation).length === 0) {
            throw new BadRequestException('No editable fields were provided');
        }
        return mutation;
    }

    updateEvent(table: string, row: Record<string, unknown>, mutation: EventMutation): void {
        const updated = eventRepository.updateEvent(
            table,
            Number(row.id),
            mutation.description ?? String(row.description ?? ''),
            undefined,
            mutation.event_type,
            undefined,
            {
                moral_weight: mutation.moral_weight,
                ethical_weight: mutation.ethical_weight,
                reputation_change_value: mutation.reputation_change_value,
            },
        );
        if (!updated) throw new NotFoundException('Event not found');
    }

    deleteEvent(table: string, eventId: number): void {
        if (!eventRepository.deleteEvent(table, eventId)) {
            throw new NotFoundException('Event not found');
        }
    }

    /** The `event_type` values the editor offers, plus the one already on the row. */
    eventTypeOptions(current: string | null): string[] {
        const options = new Set<string>(MANUAL_EVENT_TYPES);
        if (current) options.add(current);
        return [...options];
    }

    // --- Memory fragments (RAG) ----------------------------------------------

    listFragments(entityType: CrudEntityType, campaignId: number, entity: CrudRow): EntityFragmentRow[] {
        return knowledgeRepository.listEntityFragments(campaignId, this.spec(entityType).fragmentQuery(entity));
    }

    /**
     * Deletes a fragment, but only if it really is one of those shown for that
     * entity: fragment ids are global to the campaign, and the route goes
     * through a specific entity.
     */
    deleteFragment(
        entityType: CrudEntityType,
        campaignId: number,
        entity: CrudRow,
        fragmentId: number,
    ): void {
        const linked = this.listFragments(entityType, campaignId, entity)
            .some((fragment) => fragment.id === fragmentId);
        if (!linked) throw new NotFoundException('Fragment not found for this entity');
        if (!knowledgeRepository.deleteFragment(campaignId, fragmentId)) {
            throw new NotFoundException('Fragment not found for this entity');
        }
    }
}
