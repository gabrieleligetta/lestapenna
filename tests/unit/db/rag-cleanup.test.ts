/**
 * Regression test for the case-insensitive RAG cleanup bug.
 *
 * Before the fix, the card deleters (now `deleteEntityCards`) used `content LIKE
 * '%: <name>]]%'` — SQLite's LIKE is case-insensitive for ASCII, so dropping
 * the loser's card "Corona di Spine" ALSO deleted the survivor's cards
 * "Corona di spine" (a case variant). On the real DB this wiped all 10
 * ARTIFACT_UPDATE cards of Corona instead of the loser's 2.
 *
 * Fix: `INSTR(content, ?) > 0` with a literal substring — case-sensitive.
 * This test verifies that the card with the exact name is dropped and the
 * survivor's case variant survives.
 */
import {
    initDatabase,
    createCampaign,
    deleteCampaign,
    knowledgeRepository,
    insertKnowledgeFragment,
    getKnowledgeFragments,
} from '../../../src/db';

const EMBED = 'test-rag-cleanup-model';

function artifactSchedaFragments(campaignId: number) {
    return getKnowledgeFragments(campaignId, EMBED).filter((f: any) => f.card_kind === 'ARTIFACT_UPDATE');
}
function hasScheda(frags: any[], name: string): boolean {
    return frags.some((f) => f.content.includes(`: ${name}]]`));
}

describe('RAG cleanup case-sensitivity (INSTR, no over-delete)', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test RAG cleanup', 'test-guild-rag-cleanup');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    test('deleting a card by header drops only the record of the exact name (case-sensitive)', () => {
        insertKnowledgeFragment(campaignId, 'ARTIFACT_UPDATE', '[[OFFICIAL ARTIFACT RECORD: Corona di Spine]]\nDESCRIZIONE: loser', [0.1, 0.2], EMBED);
        insertKnowledgeFragment(campaignId, 'ARTIFACT_UPDATE', '[[OFFICIAL ARTIFACT RECORD: Corona di spine]]\nDESCRIZIONE: survivor', [0.3, 0.4], EMBED);

        // both present beforehand
        const before = artifactSchedaFragments(campaignId);
        expect(hasScheda(before, 'Corona di Spine')).toBe(true);
        expect(hasScheda(before, 'Corona di spine')).toBe(true);

        // delete del loser (capital S)
        knowledgeRepository.deleteEntityCards(campaignId, { snapshotSessionId: 'ARTIFACT_UPDATE', headerNeedle: ': Corona di Spine]]' });

        const after = artifactSchedaFragments(campaignId);
        // loser droppato
        expect(hasScheda(after, 'Corona di Spine')).toBe(false);
        // SURVIVOR kept — before the fix, case-insensitive LIKE deleted it
        expect(hasScheda(after, 'Corona di spine')).toBe(true);
    });

    test('a quest card is deleted case-sensitively (no over-delete)', () => {
        insertKnowledgeFragment(campaignId, 'QUEST_UPDATE', '[[OFFICIAL QUEST RECORD: La Caccia]]\nOBIETTIVO: loser', [0.1], EMBED);
        insertKnowledgeFragment(campaignId, 'QUEST_UPDATE', '[[OFFICIAL QUEST RECORD: la caccia]]\nOBIETTIVO: survivor', [0.2], EMBED);

        knowledgeRepository.deleteEntityCards(campaignId, { snapshotSessionId: 'QUEST_UPDATE', headerNeedle: ': La Caccia]]' });

        const after = getKnowledgeFragments(campaignId, EMBED).filter((f: any) => f.card_kind === 'QUEST_UPDATE');
        expect(hasScheda(after, 'La Caccia')).toBe(false);
        expect(hasScheda(after, 'la caccia')).toBe(true);
    });

    test('a card is deleted by its ref even when its header no longer says the name', () => {
        insertKnowledgeFragment(campaignId, 'DOSSIER_UPDATE', '[[SCHEDA UFFICIALE: Pier]]\nRUOLO: oste', [0.1], EMBED, 100, null, null, [], ['npc:77']);
        insertKnowledgeFragment(campaignId, 'DOSSIER_UPDATE', '[[OFFICIAL RECORD: Anna]]\nROLE: smith', [0.2], EMBED, 100, null, null, [], ['npc:78']);

        expect(knowledgeRepository.deleteEntityCards(campaignId, {
            snapshotSessionId: 'DOSSIER_UPDATE', entityRef: 'npc:77', headerNeedle: '[[OFFICIAL RECORD: Vierre]]',
        })).toBe(1);

        const cards = getKnowledgeFragments(campaignId, EMBED).filter((f: any) => f.card_kind === 'DOSSIER_UPDATE');
        expect(cards.map((f: any) => f.content.split('\n')[0])).toEqual(['[[OFFICIAL RECORD: Anna]]']);
        knowledgeRepository.deleteEntityCards(campaignId, { snapshotSessionId: 'DOSSIER_UPDATE', entityRef: 'npc:78' });
    });

    test('prepare + replace keeps the earlier versions in a single timeline', () => {
        const header = '[[OFFICIAL ARTIFACT RECORD: Sigillo del Sole]]';
        insertKnowledgeFragment(
            campaignId,
            'ARTIFACT_UPDATE',
            `${header}\nDESCRIZIONE: prima versione`,
            [0.1],
            EMBED,
            100,
        );
        insertKnowledgeFragment(
            campaignId,
            'ARTIFACT_UPDATE',
            `${header}\nDESCRIZIONE: seconda versione`,
            [0.2],
            EMBED,
            200,
        );

        const content = knowledgeRepository.prepareEntityRagSnapshotContent(
            campaignId,
            'ARTIFACT_UPDATE',
            header,
            `${header}\nDESCRIZIONE: versione canonica`,
            300,
        );
        const replaced = knowledgeRepository.replaceEntityRagSnapshot(
            campaignId,
            'ARTIFACT_UPDATE',
            header,
            content,
            [0.3],
            EMBED,
            300,
        );

        const matching = artifactSchedaFragments(campaignId)
            .filter((fragment: any) => fragment.content.startsWith(header));
        expect(replaced).toBe(2);
        expect(matching).toHaveLength(1);
        expect(matching[0].content).toContain('CURRENT STATE\nDESCRIZIONE: versione canonica');
        expect(matching[0].content).toContain('DESCRIZIONE: prima versione');
        expect(matching[0].content).toContain('DESCRIZIONE: seconda versione');
        expect(matching[0].content).toContain('versione canonica');
        expect(matching[0].content.match(/--- SNAPSHOT @/g)).toHaveLength(3);
    });

    // The markers were Italian until 2026-09-07. Reading tolerates both spellings
    // on purpose, so a card that has not been through `rag:migrate-headers` yet
    // still yields its versions instead of collapsing them into one — which is
    // what made the deploy/migration order stop mattering for this change.
    test('a card still written with the Italian markers keeps its timeline', () => {
        const header = '[[OFFICIAL ARTIFACT RECORD: Lanterna]]';
        insertKnowledgeFragment(
            campaignId,
            'ARTIFACT_UPDATE',
            [
                header,
                'STATO ATTUALE',
                'POSSESSORE: Vaike',
                '',
                'CRONOLOGIA SNAPSHOT (dal più vecchio al più recente)',
                '--- SNAPSHOT @100 ---',
                'POSSESSORE: Ombra',
                '--- FINE SNAPSHOT ---',
                '',
                '--- SNAPSHOT @200 ---',
                'POSSESSORE: Vaike',
                '--- FINE SNAPSHOT ---',
            ].join('\n'),
            [0.1],
            EMBED,
            200,
        );

        const rebuilt = knowledgeRepository.prepareEntityRagSnapshotContent(
            campaignId,
            'ARTIFACT_UPDATE',
            header,
            `${header}\nPOSSESSORE: Nessuno`,
            300,
        );

        // Both old versions survived, were not re-nested as one, and the card
        // comes back out in the new spelling.
        expect(rebuilt).toContain('--- SNAPSHOT @100 ---\nPOSSESSORE: Ombra');
        expect(rebuilt).toContain('--- SNAPSHOT @200 ---\nPOSSESSORE: Vaike');
        expect(rebuilt).toContain('CURRENT STATE\nPOSSESSORE: Nessuno');
        expect(rebuilt).toContain('SNAPSHOT TIMELINE (oldest to newest)');
        expect(rebuilt).not.toContain('CRONOLOGIA SNAPSHOT');
        expect(rebuilt.match(/--- SNAPSHOT @/g)).toHaveLength(3);
    });

    // The failure this whole change exists to prevent.
    //
    // On 2026-09-07 the card headers were rewritten from Italian to English.
    // Identity lived in that header, so every card in the database became
    // unreachable by the code that had just been deployed: the next sync would
    // have inserted a second «official record» beside the first, both claiming
    // priority over every session fragment. A typed reference does not move when
    // the header does.
    test('a card is still replaced, not duplicated, after its header changes', () => {
        const ref = 'npc:42';
        insertKnowledgeFragment(
            campaignId,
            'DOSSIER_UPDATE',
            '[[SCHEDA UFFICIALE: Gloxina]]\nRUOLO: incantatrice',
            [0.1],
            EMBED,
            100,
            null,
            null,
            [],
            [ref],
        );

        // The header the code now writes shares not one word with the stored one.
        const newHeader = '[[OFFICIAL RECORD: Gloxina]]';
        const content = knowledgeRepository.prepareEntityRagSnapshotContent(
            campaignId, 'DOSSIER_UPDATE', newHeader, `${newHeader}\nROLE: spellcaster`, 200, ref,
        );
        knowledgeRepository.replaceEntityRagSnapshot(
            campaignId, 'DOSSIER_UPDATE', newHeader, content, [0.2], EMBED, 200,
            null, null, [], [ref],
        );

        const cards = getKnowledgeFragments(campaignId, EMBED)
            .filter((fragment: any) => fragment.card_kind === 'DOSSIER_UPDATE');
        expect(cards).toHaveLength(1);
        expect(cards[0].content.startsWith(newHeader)).toBe(true);
        // And the old version was carried into the timeline rather than dropped.
        expect(cards[0].content).toContain('RUOLO: incantatrice');
    });

    test('mergeEntityRagSnapshots keeps both loser and survivor history in one fragment', () => {
        const source = '[[OFFICIAL ARTIFACT RECORD: Sigillo antico]]';
        const target = '[[OFFICIAL ARTIFACT RECORD: Sigillo Antico]]';
        insertKnowledgeFragment(
            campaignId,
            'ARTIFACT_UPDATE',
            `${source}\nPOSSESSORE: Arven`,
            [0.1],
            EMBED,
            100,
        );
        insertKnowledgeFragment(
            campaignId,
            'ARTIFACT_UPDATE',
            `${target}\nPOSSESSORE: Mira`,
            [0.2],
            EMBED,
            200,
        );

        expect(knowledgeRepository.mergeEntityRagSnapshots(
            campaignId,
            'ARTIFACT_UPDATE',
            source,
            target,
        )).toBe(1);

        const matching = artifactSchedaFragments(campaignId)
            .filter((fragment: any) => fragment.content.startsWith(target));
        expect(matching).toHaveLength(1);
        expect(matching[0].content).toContain('CURRENT STATE\nPOSSESSORE: Mira');
        expect(matching[0].content).toContain('--- SNAPSHOT @100 ---\nPOSSESSORE: Arven');
        expect(matching[0].content).toContain('--- SNAPSHOT @200 ---\nPOSSESSORE: Mira');
        expect(artifactSchedaFragments(campaignId).some(
            (fragment: any) => fragment.content.startsWith(source),
        )).toBe(false);
    });
});

/**
 * The guard for the next family of card somebody adds.
 *
 * A card without a typed reference is identified by the prose of its header,
 * which is the fragility this whole change removed — and it fails silently: the
 * card is written, retrieval finds it, and only a rename or a format change
 * months later reveals that nothing could match it. There is nothing to observe
 * at runtime, so the check is on the call itself.
 *
 * Reading the source rather than mocking eight repositories: the thing worth
 * asserting is «every sync site passes a reference», and that is visible in the
 * text of the calls.
 */
describe('every official card names its own subject', () => {
    it('passes an entity reference from every sync call site', () => {
        const fs = require('fs');
        const path = require('path');
        const dir = path.join(__dirname, '../../../src/bard/sync');

        const offenders: string[] = [];
        for (const file of fs.readdirSync(dir).filter((f: string) => f.endsWith('.ts'))) {
            const source: string = fs.readFileSync(path.join(dir, file), 'utf8');
            // Each call, from the name to its closing parenthesis.
            const calls = source.match(/ingestEntitySnapshot\((?:[^()]|\([^()]*\))*\)/g) ?? [];
            for (const call of calls) {
                if (!/createEntityRef\(|EntityRef\(/.test(call)) {
                    offenders.push(`${file}: ${call.replace(/\s+/g, ' ').slice(0, 90)}`);
                }
            }
        }
        expect(offenders).toEqual([]);
    });
});
