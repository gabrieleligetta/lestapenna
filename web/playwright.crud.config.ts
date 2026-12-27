import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
    testDir: './e2e',
    testMatch: 'crud-rag.spec.ts',
    outputDir: 'test-results',
    workers: 1,
    reporter: [['list'], ['html', { open: 'never' }]],
    use: { baseURL: 'http://127.0.0.1:4173', locale: 'en-US', trace: 'on-first-retry' },
    projects: [{ name: 'desktop-chromium', use: devices['Desktop Chrome'] }],
    webServer: [
        {
            command: 'cd .. && ./node_modules/.bin/ts-node tests/playwrightCrudApi.ts',
            url: 'http://127.0.0.1:4174/health',
            reuseExistingServer: false,
            timeout: 120_000,
        },
        {
            command: 'npm run dev -- --host 127.0.0.1 --port 4173 --strictPort',
            url: 'http://127.0.0.1:4173/app/',
            reuseExistingServer: false,
            timeout: 120_000,
            env: { VITE_BACKEND_URL: 'http://127.0.0.1:4174' },
        },
    ],
});
