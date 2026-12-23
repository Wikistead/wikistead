import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Dark-mode plantuml renders get a built-in `!theme` injected on the server. The client sends the resolved
// theme, and the widget includes it in eq(), so switching to dark rebuilds the widget and re-POSTs with
// theme="dark". The render endpoint is stubbed (204 = degrade).
test("switching to dark re-POSTs the plantuml render with theme=dark", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const bodies: { source?: string; theme?: string }[] = [];
  await page.route("**/plantuml/render", async (route) => {
    try { bodies.push(JSON.parse(route.request().postData() ?? "{}")); } catch { /* ignore */ }
    await route.fulfill({ status: 204, body: "" }); // degrade. Only the request is checked
  });

  await openScratch(page, "plantuml-dark");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // insertText leaves the caret past the block, so it renders and POSTs.
  await page.keyboard.insertText("```plantuml\n@startuml\nA->B\n@enduml\n```\n");
  await sleep(500);

  // The widget asked the host to render its source (light theme).
  await expect.poll(() => bodies.length, { timeout: 5000 }).toBeGreaterThan(0);
  expect(bodies.every((b) => b.theme !== "dark"), "no dark render before the switch").toBe(true);

  // Switch to dark from the account menu. The plantuml widget re-fetches with theme="dark".
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-theme").click();
  await page.getByTestId("user-menu-theme-dark").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await sleep(500);

  await expect
    .poll(() => bodies.some((b) => b.theme === "dark"), { timeout: 5000 })
    .toBe(true);
  // The source is unchanged. The server adds `!theme` (kept out of Y.Text).
  const dark = bodies.find((b) => b.theme === "dark")!;
  expect(dark.source).toContain("@startuml");
  expect(dark.source).not.toContain("!theme");
});
