import { InventoryCategory } from '../db/types';

/**
 * Keyword-based guess, checked in this order (first match wins) so that more
 * specific buckets (e.g. QUEST_ITEM) don't get shadowed by generic material
 * words. No AI call: inventory items are created in bulk during ingestion and
 * a per-item LLM classification would multiply request volume for little gain
 * (see src/bard/sync/inventory.ts for the same cost tradeoff on RAG sync).
 */
const CATEGORY_KEYWORDS: Array<[InventoryCategory, RegExp]> = [
    [
        'QUEST_ITEM',
        /\b(sigill[oi]|medaglion[ei]|amuleto della missione|frammento della|diario di|mappa del tesoro|chiave del|reliquia della missione)\b/i,
    ],
    [
        'WEAPON',
        /\b(spad[ae]|spadone|ascia|asce|arco|balestr[ae]|pugnal[ei]|stiletto|mazz[ae]|lanci[ae]|martell[oi]|frust[ae]|katana|scimitarr[ae]|alabard[ae]|coltell[oi]|sword|axe|bow|crossbow|dagger|mace|spear|hammer|whip|blade)\b/i,
    ],
    [
        'ARMOR',
        /\b(armatur[ae]|corazz[ae]|scud[oi]|elm[oi]|gambali|cotta di maglia|maglia di ferro|corpetto|mantell[oi]|guanti da combattimento|stivali di ferro|armor|armour|shield|helmet|breastplate|gauntlets|cloak)\b/i,
    ],
    [
        'CONSUMABLE',
        /\b(pozion[ei]|elisir|antidoto|veleno|unguent[oi]|pillol[ae]|rimedi[oi]|razion[ei] di cibo|cibo|pane|acqua potabile|pergamen[ae]|potion|elixir|poison|antidote|ration|scroll|salve)\b/i,
    ],
    [
        'TOOL',
        /\b(cord[ae]|torci[ae]|kit di|grimaldell[oi]|lanterna|zain[oi]|attrezzi|strumenti da|chiavi inglesi|rope|torch|lockpick|lantern|toolkit|piccone|vanga)\b/i,
    ],
    [
        'TREASURE',
        /\b(gemm[ae]|gioiell[oi]|monet[ae]|monete d'oro|oro puro|argento puro|tesoro|collan[ae]|anell[oi]|corona|diadema|gem|jewel|coin|gold coin|treasure|necklace|ring|crown)\b/i,
    ],
    [
        'MATERIAL',
        /\b(minerale|pell[ei] grezz[ae]|legno grezzo|ferro grezzo|cristall[oi] grezz[oi]|erba|componente|materiale grezzo|ore|hide|raw wood|raw iron|crystal shard|herb|component)\b/i,
    ],
];

/** Guesses an inventory category from the item name/description; falls back to 'OTHER'. */
export function guessInventoryCategory(itemName: string, description?: string | null): InventoryCategory {
    const haystack = `${itemName} ${description ?? ''}`;
    for (const [category, pattern] of CATEGORY_KEYWORDS) {
        if (pattern.test(haystack)) return category;
    }
    return 'OTHER';
}

/**
 * A pile of coins is a QUANTITY, not an identity — and the extraction names it by its amount.
 *
 * Production holds three separate rows for one purse: `40 mo` (40), `50 mo` (50) and `600 mo`
 * (600). The accumulation mechanism is not broken — `Pozione di Cura Maggiore` sits at 9 because
 * its name is stable and the exact match fires every time. Currency never matches itself, because
 * the amount is inside `item_name`, so every haul opens a new row.
 *
 * Asking the model to sort it out is the wrong tool twice over. `AI_CONFIRM_SAME_ITEM_PROMPT`
 * teaches the opposite lesson by example — *"Sword +1" ≠ "Sword +2"* — which for a coin reads as
 * "different number, different item", and it is right about swords. The distinction that matters
 * is fungible versus individuated, and it can be decided from the name alone, for free.
 *
 * So: `40 mo` → `{ name: "Monete d'oro", quantity: 40 }`, after which the existing exact match and
 * `addLoot` do the accumulating they already do for berries and potions.
 *
 * The unit names its own language, so nothing needs the campaign locale to read it.
 * ponytail: Italian and English only, the two the campaign data and the prompts use. Anything else
 * falls through unchanged and keeps today's behaviour rather than guessing at an abbreviation.
 */
const CURRENCY_UNITS: Array<[RegExp, string]> = [
    [/^(?:mo|monete?\s+d['’‘]oro|pezzi?\s+d['’‘]oro)$/i, "Monete d'oro"],
    [/^(?:ma|monete?\s+d['’‘]argento|pezzi?\s+d['’‘]argento)$/i, "Monete d'argento"],
    [/^(?:mr|monete?\s+di\s+rame|pezzi?\s+di\s+rame)$/i, 'Monete di rame'],
    [/^(?:mp|monete?\s+di\s+platino)$/i, 'Monete di platino'],
    [/^(?:me|monete?\s+di\s+elettro)$/i, 'Monete di elettro'],
    [/^(?:gp|gold\s+(?:pieces?|coins?))$/i, 'Gold pieces'],
    [/^(?:sp|silver\s+(?:pieces?|coins?))$/i, 'Silver pieces'],
    [/^(?:cp|copper\s+(?:pieces?|coins?))$/i, 'Copper pieces'],
    [/^(?:pp|platinum\s+(?:pieces?|coins?))$/i, 'Platinum pieces'],
    [/^(?:ep|electrum\s+(?:pieces?|coins?))$/i, 'Electrum pieces'],
];

/** `40 mo` → the canonical purse and its amount. Null for anything that is not a bare pile of coins. */
export function parseCurrencyItem(itemName: string): { name: string; quantity: number } | null {
    // Everything after the amount is the unit, whatever apostrophe or accent it is spelled with.
    const m = itemName.trim().match(/^(\d[\d.,\s']*?)\s*(\D+)$/);
    if (!m) return null;
    // Thousands separators only: coins do not come in halves, so stripping them cannot lose a value.
    const quantity = Number(m[1].replace(/[.,\s']/g, ''));
    if (!Number.isFinite(quantity) || quantity <= 0) return null;
    const unit = m[2].trim();
    for (const [pattern, canonical] of CURRENCY_UNITS) {
        if (pattern.test(unit)) return { name: canonical, quantity };
    }
    return null;
}
