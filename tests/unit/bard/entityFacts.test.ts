/**
 * What a picture is allowed to know about a player character.
 *
 * The dossier read `entity_profile` alone — the appearance the analyst extracts from
 * the recordings, every trait carrying its quote. That rule is right and stays, but it
 * was being applied to two facts that were never the analyst's to find: race and class
 * are written on the sheet, by hand, by the player.
 *
 * Measured on production: a party of a minotaur monk, a gnome barbarian and a gnome
 * artificer reached the image model as three names with «the records describe nothing
 * of its appearance» beside each, because nobody at the table ever says out loud «I am
 * a minotaur». It drew three strangers — a soldier, an archer, a tinkerer — and the
 * table had had all three facts on file since session one.
 */

import { wipeDatabase } from '../../../src/db/maintenance';
import { createCampaign, characterRepository, entityProfileRepository } from '../../../src/db';
import { describeFromDossier } from '../../../src/bard/entityFacts';
import type { PersonAppearance } from '../../../src/db/types';

const GUILD = 'gilda-schede';
const KANUII = '100000000000000005';
let campaignId: number;

/**
 * A sheet as the player filled it in, and the id everything addresses it by.
 *
 * Not the player's Discord id: a player can have had several characters here,
 * and a dossier keyed on the person rather than the character would hand a dead
 * character's face to their successor.
 */
function sheet(userId: string, race: string, klass: string, name = 'Kanuii'): string {
    characterRepository.updateUserCharacter(userId, campaignId, 'character_name', name);
    characterRepository.updateUserCharacter(userId, campaignId, 'race', race);
    characterRepository.updateUserCharacter(userId, campaignId, 'class', klass);
    return characterRepository.getActiveCharacter(userId, campaignId)!.short_id!;
}

/** An appearance the analyst extracted, every trait with its quote. */
function analysed(entityType: 'character' | 'npc', key: string, traits: PersonAppearance) {
    entityProfileRepository.upsert({
        campaign_id: campaignId,
        entity_type: entityType,
        entity_key: key,
        appearance: traits,
        personality: {},
        evidence: [{ trait: 'hair.colour', quote: 'ha i capelli bianchi', source: 'transcript', session_id: '12' }],
        confidence: 'HIGH',
        provider: 'gemini',
        model: 'gemini-3.7-flash',
        isManual: false,
    } as never);
}

beforeEach(() => {
    wipeDatabase();
    campaignId = createCampaign(GUILD, 'Il Giudizio di Caelum');
});

describe('what the sheet contributes to a portrait', () => {
    it('carries race and class even when the recordings never describe the character', () => {
        const kanuii = sheet(KANUII, 'Minotauro', 'Monaco');

        // No entity_profile at all: this is the exact state three of four party members
        // were in, and the old answer was null — «the records describe nothing».
        expect(describeFromDossier(campaignId, 'character', kanuii)).toBe('Sheet: Minotauro, Monaco.');
    });

    it('puts the sheet first and the analysed traits after it', () => {
        const kanuii = sheet(KANUII, 'Minotauro', 'Monaco');
        analysed('character', kanuii, { hair: { colour: 'white' } } as PersonAppearance);

        const dossier = describeFromDossier(campaignId, 'character', kanuii)!;
        expect(dossier.startsWith('Sheet: Minotauro, Monaco.')).toBe(true);
        expect(dossier).toContain('white');
    });

    it('says what kind of person it is first, because the rest is read against it', () => {
        // «tall, brown hair» is a different person under «gnome» than under
        // «minotaur», and the card had no field for either until now.
        analysed('npc', 'fcjsp', { race: 'Minotauro', class: 'Monaco', build: 'possente' } as PersonAppearance);

        const dossier = describeFromDossier(campaignId, 'npc', 'fcjsp')!;
        expect(dossier.startsWith('Kind: Minotauro, Monaco.')).toBe(true);
        expect(dossier).toContain('possente');
    });

    it('stops repeating the sheet once the card carries it', () => {
        // The sheet line is the floor for a subject whose analysis never ran. Once the
        // analysis has recorded race and class in its own voice, saying them twice is
        // noise in a prompt where every word competes.
        const kanuii = sheet(KANUII, 'Minotauro', 'Monaco');
        analysed('character', kanuii, { race: 'Minotauro', class: 'Monaco' } as PersonAppearance);

        const dossier = describeFromDossier(campaignId, 'character', kanuii)!;
        expect(dossier).not.toContain('Sheet:');
        expect(dossier).toContain('Kind: Minotauro, Monaco.');
    });

    it('carries a habit, which is what the closed vocabulary had nowhere to put', () => {
        // A cigar between the teeth and dice in one hand are recurring and visible and
        // match no field in the list, so they were extracted, found nameless, and
        // dropped before the database. The evidence rule is untouched: a habit still
        // needs its quote, and it still has to be something a picture can show.
        analysed('npc', 'fcjsp', { habits: ['fuma il sigaro', 'gioca a dadi'] } as PersonAppearance);

        expect(describeFromDossier(campaignId, 'npc', 'fcjsp'))
            .toContain('Habitually: fuma il sigaro, gioca a dadi.');
    });

    it('leaves an NPC exactly as it was: they have no sheet to read', () => {
        analysed('npc', 'fcjsp', { hair: { colour: 'white' } } as PersonAppearance);

        const dossier = describeFromDossier(campaignId, 'npc', 'fcjsp')!;
        expect(dossier).not.toContain('Sheet:');
        expect(dossier).toContain('white');
    });

    it('still answers nothing when there is nothing: an empty sheet is not a fact', () => {
        // A campaign that never filled the fields in is left exactly where it was,
        // rather than being handed the word «Sheet» and no content.
        characterRepository.updateUserCharacter(KANUII, campaignId, 'character_name', 'Kanuii');
        const kanuii = characterRepository.getActiveCharacter(KANUII, campaignId)!.short_id!;
        expect(describeFromDossier(campaignId, 'character', kanuii)).toBeNull();
    });
});
