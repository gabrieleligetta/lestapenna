/**
 * One-shot: stamp the subjects a memory fragment names but does not mark.
 *
 *   npm run rag:repair-mentions                        # dry run: says what it would stamp
 *   npm run rag:repair-mentions -- --campaign 2        # one campaign
 *   npm run rag:repair-mentions -- --campaign 2 --apply
 *
 * Point it at a copy first: `DB_PATH=data/copy.db npm run rag:repair-mentions`.
 *
 * **Why.** Ingestion appends `[ENTITIES: Vierre [#tncte], …]` to each chunk, and until
 * 2026-09-13 it matched only the sheet's full name against the prose. The prose is a
 * transcript: the paladin filed as «Vierre» is called «Vier» all evening, so his scenes went
 * into the memory naming nobody. Aliases are read now — but every evening already ingested
 * carries the old silence, and re-running the whole pipeline would re-pay for twenty
 * sessions of summaries to fix a suffix.
 *
 * **It changes the indexed text**, so unlike `rag:backfill-card-refs` it re-embeds what it
 * touches — an embedding describes the words it was computed from. That is the only cost:
 * a few hundred vectors, no model is asked anything.
 *
 * The matcher is `nameMatch`, imported rather than re-written, so this pass and ingestion
 * cannot drift into disagreeing about who a chunk is about. It reads a name as a whole word,
 * which is the whole difficulty: «Pier» is one of Vierre's aliases and «Piero» is a player
 * character.
 */

import { db } from '../db/client';
import { initDatabase } from '../db/schema';
import { createEntityRef } from '../db/utils';
import { nameMatch } from '../bard/rag/ingest';
import { reembedFragments } from '../services/ragVectors';

const APPLY = process.argv.includes('--apply');
const CAMPAIGN = (() => {
    const i = process.argv.indexOf('--campaign');
    return i >= 0 ? Number.parseInt(process.argv[i + 1], 10) : null;
})();

/** How many sentences per subject the dry run prints: two do not settle an ambiguous one. */
const SAMPLES = (() => {
    const i = process.argv.indexOf('--samples');
    return i >= 0 ? Math.max(1, Number.parseInt(process.argv[i + 1], 10) || 2) : 2;
})();

/**
 * Subjects to leave alone, by name.
 *
 * A word boundary settles «Pier» inside «Piero», and settles nothing about a subject whose
 * name *is* a common word: this campaign files NPCs as «Contagio», «Frattura» and
 * «Condanna». Whether a sentence names the character or the thing is a judgement only a
 * reader can make, so the dry run prints the sentences and this flag carries the verdict.
 */
const SKIP = (() => {
    const i = process.argv.indexOf('--skip');
    return new Set(
        (i >= 0 ? (process.argv[i + 1] ?? '') : '')
            .split(',').map(name => name.trim().toLowerCase()).filter(Boolean),
    );
})();

/** The trailing block ingestion writes, if this fragment already has one. */
const ENTITIES_BLOCK = /\n\n\[ENTITIES: ([^\]]*)\]\s*$/;

interface Subject {
    id: number;
    name: string;
    shortId: string;
    spellings: string[];
}

/**
 * Adds the subjects to the fragment's block, keeping the one that is already there.
 *
 * Appending a second block would be read by nobody: the reconciler looks for `[#id]` as a
 * substring and the search reads the whole text, but a person opening the fragment should
 * see one list, not two.
 */
function stamp(content: string, additions: string[]): string {
    const existing = content.match(ENTITIES_BLOCK);
    if (!existing) return `${content}\n\n[ENTITIES: ${additions.join(', ')}]`;

    const merged = [...existing[1].split(',').map(entry => entry.trim()).filter(Boolean), ...additions];
    return content.replace(ENTITIES_BLOCK, `\n\n[ENTITIES: ${merged.join(', ')}]`);
}

function subjectsOf(campaignId: number): Subject[] {
    const rows = db.prepare(`
        SELECT id, name, short_id, COALESCE(aliases, '') AS aliases
        FROM npc_dossier WHERE campaign_id = ? AND short_id IS NOT NULL
    `).all(campaignId) as Array<{ id: number; name: string; short_id: string; aliases: string }>;

    return rows
        .map(row => ({
            id: row.id,
            name: row.name,
            shortId: row.short_id,
            // Under four characters a name is not evidence: «Tom» sits inside a dozen words.
            spellings: [row.name, ...row.aliases.split(',')]
                .map(spelling => spelling.trim())
                .filter(spelling => spelling.length > 3),
        }))
        .filter(subject => subject.spellings.length > 0 && !SKIP.has(subject.name.toLowerCase()));
}

/** The matched name in its sentence, which is what a reviewer actually needs to see. */
function excerpt(content: string, at: number, length: number): string {
    const from = Math.max(0, at - 70);
    const to = Math.min(content.length, at + length + 70);
    return `${from > 0 ? '…' : ''}${content.slice(from, to).replace(/\s+/g, ' ')}${to < content.length ? '…' : ''}`;
}

async function repairCampaign(campaignId: number): Promise<void> {
    const subjects = subjectsOf(campaignId);
    // Official cards are excluded: they are about one entity by construction, carry their
    // own header and their own typed reference, and a card mentioning somebody else in a
    // sentence is not a scene about them.
    const fragments = db.prepare(`
        SELECT id, content, COALESCE(associated_entity_ids, '') AS refs
        FROM knowledge_fragments
        WHERE campaign_id = ? AND content NOT LIKE '[[OFFICIAL%' AND content NOT LIKE '[[SCHEDA%'
    `).all(campaignId) as Array<{ id: number; content: string; refs: string }>;

    const edits: Array<{ id: number; content: string; refs: string; added: string[] }> = [];
    const perSubject = new Map<string, number>();
    const samples = new Map<string, string[]>();

    for (const fragment of fragments) {
        const refs = fragment.refs.split(',').map(ref => ref.trim()).filter(Boolean);
        const additions: string[] = [];

        for (const subject of subjects) {
            if (fragment.content.includes(`[#${subject.shortId}]`)) continue;
            if (refs.includes(createEntityRef('npc', subject.id))) continue;

            const hit = subject.spellings
                .map(spelling => ({ spelling, match: nameMatch(fragment.content, spelling) }))
                .find(candidate => candidate.match !== null);
            if (!hit?.match) continue;

            additions.push(`${subject.name} [#${subject.shortId}]`);
            refs.push(createEntityRef('npc', subject.id));
            perSubject.set(subject.name, (perSubject.get(subject.name) ?? 0) + 1);

            const seen = samples.get(subject.name) ?? [];
            if (seen.length < SAMPLES) {
                seen.push(excerpt(fragment.content, hit.match.index, hit.match[0].length));
                samples.set(subject.name, seen);
            }
        }

        if (additions.length > 0) {
            edits.push({
                id: fragment.id,
                content: stamp(fragment.content, additions),
                refs: refs.join(','),
                added: additions,
            });
        }
    }

    console.log(`\n=== campagna ${campaignId}: ${edits.length} frammenti da marcare ===`);
    for (const [name, count] of [...perSubject].sort((a, b) => b[1] - a[1])) {
        console.log(`  ${String(count).padStart(4)}  ${name}`);
        if (!APPLY) for (const sample of samples.get(name) ?? []) console.log(`        « ${sample} »`);
    }
    if (edits.length === 0 || !APPLY) {
        if (edits.length > 0) {
            console.log('\n(dry run — rilancia con --apply per scrivere,');
            console.log(' e con --skip "Nome,Altro Nome" per lasciar stare i soggetti letti male)');
        }
        return;
    }

    const update = db.prepare(
        'UPDATE knowledge_fragments SET content = ?, associated_entity_ids = ? WHERE id = ?',
    );
    db.transaction(() => {
        for (const edit of edits) update.run(edit.content, edit.refs, edit.id);
    })();
    console.log(`\n✅ ${edits.length} frammenti marcati.`);

    // The text moved, so the vector no longer describes it. Best-effort by design: the
    // stamps are committed either way, and a provider that is down must not undo them.
    const reembedded = await reembedFragments(campaignId, edits.map(edit => edit.id));
    console.log(`🔢 ${reembedded}/${edits.length} vettori ricalcolati.`);
}

async function main(): Promise<void> {
    initDatabase();
    const campaigns = CAMPAIGN !== null
        ? [CAMPAIGN]
        : (db.prepare('SELECT id FROM campaigns ORDER BY id').all() as Array<{ id: number }>).map(row => row.id);

    for (const campaignId of campaigns) await repairCampaign(campaignId);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
