import { Locale, MessageKey, t } from '../i18n';

export const ALIGNMENT_THRESHOLDS = {
    GOOD: 25,
    EVIL: -25,
    LAWFUL: 25,
    CHAOTIC: -25
};

export type MoralAlignment = 'GOOD' | 'NEUTRAL' | 'EVIL';
export type EthicalAlignment = 'LAWFUL' | 'NEUTRAL' | 'CHAOTIC';

export function clampAlignmentScore(score: number): number {
    return Math.max(-100, Math.min(100, score));
}

/** An event's moral/ethical weight as the models are asked for it: an integer in -10..10, 0 when absent. */
export function clampEventWeight(value: unknown): number {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.max(-10, Math.min(10, n)) : 0;
}

/**
 * How many weight points it takes to approach the ±100 ceiling: the calibration knob of
 * computeAggregatedAlignmentScore. The higher it is, the more choices a score needs to
 * reach a threshold. At 15 a lone ±4 crosses ±25, a lone ±3 does not, and a sum of ±22
 * reads ±90.
 */
export const ALIGNMENT_SATURATION = 15;

/**
 * The alignment of an INDIVIDUAL — a PC or an NPC: the sum of the event weights under
 * a soft ceiling, `100 · tanh(Σ / ALIGNMENT_SATURATION)`. Groups (factions, the party)
 * average instead: computeGroupAlignmentScore.
 *
 * **A sum, not an average — a decision, not an oversight.** The games that track this
 * (KOTOR, Neverwinter Nights, Fallout's karma, Pillars of Eternity's dispositions) all
 * accumulate points per act, and AD&D 2e changes an alignment when acts contradict it
 * consistently over several sessions. The average this replaced had the flaw that
 * matters: a small good deed lowered a character who had done great ones, and
 * consistency counted for nothing — on production an NPC with seven good acts and no
 * bad one read NEUTRAL. With a sum every good act raises the score and every bad act
 * lowers it. tanh keeps it within ±100 and makes each act count less near the ceiling.
 *
 * **Zeros count for nothing, on purpose; do not "fix" it.** A 0 means the event carried
 * no moral or ethical choice (a fight won, a wound, a vision): it says nothing about who
 * the character is, so it must not pull the score toward neutral. In a sum that holds by
 * construction. The other side of it is that an event without a choice MUST be weighted
 * 0 at the source (the Analyst's calibration in bard/prompts.ts), or filler weights pile
 * up into the score.
 *
 * ponytail: every act weighs the same whenever it happened, so a long history has inertia —
 * at Σ 22 (score 90) one -10 atrocity only brings the score to 66. If a late turn must show
 * sooner, weigh recent sessions more (decay per session, never per wall-clock time).
 */
export function computeAggregatedAlignmentScore(weights: number[]): number {
    const sum = weights.reduce((a, b) => a + b, 0);
    return clampAlignmentScore(Math.round(100 * Math.tanh(sum / ALIGNMENT_SATURATION)));
}

/**
 * The alignment of a GROUP — a faction, the party — as the average of its nonzero
 * weights × 10, clamped to -100..100. A group is not a person: its score is the
 * typical conduct of its members and of its acts as a body, not their accumulation.
 * A sum would push every faction to ±100 just for having many members (on production
 * the party went from 37 to 100 and an eight-member empire from 23 to 83). Group
 * alignment elsewhere works the same way: Pathfinder's kingdom alignment is "the
 * majority outlook of its people", Stellaris weighs an ethic by the share of pops
 * following it, D&D's is the organization's ethos. Zeros count for nothing here too.
 */
export function computeGroupAlignmentScore(weights: number[]): number {
    const nonzero = weights.filter(w => w !== 0);
    if (nonzero.length === 0) return 0;
    const avg = nonzero.reduce((a, b) => a + b, 0) / nonzero.length;
    return clampAlignmentScore(Math.round(avg * 10));
}

export function getMoralAlignment(score: number): MoralAlignment {
    if (score >= ALIGNMENT_THRESHOLDS.GOOD) return 'GOOD';
    if (score <= ALIGNMENT_THRESHOLDS.EVIL) return 'EVIL';
    return 'NEUTRAL';
}

export function getEthicalAlignment(score: number): EthicalAlignment {
    if (score >= ALIGNMENT_THRESHOLDS.LAWFUL) return 'LAWFUL';
    if (score <= ALIGNMENT_THRESHOLDS.CHAOTIC) return 'CHAOTIC';
    return 'NEUTRAL';
}

/**
 * The weight that stands for a stored alignment label on its own. Only factions are
 * seeded, and they average (computeGroupAlignmentScore): ±3 averages to ±30, just
 * past the ±25 threshold, so a lone starting label reads back as itself and the first
 * real action on the same axis already moves it.
 */
export const LABEL_SEED_WEIGHT = 3;

export function alignmentWeightForLabel(label: string | null | undefined): number {
    switch (label?.trim().toUpperCase()) {
        case 'GOOD':
        case 'LAWFUL':
            return LABEL_SEED_WEIGHT;
        case 'EVIL':
        case 'CHAOTIC':
            return -LABEL_SEED_WEIGHT;
        default:
            return 0;
    }
}

const ALIGNMENT_LABEL_KEYS: Record<`${EthicalAlignment}_${MoralAlignment}`, MessageKey> = {
    LAWFUL_GOOD: 'align.LAWFUL_GOOD',
    NEUTRAL_GOOD: 'align.NEUTRAL_GOOD',
    CHAOTIC_GOOD: 'align.CHAOTIC_GOOD',
    LAWFUL_NEUTRAL: 'align.LAWFUL_NEUTRAL',
    NEUTRAL_NEUTRAL: 'align.NEUTRAL_NEUTRAL',
    CHAOTIC_NEUTRAL: 'align.CHAOTIC_NEUTRAL',
    LAWFUL_EVIL: 'align.LAWFUL_EVIL',
    NEUTRAL_EVIL: 'align.NEUTRAL_EVIL',
    CHAOTIC_EVIL: 'align.CHAOTIC_EVIL',
};

export function getStoredAlignmentLabel(locale: Locale, moral: string, ethical: string): string {
    const key = `${ethical}_${moral}` as keyof typeof ALIGNMENT_LABEL_KEYS;
    const messageKey = ALIGNMENT_LABEL_KEYS[key];
    return messageKey ? t(locale, messageKey) : `${ethical} ${moral}`.replace(/_/g, ' ');
}

// =============================================
// REPUTATION (Score-based label derivation)
// =============================================

export const REPUTATION_THRESHOLDS = {
    ALLEATO: 50,
    AMICHEVOLE: 25,
    CORDIALE: 10,
    FREDDO: -10,
    DIFFIDENTE: -25,
    OSTILE: -50
};

export type ReputationLevel = 'HOSTILE' | 'DISTRUSTFUL' | 'COLD' | 'NEUTRAL' | 'CORDIAL' | 'FRIENDLY' | 'ALLIED';

export function getReputationLabel(score: number): ReputationLevel {
    if (score <= REPUTATION_THRESHOLDS.OSTILE) return 'HOSTILE';
    if (score <= REPUTATION_THRESHOLDS.DIFFIDENTE) return 'DISTRUSTFUL';
    if (score <= REPUTATION_THRESHOLDS.FREDDO) return 'COLD';
    if (score >= REPUTATION_THRESHOLDS.ALLEATO) return 'ALLIED';
    if (score >= REPUTATION_THRESHOLDS.AMICHEVOLE) return 'FRIENDLY';
    if (score >= REPUTATION_THRESHOLDS.CORDIALE) return 'CORDIAL';
    return 'NEUTRAL';
}

/**
 * Returns the score threshold for a given reputation label.
 * Used when DM manually sets a label to sync the numeric score.
 */
export function getReputationScoreForLabel(label: ReputationLevel): number {
    switch (label) {
        case 'HOSTILE': return REPUTATION_THRESHOLDS.OSTILE;
        case 'DISTRUSTFUL': return REPUTATION_THRESHOLDS.DIFFIDENTE;
        case 'COLD': return REPUTATION_THRESHOLDS.FREDDO;
        case 'CORDIAL': return REPUTATION_THRESHOLDS.CORDIALE;
        case 'FRIENDLY': return REPUTATION_THRESHOLDS.AMICHEVOLE;
        case 'ALLIED': return REPUTATION_THRESHOLDS.ALLEATO;
        default: return 0; // NEUTRAL
    }
}

// =============================================
// ALIGNMENT SPECTRUM VISUALIZATION
// =============================================

/**
 * Role priority for merge conflict resolution.
 * Higher value = higher priority role is kept.
 */
export const ROLE_PRIORITY: Record<string, number> = {
    'LEADER': 6,
    'HQ': 5,
    'MEMBER': 4,
    'CONTROLLED': 3,
    'ALLY': 2,
    'PRESENCE': 1,
    'ENEMY': 0,
    'HOSTILE': 0,
    'PRISONER': 0
};
