import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A fence with attributes shows a header and the code in Live. The raw info string appears
// on the caret line and in Source.
const FENCE = 'top\n```ts title="app.ts" showLineNumbers {1,3}\nconst a = 1\nconst b = 2\nconst c = 3\n```\nbot\n';
const content = (page: any) => page.locator("[data-pane=preview] .cm-content");

test("attributed fence hides its raw info in Live, reveals on caret + Source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fence-attrs");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(FENCE);
  await sleep(500);

  // the filename wins over the language
  await expect(page.locator(".cm-lp-code-header .cm-lp-code-title")).toHaveText("app.ts");
  expect(await page.locator(".cm-lp-code-header .cm-lp-code-lang").count()).toBe(0);

  // Live hides the raw info string
  const live = await content(page).innerText();
  expect(live).not.toContain('title="app.ts"');
  expect(live).not.toContain("showLineNumbers");
  expect(live).not.toContain("{1,3}");
  expect(live).toContain("const a = 1");

  // caret on the fence line reveals it
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await sleep(200);
  const revealed = await content(page).innerText();
  expect(revealed).toContain('title="app.ts"');

  // Source mode: raw only
  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  const src = await content(page).innerText();
  expect(src).toContain('title="app.ts"');
  expect(src).toContain("showLineNumbers");
  expect(await page.locator(".cm-lp-code-header").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] .cm-lp-code-hl").count()).toBe(0);
});

test("no blank line between the header band and the code body (Live)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fence-noblank");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText('top\n```ts title="app.ts"\nconst a = 1\n```\nbot\n');
  await sleep(500);
  const gap = await page.evaluate(() => {
    const header = document.querySelector(".cm-lp-code-header") as HTMLElement;
    const codeLine = [...document.querySelectorAll("[data-pane=preview] .cm-line")].find((l) => l.textContent?.includes("const a = 1")) as HTMLElement;
    if (!header || !codeLine) return -1;
    return Math.round(codeLine.getBoundingClientRect().top - header.getBoundingClientRect().bottom);
  });
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(12); // less than one blank line
});

// A plain ```lang fence gets the header and copy button too.
test("a plain lang fence gets the tab and copy button", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fence-plain");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```ts\nconst a = 1\n```\nbot\n");
  await sleep(500);
  await page.getByText("bot").click(); // caret off the fence
  await sleep(200);
  expect(await page.locator(".cm-lp-code-header").count()).toBe(1);
  await expect(page.locator(".cm-lp-code-tab .cm-lp-code-lang")).toHaveText("TypeScript");
  expect(await page.locator(".cm-lp-code-copy").count()).toBe(1);
});

test("the copy button copies the code body and is absent in Source", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, "fence-copy");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText('top\n```ts title="app.ts"\nconst a = 1\nconst b = 2\n```\nbot\n');
  await sleep(500);
  await page.getByText("bot").click(); // caret off the fence
  await sleep(200);

  await expect(page.locator(".cm-lp-code-tab .cm-lp-code-title")).toHaveText("app.ts");
  const copy = page.locator(".cm-lp-code-copy");
  await expect(copy).toHaveCount(1);

  // copies only the code body
  await copy.click();
  await sleep(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toBe("const a = 1\nconst b = 2");
  await expect(copy).toHaveClass(/cm-lp-code-copied/);

  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  expect(await page.locator(".cm-lp-code-copy").count()).toBe(0);
});

// Plain and attributed fences share one rounded card, with the header inside it. Source
// mode has no code-block decoration.
test("plain and attributed fences share one card, and Source shows them raw", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "codefence-unify");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText('```c\nint x = 1;\nint y = 2;\n```\n\n```ts title="app.ts" showLineNumbers {1}\nconst a = 1\nconst b = 2\n```\n\ntail\n');
  await sleep(400);
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);

  const m = () => page.evaluate(() => {
    const q = (s: string) => Array.from(document.querySelectorAll(s));
    const firsts = q(".cm-lp-code-first") as HTMLElement[];
    const heads = q("[data-pane=preview] .cm-lp-code-head") as HTMLElement[];
    return {
      codeLines: q(".cm-lp-code-line").length,
      firsts: firsts.length,
      lasts: q(".cm-lp-code-last").length,
      tabbed: q(".cm-lp-code-tabbed").length,
      tabs: q(".cm-lp-code-tab").length,
      topLefts: heads.map((e) => getComputedStyle(e).borderTopLeftRadius),
      separators: heads.map((e) => getComputedStyle(e).borderBottomWidth),
      transforms: q(".cm-lp-code-lang").map((e) => getComputedStyle(e as HTMLElement).textTransform),
    };
  });

  // both fences are carded, with rounded header corners and a hairline under each header
  const live = await m();
  expect(live.firsts).toBe(2);
  expect(live.lasts).toBe(2);
  expect(live.codeLines).toBe(4);
  expect(live.tabbed).toBe(0);
  expect(live.tabs).toBe(2);
  expect(live.topLefts.length).toBe(2);
  expect(live.topLefts.every((r) => r !== "0px")).toBe(true);
  expect(live.separators.every((w) => w === "1px")).toBe(true);
  expect(live.transforms.every((t) => t === "none")).toBe(true); // no uppercasing

  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const src = await m();
  expect(src.codeLines).toBe(0);
  expect(src.firsts).toBe(0);
  expect(await page.locator(".cm-lp-code-tab").count()).toBe(0);
  expect(await page.locator(".cm-lp-code-hl").count()).toBe(0);
});

// The copy button does not depend on info.lang.
test("a fence with no language still gets a copy button", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fence-nolang");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```\nplain code line\n```\nbot\n");
  await sleep(500);
  await page.getByText("bot").click(); // caret off the fence
  await sleep(200);
  expect(await page.locator(".cm-lp-code-copy").count()).toBe(1);
  // no empty tab for a lang-less fence
  expect(await page.locator("[data-pane=preview] .cm-lp-code-head-bare").count()).toBe(1);
  expect(await page.locator(".cm-lp-code-tab").count()).toBe(0);
  // Compare the last child's edge with the header's, which holds however many buttons there are.
  const edges = await page.locator(".cm-lp-code-header").first().evaluate((h) => {
    const last = h.lastElementChild!.getBoundingClientRect();
    return { header: h.getBoundingClientRect().right, last: last.right, left: h.getBoundingClientRect().left, lastLeft: last.left };
  });
  expect(Math.abs(edges.header - edges.last), "the buttons are flush right").toBeLessThanOrEqual(2);
  expect(edges.lastLeft - edges.left, "not stuck at the left").toBeGreaterThan(50);
});
