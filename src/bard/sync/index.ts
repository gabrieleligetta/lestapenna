/**
 * Bard Sync Index — re-exports the sync entry points.
 *
 * There used to be two ways to sync every family: a batch pass over the dirty rows, and a
 * single-entity `sync<Family>EntryIfNeeded` beside it. The single ones were left over from
 * the retired Discord `$sync` command, and nothing had called them for a
 * long time — which is exactly how the two drifted apart on the one question that matters
 * here: whether an empty `manual_description` means «the DM blanked this» or «nobody wrote
 * one». They answered differently, and the unreachable one was right.
 *
 * So they are gone and the batch pass is the only path, reading the DM's words through
 * `manualBioOverride` like everything else. The atlas keeps its single-entity function
 * because `scripts/sync-pending-atlas.ts` genuinely calls it.
 */

export { syncAllDirtyNpcs } from './npc';
export { syncAtlasEntryIfNeeded, syncAllDirtyAtlas } from './atlas';
export { syncAllDirtyTimeline } from './timeline';
export {
    syncCharacterIfNeeded,
    syncAllDirtyCharacters,
    resetAndRegenerateCharacterBio,
    resetAllCharacterBios,
    regenerateCharacterDescription
} from './character';
export { syncAllDirtyBestiary } from './bestiary';
export { syncAllDirtyInventory } from './inventory';
export { syncAllDirtyQuests } from './quest';
export { syncAllDirtyFactions } from './faction';
export { syncAllDirtyArtifacts } from './artifact';
