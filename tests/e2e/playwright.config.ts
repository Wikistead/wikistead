import { defineConfig } from "@playwright/test";
// @ts-expect-error: repo-root JS helper, no types
import { e2ePorts } from "../../scripts/test-stack-ports.mjs";

// E2E runs against the isolated e2e middleware (docker-compose.e2e.yml, started by `pnpm setup:e2e`).
// Playwright starts the app processes via webServer, pointed at that middleware through .env.e2e(.local).
//
// Connection env comes from .env.e2e.local (written by `setup:e2e`). Listen ports, proxy targets, and
// baseURL come from the port map below.
const P = e2ePorts();
const REPO = new URL("../../", import.meta.url).pathname;

const ENV_FILES = "--env-file=.env.e2e --env-file=.env.e2e.local";
const HOST = "dev.localhost";

// The server process Playwright starts.
let SERVER_ENTRY = `${REPO}apps/server/src/index.ts`;

export default defineConfig({
  testDir: "./specs",
  fullyParallel: false, // shared collab doc / fixtures => run serially
  workers: 1,
  timeout: 60_000,
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts", // fail a run that broke the shared demo FGA fixture
  reporter: [
    ["list"],
  ],
  use: {
    // Same-origin: the browser only talks to the web origin, and Vite proxies /api and /collab.
    // dev.localhost (not localhost) so the API resolves slug "dev".
    baseURL: `http://${HOST}:${P.web}`,
    channel: "chrome", // system Chrome, no browser download
    headless: true,
    launchOptions: { args: ["--no-sandbox"] },
    trace: "off",
  },
  webServer: [
    {
      // --conditions=source resolves package exports that declare a `source` condition to their TS, so
      // no dist build is needed. SERVER_PORT comes from .env.e2e.local.
      command: `npx tsx --conditions=source ${ENV_FILES} ${SERVER_ENTRY}`,
      cwd: REPO,
      url: `http://localhost:${P.server}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        // Platform IdP (login fallback and invite sign-in): the fixed-port issuer from globalSetup.
        // Tenant subdomains point at the real-auth web so SSO is exercised in a real browser.
        PLATFORM_OIDC_ISSUER: `http://127.0.0.1:${P.issuer}`,
        PLATFORM_OIDC_CLIENT_ID: "e2e-client",
        PLATFORM_OIDC_REDIRECT_URI: `http://${HOST}:${P.webReal}/auth/callback`,
        WKS_TENANT_URL_TEMPLATE: `http://{slug}.localhost:${P.webReal}`,
      },
    },
    {
      command: `npx tsx ${ENV_FILES} apps/collab/src/index.ts`,
      cwd: REPO,
      url: `http://localhost:${P.collab}/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `npx vite --port ${P.web} --strictPort`,
      cwd: `${REPO}apps/web`,
      url: `http://localhost:${P.web}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        WEB_PORT: String(P.web),
        // Relative URLs go through the Vite proxy. The dev-token bypass comes from .env.development.
        // login.spec and invite.spec cover the real OIDC paths.
        VITE_API_URL: "/api",
        VITE_COLLAB_URL: "/collab",
        API_PROXY_TARGET: `http://localhost:${P.server}`,
        COLLAB_PROXY_TARGET: `http://localhost:${P.collab}`,
      },
    },
    {
      // Real-auth web (no dev-token), for specs that drive the real sign-in flow.
      // --mode realauth loads .env.realauth (VITE_DEV_TOKEN empty).
      command: `npx vite --port ${P.webReal} --strictPort --mode realauth`,
      cwd: `${REPO}apps/web`,
      url: `http://localhost:${P.webReal}`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        WEB_PORT: String(P.webReal),
        // Separate optimizer cache, so it does not replace the dev-token server's deps dir.
        WKS_VITE_CACHE_DIR: "node_modules/.vite-realauth",
        VITE_API_URL: "/api",
        VITE_COLLAB_URL: "/collab",
        API_PROXY_TARGET: `http://localhost:${P.server}`,
        COLLAB_PROXY_TARGET: `http://localhost:${P.collab}`,
      },
    },
  ],
});
