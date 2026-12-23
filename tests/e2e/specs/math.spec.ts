import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// $…$ inline and $$…$$ block render via KaTeX as atoms. Caret-in reveals raw.
test("KaTeX renders inline and block math and caret-in reveals the raw TeX", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "math");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("before $E=mc^2$ after\n\n$$\\int_0^1 x\\,dx$$\n\ntail\n");
  await sleep(400);
  await page.keyboard.press("Control+End"); // caret away from the formulas
  await sleep(200);

  // Both render a KaTeX element inside the math widgets.
  await expect(page.locator("[data-pane=preview] [data-testid=math-inline] .katex").first()).toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=math-block] .katex").first()).toBeVisible();
  // The raw $…$ source is hidden.
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("E=mc^2");

  // Clicking into the inline formula reveals the raw TeX.
  await page.locator("[data-pane=preview] [data-testid=math-inline]").first().click();
  await sleep(200);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("E=mc^2");
});

// KaTeX runs with trust:false and strict, so a \href to javascript: makes no clickable anchor and no
// script element appears.
test("malicious TeX (\\href javascript:) renders no dangerous anchor or script", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "mathxss");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("x $\\href{javascript:alert(1)}{click}$ y\n\ntail\n");
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(200);
  const danger = await page.evaluate(() => {
    const root = document.querySelector("[data-pane=preview]")!;
    const jsAnchor = Array.from(root.querySelectorAll("a")).some((a) => (a.getAttribute("href") ?? "").trim().toLowerCase().startsWith("javascript:"));
    return { jsAnchor, script: !!root.querySelector("script"), onerror: root.innerHTML.includes("onerror=") };
  });
  expect(danger.jsAnchor).toBe(false); // trust:false → no javascript: href survives
  expect(danger.script).toBe(false);
  expect(danger.onerror).toBe(false);
});

// Source mode shows raw TeX even with the caret away (math.ts reads the displayMode facet).
test("Source display mode shows raw TeX", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "mathmode");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("see $E=mc^2$ here\n\ntail\n");
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(200);
  const content = () => page.locator("[data-pane=preview] .cm-content").innerText();
  // Live (default): rendered.
  expect(await content()).not.toContain("E=mc^2");
  // Source: raw TeX with the caret elsewhere.
  await page.getByTestId("displaymode-source").click(); await sleep(200);
  await expect(page.getByTestId("displaymode-segment")).toHaveAttribute("data-mode", "source");
  await page.keyboard.press("Control+End"); await sleep(200);
  expect(await content()).toContain("E=mc^2"); // force-revealed in Source
});

// A `$` inside inline or fenced code is literal text.
test("a $…$ inside inline code or a fenced block is not rendered as math", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "mathcode");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("inline `cost is $5 and $9` here\n\n```sh\necho $HOME and $PATH\n```\n\ntail\n");
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(200);
  // No math widget formed from the $ inside code.
  expect(await page.locator("[data-pane=preview] [data-testid=math-inline]").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] [data-testid=math-block]").count()).toBe(0);
});
