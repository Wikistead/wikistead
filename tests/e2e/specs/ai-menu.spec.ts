import { test, expect, type APIRequestContext } from "@playwright/test";
import { openDemo, enterEdit, resetDoc, sleep, API } from "../helpers";

// AI menu layout and keyboard behaviour, checked from real layout in Chromium. AI is off by default,
// so each test configures a throwaway BYOK provider and removes it afterwards.
const ADMIN_H = { Authorization: "Bearer dev-token", "content-type": "application/json" };

async function enableAi(request: APIRequestContext): Promise<void> {
  await request.put(`${API}/admin/ai-provider`, {
    headers: ADMIN_H,
    data: { provider: "anthropic", apiKey: "sk-ant-e2e-fake-key-not-real", model: "claude-3-5-haiku-latest" },
  });
  await request.put(`${API}/admin/ai-settings`, { headers: ADMIN_H, data: { enabled: true } });
}
async function disableAi(request: APIRequestContext): Promise<void> {
  await request.put(`${API}/admin/ai-settings`, { headers: ADMIN_H, data: { enabled: false } }).catch(() => {});
  await request.delete(`${API}/admin/ai-provider`, { headers: ADMIN_H }).catch(() => {});
}

// Select "hello" at the start of the doc and open the AI menu with a mouse click on the trigger.
async function openAiMenuOnSelection(page: import("@playwright/test").Page) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");
  await sleep(200);
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.getByTestId("format-bubble")).toBeVisible();
  await page.getByTestId("ai-menu-trigger").click();
  await expect(page.getByTestId("ai-menu")).toBeVisible();
}

test.describe("the AI menu is a separate tooltip with keyboard support", () => {
  test.beforeEach(async ({ request }) => {
    await enableAi(request);
  });
  test.afterEach(async ({ request }) => {
    await disableAi(request);
  });

  test("opening the AI menu keeps the bubble and button heights", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.type("hello world");
    await sleep(200);
    await page.keyboard.press("Home");
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
    const bubble = page.getByTestId("format-bubble");
    await expect(bubble).toBeVisible();

    const closedBubbleHeight = await bubble.evaluate((el) => el.getBoundingClientRect().height);
    const closedBtnHeight = await bubble.locator(".lp-toolbar-btn").first().evaluate((el) => el.getBoundingClientRect().height);

    await page.getByTestId("ai-menu-trigger").click();
    await expect(page.getByTestId("ai-menu")).toBeVisible();

    const openBubbleHeight = await bubble.evaluate((el) => el.getBoundingClientRect().height);
    const openBtnHeight = await bubble.locator(".lp-toolbar-btn").first().evaluate((el) => el.getBoundingClientRect().height);

    expect(openBubbleHeight).toBeCloseTo(closedBubbleHeight, 0);
    expect(openBtnHeight).toBeCloseTo(closedBtnHeight, 0);
    // a flex-stretched menu would inflate the buttons
    expect(openBtnHeight).toBeLessThan(40);
  });

  test("the menu items stack vertically", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    const items = page.getByTestId("ai-menu").locator(".lp-ai-menu-item, .lp-ai-menu-back");
    const tops = await items.evaluateAll((els) => els.slice(0, 3).map((el) => el.getBoundingClientRect().top));
    expect(tops.length).toBe(3);
    expect(new Set(tops).size).toBe(3);
    // increasing top to bottom (a wrapped row would break this)
    expect(tops[1]).toBeGreaterThan(tops[0]!);
    expect(tops[2]).toBeGreaterThan(tops[1]!);
  });

  test("the format bubble does not overlap the selection", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.type("hello world");
    await sleep(200);
    await page.keyboard.press("Home");
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
    await page.getByTestId("ai-menu-trigger").click();
    await expect(page.getByTestId("ai-menu")).toBeVisible();

    const bubbleRect = await page.getByTestId("format-bubble").evaluate((el) => el.getBoundingClientRect().toJSON());
    const selRect = await page.evaluate(() => {
      const r = window.getSelection()?.getRangeAt?.(0)?.getBoundingClientRect?.();
      return r ? r.toJSON() : null;
    });
    // CM draws its own selection, so fall back to its DOM rect when the native range is empty.
    const anchorRect = selRect ?? await page.locator("[data-pane=preview] .cm-content .cm-selectionBackground").first().evaluate((el) => el.getBoundingClientRect().toJSON()).catch(() => null);
    if (anchorRect) {
      const overlaps = bubbleRect.left < anchorRect.right && bubbleRect.right > anchorRect.left
        && bubbleRect.top < anchorRect.bottom && bubbleRect.bottom > anchorRect.top;
      expect(overlaps).toBe(false);
    }
  });

  test("ArrowDown and Enter run one action and close the menu", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    const reqPromise = page.waitForRequest((r) => r.url().includes("/ai/transform") && r.method() === "POST");
    // A mouse-opened menu starts with nothing selected, so one ArrowDown lands on the first item.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const req = await reqPromise;
    expect(req.postDataJSON()?.action, "the chosen action is sent").toBe("improve");
    await expect(page.getByTestId("ai-menu")).toBeHidden();
  });

  test("Escape closes the menu and keeps the selection", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ai-menu")).toBeHidden();
    // the selection is unchanged, so the bubble stays
    await expect(page.getByTestId("format-bubble")).toBeVisible();
  });

  test("tone and translate presets replace the list", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    await expect(page.getByTestId("ai-action-improve")).toBeVisible();
    await page.getByTestId("ai-action-tone").click();
    // the primary actions are replaced by the presets
    await expect(page.getByTestId("ai-action-improve")).toHaveCount(0);
    await expect(page.getByTestId("ai-submenu-back")).toBeVisible();
    await expect(page.getByTestId("ai-menu").getByText("Formal", { exact: true })).toBeVisible();
  });

  // A mouse open must not highlight a row the user never chose.
  test("a mouse-opened menu starts unselected and ArrowDown picks one row", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    const menu = page.getByTestId("ai-menu");
    await expect(menu.locator(".is-selected")).toHaveCount(0);
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator(".is-selected")).toHaveCount(1);
  });

  // The presets go through i18n.
  test("tone and translate presets follow the UI language", async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); } catch { /* private */ } });
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    await page.getByTestId("ai-action-tone").click();
    await expect(page.getByTestId("ai-menu").getByText("フォーマル", { exact: true })).toBeVisible();
    await page.getByTestId("ai-submenu-back").click();
    await page.getByTestId("ai-action-translate").click();
    await expect(page.getByTestId("ai-menu").getByText("日本語", { exact: true })).toBeVisible();
  });

  // The chevrons are SVG icons, so check what actually renders.
  test("submenu and back rows use SVG chevrons", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    const menuText = await page.getByTestId("ai-menu").innerText();
    expect(menuText).not.toContain("▸");
    expect(menuText).not.toContain("‹");
    await expect(page.getByTestId("ai-action-tone").locator("svg")).toHaveCount(1);
    await page.getByTestId("ai-action-tone").click();
    await expect(page.getByTestId("ai-submenu-back").locator("svg")).toHaveCount(1);
  });

  // Page changes by mouse must not highlight the first row either.
  test("clicking into a submenu starts with nothing selected", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    await expect(page.getByTestId("ai-menu").locator(".is-selected")).toHaveCount(0);
    await page.getByTestId("ai-action-tone").click();
    await expect(page.getByTestId("ai-submenu-back")).toBeVisible();
    await expect(page.getByTestId("ai-menu").locator(".is-selected")).toHaveCount(0);
  });

  test("clicking back to the main page starts with nothing selected", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    await page.getByTestId("ai-action-translate").click();
    await expect(page.getByTestId("ai-submenu-back")).toBeVisible();
    await page.getByTestId("ai-submenu-back").click();
    await expect(page.getByTestId("ai-action-improve")).toBeVisible();
    await expect(page.getByTestId("ai-menu").locator(".is-selected")).toHaveCount(0);
  });

  // Keyboard navigation still highlights the first row, so Enter can execute it.
  test("entering a submenu by keyboard highlights its first row", async ({ page }) => {
    await openDemo(page);
    await enterEdit(page);
    await resetDoc(page);
    await openAiMenuOnSelection(page);

    // ArrowDown to "Change tone" (index 7 on the main page), then Enter.
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("ai-submenu-back")).toBeVisible();
    await expect(page.getByTestId("ai-menu").locator(".is-selected")).toHaveCount(1);
    await expect(page.getByTestId("ai-menu").locator(".is-selected")).toContainText("Change tone");
  });
});
