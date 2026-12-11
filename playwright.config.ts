import { defineConfig } from '@playwright/test';

/**
 * E2E: real built frontend -> real backend (WS/API) -> real executor/protocol adapter
 * -> local 1.12.2 PROTOCOL SIMULATOR (not a Minecraft server) -> confirmations -> UI.
 * Uses dedicated ports so it never collides with a dev instance. Run `npm run build` first
 * (npm run test:e2e does that).
 */
const SIM = 25621, SIM_CTL = 25620, BACKEND = 8797;
/** TEST-ONLY fake skin site (authlib-injector API) + a second simulator in online mode that verifies logins there */
const YGG = 25623, SIM_ONLINE = 25625, SIM_ONLINE_CTL = 25624;
/**
 * Optional installed browser instead of Playwright's bundled Chromium, e.g. PW_CHANNEL=msedge (Windows Edge) or chrome.
 * Playwright starts it headless with a fresh temporary profile: the user's own browser windows/profile are not touched.
 */
const CHANNEL = process.env.PW_CHANNEL || undefined;
const TAG = CHANNEL ? `-${CHANNEL}` : '';
export default defineConfig({
  testDir: 'tests/e2e',
  // own folder: Playwright wipes outputDir on start (must not delete test-results/vitest-report.json)
  outputDir: `test-results/playwright-artifacts${TAG}`,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: [['list'], ['json', { outputFile: `test-results/e2e-report${TAG}.json` }]],
  use: {
    baseURL: `http://127.0.0.1:${BACKEND}`,
    channel: CHANNEL,
    viewport: { width: 1600, height: 900 },
    launchOptions: { args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: `node --import tsx scripts/fake-skin-site.ts --port ${YGG}`,
      port: YGG,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `node --import tsx src/sim/main.ts --port ${SIM_ONLINE} --control ${SIM_ONLINE_CTL} --forge --session-server http://127.0.0.1:${YGG}/api/yggdrasil/sessionserver`,
      port: SIM_ONLINE_CTL,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `node --import tsx src/sim/main.ts --port ${SIM} --control ${SIM_CTL} --forge --window-cycle 3 --smelt-ms 400`,
      port: SIM_CTL,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `node -e "require('fs').rmSync('test-results/e2e-data',{recursive:true,force:true})" && node --import tsx src/server/main.ts`,
      url: `http://127.0.0.1:${BACKEND}/api/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { MC_PORT: String(BACKEND), MC_BIND: '127.0.0.1', MC_DATA_DIR: 'test-results/e2e-data', MC_LOG_DIR: 'test-results/e2e-logs', MC_TIMEZONE: 'Asia/Shanghai', MC_BUILTIN_VANILLA: '0' },
    },
  ],
});
export const E2E_PORTS = { SIM, SIM_CTL, BACKEND, YGG, SIM_ONLINE, SIM_ONLINE_CTL };
