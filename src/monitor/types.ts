/**
 * Monitor - Types
 */

import type { FxSource } from '../services/aiCostTransparency';

export type MonitorProvider = 'openai' | 'gemini' | 'ollama' | 'anthropic';
export type RuntimePhase = 'recording' | 'queued' | 'processing' | 'finalization' | 'other';

export interface CapacitySample {
    timestamp: number;
    role: string;
    phase: RuntimePhase;
    processCpuPercent: number;
    processRamMB: number;
    systemCpuPercent: number;
    freeRamMB: number;
    loadAverage1m: number;
    /** Derived from this sampler's own tick: blind to anything shorter than it. */
    eventLoopLagMs: number;
    /**
     * The libuv delay histogram and the loop's utilization over the window.
     *
     * The one thread that receives voice is what runs out before host CPU does,
     * and `eventLoopLagMs` above cannot see a block that does not straddle its
     * tick. These three are what a session with several guilds recording has to
     * be read on. Optional: samples written by an older build have none.
     */
    eventLoopP99Ms?: number;
    eventLoopMaxMs?: number;
    /** 0 = the loop was idle, 1 = it never stopped working. */
    eventLoopUtilization?: number;
    activeFfmpegEncoders?: number;
    activeRecordingGuilds?: number;
}

export interface CostBreakdown {
    phase: string;           // 'analyst', 'map', 'summary', 'chat', 'embeddings', 'metadata'
    provider: MonitorProvider;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;  // Per prompt caching
    costUSD: number;
    /** EUR cost frozen at session close; NULL when no reliable rate is available. */
    costEUR?: number | null;
    usdPerEur?: number | null;
    exchangeRateSource?: FxSource;
    exchangeRateDate?: string | null;
    exchangeRateFetchedAt?: number | null;
    /** $/1M token rates applied at request time (absent for local providers
     *  such as ollama, cost 0). Recorded here because monitor/costs.ts is a
     *  mutable table — a future price change must not alter the historical cost. */
    inputPricePerMillion?: number;
    outputPricePerMillion?: number;
    cachedInputPricePerMillion?: number;
    /** Where the rate came from — `unknown` is what keeps a costUSD of 0 from
     *  being read as «free» once it reaches `ai_usage_log`. */
    pricingSource?: import('../services/pricingSource').PricingSource | null;
}

export interface SessionMetrics {
    sessionId: string;
    startTime: number;
    endTime?: number;
    totalFiles: number;
    totalAudioDurationSec: number;
    transcriptionTimeMs: number;
    summarizationTimeMs: number;
    totalTokensUsed: number;
    dbStartSizeBytes?: number;
    dbEndSizeBytes?: number;
    diskUsage?: {
        totalGB: number;
        freeGB: number;
        usedPercent: number;
    };
    errors: string[];
    resourceUsage: {
        cpuSamples: number[];
        ramSamplesMB: number[];
    };
    /**
     * Same samples split by runtime role. `resourceUsage` stays for backwards
     * compatibility and aggregate reports; this field tells us whether voice
     * acquisition or background processing consumed the headroom.
     */
    resourceUsageByRole?: Record<string, {
        cpuSamples: number[];
        ramSamplesMB: number[];
    }>;
    recordingMetrics?: {
        startedAt: number;
        endedAt?: number;
        humanParticipants: number;
        maxFfmpegEncoders: number;
        maxConcurrentRecordingGuilds: number;
    };
    /** 15-second host/process samples used for capacity planning. No user IDs. */
    capacitySamples?: CapacitySample[];
    /**
     * Whether any voice arrived late, and by how much.
     *
     * The counterpart of `capacitySamples`: those say how loaded the machine
     * was, this says whether the load cost somebody audio. Read together they
     * are what a decision about one more concurrent table rests on. Built from
     * the recorder's own per-segment diagnostics, so nothing new is collected.
     */
    audioIntegrity?: import('../services/audioDiagnostics').AudioIntegritySummary | null;
    /**
     * The third leg of the same question: `capacitySamples` say how loaded the
     * machine was, `audioIntegrity` says whether that load cost somebody audio,
     * and this says what the WORKER was doing at the time — how long its ffmpeg
     * passes queued, and whether it stood down because a table was recording.
     *
     * It became worth recording when the filter chain moved out of the capture:
     * the worker went from a container that was idle most of the time to one that
     * competes for the same cores, and «it steps back» is a claim that needs an
     * instrument. Beside the CPU samples of the same minutes is the only place
     * the two can be compared.
     */
    workSlot?: ReturnType<typeof import('../services/audioDiagnostics').summarizeWorkSlot>;
    runtimePhaseTransitions?: Array<{
        timestamp: number;
        role: string;
        phase: RuntimePhase;
    }>;
    runtimeContexts?: Record<string, {
        logicalCpuCount: number;
        totalRamMB: number;
        platform: NodeJS.Platform;
        architecture: string;
        nodeVersion: string;
        configuredRecordingGuildLimit: number;
        configuredMixConcurrency: number;
        configuredUploadConcurrency: number;
    }>;
    systemHealth?: {
        minFreeRamMB: number; // Minima RAM libera osservata
        maxCpuLoad: number;   // Massimo Load Average (1min)
        /** Worst delay observed by the monitor's 5s timer. */
        maxEventLoopLagMs?: number;
    };
    whisperMetrics?: {
        avgProcessingRatio: number;  // Processing time / audio duration
        minProcessingTime: number;
        maxProcessingTime: number;
        filesPerHour: number;
    };
    queueMetrics?: {
        totalJobsProcessed: number;
        totalJobsFailed: number;
        avgWaitTimeMs: number;
        maxWaitTimeMs: number;
        retriedJobs: number;
    };
    aiMetrics?: {
        provider: MonitorProvider;
        totalRequests: number;
        avgLatencyMs: number;
        minLatencyMs: number;
        maxLatencyMs: number;
        tokensPerSecond: number;
        failedRequests: number;
    };
    costMetrics?: {
        totalCostUSD: number;
        /** NULL means the USD total could not be converted reliably. */
        totalCostEUR?: number | null;
        usdPerEur?: number | null;
        exchangeRateSource?: FxSource;
        exchangeRateDate?: string | null;
        exchangeRateFetchedAt?: number | null;
        breakdown: CostBreakdown[];
        byProvider: {
            openai: number;
            gemini: number;
            ollama: number;
            anthropic: number;
        };
    };
    storageMetrics?: {
        localFilesCreated: number;
        localFilesDeleted: number;
        totalUploadedMB: number;
        uploadSuccessRate: number;
        avgCompressionRatio: number;
    };
    performanceTrend?: {
        firstHourAvgCpu: number;
        lastHourAvgCpu: number;
        cpuDegradation: number;
        thermalThrottlingDetected: boolean;
    };
}
