/**
 * Manual data protection invariant: an entity marked is_manual=1
 * must not lose the flag nor the manual_description when an
 * AI update (isManual=false) arrives. See CLAUDE.md "Manual data protection".
 */
import {
    initDatabase,
    createCampaign,
    deleteCampaign
} from '../../../src/db';
import { questRepository } from '../../../src/db/repositories/QuestRepository';
import { artifactRepository } from '../../../src/db/repositories/ArtifactRepository';
import { questId, artifactId } from '../../fixtures/entities';

describe('Protezione dati manuali (is_manual)', () => {
    let campaignId: number;

    beforeAll(() => {
        campaignId = createCampaign('Test Manual Protection', 'test-guild');
    });

    afterAll(() => {
        try { deleteCampaign(campaignId); } catch { }
    });

    test('an AI upsert neither clears is_manual nor wipes manual_description (quest)', () => {
        questRepository.addQuest(campaignId, 'La Piaga di Ferro', 'sess-1', 'Descrizione manuale del DM', undefined, undefined, true);
        const manual = questRepository.getOpenQuests(campaignId).find(q => q.title === 'La Piaga di Ferro') as any;
        expect(manual.is_manual).toBe(1);

        // An "AI" update (isManual=false) on the same quest
        questRepository.addQuest(campaignId, 'La Piaga di Ferro', 'sess-2', 'Descrizione generata dalla AI', undefined, undefined, false);
        const after = questRepository.getOpenQuests(campaignId).find(q => q.title === 'La Piaga di Ferro') as any;

        expect(after.is_manual).toBe(1);
        expect(after.manual_description).toBe('Descrizione manuale del DM');
    });

    test('an AI upsert neither clears is_manual nor wipes manual_description (artifact)', () => {
        artifactRepository.upsertArtifact(campaignId, 'Spada del Vespro', 'FUNCTIONAL', 'sess-1', { description: 'Forgiata dal DM' }, true);
        artifactRepository.upsertArtifact(campaignId, 'Spada del Vespro', 'FUNCTIONAL', 'sess-2', { description: 'Riscritta dalla AI' }, false);

        const after = artifactRepository.findArtifactByName(campaignId, 'Spada del Vespro') as any;
        expect(after.is_manual).toBe(1);
        expect(after.manual_description).toBe('Forgiata dal DM');
    });

    test('the bio pipeline cannot overwrite a manual description, even called directly', () => {
        // Defence in depth: these helpers are the AI's own persistence path and take no "is this
        // manual" argument, so the invariant used to rest entirely on every caller remembering to
        // check first. One of them did not, and a DM running `$faction … sync` lost their text.
        questRepository.addQuest(campaignId, 'Il Patto di Cenere', 'sess-1', 'Scritta dal DM', undefined, undefined, true);
        questRepository.updateQuestDescription(questId(campaignId, 'Il Patto di Cenere'), 'Riscritta dalla AI');

        const quest = questRepository.getOpenQuests(campaignId).find(q => q.title === 'Il Patto di Cenere') as any;
        expect(quest.description).toBe('Scritta dal DM');

        artifactRepository.upsertArtifact(campaignId, 'Anello di Brace', 'FUNCTIONAL', 'sess-1', { description: 'Inciso dal DM' }, true);
        artifactRepository.updateArtifactDescription(artifactId(campaignId, 'Anello di Brace'), 'Riscritto dalla AI');
        expect((artifactRepository.findArtifactByName(campaignId, 'Anello di Brace') as any).description).toBe('Inciso dal DM');
    });

    test('an AI description still lands on a row nobody wrote by hand', () => {
        questRepository.addQuest(campaignId, 'La Torre Muta', 'sess-1', 'Bozza automatica', undefined, undefined, false);
        questRepository.updateQuestDescription(questId(campaignId, 'La Torre Muta'), 'Riscritta dalla AI');

        const quest = questRepository.getOpenQuests(campaignId).find(q => q.title === 'La Torre Muta') as any;
        expect(quest.description).toBe('Riscritta dalla AI');
    });
});
