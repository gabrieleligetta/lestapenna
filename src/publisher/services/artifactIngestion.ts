import {
    addArtifactEvent,
    factionRepository,
    findArtifactByName,
    getArtifactByShortId,
    findFactionByName,
    upsertArtifact,
} from '../../db';
import { cleanEntityName } from '../../bard';
import { getCampaignLocale, t } from '../../i18n';
import { inventoryRepository } from '../../db/repositories/InventoryRepository';
import { db } from '../../db/client';
import { placeIdMatchesNames } from '../../services/entityResolver';
import { applyDeclaredRename } from './renameOnIngest';
import { characterRepository } from '../../db/repositories/CharacterRepository';
import { locationRepository } from '../../db/repositories/LocationRepository';
import { npcRepository } from '../../db/repositories/NpcRepository';

/**
 * The owner's filed name, when the Analyst copied its id from the CONTEXT.
 *
 * The id says which record and wins over the spelling beside it, as everywhere else; what is
 * written is the name, a copy from which the database resolves the owner's id. A place owner
 * is written as its micro name, the way every artifact held by a place already is.
 */
function ownerNameById(campaignId: number, ownerType: unknown, id: unknown): string | undefined {
    const shortId = typeof id === 'string' ? id.trim() : '';
    if (!shortId) return undefined;
    switch (ownerType) {
        case 'NPC': return npcRepository.getNpcByShortId(campaignId, shortId)?.name;
        case 'PC': return characterRepository.getCharacterByShortId(campaignId, shortId)?.character_name ?? undefined;
        case 'FACTION': return factionRepository.getFactionByShortId(campaignId, shortId)?.name;
        case 'LOCATION': return locationRepository.getAtlasEntryByShortId(campaignId, shortId)?.micro_location;
        default: return undefined;
    }
}

export async function processArtifacts(
    campaignId: number,
    sessionId: string,
    artifacts: any[],
    timestamp: number,
): Promise<void> {
    console.log(`[Artifact] 🔍 DEBUG: processArtifacts chiamato con ${artifacts?.length || 0} artefatti`);
    if (!artifacts?.length) {
        console.log(`[Artifact] ⚠️ DEBUG: Return early - artifacts vuoti`);
        return;
    }

    for (const artifact of artifacts) {
        if (!artifact.name) continue;

        // Clean name (remove parentheses if present)
        const clean = cleanEntityName(artifact.name);
        let artifactName = clean.name;

        /*
         * Which faction owns it: the id first, the name as the fallback.
         *
         * This used to read the name first and treat the short id as a last resort — the
         * opposite of what the artifact's own lookup does twenty lines below, and of what
         * `processLocationUpdates` does. The order matters because the two are not equally
         * reliable: the Analyst returns a short id for a faction it recognised (13 entries
         * out of 16, measured on this campaign) and a name it has written out in prose,
         * which may be a variant spelling, a translation, or the name of a different
         * faction that happens to be close. An exact handle should never lose to a
         * guessable one.
         */
        let factionId: number | undefined;

        if (artifact.faction_id) {
            const faction = factionRepository.getFactionByShortId(campaignId, artifact.faction_id.toString());
            if (faction) {
                factionId = faction.id;
                console.log(`[Artifact] 🎯 Faction ID Match: ${artifact.faction_id} → ${faction.name}`);
            }
        }

        if (!factionId && artifact.faction_name) {
            const faction = findFactionByName(campaignId, artifact.faction_name);
            if (faction) {
                factionId = faction.id;
            }
        }

        // A declared rename, then the id. The inventory keeps a twin row of the artifact, and
        // it follows under the same proof, whatever name the twin had drifted to.
        if (await applyDeclaredRename(campaignId, 'artifacts', { id: artifact.id, previous: [artifact.previous_name], next: [artifactName] })) {
            const renamed = findArtifactByName(campaignId, artifactName);
            const twin = renamed && inventoryRepository.getArtifactTwin(renamed.id);
            if (twin && twin.item_name !== artifactName) {
                await applyDeclaredRename(campaignId, 'inventory', { id: twin.short_id, previous: [twin.item_name], next: [artifactName] });
            }
        }

        // 🆕 ID-First Lookup: If Analyst provided an ID, use it directly
        let existing = null;
        if (artifact.id) {
            existing = getArtifactByShortId(campaignId, artifact.id);
            if (existing) {
                console.log(`[Artifact] 🎯 ID Match: ${artifact.id} → ${existing.name}`);
            }
        }

        // Fallback: Name-based lookup
        if (!existing) {
            existing = findArtifactByName(campaignId, artifactName);
        }

        /*
         * Matched by id under another name, with no rename declared: the id says which
         * artifact this is, so it keeps the name it is filed under. The upsert below is keyed
         * on the name, and writing the new one would create a second artifact and leave the
         * first — history, portrait and all — behind (session 21). A real new name arrives
         * with `previous_name` and was applied above, like for every other family.
         */
        if (existing && existing.name.toLowerCase() !== artifactName.toLowerCase()) {
            console.log(`[Artifact] 🎯 "${artifactName}" is [#${artifact.id}] "${existing.name}": kept, no rename declared.`);
            artifactName = existing.name;
        }
        const isNew = !existing;

        // Prepare details
        // Sanitize function to filter out "UNKNOWN" or empty values
        const sanitize = (val: string | null | undefined) => {
            if (!val) return undefined;
            const v = val.trim();
            if (v === '' || v.toUpperCase() === 'UNKNOWN' || v.toUpperCase() === 'SCONOSCIUTO' || v.toUpperCase() === 'NESSUNO') return undefined;
            return v;
        };

        const cleanOwnerName = ownerNameById(campaignId, artifact.owner_type, artifact.owner_id) ?? sanitize(artifact.owner_name);
        // The place by id only where the id agrees with the names beside it, or stands alone.
        const place = artifact.location_id ? locationRepository.getAtlasEntryByShortId(campaignId, String(artifact.location_id)) : null;
        const placeById = place && (!artifact.location_macro || placeIdMatchesNames(place, artifact.location_macro, artifact.location_micro ?? ''))
            ? place : null;
        const cleanMacro = placeById?.macro_location ?? sanitize(artifact.location_macro);
        const cleanMicro = placeById?.micro_location ?? sanitize(artifact.location_micro);

        // Determine owner_type
        // If explicit type is provided, use it.
        // If owner_name is UNKNOWN/undefined, strict check:
        //   - If it's NEW, default to NONE (or whatever type was provided if any)
        //   - If it's EXISTING, treat type as undefined (don't overwrite) UNLESS explicitly provided different from current?
        //     Actually, safer to just use the provided type unless it's strictly defaulted strings.
        //     But if name is UNKNOWN, we probably shouldn't change type to NPC if it was something else,
        //     unless we really trust the analyst's type classification without a name.
        //     Let's rely on standard COALESCE behavior but be careful with 'NONE' defaults.

        let ownerType = artifact.owner_type;
        if (!ownerType || ownerType === 'NONE') {
            // If input is NONE or missing
            if (isNew) ownerType = 'NONE';
            else ownerType = undefined; // Don't overwrite existing with NONE unless explicit?
            // Actually if analyst says NONE explicitly, maybe it WAS dropped.
            // But earlier code defaulted `|| 'NONE'`.
            // If analyst returns undefined, we want undefined.
            // If analyst returns 'NONE', we want 'NONE'.
            if (artifact.owner_type === 'NONE') ownerType = 'NONE';
        }

        // Special case: If name is unknown, and type is NPC, but we already have an owner,
        // we might want to skip these updates to prevent "NPC Unknown" overwrites.
        if (!cleanOwnerName && ownerType === 'NPC' && !isNew) {
            // If we don't have a name, but type is NPC, and it's an update...
            // Only apply if we really want to assert "It is held by SOMEONE".
            // Allow it for now, but since cleanOwnerName is undefined, it won't overwrite the name.
            // It will just change type to NPC.
        }

        const details = {
            description: artifact.description,
            effects: artifact.effects,
            is_cursed: artifact.is_cursed || false,
            curse_description: artifact.curse_description,
            owner_type: ownerType,
            owner_name: cleanOwnerName,
            location_macro: cleanMacro,
            location_micro: cleanMicro,
            faction_id: factionId
        };

        // Upsert the artifact
        // Map Italian status to English if needed (AI may still return Italian)
        const artifactStatusMap: Record<string, string> = {
            'FUNZIONANTE': 'FUNCTIONAL', 'DISTRUTTO': 'DESTROYED', 'PERDUTO': 'LOST',
            'SIGILLATO': 'SEALED', 'DORMIENTE': 'DORMANT'
        };
        const rawStatus = artifact.status ? artifact.status.toUpperCase() : 'FUNCTIONAL';
        const mappedStatus = artifactStatusMap[rawStatus] || rawStatus;
        console.log(`[Artifact] 🔍 DEBUG: Upserting artifact "${artifactName}" con status "${mappedStatus}"`);
        // Log appropriate event
        const eventType = isNew ? 'DISCOVERY' : 'OBSERVATION';
        const eventDescription = isNew
            ? t(getCampaignLocale(campaignId), 'ingest.artifactDiscovered', { desc: artifact.description || t(getCampaignLocale(campaignId), 'ingest.noDescription') })
            : t(getCampaignLocale(campaignId), 'ingest.artifactObserved', { desc: artifact.description || t(getCampaignLocale(campaignId), 'ingest.artifactInfoUpdate') });

        // The record and its event in one commit. The inventory twin below stays outside: it is
        // derived from the owner, so a crash in between is repaired by the next pass.
        let artifactId: number;
        try {
            artifactId = db.transaction(() => {
                const id = upsertArtifact(
                    campaignId,
                    artifactName,
                    mappedStatus as any,
                    sessionId,
                    details,
                    false, // Not manual
                    timestamp
                );
                addArtifactEvent(id, sessionId, eventDescription, eventType, false, timestamp);
                return id;
            }).immediate();
            console.log(`[Artifact] ✅ DEBUG: upsertArtifact completato per "${artifactName}"`);
        } catch (err: any) {
            console.error(`[Artifact] ❌ DEBUG: Errore upsertArtifact per "${artifactName}":`, err.message);
            continue;
        }

        // 🆕 Syncs the artifact with the inventory according to its owner
        const previousOwnerType = existing?.owner_type;
        const newOwnerType = ownerType;

        // If the artifact PASSES to the party (PC) → add it to the inventory
        const twin = inventoryRepository.getArtifactTwin(artifactId);
        if (newOwnerType === 'PC') {
            const existingInInventory = twin;

            if (!existingInInventory) {
                inventoryRepository.addLoot(
                    campaignId,
                    artifactName,
                    1,
                    sessionId,
                    artifact.description || undefined,
                    false,
                    timestamp
                );
                console.log(`[Artifact→Inventory] 🔮 Artefatto "${artifactName}" aggiunto all'inventario del party`);
            }
        }
        // If the artifact LEAVES the party (was a PC, no longer) → drop it from the inventory
        else if (previousOwnerType === 'PC' && newOwnerType && newOwnerType !== 'PC') {
            const existingInInventory = twin;

            if (existingInInventory) {
                // Not a consumption: the artifact changed hands, so the party's row goes
                // away entirely instead of staying behind as a depleted entry.
                inventoryRepository.deleteInventoryItem(existingInInventory.id);
                console.log(`[Artifact→Inventory] 💨 Artefatto "${artifactName}" rimosso dall'inventario (nuovo proprietario: ${newOwnerType})`);
            }
        }

        console.log(`[Artifact] ➕ ${artifactName}: ${artifact.description ? artifact.description.substring(0, 50) + (artifact.description.length > 50 ? '...' : '') : 'Nessuna descrizione'} (Status: ${mappedStatus})`);

        console.log(`[Artifact] ✨ ${isNew ? 'Nuovo' : 'Aggiornato'}: ${artifactName}`);
    }
}
