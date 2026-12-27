/**
 * The canonical header of an official RAG card.
 *
 * `ingestEntitySnapshot` replaces a card by matching its first line, and so do
 * rename, merge and delete — `reconciliation/merge.ts`, `KnowledgeRepository`,
 * `services/entityDeletion.ts`, `merge-entity.registry.ts`. Until this file
 * existed the string was typed out in each of them, which made the header a
 * contract that nothing enforced: change it in the builder and the deletes go
 * on looking for a card that is no longer written, leaving an orphan «official
 * record» in the vector store that outranks every session fragment.
 *
 * The headers are English because the prompt that reads them is English
 * (`bard/prompts.ts`); the card's *body* stays in the language the table
 * speaks. They were Italian until 2026-09-07 — `scripts/migrate-rag-card-headers.ts`
 * carries the old spellings and is the only place that should still know them.
 */

/** NPCs. Historically the unqualified card, hence the unqualified header. */
export const officialNpcHeader = (name: string) => `[[OFFICIAL RECORD: ${name}]]`;

export const officialPlaceHeader = (macro: string, micro: string) =>
    `[[OFFICIAL PLACE RECORD: ${macro} - ${micro}]]`;

export const officialArtifactHeader = (name: string) => `[[OFFICIAL ARTIFACT RECORD: ${name}]]`;

export const officialFactionHeader = (name: string) => `[[OFFICIAL FACTION RECORD: ${name}]]`;

export const officialQuestHeader = (title: string) => `[[OFFICIAL QUEST RECORD: ${title}]]`;

export const officialItemHeader = (name: string) => `[[OFFICIAL ITEM RECORD: ${name}]]`;

export const officialBestiaryHeader = (name: string) => `[[OFFICIAL BESTIARY RECORD: ${name}]]`;

export const officialCharacterHeader = (name: string) =>
    `[[OFFICIAL PLAYER CHARACTER RECORD: ${name}]]`;

/**
 * Any official header, capturing the subject.
 *
 * Deliberately loose about which kind of card it is: `reconciliation/semantic.ts`
 * needs the name out of a fragment without caring whether it is an NPC or a quest.
 */
export const OFFICIAL_HEADER_RE = /\[\[OFFICIAL[^\]:]*:\s*([^\]]+?)\s*\]\]/;
