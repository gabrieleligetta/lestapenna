/**
 * Entity merge tests (artifacts + NPCs): verifies that the merge
 *   1. leaves a single survivor,
 *   2. repoints the history,
 *   3. unifies the *_UPDATE RAG cards into one canonical timeline,
 *   4. rewrites the inventory RAG refs for artifacts,
 *   5. regenerates the survivor's short_id on a collision,
 *   6. propagates is_manual/manual_description from the loser.
 */
import {
    initDatabase,
    createCampaign,
    deleteCampaign,
    artifactRepository,
    insertKnowledgeFragment,
    getKnowledgeFragments,
    findNpcByName,
    addNpcEvent,
    factionRepository,
    npcRepository
} from '../../../src/db';
import { db } from '../../../src/db/client';
import { mergeNpcs, mergeArtifacts, renameNpcAfterMerge } from '../../../src/bard/reconciliation/merge';
import { seedNpc, npcId, factionId, artifactId } from '../../fixtures/entities';

const EMBED_MODEL = 'test-merge-model';

describe('Merge entità (DB + RAG)', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Merge', 'test-guild-merge');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    test('artifact merge: 1 survivor, history ripuntata, RAG loser eliminato, ref inventario riscritti', () => {
        artifactRepository.upsertArtifact(campaignId, 'Corona del Re', 'FUNCTIONAL', 's1', { description: 'Bio A', effects: 'Effetti A' });
        artifactRepository.upsertArtifact(campaignId, 'Corona della Regina', 'FUNCTIONAL', 's2', { description: 'Bio B', effects: 'Effetti B' });

        const a = artifactRepository.findArtifactByName(campaignId, 'Corona del Re')!;
        const b = artifactRepository.findArtifactByName(campaignId, 'Corona della Regina')!;
        artifactRepository.addArtifactEvent(artifactId(campaignId, 'Corona della Regina'), 'sess-x', 'Scoperta nella cripta', 'DISCOVERY');

        // The loser's RAG card + the inventory ref that links the loser.
        insertKnowledgeFragment(campaignId, 'ARTIFACT_UPDATE', '[[OFFICIAL ARTIFACT RECORD: Corona della Regina]]\nDESCRIZIONE: Bio B', [0.1, 0.2, 0.3], EMBED_MODEL);
        insertKnowledgeFragment(campaignId, 'INVENTORY_UPDATE', '[[OFFICIAL ITEM RECORD: Casco]]\nVedi [[OFFICIAL ARTIFACT RECORD: Corona della Regina]]', [0.4, 0.5, 0.6], EMBED_MODEL);

        const ok = mergeArtifacts(artifactId(campaignId, 'Corona della Regina'), artifactId(campaignId, 'Corona del Re'), 'Bio merged');
        expect(ok).toBe(true);

        // 1 survivor
        expect(artifactRepository.findArtifactByName(campaignId, 'Corona della Regina')).toBeFalsy();
        const survivor = artifactRepository.findArtifactByName(campaignId, 'Corona del Re')!;
        expect(survivor.description).toBe('Bio merged');

        // history repointed onto the survivor
        const hist = artifactRepository.getArtifactHistory(artifactId(campaignId, 'Corona del Re'));
        expect(hist.some((h: any) => h.description.includes('Scoperta nella cripta'))).toBe(true);

        // the loser's RAG card deleted
        const frags = getKnowledgeFragments(campaignId, EMBED_MODEL).filter((f: any) => f.card_kind === 'ARTIFACT_UPDATE');
        expect(frags.some((f: any) => f.content.includes('Corona della Regina'))).toBe(false);

        // ref inventario riscritto al survivor
        const inv = getKnowledgeFragments(campaignId, EMBED_MODEL).filter((f: any) => f.card_kind === 'INVENTORY_UPDATE');
        expect(inv.some((f: any) => f.content.includes('OFFICIAL ARTIFACT RECORD: Corona del Re'))).toBe(true);
        expect(inv.some((f: any) => f.content.includes('Corona della Regina'))).toBe(false);
    });

    test('artifact merge: short_id rigenerato su collisione', () => {
        artifactRepository.upsertArtifact(campaignId, 'Amuleto A', 'FUNCTIONAL', 's1', { description: 'A' });
        artifactRepository.upsertArtifact(campaignId, 'Amuleto B', 'FUNCTIONAL', 's2', { description: 'B' });
        const a = artifactRepository.findArtifactByName(campaignId, 'Amuleto A')!;
        const b = artifactRepository.findArtifactByName(campaignId, 'Amuleto B')!;
        // Forzo la collisione di short_id: il nuovo indice unico per-campagna
        // (idx_artifacts_short_campaign) la impedirebbe, quindi lo tolgo solo per
        // simulare uno stato pre-esistente (stesso pattern di dedupeShortIds in
        // shortId.test.ts) — resta giù finché il merge non ha risolto il duplicato.
        db.exec('DROP INDEX IF EXISTS idx_artifacts_short_campaign');
        db.prepare('UPDATE artifacts SET short_id = ? WHERE id = ?').run('collid', a.id);
        db.prepare('UPDATE artifacts SET short_id = ? WHERE id = ?').run('collid', b.id);

        // The survivor's appearance card, keyed to the about-to-be-regenerated
        // short_id: the merge must repoint it, or it is orphaned once 'collid'
        // belongs to no row (source deleted, target's short_id changed).
        const now = Date.now();
        db.prepare(`
            INSERT INTO entity_profile (id, campaign_id, entity_type, entity_key, appearance_text, created_at, updated_at)
            VALUES ('profile-amuleto', ?, 'artifact', 'collid', 'lama runata', ?, ?)
        `).run(campaignId, now, now);

        const ok = mergeArtifacts(artifactId(campaignId, 'Amuleto B'), artifactId(campaignId, 'Amuleto A'));
        expect(ok).toBe(true);
        const survivor = artifactRepository.findArtifactByName(campaignId, 'Amuleto A')!;
        expect(survivor.short_id).not.toBe('collid');
        expect(survivor.short_id).toBeTruthy();

        const profile = db.prepare(`SELECT entity_key FROM entity_profile WHERE id = 'profile-amuleto'`).get() as { entity_key: string };
        expect(profile.entity_key).toBe(survivor.short_id);

        // Il merge deve aver risolto il duplicato: l'indice si ricrea pulito.
        expect(() =>
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_short_campaign ON artifacts (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`)
        ).not.toThrow();
    });

    test('artifact merge: carries is_manual + manual_description over from the loser', () => {
        artifactRepository.upsertArtifact(campaignId, 'Reliquia A', 'FUNCTIONAL', 's1', { description: 'AI A' }, false);
        artifactRepository.upsertArtifact(campaignId, 'Reliquia B', 'FUNCTIONAL', 's2', { description: 'Manuale B' }, true);
        mergeArtifacts(artifactId(campaignId, 'Reliquia B'), artifactId(campaignId, 'Reliquia A'));
        const survivor = artifactRepository.findArtifactByName(campaignId, 'Reliquia A') as any;
        expect(survivor.is_manual).toBe(1);
        expect(survivor.manual_description).toBe('Manuale B');
    });

    test('npc merge: 1 survivor, history ripuntata, RAG loser eliminato, ref migrati', async () => {
        seedNpc(campaignId, 'Vescovo A', 'Bio A', 'Sacerdote', undefined, 'sess-a');
        seedNpc(campaignId, 'Vescovo B', 'Bio B', 'Sacerdote', undefined, 'sess-b');
        addNpcEvent(npcId(campaignId, 'Vescovo B'), 'sess-b', 'Ha tradito il party', 'BETRAYAL');

        insertKnowledgeFragment(campaignId, 'DOSSIER_UPDATE', '[[OFFICIAL RECORD: Vescovo B]]\nBio B', [0.1, 0.2, 0.3], EMBED_MODEL, 0, null, null, ['Vescovo B']);

        const report = await mergeNpcs(npcId(campaignId, 'Vescovo B'), npcId(campaignId, 'Vescovo A'), { mergedDescription: 'Bio merged' });
        expect(report).not.toBeNull();

        expect(findNpcByName(campaignId, 'Vescovo B')).toBeFalsy();
        const survivor = findNpcByName(campaignId, 'Vescovo A')!;
        expect(survivor.description).toBe('Bio merged');

        // history ripuntata
        const hist = (npcHistory(campaignId, 'Vescovo A'));
        expect(hist.some((h: any) => h.description.includes('Ha tradito il party'))).toBe(true);

        // the loser's RAG card deleted
        const dossiers = getKnowledgeFragments(campaignId, EMBED_MODEL).filter((f: any) => f.card_kind === 'DOSSIER_UPDATE');
        expect(dossiers.some((f: any) => f.content.includes('Vescovo B'))).toBe(false);
    });

    test('npc merge: does not delete the record of a name that contains the loser\'s', async () => {
        seedNpc(campaignId, 'Ann', 'Bio Ann', 'Messaggera', undefined, 'sess-ann');
        seedNpc(campaignId, 'Anna', 'Bio Anna', 'Studiosa', undefined, 'sess-anna');
        seedNpc(campaignId, 'Anne Target', 'Bio target', 'Guida', undefined, 'sess-target');

        insertKnowledgeFragment(
            campaignId,
            'DOSSIER_UPDATE',
            '[[OFFICIAL RECORD: Ann]]\nBio Ann',
            [0.1],
            EMBED_MODEL,
            0,
            null,
            null,
            ['Ann'],
        );
        insertKnowledgeFragment(
            campaignId,
            'DOSSIER_UPDATE',
            '[[OFFICIAL RECORD: Anna]]\nBio Anna',
            [0.2],
            EMBED_MODEL,
            0,
            null,
            null,
            ['Anna'],
        );

        await mergeNpcs(npcId(campaignId, 'Ann'), npcId(campaignId, 'Anne Target'));

        const dossiers = getKnowledgeFragments(campaignId, EMBED_MODEL)
            .filter((fragment: any) => fragment.card_kind === 'DOSSIER_UPDATE');
        expect(dossiers.some((fragment: any) => fragment.content.includes('[[OFFICIAL RECORD: Ann]]'))).toBe(false);
        expect(dossiers.some((fragment: any) => fragment.content.includes('[[OFFICIAL RECORD: Anna]]'))).toBe(true);
    });

    test('faction merge: keeps history, members and RAG metadata, and deletes only the loser', () => {
        const suffix = `${process.pid}-${Date.now()}`;
        const sourceName = `Dame di Ferro ${suffix}`;
        const targetName = `Vergini di Ferro ${suffix}`;
        factionRepository.createFaction(campaignId, sourceName, { description: 'Bio Dame', type: 'ORGANIZATION' });
        factionRepository.createFaction(campaignId, targetName, { description: 'Bio Vergini', type: 'ORGANIZATION' });
        const source = factionRepository.findFactionByName(campaignId, sourceName)!;
        const target = factionRepository.findFactionByName(campaignId, targetName)!;

        seedNpc(campaignId, `Dama A ${suffix}`, 'A', 'Guerriera');
        seedNpc(campaignId, `Dama B ${suffix}`, 'B', 'Guerriera');
        const npcA = findNpcByName(campaignId, `Dama A ${suffix}`)!;
        const npcB = findNpcByName(campaignId, `Dama B ${suffix}`)!;
        factionRepository.addAffiliation(source.id, 'npc', npcA.id, { role: 'MEMBER', notes: 'fonte' });
        factionRepository.addAffiliation(target.id, 'npc', npcB.id, { role: 'LEADER', notes: 'target' });
        factionRepository.addFactionEvent(factionId(campaignId, sourceName),
            'sess-faction',
            'Ha protetto il palazzo',
            'ALLIANCE',
        );

        insertKnowledgeFragment(
            campaignId,
            'FACTION_UPDATE',
            `[[OFFICIAL FACTION RECORD: ${sourceName}]]\nBio Dame`,
            [0.1],
            EMBED_MODEL,
            0,
            null,
            null,
            [sourceName],
        );
        insertKnowledgeFragment(
            campaignId,
            'FACTION_UPDATE',
            `[[OFFICIAL FACTION RECORD: ${targetName}]]\nBio Vergini`,
            [0.2],
            EMBED_MODEL,
            0,
            null,
            null,
            [targetName],
        );
        insertKnowledgeFragment(
            campaignId,
            'session-faction-ref',
            `Le ${sourceName} sorvegliano la città`,
            [0.3],
            EMBED_MODEL,
            0,
            null,
            null,
            [sourceName],
            [`faction:${source.id}`],
        );

        const report = factionRepository.mergeFactionsById(
            campaignId,
            source.id,
            target.id,
            'Bio unificata',
        );
        expect(report).not.toBeNull();
        expect(report?.historyRepointed).toBe(1);
        expect(report?.affiliationsRepointed).toBe(1);
        expect(report?.ragFragmentsDeleted).toBe(1);

        expect(factionRepository.findFactionByName(campaignId, sourceName)).toBeNull();
        expect(factionRepository.findFactionByName(campaignId, targetName)?.description).toBe('Bio unificata');
        expect(factionRepository.countFactionMembers(target.id).npcs).toBe(2);
        expect(
            factionRepository.getFactionHistory(factionId(campaignId, targetName))
                .some((event) => event.description === 'Ha protetto il palazzo'),
        ).toBe(true);

        const fragments = getKnowledgeFragments(campaignId, EMBED_MODEL);
        expect(fragments.some((fragment) =>
            fragment.content.includes(`[[OFFICIAL FACTION RECORD: ${sourceName}]]`),
        )).toBe(false);
        expect(fragments.some((fragment) =>
            fragment.content.includes(`[[OFFICIAL FACTION RECORD: ${targetName}]]`),
        )).toBe(true);
        const ref = fragments.find((fragment) => fragment.session_id === 'session-faction-ref')!;
        expect(JSON.parse(ref.associated_npcs ?? '[]')).toContain(targetName);
        expect(ref.associated_entity_ids?.split(',')).toContain(`faction:${target.id}`);
        expect(ref.associated_entity_ids?.split(',')).not.toContain(`faction:${source.id}`);
    });
});

/**
 * What the loser was called.
 *
 * A merge is a person declaring that two records are one entity, and that
 * statement used to be deleted along with the row — together with any alias the
 * loser had already collected. The reconciler checks aliases before scoring
 * anything, so every discarded name was a question re-asked (and re-paid) the
 * next time the table said it out loud.
 */
describe('Merge records the absorbed name as an alias', () => {
    let campaignId: number;

    beforeAll(() => {
        initDatabase();
        campaignId = createCampaign('Test Merge Aliases', 'test-guild-merge-aliases');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { /* */ }
    });

    const aliasesOf = (table: string, id: number): string[] => {
        const row = db.prepare(`SELECT aliases FROM ${table} WHERE id = ?`).get(id) as { aliases: string | null };
        return (row?.aliases ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
    };

    test('npc merge: the survivor inherits the loser name AND the aliases the loser carried', async () => {
        seedNpc(campaignId, 'Theophile Deschamps', 'Bio T', 'Vescovo', undefined, 'sess-t');
        seedNpc(campaignId, 'Il Vescovo', 'Bio V', 'Vescovo', undefined, 'sess-v');
        npcRepository.updateNpcAliases(npcId(campaignId, 'Il Vescovo'), ['Monsignore']);

        await mergeNpcs(npcId(campaignId, 'Il Vescovo'), npcId(campaignId, 'Theophile Deschamps'));

        const survivor = findNpcByName(campaignId, 'Theophile Deschamps')!;
        const aliases = aliasesOf('npc_dossier', survivor.id);
        expect(aliases).toContain('Il Vescovo');
        expect(aliases).toContain('Monsignore');
        // The card has to be rebuilt: the RAG header now answers to two more names.
        expect((survivor as any).rag_sync_needed).toBe(1);
    });

    test('artifact merge: the absorbed name is kept on the survivor', () => {
        artifactRepository.upsertArtifact(campaignId, 'Corona di spine', 'FUNCTIONAL', 's1', { description: 'A' });
        artifactRepository.upsertArtifact(campaignId, 'Spine', 'FUNCTIONAL', 's2', { description: 'B' });

        expect(mergeArtifacts(artifactId(campaignId, 'Spine'), artifactId(campaignId, 'Corona di spine'))).toBe(true);

        const survivor = artifactRepository.findArtifactByName(campaignId, 'Corona di spine')!;
        expect(aliasesOf('artifacts', survivor.id)).toContain('Spine');
    });

    test('faction merge: the absorbed name is kept on the survivor', () => {
        factionRepository.createFaction(campaignId, 'Corte delle Ombre', { description: 'A', type: 'ORGANIZATION' });
        factionRepository.createFaction(campaignId, 'Le Ombre', { description: 'B', type: 'ORGANIZATION' });
        const source = factionRepository.findFactionByName(campaignId, 'Le Ombre')!;
        const target = factionRepository.findFactionByName(campaignId, 'Corte delle Ombre')!;

        expect(factionRepository.mergeFactionsById(campaignId, source.id, target.id)).not.toBeNull();
        expect(aliasesOf('factions', target.id)).toContain('Le Ombre');
    });

    test('a name that belongs to a player character is refused, and the merge still goes through', async () => {
        db.prepare(
            `INSERT INTO characters (user_id, campaign_id, character_name, status) VALUES (?, ?, ?, 'ACTIVE')`,
        ).run('user-piero', campaignId, 'Piero');

        seedNpc(campaignId, 'Vierre', 'Bio Vierre', 'Paladino', undefined, 'sess-vierre');
        seedNpc(campaignId, 'Piero il Falso', 'Bio doppio', 'Paladino', undefined, 'sess-falso');
        npcRepository.updateNpcAliases(npcId(campaignId, 'Piero il Falso'), ['Piero', 'Pieto']);

        await mergeNpcs(npcId(campaignId, 'Piero il Falso'), npcId(campaignId, 'Vierre'));

        const survivor = findNpcByName(campaignId, 'Vierre')!;
        const aliases = aliasesOf('npc_dossier', survivor.id);
        // An alias outranks the fuzzy player-character guard, so writing one that
        // resembles a player's name does not add noise — it switches that guard off
        // for the name. Refused at the same 0.75 the guard itself uses: `Piero`
        // exactly, `Pieto` one edit away.
        expect(aliases).not.toContain('Piero');
        expect(aliases).not.toContain('Pieto');
        expect(aliases).toContain('Piero il Falso');
        expect(findNpcByName(campaignId, 'Piero il Falso')).toBeFalsy();
    });

    test('a name another live entity already owns is refused', async () => {
        seedNpc(campaignId, 'Corvo', 'Bio corvo', 'Ladro', undefined, 'sess-corvo');
        seedNpc(campaignId, 'Corvo Nero', 'Bio nero', 'Ladro', undefined, 'sess-nero');
        seedNpc(campaignId, 'Corvo Bianco', 'Bio bianco', 'Ladro', undefined, 'sess-bianco');
        npcRepository.updateNpcAliases(npcId(campaignId, 'Corvo Nero'), ['Corvo Bianco']);

        await mergeNpcs(npcId(campaignId, 'Corvo Nero'), npcId(campaignId, 'Corvo'));

        const survivor = findNpcByName(campaignId, 'Corvo')!;
        const aliases = aliasesOf('npc_dossier', survivor.id);
        expect(aliases).toContain('Corvo Nero');
        // `Corvo Bianco` is a living dossier of its own: an alias pointing at two
        // different NPCs is worse than no alias at all.
        expect(aliases).not.toContain('Corvo Bianco');
    });

    test('renaming the survivor after a merge keeps the name it used to carry', () => {
        seedNpc(campaignId, 'Dama Pallida', 'Bio dama', 'Strega', undefined, 'sess-dama');
        const survivor = findNpcByName(campaignId, 'Dama Pallida')!;

        renameNpcAfterMerge(campaignId, survivor.id, 'Dama Pallida', 'Cassandra');

        const renamed = findNpcByName(campaignId, 'Cassandra')!;
        expect(aliasesOf('npc_dossier', renamed.id)).toContain('Dama Pallida');
    });
});

/** helper: reads npc_history directly (npcRepository.getNpcHistory is available but
 *  we keep the query local so as not to depend on the exact export). */
function npcHistory(campaignId: number, name: string): any[] {
    return db.prepare('SELECT * FROM npc_history WHERE campaign_id = ? AND lower(npc_name) = lower(?)').all(campaignId, name) as any[];
}
