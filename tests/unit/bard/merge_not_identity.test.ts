/**
 * A YES from these prompts is not an opinion, it is a DELETE.
 *
 * Every confirmation prompt asks "are these the same X?", and the pipeline turns that answer into
 * a merge: one row removed, its history repointed, its archive cards unified, no undo. The two
 * questions come apart when a being is recorded at two stages of one existence — Cassandra and
 * Dama Pallida, the same person alive and after her death, which the chronicle keeps as two rows
 * on purpose. A bench over 384 real pairs of the production snapshot answered YES there, correctly
 * on identity and wrongly on the operation.
 *
 * So the prompts that can reach a YES on SUBSTANCE — across two different names, from the
 * descriptions alone — have to say which question they are really asking. This test fails if one
 * of them loses that, or if a fifth such prompt is added without it.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as prompts from '../../../src/bard/prompts';
import { MERGE_NOT_IDENTITY } from '../../../src/bard/prompts';

/** The prompts that judge descriptions rather than phonetics. */
const SEMANTIC_CONFIRMS: Array<[string, string]> = [
    ['NPC', prompts.AI_CONFIRM_SAME_ENTITY_SEMANTIC_PROMPT('A', 'desc A', 'B', 'desc B')],
    ['quest', prompts.AI_CONFIRM_SAME_QUEST_SEMANTIC_PROMPT('A', 'desc A', 'B', 'desc B')],
    ['item', prompts.AI_CONFIRM_SAME_ITEM_SEMANTIC_PROMPT('A', 'desc A', 'B', 'desc B')],
    ['monster', prompts.AI_CONFIRM_SAME_MONSTER_SEMANTIC_PROMPT('A', 'desc A', 'B', 'desc B')],
];

describe('Semantic confirmation prompts authorise a merge, not an identity', () => {
    it.each(SEMANTIC_CONFIRMS)('%s: says a YES deletes a record', (_label, prompt) => {
        expect(prompt).toContain('authorisation to MERGE');
        expect(prompt).toContain('deletes');
        expect(prompt).toContain('no undo');
    });

    it.each(SEMANTIC_CONFIRMS)('%s: carves out the stages of one existence', (_label, prompt) => {
        // The Cassandra case: right about the person, wrong about the operation.
        expect(prompt).toContain('DIFFERENT STAGES OF');
        expect(prompt).toMatch(/alive and then undead/);
    });

    it.each(SEMANTIC_CONFIRMS)('%s: still ends on the one-word verdict the parser reads', (_label, prompt) => {
        // `parseYesNo` takes the LAST verdict in the answer, and the readout on the local transport
        // expects the verdict at the first generated token. Both need the instruction to be last.
        expect(prompt.trimEnd().endsWith('Answer ONLY: YES or NO')).toBe(true);
    });

    it('keeps the rule in one place instead of four copies drifting apart', () => {
        const blocks = SEMANTIC_CONFIRMS.map(([, p]) => {
            const from = p.indexOf('IMPORTANT — this is not a question');
            return p.slice(from, p.indexOf('\n\nAnswer ONLY'));
        });
        expect(new Set(blocks).size).toBe(1);
    });
});

/**
 * The batch reconciler builds its own prompts inline rather than using the constants above, and it
 * is the path `summary/hydration.ts` runs — `reconciliation/index.ts` calls the individual
 * reconcilers "LEGACY", but the publisher's ingestion still calls them, so BOTH are live. Its
 * full-scan alias check matches across different names on the substance of the descriptions, for
 * NPCs, factions and locations, which is exactly the capability that needs the rule.
 */
describe('The batch reconciler carries the same rule', () => {
    const source = readFileSync(join(__dirname, '../../../src/bard/reconciliation/batchReconciler.ts'), 'utf8');

    it('interpolates the shared block instead of restating it', () => {
        // Two prompts: the ambiguous-candidate confirmation and the full-dossier alias scan.
        expect(source.match(/\$\{MERGE_NOT_IDENTITY\}/g)).toHaveLength(2);
        expect(source).toContain("import { MERGE_NOT_IDENTITY } from '../prompts'");
    });

    it('does not paste the rule as its own copy', () => {
        // A literal copy here would drift from the one the semantic confirmations use.
        expect(source).not.toContain('authorisation to MERGE\n');
    });

    it('leaves the answer format to the caller', () => {
        // The batch prompts want JSON; the shared block must not smuggle in a YES/NO instruction.
        expect(MERGE_NOT_IDENTITY).not.toContain('Answer ONLY: YES or NO');
        expect(source).toContain('Answer ONLY with valid JSON.');
    });
});
