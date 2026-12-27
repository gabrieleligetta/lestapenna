/** Operational defaults, overridden by the operator without editing domain code. */
function positiveInteger(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export const resourcePolicy = {
    checkIntervalMs: positiveInteger('RESOURCE_CHECK_INTERVAL_MS', 15_000),
    reminderIntervalMs: positiveInteger('RESOURCE_REMINDER_INTERVAL_MS', 24 * 60 * 60_000),
    leaseMs: positiveInteger('RESOURCE_OPERATION_LEASE_MS', 5 * 60_000),
    verificationTimeoutMs: positiveInteger('RESOURCE_VERIFICATION_TIMEOUT_MS', 30 * 60_000),
    transientFailureWindowMs: positiveInteger('RESOURCE_FAILURE_WINDOW_MS', 5 * 60_000),
    transientFailureThreshold: positiveInteger('RESOURCE_FAILURE_THRESHOLD', 3),
    spoolMinimumBytes: positiveInteger('RECORDING_SPOOL_MIN_FREE_BYTES', 5 * 1024 ** 3),
};
