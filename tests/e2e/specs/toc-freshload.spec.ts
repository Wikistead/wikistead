import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, publishAndWait, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Lezer parses lazily, so on a fresh load without edit mode the TOC must still list every heading
// and keep highlighting down to the bottom.

const HEADINGS = 30;

test("a freshly loaded long page has a full, working TOC", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1500, height: 800 } })).newPage();
  const id = await openScratch(page, "toc-freshload");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  let content = "";
  for (let i = 1; i <= HEADINGS; i++) content += `## Heading ${i}\n\n` + "Lorem ipsum dolor sit amet consectetur adipiscing. ".repeat(10) + "\n\n";
  await page.keyboard.insertText(content);
  await sleep(1200);
  await publishAndWait(page, id, `Heading ${HEADINGS}`);

  // reload and read without entering edit mode
  await page.reload({ waitUntil: "networkidle" });
  await sleep(2500); // headingsExtension retries extraction while the parse catches up

  const items = page.locator("nav").filter({ hasText: "Heading 1" }).first().locator("button");
  await expect(items, "the TOC lists every heading on a fresh load").toHaveCount(HEADINGS, { timeout: 8000 });

  // at the very bottom the highlight must still point at a late heading
  await page.evaluate(() => {
    const s = document.querySelector(".cm-scroller") as HTMLElement | null;
    if (s) s.scrollTop = s.scrollHeight;
  });
  await sleep(800);
  const state = await page.evaluate(() => {
    const nav = [...document.querySelectorAll("nav")].find((n) => (n.textContent || "").includes("Heading 30"));
    if (!nav) return null;
    const act = nav.querySelector("[data-active]");
    return { active: act?.textContent ?? null, visible: nav.querySelectorAll("[data-visible]").length };
  });
  expect(state, "the TOC nav exists").not.toBeNull();
  expect(state!.active, "a heading stays active at the bottom").not.toBeNull();
  const n = Number(/Heading (\d+)/.exec(state!.active ?? "")?.[1] ?? 0);
  expect(n, "the active item is a late heading").toBeGreaterThanOrEqual(HEADINGS - 3);
  expect(state!.visible, "the visible layer is non-empty at the bottom").toBeGreaterThanOrEqual(1);
});
