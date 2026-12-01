import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import fixtureConfig from './playwright.config';

const frontend = path.dirname(fileURLToPath(import.meta.url));
const apiPort = Number(process.env.E2E_API_PORT || 18370);
const frontendPort = Number(process.env.E2E_FRONTEND_PORT || 15470);
const baseURL = `http://127.0.0.1:${frontendPort}`;
const neo4jUri = 'bolt://127.0.0.1:7687';
const namespace = `agent-live-${randomUUID()}`;
const scriptPath = path.join(tmpdir(), `${namespace}.json`);
const ports = { API_PORT: String(apiPort), FRONTEND_PORT: String(frontendPort) };

export function agentLiveConfig(small: boolean) {
  return defineConfig({
    ...fixtureConfig,
    testDir: './e2e-live',
    testMatch: small ? 'small.spec.ts' : 'agent-chain.spec.ts',
    metadata: { agentScriptPath: scriptPath, agentNamespace: namespace, neo4jUri },
    globalTeardown: './e2e-live/teardown.ts',
    use: { ...fixtureConfig.use, baseURL },
    webServer: [
      {
        command: `./venv/bin/uvicorn app.main:app --no-proxy-headers --host 127.0.0.1 --port ${apiPort} --workers 1 --timeout-graceful-shutdown 10`,
        cwd: path.resolve(frontend, '../backend'),
        url: `http://127.0.0.1:${apiPort}/api/v1/health`,
        reuseExistingServer: false,
        timeout: 30_000,
        env: {
          ...ports,
          APP_MODE: 'live',
          CASE_NAMESPACE: namespace,
          NEO4J_URI: neo4jUri,
          AUTH_REQUIRED: 'true',
          AUTH_COOKIE_SECURE: 'false',
          LIVE_SAMPLE_CASE_IDS: small ? '["scenario-a-nvidia"]' : '[]',
          ...(small ? {} : { AGENT_FULLTEXT_BUDGET: '0' }),
          AGENT_PROVIDER: 'scripted',
          VERITRACE_TEST_MODE: '1',
          AGENT_SCRIPT_PATH: scriptPath,
          LLM_API_KEY: 'unused',
          LLM_BASE_URL: 'http://127.0.0.1:1',
          EMBEDDING_API_KEY: 'unused',
          EMBEDDING_BASE_URL: 'http://127.0.0.1:1',
          NO_PROXY: '127.0.0.1',
        },
      },
      {
        command: `pnpm exec vite --host 127.0.0.1 --port ${frontendPort}`,
        cwd: frontend,
        url: baseURL,
        reuseExistingServer: false,
        timeout: 30_000,
        env: ports,
      },
    ],
  });
}

export default agentLiveConfig(false);
