/**
 * Builds the RAG cards for atlas entries that are waiting for one.
 *
 * `updateAtlasEntry` raises `rag_sync_needed` on every write, and `syncAtlasEntryIfNeeded`
 * lowers it — but the only thing that calls the latter is an ingestion. A place created
 * outside one therefore keeps its flag for good: the entry shows on the places page and
 * the Bard cannot find it, because nothing was ever embedded. Measured on Caelum's campaign
 * 2: twenty entries, fifteen cards, and two of the five missing had been waiting since the
 * session that discovered them.
 *
 * Regenerating the description is the sync's own business, not this script's: a
 * `manual_description` is used verbatim, everything else is rewritten from the campaign's
 * records. Pass `--keep-text` to build the card from the description already stored,
 * which is what you want when a human wrote it from the transcripts.
 *
 *   npm run rag:sync-atlas -- --campaign 2            # says what it would sync
 *   npm run rag:sync-atlas -- --campaign 2 --apply
 *   npm run rag:sync-atlas -- --campaign 2 --apply --keep-text
 */

import { db, initDatabase } from '../db';
import { runWithAiScope } from '../bard/ai/ambientScope';
import { scopeForCampaign } from '../bard/ai/scope';
import { syncAtlasEntryIfNeeded } from '../bard/sync/atlas';

interface PendingRow {
    id: number;
    macro_location: string;
    micro_location: string;
    short_id: string | null;
    description: string | null;
    manual_description: string | null;
}

async function main() {
    const argv = process.argv.slice(2);
    const at = argv.indexOf('--campaign');
    const campaignId = at >= 0 ? Number(argv[at + 1]) : NaN;
    const apply = argv.includes('--apply');
    const keepText = argv.includes('--keep-text');

    if (!Number.isFinite(campaignId)) {
        console.log('Usage: --campaign <id> [--apply] [--keep-text]');
        process.exit(1);
    }

    initDatabase();

    const pending = db.prepare(`
        SELECT id, macro_location, micro_location, short_id, description, manual_description
        FROM location_atlas
        WHERE campaign_id = ? AND rag_sync_needed = 1
        ORDER BY macro_location, micro_location
    `).all(campaignId) as PendingRow[];

    console.log(`${pending.length} voci in attesa di scheda RAG, ${apply ? 'APPLY' : 'prova a vuoto'}${keepText ? ', testo conservato' : ''}.\n`);
    if (pending.length === 0) return;

    for (const entry of pending) {
        const name = `${entry.macro_location} | ${entry.micro_location}`;
        console.log(`— ${name} #${entry.short_id ?? '?'} (${(entry.description ?? '').length} caratteri)`);
        if (!apply) continue;

        /*
         * Keeping the stored text means writing it where the sync reads a human's words.
         * `manual_description` is that field, and it also stops a later regeneration from
         * overwriting a description that was read off the transcript rather than guessed.
         *
         * The read-back is not paranoia. Run against production the first time, this wrote
         * the field and the sync that followed regenerated anyway, flattening a 203-character
         * description to 37 and — under the 50-character floor `finalizeAtlasSync` indexes
         * above — leaving the entry with no card and its flag already lowered. Two silent
         * losses in one call. So the precondition is checked before the money is spent, and
         * a `--keep-text` that did not take stops the entry instead of quietly regenerating it.
         */
        if (keepText && entry.description) {
            db.prepare(`UPDATE location_atlas SET manual_description = ?, is_manual = 1
                WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?`)
                .run(entry.description, campaignId, entry.macro_location, entry.micro_location);

            const back = db.prepare(`SELECT manual_description FROM location_atlas
                WHERE campaign_id = ? AND macro_location = ? AND micro_location = ?`)
                .get(campaignId, entry.macro_location, entry.micro_location) as { manual_description: string | null };

            if (back?.manual_description !== entry.description) {
                console.log(`    ✗ il testo non è stato conservato: salto ${name} invece di rigenerarlo.`);
                continue;
            }
        }

        // The campaign's own keys pay for this: `requireAiScope` refuses to guess whose.
        const description = await runWithAiScope(
            scopeForCampaign(campaignId),
            () => syncAtlasEntryIfNeeded(campaignId, entry.id),
        );
        console.log(`    → ${(description ?? '').slice(0, 160)}${(description ?? '').length > 160 ? '…' : ''}`);
    }

    const left = db.prepare('SELECT COUNT(*) n FROM location_atlas WHERE campaign_id = ? AND rag_sync_needed = 1')
        .get(campaignId) as { n: number };
    console.log(apply ? `\nScritto. Restano in attesa: ${left.n}.` : '\nNiente scritto: rilancia con --apply.');
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
