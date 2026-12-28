import { defineConfig } from '@playwright/test';

const host = 'http://127.0.0.1:4173';
if (!process.env.TEST_DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to an isolated PostgreSQL database');

export default defineConfig({
  testDir: './browser-tests',
  workers: 1,
  use: { baseURL: host, trace: 'retain-on-failure' },
  webServer: {
    command: 'node server.js',
    url: `${host}/api/health`,
    env: { DATABASE_URL: process.env.TEST_DATABASE_URL, PORT: '4173', NODE_ENV: 'test', PULSE_ORIGIN: host },
    reuseExistingServer: false,
  },
});
