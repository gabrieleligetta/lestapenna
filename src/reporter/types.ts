/**
 * Reporter Types
 */

export interface AggregatedCostByPhase {
    phase: string;
    models: string[];          // Every model used in this phase
    providers: Set<string>;    // Provider usati
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUSD: number;
    costEUR: number | null;
}

export interface ArchiveResult {
    /**
     * Absent for a session whose raw text has been archived and cleared from the
     * database: the file already exists on the bucket and rebuilding it from
     * empty columns would overwrite it with a page of «not available».
     */
    raw?: string;
    cleaned: string;
    summary?: string;
}
