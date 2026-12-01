import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_PORT = Number(process.env.E2E_API_PORT || 18000);
const FRONTEND_PORT = Number(process.env.E2E_FRONTEND_PORT || 15173);
const BASE_URL = `http://127.0.0.1:${FRONTEND_PORT}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  webServer: [
    {
      command: `./venv/bin/uvicorn app.main:app --no-proxy-headers --host 127.0.0.1 --port ${API_PORT} --workers 1 --timeout-graceful-shutdown 10`,
      cwd: path.resolve(__dirname, '../backend'),
      url: `http://127.0.0.1:${API_PORT}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        APP_MODE: 'fixture',
        API_PORT: String(API_PORT),
        FRONTEND_PORT: String(FRONTEND_PORT),
      },
    },
    {
      command: `pnpm exec vite --host 127.0.0.1 --port ${FRONTEND_PORT}`,
      cwd: __dirname,
      url: BASE_URL,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        API_PORT: String(API_PORT),
        FRONTEND_PORT: String(FRONTEND_PORT),
      },
    },
  ],
});
