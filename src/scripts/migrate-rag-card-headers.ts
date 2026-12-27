/**
 * One-shot: rewrite the Italian scaffolding of the official RAG cards into the
 * canonical English of `bard/rag/cardHeaders.ts`.
 *
 *   npm run rag:migrate-headers                    # dry run: says what it would touch
 *   npm run rag:migrate-headers -- --campaign 2    # one campaign
 *   npm run rag:migrate-headers -- --apply         # rewrite, and re-embed each card
 *   npm run rag:migrate-headers -- --apply --keep-vectors   # rewrite text only
 *
 * Point it at a copy first: `DB_PATH=data/copy.db npm run rag:migrate-headers`.
 *
 * **Why it has to exist at all.** `ingestEntitySnapshot` replaces a card by
 * matching its first line. Changing the header in the builders without this
 * would not update anything: the next sync would insert the English card and
 * leave the Italian one beside it, and two «official records» for one entity,
 * each claiming priority over every session fragment, is worse than either.
 *
 * **What it does not do.** It never regenerates a card with the AI. Only the
 * labels are ours; the prose between them is the campaign's, written in the
 * language the table speaks, and it is carried across untouched.
 *
 * The vector is recomputed by default, because a stored embedding that no
 * longer matches its stored text is a lie the search will eventually tell.
 * `--keep-vectors` skips that for an offline run: the body is unchanged, so the
 * drift is small — but it is not zero, and the flag exists for a machine with
 * no key, not as the normal path.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { knowledgeRepository } from '../db/repositories/KnowledgeRepository';
import { embedTexts } from '../bard/llm/embeddings';
import { scopeForCampaign } from '../bard/ai/scope';
import { campaignEmbeddingModel } from '../bard/ai/embeddings';

const APPLY = process.argv.includes('--apply');
const KEEP_VECTORS = process.argv.includes('--keep-vectors');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

/**
 * Old spelling → new, applied in order.
 *
 * The headers go first and are matched whole, so a rename cannot half-apply.
 * The field labels are anchored to the start of a line (`\n` or the very
 * beginning) and followed by their colon: `STATO:` opening a line is a label,
 * `lo stato: incerto` inside a sentence of the campaign's own prose is not, and
 * an unanchored replace would have edited the table's words.
 */
const HEADERS: Array<[string, string]> = [
    ['[[SCHEDA ARTEFATTO UFFICIALE:', '[[OFFICIAL ARTIFACT RECORD:'],
    ['[[SCHEDA BESTIARIO UFFICIALE:', '[[OFFICIAL BESTIARY RECORD:'],
    ['[[SCHEDA FAZIONE UFFICIALE:', '[[OFFICIAL FACTION RECORD:'],
    ['[[SCHEDA LUOGO UFFICIALE:', '[[OFFICIAL PLACE RECORD:'],
    ['[[SCHEDA MISSIONE UFFICIALE:', '[[OFFICIAL QUEST RECORD:'],
    // Never written by any builder in this repo, but present in older data.
    ['[[SCHEDA QUEST UFFICIALE:', '[[OFFICIAL QUEST RECORD:'],
    ['[[SCHEDA OGGETTO UFFICIALE:', '[[OFFICIAL ITEM RECORD:'],
    ['[[SCHEDA INVENTARIO:', '[[OFFICIAL ITEM RECORD:'],
    ['[[SCHEDA PERSONAGGIO GIOCANTE:', '[[OFFICIAL PLAYER CHARACTER RECORD:'],
    // Last: it is a prefix of none of the above, but it is the shortest, so
    // running it first would eat the qualifier out of every other header.
    ['[[SCHEDA UFFICIALE:', '[[OFFICIAL RECORD:'],
];

/** Line-anchored field labels, per card kind; the union is safe because each is unique. */
const LABELS: Array<[string, string]> = [
    ['RUOLO', 'ROLE'],
    ['STATO', 'STATUS'],
    ['BIOGRAFIA COMPLETA', 'FULL BIOGRAPHY'],
    ['DESCRIZIONE COMPLETA', 'FULL DESCRIPTION'],
    ['DESCRIZIONE AGGIORNATA', 'UPDATED DESCRIPTION'],
    ['DESCRIZIONE', 'DESCRIPTION'],
    ['MACRO REGIONE', 'MACRO REGION'],
    ['LUOGO SPECIFICO', 'SPECIFIC PLACE'],
    ['CHIAVE', 'KEY'],
    ['EFFETTI CONOSCIUTI', 'KNOWN EFFECTS'],
    ['MALEDETTO', 'CURSED'],
    ['MALEDIZIONE', 'CURSE'],
    ['POSSESSORE ATTUALE', 'CURRENT OWNER'],
    ['POSIZIONE', 'LOCATION'],
    ['DOSSIER ECOLOGICO', 'ECOLOGICAL DOSSIER'],
    ['ABILITÀ', 'ABILITIES'],
    ['DEBOLEZZE', 'WEAKNESSES'],
    ['RESISTENZE', 'RESISTANCES'],
    ['TIPO', 'TYPE'],
    ['REPUTAZIONE CON IL PARTY', 'REPUTATION WITH THE PARTY'],
    ['MEMBRI', 'MEMBERS'],
    // Legacy bestiary cards carry this compound label; no current builder writes it.
    ['QUANTITÀ/DETTAGLI', 'QUANTITY/DETAILS'],
    ['QUANTITÀ', 'QUANTITY'],
    ['IDENTIFICAZIONE', 'IDENTIFICATION'],
    ['RIFERIMENTO', 'REFERENCE'],
    ['NOTE', 'NOTES'],
    ['DIARIO COMPLETO', 'FULL JOURNAL'],
];

/** Whole-line or whole-phrase rewrites that are not `LABEL: value`. */
const PHRASES: Array<[string | RegExp, string]> = [
    // The card's own snapshot timeline, written by `buildSnapshotTimeline`. The
    // reader in `KnowledgeRepository` tolerates both spellings, so this pass is
    // for tidiness and for what the model reads — not a correctness deadline.
    ['CRONOLOGIA SNAPSHOT (dal più vecchio al più recente)', 'SNAPSHOT TIMELINE (oldest to newest)'],
    [/(^|\n)STATO ATTUALE$/gm, '$1CURRENT STATE'],
    ['--- FINE SNAPSHOT ---', '--- END SNAPSHOT ---'],
    ['[BIOGRAFIA ', '[BIOGRAPHY '],
    ['[CRONACA MONDIALE]', '[WORLD CHRONICLE]'],
    // `priorit[àa]`: cards written before the accent was fixed are still in the
    // data — 31 of the 37 NPC cards in the 2026-09-06 production copy — and an
    // exact-string rename left every one of them Italian.
    [/\(Questa scheda ufficiale del luogo ha priorit[àa] su informazioni frammentarie precedenti\)/g,
        '(This official place record takes priority over earlier fragmentary information)'],
    [/\(Questa scheda ufficiale del PG ha priorit[àa] su informazioni frammentarie precedenti\)/g,
        '(This official PC record takes priority over earlier fragmentary information)'],
    [/\(Questa scheda ufficiale ha priorit[àa] su informazioni frammentarie precedenti\)/g,
        '(This official record takes priority over earlier fragmentary information)'],
    // The only *value* this migration rewrites, and only because the builder
    // writes it verbatim rather than taking it from the DB: `CURSED` is a flag,
    // not a field the table filled in.
    [/(^|\n)CURSED: Sì$/gm, '$1CURSED: yes'],
    ['IDENTIFICATION: Questo oggetto è un Artefatto conosciuto.',
        'IDENTIFICATION: This item is a known Artifact.'],
    [/^REFERENCE: Vedi (\[\[OFFICIAL ARTIFACT RECORD: [^\]]+\]\]) per la storia e i poteri completi\.$/gm,
        'REFERENCE: See $1 for its full history and powers.'],
];

export function rewriteCard(content: string): string {
    let out = content;
    for (const [from, to] of HEADERS) out = out.split(from).join(to);
    for (const [from, to] of LABELS) {
        out = out.replace(new RegExp(`(^|\\n)${from}:`, 'g'), `$1${to}:`);
    }
    for (const [from, to] of PHRASES) {
        out = typeof from === 'string' ? out.split(from).join(to) : out.replace(from, to);
    }
    return out;
}

interface Candidate {
    id: number;
    campaign_id: number;
    content: string;
    rewritten: string;
}

function candidates(): Candidate[] {
    const rows = db.prepare(`
        SELECT id, campaign_id, content
        FROM knowledge_fragments
        ${CAMPAIGN ? 'WHERE campaign_id = ?' : ''}
        ORDER BY campaign_id, id
    `).all(...(CAMPAIGN ? [CAMPAIGN] : [])) as Array<{ id: number; campaign_id: number; content: string }>;

    return rows
        .map(row => ({ ...row, rewritten: rewriteCard(row.content) }))
        .filter(row => row.rewritten !== row.content);
}

async function main(): Promise<void> {
    initDatabase();

    const todo = candidates();
    if (todo.length === 0) {
        console.log('Nothing to migrate: no fragment carries the Italian scaffolding.');
        return;
    }

    const byCampaign = new Map<number, Candidate[]>();
    for (const row of todo) {
        if (!byCampaign.has(row.campaign_id)) byCampaign.set(row.campaign_id, []);
        byCampaign.get(row.campaign_id)!.push(row);
    }

    console.log(`${todo.length} fragments to rewrite, across ${byCampaign.size} campaign(s).`);
    for (const [campaignId, rows] of byCampaign) {
        console.log(`  campaign ${campaignId}: ${rows.length}`);
    }

    if (!APPLY) {
        const sample = todo[0];
        console.log('\n--- example (dry run) ---');
        console.log('BEFORE:', sample.content.split('\n').slice(0, 4).join('\n'));
        console.log('AFTER :', sample.rewritten.split('\n').slice(0, 4).join('\n'));
        console.log('\nDry run. Re-run with --apply to write.');
        return;
    }

    const updateContent = db.prepare('UPDATE knowledge_fragments SET content = ? WHERE id = ?');
    db.transaction(() => {
        for (const row of todo) updateContent.run(row.rewritten, row.id);
    })();
    console.log(`Rewrote ${todo.length} fragments.`);

    if (KEEP_VECTORS) {
        console.log('--keep-vectors: embeddings left as they were.');
        return;
    }

    for (const [campaignId, rows] of byCampaign) {
        const model = campaignEmbeddingModel(campaignId);
        const scope = scopeForCampaign(campaignId);
        const vectors = await embedTexts(rows.map(r => r.rewritten), scope);
        const rebuilt = rows
            .map((row, i) => ({ id: row.id, vector: vectors[i] }))
            .filter((entry): entry is { id: number; vector: number[] } => Array.isArray(entry.vector));
        if (rebuilt.length === 0) {
            console.warn(`  campaign ${campaignId}: no embedding returned — text rewritten, vectors stale.`);
            continue;
        }
        knowledgeRepository.applyReindexedVectors(campaignId, model, rebuilt[0].vector.length, rebuilt);
        console.log(`  campaign ${campaignId}: re-embedded ${rebuilt.length}/${rows.length} on ${model}.`);
    }
}

main().catch(error => {
    console.error('[rag:migrate-headers] failed:', error);
    process.exit(1);
});
