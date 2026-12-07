import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: 'playwright-results',
  timeout: 90000,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:3100',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1536, height: 1000 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run dev -- --port 3100',
    url: 'http://localhost:3100/api/health',
    reuseExistingServer: false,
    timeout: 120000,
    env: {
      APP_URL: 'http://localhost:3100',
      RUNTIME_MODE: 'local',
      DATA_DIR: './data/e2e-' + Date.now(),
      FAL_KEY: '',
      VIDEO_PROVIDER: 'fal',
      ZOMIO_API_KEY: '',
      NEXT_DIST_DIR: '.next-e2e',
      ENABLE_PAID_GENERATION: 'false',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  },
});
