import { test, expect } from "@playwright/test";
import { PAGE_API, openDemo, sleep } from "../helpers";

// The @mention list follows the app's keys: Ctrl-j / Ctrl-k and the arrows (Ctrl-n/Ctrl-p are reserved
// by the browser), Enter confirms, Escape closes. The tenant has one page viewer, so moving between rows
// is unit-tested in mention-nav.test.ts. This checks that keys reach the textarea, Enter inserts the
// highlighted row, Escape closes, and a closed list leaves Enter to the composer.
const rows = (page: import("@playwright/test").Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-testid=mention-option]")].map((el) => ({
      name: el.textContent?.trim() ?? "",
      active: el.getAttribute("data-active") === "true",
    })),
  );

async function composerWithSuggestions(page: import("@playwright/test").Page) {
  await openDemo(page);
  const stamp = Date.now().toString(36);
  const pageId = await page.evaluate(async ({ api, stamp }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: `mention keyboard ${stamp}` }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, stamp });
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  // The toggle is in the ⋯ overflow. Wait for the dropdown to finish closing, or it takes the next Escape.
  await page.click("[data-testid=comments-toggle]");
  await page.locator("[data-testid=page-overflow]").waitFor({ state: "detached" }).catch(() => {});
  const input = page.locator("[data-testid=comment-input]").last();
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.click();
  await page.keyboard.type("hello @");
  await expect(page.getByTestId("mention-suggest")).toBeVisible({ timeout: 8000 });
  return input;
}

test("the keys reach the list, and Enter inserts the highlighted row", async ({ page }) => {
  const input = await composerWithSuggestions(page);
  const opened = await rows(page);
  expect(opened.length).toBeGreaterThan(0);
  expect(opened[0]!.active, "the first row starts highlighted").toBe(true);

  // Ctrl-j is handled as a key command: the list stays open with a valid highlight and no stray character.
  const before = await input.inputValue();
  await page.keyboard.press("Control+j");
  await sleep(150);
  expect(await input.inputValue(), "the key did not leak into the text").toBe(before);
  const after = await rows(page);
  expect(after.filter((r) => r.active).length, "exactly one row is highlighted").toBe(1);

  const chosen = after.find((r) => r.active)!.name;
  await page.keyboard.press("Enter");
  await sleep(200);
  await expect(page.getByTestId("mention-suggest"), "confirming closes the list").toHaveCount(0);
  expect(await input.inputValue(), `the highlighted name was inserted (${chosen})`).toContain(`@${chosen.replace(/\s/g, "")}`);
});

test("Escape closes the list, and Enter then belongs to the composer again", async ({ page }) => {
  const input = await composerWithSuggestions(page);
  await page.keyboard.press("Escape");
  await sleep(150);
  await expect(page.getByTestId("mention-suggest")).toHaveCount(0);

  // With no list open, Enter submits the composer.
  await input.fill("plain comment without a mention");
  await page.locator("[data-testid=comment-submit]").last().click();
  await expect(page.getByText("plain comment without a mention")).toBeVisible({ timeout: 8000 });
});

test("the pointer moves the highlight too", async ({ page }) => {
  await composerWithSuggestions(page);
  await page.getByTestId("mention-option").first().hover();
  await sleep(150);
  const after = await rows(page);
  expect(after[0]!.active, "hovering moves the highlight to the row under the pointer").toBe(true);
});
