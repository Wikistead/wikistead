import { chromium } from "@playwright/test";

// Warm the Vite dev servers once, so the first spec does not spend its test budget on dependency
// pre-bundling. Throws if a server cannot serve its root in time.
export async function warmWebServers(origins: string[], { budgetMs = 240_000 } = {}) {
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-sandbox"] });
  try {
    for (const origin of origins) {
      const started = Date.now();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        // `load` waits for the entry module graph, which Vite holds until the optimizer finishes.
        await page.goto(`${origin}/`, { waitUntil: "load", timeout: budgetMs });
        // React has mounted
        await page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0, null, {
          timeout: budgetMs,
        });
        // Best effort for lazy route chunks. The real-auth login screen never goes network-idle, so a
        // timeout here is ignored.
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      } catch (err) {
        throw new Error(
          `[e2e] warming ${origin} failed after ${Date.now() - started} ms: ${(err as Error).message}`,
        );
      } finally {
        await context.close();
      }
      console.log(`[e2e] warmed ${origin} in ${Date.now() - started} ms`);
    }
  } finally {
    await browser.close();
  }
}
