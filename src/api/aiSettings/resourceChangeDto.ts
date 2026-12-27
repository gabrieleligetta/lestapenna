import { type ResourceChange } from '../../services/resourceProtection';
import { CHANGE_ERROR_KEYS, type ResourceChangeDto } from './aiSettings.dto';

/** Only public change metadata crosses the API boundary, never vault identities. */
export function toResourceChangeDto(change: ResourceChange): ResourceChangeDto {
    const key = CHANGE_ERROR_KEYS.find(candidate => candidate === change.error) ?? null;
    return {
        id: change.id,
        resource: change.resource,
        action: change.action,
        state: change.state,
        dependencies: change.dependencies,
        error_key: key,
        error: key ? null : change.error,
        created_at: change.createdAt,
    };
}
