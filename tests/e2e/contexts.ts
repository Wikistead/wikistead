import { freemem, loadavg, totalmem } from "node:os";
import { test, type Browser, type BrowserContext, type BrowserContextOptions } from "@playwright/test";

// Opens browser contexts for specs. `browser.newContext()` contexts are not closed when a test ends, so
// leftover editor pages (collab sockets, polling, presence timers) accumulate in the worker and slow
// long runs down until they stall or run out of memory. Use `newContext(browser, opts)` and register
// `test.afterEach(closeContexts)` once per spec file. `pnpm test` rejects a bare `browser.newContext(`.
const opened: BrowserContext[] = [];

// A browser killed from outside (OOM killer, `pkill`) only shows up as "Target page, context or browser
// has been closed". When the browser disconnects during a test, log the test, the browser's age, and
// host memory/load to make the cause easier to find.
const watched = new WeakSet<Browser>();
const launchedAt = new Map<Browser, number>();

function watchBrowser(browser: Browser): void {
  if (watched.has(browser)) return;
  watched.add(browser);
  launchedAt.set(browser, Date.now());
  browser.on("disconnected", () => {
    let title = "(no test running - worker teardown)";
    try {
      title = test.info().titlePath.join(" > ");
    } catch {
      // outside a test: the worker is closing its browser on purpose
      return;
    }
    const lived = Math.round((Date.now() - (launchedAt.get(browser) ?? Date.now())) / 1000);
    const mb = (n: number) => Math.round(n / 1048576);
    console.error(
      `[e2e] browser DISCONNECTED mid-test at ${new Date().toISOString()}: "${title}"; ` +
        `browser lived ${lived}s; contexts still open in this worker: ${opened.length}; ` +
        `host free ${mb(freemem())}/${mb(totalmem())} MB, load ${loadavg().map((l) => l.toFixed(1)).join("/")}. ` +
        `If the host journal shows other Chrome processes ending in the same second, it was killed from outside.`,
    );
  });
}

export async function newContext(browser: Browser, options?: BrowserContextOptions): Promise<BrowserContext> {
  watchBrowser(browser);
  const ctx = await browser.newContext(options);
  opened.push(ctx);
  return ctx;
}

export async function closeContexts(): Promise<void> {
  await Promise.all(opened.splice(0).map((c) => c.close().catch(() => undefined)));
}
