import type { Migration } from './runner';
import { splitOverloadedSessionIds } from './1001_split_overloaded_session_ids';
import { historyReferences } from './1002_history_references';
import { holderReferences } from './1003_holder_references';
import { polymorphicReferences } from './1004_polymorphic_references';
import { fragmentEntityLinks } from './1005_fragment_entity_links';
import { sessionAndCampaignReferences } from './1006_session_and_campaign_references';
import { dropDeadTables } from './1007_drop_dead_tables';
import { inventoryArtifactTwin } from './1008_inventory_artifact_twin';
import { historyRequiresKey } from './1009_history_requires_key';
import { travelLogRequiresPlace } from './1010_travel_log_requires_place';
import { recordingCharacterId } from './1011_recording_character_id';
import { pendingErasure } from './1012_pending_erasure';
import { secretWorkedAt } from './1013_secret_worked_at';

/**
 * Every schema step after the baseline (1000, in `../schema.ts`), in order.
 * A step is never edited once shipped: a database already past it would not see the change.
 */
export const MIGRATIONS: Migration[] = [
    splitOverloadedSessionIds,
    historyReferences,
    holderReferences,
    polymorphicReferences,
    fragmentEntityLinks,
    sessionAndCampaignReferences,
    dropDeadTables,
    inventoryArtifactTwin,
    historyRequiresKey,
    travelLogRequiresPlace,
    recordingCharacterId,
    pendingErasure,
    secretWorkedAt,
];
