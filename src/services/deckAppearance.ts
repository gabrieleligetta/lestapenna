import { configRepository } from '../db/repositories/ConfigRepository';

/**
 * How a server's deck is printed, when the table has said.
 *
 * Every field is optional and `null` means «you choose»: the site draws the
 * symbol, the ground and the metal from the server's id, which is what every
 * deck looked like before this existed and what a new server still looks like.
 * Storing a choice only when one is made is also what makes «automatic» a real
 * option rather than a value someone has to guess back.
 *
 * It lives in the key/value `config` table under the guild's prefix, next to
 * the language and the rest of the per-server settings — a deck's appearance is
 * not worth three columns and a migration.
 */

export const DECK_MOTIFS = ['sun', 'moon', 'star'] as const;
export const DECK_METALS = ['gold', 'silver'] as const;
/** How many grounds the site can print on; mirrors `TAROT_GROUNDS` in the web app. */
export const DECK_GROUNDS = 6;

export type DeckMotif = (typeof DECK_MOTIFS)[number];
export type DeckMetal = (typeof DECK_METALS)[number];

export interface DeckAppearance {
    motif: DeckMotif | null;
    ground: number | null;
    metal: DeckMetal | null;
}

const MOTIF_KEY = 'deck_motif';
const GROUND_KEY = 'deck_ground';
const METAL_KEY = 'deck_metal';

function readMotif(guildId: string): DeckMotif | null {
    const stored = configRepository.getGuildConfig(guildId, MOTIF_KEY);
    return DECK_MOTIFS.includes(stored as DeckMotif) ? (stored as DeckMotif) : null;
}

function readMetal(guildId: string): DeckMetal | null {
    const stored = configRepository.getGuildConfig(guildId, METAL_KEY);
    return DECK_METALS.includes(stored as DeckMetal) ? (stored as DeckMetal) : null;
}

function readGround(guildId: string): number | null {
    const stored = configRepository.getGuildConfig(guildId, GROUND_KEY);
    // The empty string is how «automatic» is written back over a choice, and
    // `Number('')` is 0 — which is a real ground, and would have made clearing
    // the setting look like picking the first colour.
    if (stored === null || stored === '') return null;
    const ground = Number(stored);
    return Number.isInteger(ground) && ground >= 0 && ground < DECK_GROUNDS ? ground : null;
}

/** What this server's deck looks like, as far as anyone has said. */
export function getDeckAppearance(guildId: string): DeckAppearance {
    return {
        motif: readMotif(guildId),
        ground: readGround(guildId),
        metal: readMetal(guildId),
    };
}

/**
 * Records a choice, or takes one back.
 *
 * A field left out of `patch` is not touched; a field set to `null` returns
 * that part of the deck to being drawn from the id. Both are wanted: the page
 * saves one control at a time, and «automatic» has to be reachable again after
 * somebody has chosen.
 */
export function setDeckAppearance(guildId: string, patch: Partial<DeckAppearance>): DeckAppearance {
    if (patch.motif !== undefined) {
        configRepository.setGuildConfig(guildId, MOTIF_KEY, patch.motif ?? '');
    }
    if (patch.metal !== undefined) {
        configRepository.setGuildConfig(guildId, METAL_KEY, patch.metal ?? '');
    }
    if (patch.ground !== undefined) {
        configRepository.setGuildConfig(guildId, GROUND_KEY, patch.ground === null ? '' : String(patch.ground));
    }
    return getDeckAppearance(guildId);
}

export function isDeckMotif(value: unknown): value is DeckMotif {
    return DECK_MOTIFS.includes(value as DeckMotif);
}

export function isDeckMetal(value: unknown): value is DeckMetal {
    return DECK_METALS.includes(value as DeckMetal);
}

/** A ground the site knows how to print: one of the six, or nothing at all. */
export function isDeckGround(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) < DECK_GROUNDS;
}
