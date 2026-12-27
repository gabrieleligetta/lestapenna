/**
 * Official RAG cards that no longer name the entity they point at.
 *
 * A card carries a typed reference (`npc:61`) that a rename does not move, and the entity's
 * name inside its own header, which a rename does move. When the two disagree the card is
 * detached: the sheet says one name, the Bard answers with another, and nothing complains.
 *
 * `renameEntityCascade` keeps this from happening from now on. This finds what earlier
 * renames left behind, and `--apply` writes the surviving card again from what is stored —
 * no model is asked anything, because a rename changes the name and not the words.
 *
 *   npm run rag:detached -- --campaign 2
 *   npm run rag:detached -- --campaign 2 --apply
 */

import { db, initDatabase } from '../db';
import { runWithAiScope } from '../bard/ai/ambientScope';
import { scopeForCampaign } from '../bard/ai/scope';
import { rebuildAtlasCard } from '../bard/sync/atlas';
import { rebuildNpcCard } from '../bard/sync/npc';

const HEADER = /\[\[OFFICIAL(?: [A-Z ]+?)? RECORD: (.+?)\]\]/;

/** Reference prefix → where the current name lives, and how to write the card again. */
const FAMILIES: Record<string, {
    table: string;
    name: string;
    rebuild?: (campaignId: number, row: Record<string, unknown>) => Promise<boolean>;
}> = {
    npc: {
        table: 'npc_dossier', name: 'name',
        rebuild: (campaignId, row) => rebuildNpcCard(campaignId, Number(row.id)),
    },
    loc: {
        table: 'location_atlas', name: "macro_location || ' - ' || micro_location",
        rebuild: (campaignId, row) =>
            rebuildAtlasCard(campaignId, Number(row.id)),
    },
    pc: { table: 'characters', name: 'character_name' },
    quest: { table: 'quests', name: 'title' },
    item: { table: 'inventory', name: 'item_name' },
    monster: { table: 'bestiary', name: 'name' },
    faction: { table: 'factions', name: 'name' },
    artifact: { table: 'artifacts', name: 'name' },
};

/**
 * The names in `associated_npcs` that no longer answer to anybody, corrected from the
 * reference sitting in the same row.
 *
 * That column holds names and the row also holds typed references, so when a name resolves
 * to nothing and a reference resolves to somebody the row does not already list, the
 * reference says who was meant. No model, no embedding, no guess.
 *
 * Deliberately conservative: it repairs only a row with exactly one unresolved name and
 * exactly one candidate. Two of either and which belongs to which is a guess, and a guess
 * here writes the wrong person into the campaign's memory.
 */
function repointMentions(campaignId: number, apply: boolean): { fixed: number; left: string[] } {
    /*
     * Every family that writes its own name into that column, not only the ones it is
     * named after.
     *
     * `associated_npcs` says NPCs and means «who or what this fragment is about»: an
     * artifact's card is ingested with its own name in there, and so is an item's. Checking
     * it against people alone reported «Kishot» as an unresolved mention when Kishot is an
     * artifact — a rag doll — whose card was perfectly in order. Six of eighteen findings
     * were that same false positive.
     */
    const known = new Set<string>();
    for (const query of [
        'SELECT lower(name) n FROM npc_dossier WHERE campaign_id = ?',
        'SELECT lower(character_name) n FROM characters WHERE campaign_id = ?',
        'SELECT lower(name) n FROM factions WHERE campaign_id = ?',
        'SELECT lower(name) n FROM bestiary WHERE campaign_id = ?',
        'SELECT lower(name) n FROM artifacts WHERE campaign_id = ?',
        'SELECT lower(item_name) n FROM inventory WHERE campaign_id = ?',
    ]) {
        for (const row of db.prepare(query).all(campaignId) as Array<{ n: string }>) known.add(row.n);
    }

    const nameByRef = new Map<string, string>();
    for (const [prefix, family] of Object.entries(FAMILIES)) {
        const rows = db.prepare(`SELECT id, ${family.name} AS n FROM ${family.table} WHERE campaign_id = ?`)
            .all(campaignId) as Array<{ id: number; n: string }>;
        for (const row of rows) nameByRef.set(`${prefix}:${row.id}`, row.n);
    }

    const rows = db.prepare(`SELECT id, associated_npcs n, associated_entity_ids r FROM knowledge_fragments
        WHERE campaign_id = ? AND json_valid(associated_npcs) AND associated_npcs NOT IN ('', '[]')`)
        .all(campaignId) as Array<{ id: number; n: string; r: string | null }>;

    let fixed = 0;
    const left: string[] = [];
    for (const row of rows) {
        let names: string[];
        try { names = JSON.parse(row.n); } catch { continue; }
        if (!Array.isArray(names)) continue;

        const unresolved = names.filter(entry => !known.has(String(entry).toLowerCase()));
        if (unresolved.length === 0) continue;

        const listed = new Set(names.map(entry => String(entry).toLowerCase()));
        const candidates = String(row.r ?? '').split(',').map(part => part.trim())
            .map(ref => nameByRef.get(ref))
            .filter((candidate): candidate is string =>
                typeof candidate === 'string' && !listed.has(candidate.toLowerCase()));

        if (unresolved.length !== 1 || candidates.length !== 1) {
            for (const entry of unresolved) left.push(`«${entry}» (frammento ${row.id})`);
            continue;
        }

        console.log(`  ✓ frammento ${row.id}: «${unresolved[0]}» → «${candidates[0]}»`);
        fixed += 1;
        if (apply) {
            const repaired = names.map(entry => (entry === unresolved[0] ? candidates[0] : entry));
            db.prepare('UPDATE knowledge_fragments SET associated_npcs = ? WHERE id = ?')
                .run(JSON.stringify(repaired), row.id);
        }
    }
    return { fixed, left };
}

async function main() {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--campaign');
    const campaignId = at >= 0 ? Number(argv[at + 1]) : NaN;
    const apply = argv.includes('--apply');

    if (!Number.isFinite(campaignId)) {
        console.log('Usage: --campaign <id> [--apply]');
        process.exit(1);
    }

    initDatabase();

    const cards = db.prepare(`SELECT id, content, associated_entity_ids refs
        FROM knowledge_fragments WHERE campaign_id = ? AND content LIKE '[[OFFICIAL%'`)
        .all(campaignId) as Array<{ id: number; content: string; refs: string | null }>;

    let aligned = 0, unreferenced = 0, rebuilt = 0;
    const detached: Array<{ kind: string; row: Record<string, unknown>; was: string; now: string }> = [];

    for (const card of cards) {
        const header = HEADER.exec(card.content);
        if (!header) continue;
        const subject = header[1].trim();

        const ref = String(card.refs ?? '').split(',').map(part => part.trim())
            .find(part => FAMILIES[part.split(':')[0]]);
        if (!ref) { unreferenced += 1; continue; }

        const [kind, id] = ref.split(':');
        const family = FAMILIES[kind];
        const row = db.prepare(`SELECT *, ${family.name} AS current_name FROM ${family.table} WHERE id = ?`)
            .get(id) as Record<string, unknown> | undefined;

        if (!row) {
            console.log(`  ✗ ${ref} non esiste più — la scheda dice «${subject}»`);
            continue;
        }
        const now = String(row.current_name ?? '').trim();
        if (now.toLowerCase() === subject.toLowerCase()) { aligned += 1; continue; }

        console.log(`  ✗ ${ref} ora si chiama «${now}» — la scheda dice «${subject}»`);
        detached.push({ kind, row, was: subject, now });
    }

    console.log(`\n${cards.length} schede: ${aligned} allineate, ${detached.length} scollate, ${unreferenced} senza riferimento.`);

    console.log('\nMENZIONI RECUPERABILI DAL RIFERIMENTO');
    const mentions = repointMentions(campaignId, apply);
    if (mentions.fixed === 0) console.log('  nessuna.');
    if (mentions.left.length > 0) {
        console.log(`\n${mentions.left.length} menzioni senza nulla da cui recuperarle:`);
        for (const line of mentions.left) console.log(`  ? ${line}`);
    }
    if (!apply) {
        if (detached.length > 0 || mentions.fixed > 0) console.log('\nNiente scritto: rilancia con --apply.');
        return;
    }
    if (detached.length === 0) {
        if (mentions.fixed > 0) console.log(`\nScritto: ${mentions.fixed} menzioni corrette.`);
        return;
    }

    for (const entry of detached) {
        const rebuild = FAMILIES[entry.kind].rebuild;
        if (!rebuild) {
            console.log(`  — ${entry.now}: nessuna ricostruzione per «${entry.kind}», la scheda resta com'è.`);
            continue;
        }
        // The campaign's own keys pay for the embedding: `requireAiScope` refuses to guess whose.
        if (await runWithAiScope(scopeForCampaign(campaignId), () => rebuild(campaignId, entry.row))) {
            rebuilt += 1;
            console.log(`  ✓ riscritta sotto «${entry.now}»`);
        }
    }
    console.log(`\nScritto: ${rebuilt} schede riscritte, ${mentions.fixed} menzioni corrette.`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
