import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Code fences are highlighted via --hl-* tokens. Language parsers load on first use, so tests poll.
// An unknown language stays plain.

// Whether any span uses the --hl-keyword colour.
async function keywordColoured(page: import("@playwright/test").Page): Promise<boolean> {
  return page.evaluate(() => {
    const root = getComputedStyle(document.documentElement).getPropertyValue("--hl-keyword").trim();
    const probe = document.createElement("span");
    probe.style.color = root; document.body.appendChild(probe);
    const want = getComputedStyle(probe).color; probe.remove();
    const spans = Array.from(document.querySelectorAll("[data-pane=preview] .cm-content span"));
    return spans.some((s) => getComputedStyle(s).color === want && (s.textContent ?? "").trim().length > 0);
  });
}

test("code fences across languages are highlighted (dynamic load), unknown stays plain", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "hl");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  // Parsers for Rust and C++ load dynamically.
  await page.keyboard.insertText("```rust\nfn main() { let x = 42; }\n```\n");
  await expect.poll(() => keywordColoured(page), { timeout: 4000 }).toBe(true);

  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n```cpp\nint main() { return 0; }\n```\n");
  await expect.poll(() => keywordColoured(page), { timeout: 4000 }).toBe(true);

  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n```foobarlang\nsome plain text here\n```\n");
  await sleep(400);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("some plain text here");
});
