const SIGNIFICANT_WORD_MIN_LENGTH = 4;
const NEAR_DUPLICATE_JACCARD_THRESHOLD = 0.55;

function significantWords(text: string): Set<string> {
    return new Set(
        text
            .toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '')
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter(word => word.length >= SIGNIFICANT_WORD_MIN_LENGTH)
    );
}

/** Cheap word-overlap check for replayed background history. */
export function isNearDuplicateOfExistingHistory(
    text: string,
    existingRows: Array<{ description?: string }>,
): boolean {
    const words = significantWords(text);
    if (words.size === 0) return false;
    for (const row of existingRows) {
        if (!row.description) continue;
        const otherWords = significantWords(row.description);
        if (otherWords.size === 0) continue;
        let intersection = 0;
        for (const word of words) if (otherWords.has(word)) intersection++;
        const union = words.size + otherWords.size - intersection;
        if (union > 0 && intersection / union >= NEAR_DUPLICATE_JACCARD_THRESHOLD) return true;
    }
    return false;
}
