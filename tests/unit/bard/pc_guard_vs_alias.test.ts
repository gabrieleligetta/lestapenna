/**
 * When a player's name and an NPC's alias look alike.
 *
 * Real campaign, found by benching the batch reconciler against the production snapshot: the NPC
 * `Vierre` carries the aliases `Pierre` and `Pier`, and the table plays a character called `Piero`.
 * `Pier` versus `Piero` is one edit out of five characters — a similarity of 0.8, over the PC
 * guard's 0.75 — so the guard, which runs before everything else, swallowed every mention of
 * `Pier` as a player and it never reached the roster the Analyst reads.
 *
 * The guard is right to exist and right to be first: writing a player character into the world as
 * an NPC is the worse failure. But an alias is a fact someone wrote down, and a fuzzy resemblance
 * is a guess. Certainty wins.
 */
import { isPlayerCharacter, type EntityIndex } from '../../../src/bard/reconciliation/entityIndex';

function indexWith(playerCharacters: string[], aliases: string[]): EntityIndex {
    return {
        npcs: new Map(), locations: new Map(), factions: new Map(), artifacts: new Map(),
        items: new Map(), quests: new Map(), monsters: new Map(),
        playerCharacters: new Set(playerCharacters),
        aliases: new Set(aliases),
        aliasOwners: new Map(),
        campaignId: 0,
        trigramIndex: new Map(),
    };
}

describe('The player-character guard against a registered alias', () => {
    const real = () => indexWith(['sephirot', 'tommy', 'kanuii', 'piero', 'dm'], ['pierre', 'pier']);

    it('lets a registered alias through instead of reading it as a player', () => {
        // The case itself: `Pier` is the paladin, not the player `Piero`.
        expect(isPlayerCharacter(real(), 'Pier')).toBe(false);
        expect(isPlayerCharacter(real(), 'Pierre')).toBe(false);
    });

    it('still stops the player it is there to protect', () => {
        for (const pc of ['Piero', 'piero', 'Sephirot', 'Kanuii', 'Tommy']) {
            expect([pc, isPlayerCharacter(real(), pc)]).toEqual([pc, true]);
        }
    });

    it('keeps catching a mistranscribed player name, which is why it matches loosely', () => {
        // No alias claims these, so the fuzzy guard is still the only thing standing between a
        // player character and being written into the world as an NPC.
        expect(isPlayerCharacter(real(), 'Kanui')).toBe(true);
        expect(isPlayerCharacter(real(), 'Sephirott')).toBe(true);
    });

    it('gives an exact player name precedence over an alias claiming it', () => {
        // If the two collide exactly, the player wins: the guard's whole purpose.
        const collided = indexWith(['piero'], ['piero']);
        expect(isPlayerCharacter(collided, 'Piero')).toBe(true);
    });

    it('leaves an unrelated name to the rest of the pipeline', () => {
        expect(isPlayerCharacter(real(), 'Theophile Deschamps')).toBe(false);
        expect(isPlayerCharacter(real(), 'Cassandra')).toBe(false);
    });
});
