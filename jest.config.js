/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    testMatch: ['**/*.test.ts'],
    moduleFileExtensions: ['ts', 'js', 'json'],
    setupFiles: ['./tests/setup.ts'],
    // The suite's temp files (a SQLite database per suite, each with its WAL)
    // are swept at both ends of the run; see tests/tempSweep.ts.
    globalSetup: './tests/tempSweep.ts',
    globalTeardown: './tests/tempSweep.ts',
    maxWorkers: 2,
    // Two long-lived workers through 311 suites grow to the ~2 GB heap of a CI
    // runner and die mid-suite (a different one each run). A worker past 1 GB
    // after a file is restarted instead.
    workerIdleMemoryLimit: '1GB',
    /**
     * The run ends when the assertions do.
     *
     * Something in the suite keeps the process alive after the last test —
     * `npx jest tests/unit/saas/auth.test.ts` finishes 11 green and then sits
     * there — and it is not a handle Jest can name: `--detectOpenHandles`
     * reports none, which points at a ref'd timer or a native binding rather
     * than a socket somebody forgot to close. Chasing it across 187 suites is
     * its own job; leaving `npm test` hanging on every developer and every CI
     * run until a timeout kills it is not the way to pay for that job.
     *
     * Jest force-exits **after** the run completes, so this hides a leak, never
     * a failure: a suite that has not finished still has not finished.
     *
     * ponytail: masks a leak with no known source. Remove it the day
     * `--detectOpenHandles` names one, and fix that instead.
     */
    forceExit: true,
    transform: {
        '^.+\\.ts$': ['ts-jest', {
            tsconfig: {
                types: ['node', 'jest'],
                rootDir: '.',
                // Production sources are checked by the build. Test modules
                // deliberately keep imports used only through Jest mocks.
                noUnusedLocals: false,
            },
        }],
    },
};
