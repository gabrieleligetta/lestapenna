/**
 * One-off repair for a session whose location_updates were swallowed by a reused
 * atlas short id (the guard now lives in IngestionService.processLocationUpdates:
 * an id is followed only when it agrees with the macro/micro written beside it).
 *
 * `sessions.analyst_data` still holds the macro/micro the Analyst meant, so the
 * places it described can be recreated from it. Where that pair has no atlas
 * entry, the entry is created; location_history, npc_dossier.last_seen_location
 * and artifacts.location_* are then realigned onto the resulting names.
 *
 * Optionally it also folds one existing entry into a recreated one (--absorb /
 * --into): the DM who worked around the bug by making the place by hand ends up
 * with a duplicate of it otherwise. There is no merge UI for locations
 * (MERGE_ENTITY_SPECS covers artifacts, npcs and factions only), and the merge
 * service does not move entity_media at all, so the transfer is written here.
 *
 * Nothing is written without --apply.
 *
 * Usage:
 *   npx ts-node src/scripts/repair-session-locations.ts <sessionId> [--apply]
 *       [--macro=<name>] [--absorb=<shortId> --into=<micro>]
 *
 * --macro  rewrites the macro of every recreated place. The Analyst flattens
 *          "Region - Place" into macro; pass the region alone to keep the atlas
 *          consistent with the entries that were already there.
 * --absorb the short id of an existing atlas entry to fold into a recreated one.
 * --into   the micro of the recreated place that survives. Required with
 *          --absorb: which entry wins is never guessed.
 */
import { describePlace } from '../services/atlasEntries';
import { db } from '../db/client';
import { locationRepository } from '../db/repositories/LocationRepository';
import { normalizeLocationNames } from '../bard/reconciliation/location';

const USAGE =
    'Usage: npx ts-node src/scripts/repair-session-locations.ts <sessionId> [--apply] ' +
    '[--macro=<name>] [--absorb=<shortId> --into=<micro>]';

const sessionId = process.argv[2];
const apply = process.argv.includes('--apply');
const flag = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const macroOverride = flag('macro');
const absorbShortId = flag('absorb');
const absorbInto = flag('into');

if (!sessionId || sessionId.startsWith('--')) {
    console.error(USAGE);
    process.exit(1);
}
if (Boolean(absorbShortId) !== Boolean(absorbInto)) {
    console.error('--absorb and --into go together: name both the entry to fold and the place that survives.');
    process.exit(1);
}

type Planned = { rawMacro: string; rawMicro: string; macro: string; micro: string; description: string };
type AtlasRow = {
    id: number;
    short_id: string;
    macro_location: string;
    micro_location: string;
    description: string | null;
    manual_description: string | null;
    is_manual: number;
};

const readAnalyst = () => {
    const session = db.prepare('SELECT campaign_id, analyst_data FROM sessions WHERE session_id = ?').get(sessionId) as
        { campaign_id: number; analyst_data: string | null } | undefined;
    if (!session) throw new Error(`Session ${sessionId} not found.`);
    if (!session.analyst_data) throw new Error(`Session ${sessionId} has no analyst_data to replay.`);
    return { campaignId: session.campaign_id, analyst: JSON.parse(session.analyst_data) };
};

function plan(campaignId: number, analyst: any): Planned[] {
    const updates: Array<{ macro?: string; micro?: string; description?: string }> = analyst.location_updates || [];
    const places: Planned[] = [];

    for (const update of updates) {
        if (!update.macro || !update.micro) continue;

        const normalized = normalizeLocationNames(update.macro, update.micro);
        const macro = macroOverride || normalized.macro;
        const micro = normalized.micro;

        const existing = locationRepository.findAtlasEntryByName(campaignId, macro, micro);
        if (existing) {
            console.log(`  = "${macro}" / "${micro}" is already in the atlas (#${existing.short_id}), left alone.`);
            continue;
        }
        places.push({
            rawMacro: normalized.macro,
            rawMicro: micro,
            macro,
            micro,
            description: (update.description || '').trim(),
        });
    }
    return places;
}

/**
 * Folds `drop` into `survivor`: media, history and every name-keyed reference
 * move over, then the row goes. Runs in one transaction — a half-applied merge
 * leaves a place whose picture belongs to a row that no longer exists.
 */
function absorb(campaignId: number, drop: AtlasRow, survivor: AtlasRow): void {
    const dropName = `${drop.macro_location} - ${drop.micro_location}`;
    const survivorName = `${survivor.macro_location} - ${survivor.micro_location}`;
    console.log(`  ⊕ folding "${dropName}" (#${drop.short_id}) into "${survivorName}" (#${survivor.short_id})`);

    const counts = {
        media: db.prepare(
            "SELECT COUNT(*) c FROM entity_media WHERE campaign_id = ? AND entity_type = 'location' AND entity_key = ?",
        ).get(campaignId, String(drop.id)) as { c: number },
        atlasHistory: db.prepare(
            'SELECT COUNT(*) c FROM atlas_history WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?',
        ).get(campaignId, drop.macro_location, drop.micro_location) as { c: number },
        travel: db.prepare(
            'SELECT COUNT(*) c FROM location_history WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?',
        ).get(campaignId, drop.macro_location, drop.micro_location) as { c: number },
        fragments: db.prepare(
            'SELECT COUNT(*) c FROM knowledge_fragments WHERE campaign_id = ? AND associated_entity_ids LIKE ?',
        ).get(campaignId, `%loc:${drop.id}%`) as { c: number },
    };
    console.log(
        `    media ${counts.media.c} · atlas_history ${counts.atlasHistory.c} · ` +
        `travel ${counts.travel.c} · rag refs ${counts.fragments.c}` +
        (drop.is_manual === 1 ? ' · manual flag carried over' : ''),
    );

    if (!apply) return;

    db.transaction(() => {
        db.prepare(
            "UPDATE entity_media SET entity_key = ? WHERE campaign_id = ? AND entity_type = 'location' AND entity_key = ?",
        ).run(String(survivor.id), campaignId, String(drop.id));

        for (const table of ['atlas_history', 'location_history']) {
            db.prepare(
                `UPDATE ${table} SET macro_location = ?, micro_location = ?
                 WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?`,
            ).run(survivor.macro_location, survivor.micro_location, campaignId, drop.macro_location, drop.micro_location);
        }
        db.prepare(
            "UPDATE location_history SET location = ? WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?",
        ).run(`${survivor.macro_location} | ${survivor.micro_location}`, campaignId, survivor.macro_location, survivor.micro_location);

        db.prepare(
            `UPDATE knowledge_fragments
             SET associated_entity_ids = replace(associated_entity_ids, ?, ?)
             WHERE campaign_id = ? AND associated_entity_ids LIKE ?`,
        ).run(`loc:${drop.id}`, `loc:${survivor.id}`, campaignId, `%loc:${drop.id}%`);

        db.prepare('UPDATE npc_dossier SET last_seen_location = ?, rag_sync_needed = 1 WHERE campaign_id = ? AND last_seen_location = ?')
            .run(survivorName, campaignId, dropName);
        db.prepare(
            'UPDATE artifacts SET location_macro = ?, location_micro = ?, rag_sync_needed = 1 WHERE campaign_id = ? AND location_macro = ? AND location_micro = ?',
        ).run(survivor.macro_location, survivor.micro_location, campaignId, drop.macro_location, drop.micro_location);

        // A hand-made entry carries a description the DM is entitled to keep, and
        // the flag that protects it from the next AI regeneration.
        if (drop.is_manual === 1) {
            db.prepare('UPDATE location_atlas SET is_manual = 1, manual_description = COALESCE(manual_description, ?) WHERE id = ?')
                .run(drop.manual_description || drop.description, survivor.id);
        }

        db.prepare('DELETE FROM location_atlas WHERE id = ?').run(drop.id);
        db.prepare('UPDATE location_atlas SET rag_sync_needed = 1 WHERE id = ?').run(survivor.id);
    })();
}

function run() {
    const { campaignId, analyst } = readAnalyst();
    const places = plan(campaignId, analyst);
    console.log(`Session ${sessionId} (campaign ${campaignId}) — ${places.length} place(s) to recreate.${apply ? '' : '  [DRY RUN]'}`);

    for (const place of places) {
        console.log(`  + atlas: "${place.macro}" / "${place.micro}"`);
        if (apply) describePlace(campaignId, place.macro, place.micro, { description: place.description, sessionId });

        // location_history matches the atlas by name only, so the travel rows written
        // with the Analyst's raw wording have to follow the names actually created.
        const travel = db.prepare(
            `SELECT id FROM location_history
             WHERE session_id = ? AND is_manual = 0 AND lower(micro_location) = lower(?)`,
        ).all(sessionId, place.rawMicro) as Array<{ id: number }>;
        for (const row of travel) {
            console.log(`  ~ location_history #${row.id} → "${place.macro}" / "${place.micro}"`);
            if (apply) {
                db.prepare('UPDATE location_history SET macro_location = ?, micro_location = ?, location = ? WHERE id = ?')
                    .run(place.macro, place.micro, `${place.macro} | ${place.micro}`, row.id);
            }
        }
    }

    // NPCs and artifacts were stamped with whatever the stale id resolved to;
    // realign only the ones the Analyst placed in a recreated place.
    for (const npcLoc of (analyst.npc_locations || []) as Array<{ name: string; micro?: string }>) {
        const match = places.find(p => p.rawMicro.toLowerCase() === (npcLoc.micro || '').toLowerCase());
        if (!match) continue;
        const target = `${match.macro} - ${match.micro}`;
        const npc = db.prepare('SELECT id, name, last_seen_location FROM npc_dossier WHERE campaign_id = ? AND name = ? COLLATE NOCASE')
            .get(campaignId, npcLoc.name) as { id: number; name: string; last_seen_location: string | null } | undefined;
        if (!npc || npc.last_seen_location === target) continue;
        console.log(`  ~ NPC ${npc.name}: "${npc.last_seen_location}" → "${target}"`);
        if (apply) {
            db.prepare('UPDATE npc_dossier SET last_seen_location = ?, rag_sync_needed = 1 WHERE id = ?').run(target, npc.id);
        }
    }

    for (const artifact of (analyst.artifacts || []) as Array<{ name: string; location_micro?: string }>) {
        const match = places.find(p => p.rawMicro.toLowerCase() === (artifact.location_micro || '').toLowerCase());
        if (!match) continue;
        const row = db.prepare('SELECT id, name, location_macro FROM artifacts WHERE campaign_id = ? AND name = ? COLLATE NOCASE')
            .get(campaignId, artifact.name) as { id: number; name: string; location_macro: string | null } | undefined;
        if (!row || row.location_macro === match.macro) continue;
        console.log(`  ~ artifact ${row.name}: macro → "${match.macro}"`);
        if (apply) {
            db.prepare('UPDATE artifacts SET location_macro = ?, location_micro = ?, rag_sync_needed = 1 WHERE id = ?')
                .run(match.macro, match.micro, row.id);
        }
    }

    if (absorbShortId && absorbInto) {
        const drop = db.prepare(
            'SELECT id, short_id, macro_location, micro_location, description, manual_description, is_manual FROM location_atlas WHERE campaign_id = ? AND lower(short_id) = lower(?)',
        ).get(campaignId, absorbShortId) as AtlasRow | undefined;
        if (!drop) throw new Error(`--absorb: no atlas entry with short id "${absorbShortId}" in campaign ${campaignId}.`);

        const survivorPlan = places.find(p => p.micro.toLowerCase() === absorbInto.toLowerCase());
        if (!survivorPlan) {
            throw new Error(
                `--into: "${absorbInto}" is not among the places recreated by this run (${places.map(p => p.micro).join(', ') || 'none'}).`,
            );
        }
        if (!apply) {
            console.log(`  ⊕ would fold "#${drop.short_id}" into "${survivorPlan.macro}" / "${survivorPlan.micro}" (created above)`);
        } else {
            const survivor = db.prepare(
                'SELECT id, short_id, macro_location, micro_location, description, manual_description, is_manual FROM location_atlas WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?',
            ).get(campaignId, survivorPlan.macro, survivorPlan.micro) as AtlasRow | undefined;
            if (!survivor) throw new Error('The surviving entry was not found after being created.');
            if (survivor.id === drop.id) throw new Error('--absorb and --into name the same entry.');
            absorb(campaignId, drop, survivor);
        }
    }

    console.log(apply ? 'Done.' : 'Nothing written: re-run with --apply.');
}

run();
