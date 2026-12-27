import { BadRequestException } from '@nestjs/common';
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../db/types';
import {
    MERGEABLE_ENTITY_TYPES,
    type MergeableEntityType,
} from './dto/merge.dto';

/** Query shape shared by campaign list endpoints. */
export interface ListQuery {
    limit?: string;
    offset?: string;
    sort?: string;
    dir?: string;
    q?: string;
    status?: string;
}

/** Request sort keys mapped only to source-controlled repository fields. */
export const SORTABLE: Record<string, Record<string, string>> = {
    npcs: { name: 'name', status: 'status', role: 'role', updated: 'last_updated' },
    locations: { region: 'macro_location', place: 'micro_location', updated: 'last_updated' },
    artifacts: { name: 'name', status: 'status', updated: 'last_updated' },
    bestiary: { name: 'name', status: 'status', lastSeen: 'last_seen' },
    // These two are sorted in memory, so the mapped value is the row field.
    characters: { name: 'character_name', race: 'race', class: 'class' },
    factions: { name: 'name', type: 'type', status: 'status', reputation: 'reputation', updated: 'last_updated' },
};

export function parseInventoryCategory(value: unknown): InventoryCategory {
    if (
        typeof value !== 'string'
        || !INVENTORY_CATEGORIES.includes(value as InventoryCategory)
    ) {
        throw new BadRequestException(
            `category must be one of: ${INVENTORY_CATEGORIES.join(', ')}`,
        );
    }
    return value as InventoryCategory;
}

export function parseMergeableEntityType(value: unknown): MergeableEntityType {
    if (
        typeof value !== 'string'
        || !MERGEABLE_ENTITY_TYPES.includes(value as MergeableEntityType)
    ) {
        throw new BadRequestException(
            `entityType must be one of: ${MERGEABLE_ENTITY_TYPES.join(', ')}`,
        );
    }
    return value as MergeableEntityType;
}
