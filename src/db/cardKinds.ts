/**
 * What an official card in the memory is about.
 *
 * Until migration 1001 the kind was written into `knowledge_fragments.session_id`, where a
 * session id belongs — 215 of 728 rows on production — so that column could not reference
 * `sessions`. The kind now has its own column, `card_kind`, and a card belongs to no session.
 *
 * Callers still hand a kind where a session id goes (`insertKnowledgeFragment(campaignId,
 * 'DOSSIER_UPDATE', …)`): the repository routes it to the right column with `isCardKind`.
 */
export const CARD_KINDS = [
    'DOSSIER_UPDATE',
    'ATLAS_UPDATE',
    'ARTIFACT_UPDATE',
    'INVENTORY_UPDATE',
    'BESTIARY_UPDATE',
    'FACTION_UPDATE',
    'QUEST_UPDATE',
    'CHARACTER_UPDATE',
    // A world event that belongs to no session (`bard/sync/timeline.ts`).
    'MANUAL_ENTRY',
] as const;

export type CardKind = typeof CARD_KINDS[number];

const KINDS = new Set<string>(CARD_KINDS);

export function isCardKind(value: unknown): value is CardKind {
    return typeof value === 'string' && KINDS.has(value);
}

/** The two columns a "session id or card kind" value is written to. */
export function scopeColumns(value: string | null | undefined): { session_id: string | null; card_kind: CardKind | null } {
    if (isCardKind(value)) return { session_id: null, card_kind: value };
    return { session_id: value || null, card_kind: null };
}
