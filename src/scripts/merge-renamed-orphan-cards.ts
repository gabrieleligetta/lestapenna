/**
 * One-shot: fold the cards left behind by a rename into the card that survived.
 *
 *   npm run rag:merge-orphans              # dry run: says what it would fold
 *   npm run rag:merge-orphans -- --apply   # fold, and re-embed the survivors
 *
 * Point it at a copy first: `DB_PATH=data/copy.db npm run rag:merge-orphans`.
 *
 * **Where these came from.** A card used to be identified by the prose of its
 * header, so renaming an entity left its card behind under the old name — and
 * nothing ever matched it again. On the production copy of 2026-09-06 that had
 * happened eleven times, and in the worst case three official records described
 * one object («Disco laminato in oro» plus «Tassello dorato» plus «Disco di
 * pietra dorato»), each one claiming priority over every session fragment.
 * `ingestEntitySnapshot` now stamps a typed reference on the cards it writes, so
 * no new orphan can be created this way; these are the residue.
 *
 * **Folding, not deleting.** `mergeEntityRagSnapshots` puts the orphan's
 * versions into the survivor's timeline and removes the extra row, so the
 * campaign keeps every word it ever wrote about the subject — it just stops
 * having two official answers to the same question.
 *
 * **Run this BEFORE `rag:backfill-card-refs`.** Measured, not assumed: the merge
 * keeps the newest of the rows it folds, and for «Costrutti Umanoidi di Larve»
 * that is the orphan — so backfilling first writes a reference onto a row the
 * merge then discards, and the survivor comes out with none. In this order every
 * card ends up referenced (154 cards, 0 unresolved on the production copy).
 *
 * **The mapping is hand-made and was confirmed by the table's DM**, because the
 * evidence is a description in Italian prose and no rule reads it. It is written
 * out here, with the reason for each row, rather than derived: a heuristic that
 * merged the wrong two records would corrupt a campaign's memory silently.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { knowledgeRepository } from '../db/repositories/KnowledgeRepository';
import { embedTexts } from '../bard/llm/embeddings';
import { scopeForCampaign } from '../bard/ai/scope';
import { campaignEmbeddingModel } from '../bard/ai/embeddings';
import {
    officialArtifactHeader,
    officialBestiaryHeader,
    officialFactionHeader,
    officialItemHeader,
} from '../bard/rag/cardHeaders';

const APPLY = process.argv.includes('--apply');

interface Merge {
    campaignId: number;
    family: string;
    header: (name: string) => string;
    from: string;
    to: string;
    /** Why these two are the same subject. The evidence, not the conclusion. */
    why: string;
}

const MERGES: Merge[] = [
    {
        campaignId: 1, family: 'FACTION_UPDATE', header: officialFactionHeader,
        from: 'Impero di Nuovi Arkosia', to: 'Nuova Arkosia',
        why: 'the only Arkosia faction in the campaign; the card describes the same expansionist state',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Stivali Pressione Magica', to: 'Stivali della Pressione Magica',
        why: 'the same name with the article restored',
    },
    {
        campaignId: 2, family: 'ARTIFACT_UPDATE', header: officialArtifactHeader,
        from: 'Stivali Pressione Magica', to: 'Stivali della Pressione Magica',
        why: 'same object, same rename, in the artifact family too',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Tassello dorato', to: 'Disco laminato in oro',
        why: '«disco di pietra con laminatura dorata» is the same object, before the rename',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Disco di pietra dorato', to: 'Disco laminato in oro',
        why: 'gold-ornamented key for the same lift; a second name for the same disc',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Tassello argentato', to: 'Disco laminato in argento',
        why: '«laminatura argentata», found under a cushion — the same find as the survivor',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Disco di pietra argentato', to: 'Disco laminato in argento',
        why: 'silver finish, found under a cushion: the same detail as the card above',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Pozione di cura ferite leggere', to: 'Pozione di Cura Leggera',
        why: 'same potion, same quantity of two',
    },
    {
        campaignId: 2, family: 'INVENTORY_UPDATE', header: officialItemHeader,
        from: 'Lettera del governo', to: "Lettera dell'Imperatore parzialmente distrutta",
        why: 'confirmed by the DM: the document Sephirot recovered as proof for the Emperor',
    },
    {
        campaignId: 2, family: 'BESTIARY_UPDATE', header: officialBestiaryHeader,
        from: 'Larve umanoidi', to: 'Costrutti Umanoidi di Larve',
        why: 'confirmed by the DM: the humanoid larval constructs',
    },
    {
        campaignId: 2, family: 'BESTIARY_UPDATE', header: officialBestiaryHeader,
        from: 'Creatura Larvale', to: 'Amalgama di Larve',
        why: 'confirmed by the DM: the swarming mass, distinct from the constructs above',
    },
];

function cardExists(campaignId: number, family: string, header: string): boolean {
    return (db.prepare(`
        SELECT COUNT(*) c FROM knowledge_fragments
        WHERE campaign_id = ? AND card_kind = ? AND INSTR(content, ?) > 0
    `).get(campaignId, family, header) as { c: number }).c > 0;
}

async function main(): Promise<void> {
    initDatabase();

    // Objects, not "family header" strings: a header contains spaces, so any
    // delimiter scheme here silently truncates it — and an INSTR on the
    // truncated prefix matches an arbitrary card of that family instead of the
    // one that was merged.
    const touched: Array<{ campaignId: number; family: string; header: string }> = [];
    let folded = 0;
    let missing = 0;

    for (const merge of MERGES) {
        const from = merge.header(merge.from);
        const to = merge.header(merge.to);
        const label = `campaign ${merge.campaignId} ${merge.family}: "${merge.from}" → "${merge.to}"`;

        if (!cardExists(merge.campaignId, merge.family, from)) {
            // Already folded by an earlier run, or never there. Either way there
            // is nothing to do and nothing to report as a problem.
            missing++;
            console.log(`  · already done  ${label}`);
            continue;
        }

        if (!APPLY) {
            console.log(`  → would fold   ${label}`);
            console.log(`                 (${merge.why})`);
            folded++;
            continue;
        }

        const removed = knowledgeRepository.mergeEntityRagSnapshots(
            merge.campaignId, merge.family, from, to,
        );
        // An inventory card links its artifact by name inside its own body
        // («REFERENCE: See [[OFFICIAL ARTIFACT RECORD: …]]»), so folding the
        // artifact card is only half the rename: without this the item still
        // points at a record that no longer exists under that name.
        const refs = merge.family === 'ARTIFACT_UPDATE'
            ? knowledgeRepository.rewriteArtifactRagNameRefs(merge.campaignId, merge.from, merge.to)
            : 0;
        console.log(`  ✓ folded ${removed}${refs > 0 ? `, ${refs} ref repointed` : ''}  ${label}`);
        folded++;
        touched.push({ campaignId: merge.campaignId, family: merge.family, header: to });
        // The repointed inventory card had its own text rewritten as well.
        if (refs > 0) {
            touched.push({
                campaignId: merge.campaignId,
                family: 'INVENTORY_UPDATE',
                header: officialItemHeader(merge.to),
            });
        }
    }

    console.log(`\n${folded} to fold, ${missing} already done.`);
    if (!APPLY) {
        console.log('Dry run. Re-run with --apply to write.');
        return;
    }

    // The merge rewrites the survivor's text and leaves its vector describing
    // the text from before — the same mismatch `rag:migrate-headers` re-embedded
    // away. Few enough rows that doing it here costs a handful of calls.
    const campaigns = [...new Set(touched.map(t => t.campaignId))];
    for (const campaignId of campaigns) {
        const seen = new Set<number>();
        const rows: Array<{ id: number; content: string }> = [];
        for (const target of touched.filter(t => t.campaignId === campaignId)) {
            const row = db.prepare(`
                SELECT id, content FROM knowledge_fragments
                WHERE campaign_id = ? AND card_kind = ? AND INSTR(content, ?) > 0
            `).get(campaignId, target.family, target.header) as { id: number; content: string } | undefined;
            // Two merges can land on the same survivor (both discs, both boots):
            // embedding it twice would pay for the same vector twice.
            if (row && !seen.has(row.id)) { seen.add(row.id); rows.push(row); }
        }
        if (rows.length === 0) continue;

        const model = campaignEmbeddingModel(campaignId);
        const vectors = await embedTexts(rows.map(r => r.content), scopeForCampaign(campaignId));
        const rebuilt = rows
            .map((row, i) => ({ id: row.id, vector: vectors[i] }))
            .filter((e): e is { id: number; vector: number[] } => Array.isArray(e.vector));
        if (rebuilt.length === 0) {
            console.warn(`  campaign ${campaignId}: no embedding returned — text merged, vectors stale.`);
            continue;
        }
        knowledgeRepository.applyReindexedVectors(campaignId, model, rebuilt[0].vector.length, rebuilt);
        console.log(`  campaign ${campaignId}: re-embedded ${rebuilt.length}/${rows.length} survivors on ${model}.`);
    }
}

main().catch(error => {
    console.error('[rag:merge-orphans] failed:', error);
    process.exit(1);
});
