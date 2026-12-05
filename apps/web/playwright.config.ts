import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3100);
const LOCAL_BASE_URL = `http://127.0.0.1:${PORT}`;
const LIVE_BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000';
const USE_EXISTING_SERVER = Boolean(process.env.E2E_BASE_URL);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }]]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.E2E_RECORD_VIDEO === '1' ? 'on' : 'retain-on-failure',
  },
  projects: [
    {
      name: 'ui-mocked',
      testDir: './e2e/mocked',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: LOCAL_BASE_URL,
      },
    },
    {
      name: 'e2e-live',
      testDir: './e2e/live',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: LIVE_BASE_URL,
      },
    },
  ],
  webServer: USE_EXISTING_SERVER
    ? undefined
    : {
        command: `pnpm exec next start -H 127.0.0.1 -p ${PORT}`,
        url: `${LOCAL_BASE_URL}/login`,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        env: {
          NEXT_PUBLIC_API_BASE_URL: `${LOCAL_BASE_URL}/api/v1`,
        },
      },
});
