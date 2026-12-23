import { test, expect, type Page } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Page-link completion: `[[` opens the page picker used by the embed-page command, and picking inserts a
// standard Markdown link `[title](/p/<id>)`. The `[[` is consumed and never saved as syntax. Escape
// leaves it as typed. The `/` palette item "Page link" reaches the same flow.

const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

test("typing [[ opens the picker and a raw-id pick inserts [id](/p/id), consuming the [[", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, "Link Target");

  await openScratch(page, "pagelink-trigger");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("see [[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill(targetId);
  await expect(page.getByTestId("embed-picker-raw")).toBeVisible();
  await page.getByTestId("embed-picker-raw").click();
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(300);

  const s = await srcText(page);
  expect(s).toContain(`see [${targetId}](/p/${targetId})`); // with no title the id is the link text
  expect(s).not.toContain("[["); // the trigger text was consumed
});

test("Escape cancels the picker and the typed [[ stays as plain text", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "pagelink-cancel");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("keep [[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(200);
  const s = await srcText(page);
  expect(s).toContain("keep [[");
});

test("the / palette 'Page link' item reaches the same picker and inserts the standard link", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, "Palette Link Target");

  await openScratch(page, "pagelink-palette");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/page");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-page-link"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill(targetId);
  await expect(page.getByTestId("embed-picker-raw")).toBeVisible();
  await page.getByTestId("embed-picker-raw").click();
  await sleep(300);
  const s = await srcText(page);
  expect(s).toContain(`[${targetId}](/p/${targetId})`);
  expect(s).not.toContain("/page"); // the palette token was consumed
});

test("picking a title hit inserts [title](/p/id) with markdown-escaped title", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // `]` in the title is escaped in the link text.
  const title = "Weird ] Title";
  const targetId = await createScratchPage(page, title);

  await openScratch(page, "pagelink-title");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("[[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill("Weird ] Title");
  // Search indexing is async (outbox), so poll until the hit appears.
  const item = page.getByTestId("embed-picker-item").filter({ hasText: "Weird ] Title" }).first();
  await expect(item).toBeVisible({ timeout: 15000 });
  await item.click();
  await sleep(300);
  const s = await srcText(page);
  expect(s).toContain(`[Weird \\] Title](/p/${targetId})`);
  expect(s).not.toContain("[[");
});

test("pasted [[...]] text renders as plain text, not a link", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "pagelink-not-syntax");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // insertText is paste-like input, so the trigger must not fire.
  await page.keyboard.insertText("plain [[not a link]] text\n");
  await sleep(400);
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  // The line renders with the caret elsewhere: the bracketed text stays literal, with no `<a>`, no
  // `.cm-lp-link` and visible brackets.
  const line = page.locator("[data-pane=preview] .cm-line", { hasText: "not a link" }).first();
  await expect(line).toBeVisible();
  expect(await line.locator("a").count()).toBe(0);
  expect(await line.locator(".cm-lp-link").count(), "a bare [text] must not be link-styled").toBe(0);
  expect(await line.innerText(), "the [[ ]] brackets stay visible").toContain("[[not a link]]");
  // The highlighter can tint the Link node without a decoration, so compare computed colours with a
  // plain word on the line.
  const colours = await line.evaluate((lineEl: Element) => {
    const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
    let linkEl: Element | null = null, plainEl: Element | null = null, n: Node | null = null;
    while ((n = walker.nextNode())) {
      if (!linkEl && n.textContent?.includes("not")) linkEl = n.parentElement;
      if (!plainEl && n.textContent?.includes("plain")) plainEl = n.parentElement;
    }
    return { link: linkEl ? getComputedStyle(linkEl).color : null, plain: plainEl ? getComputedStyle(plainEl).color : null };
  });
  expect(colours.link, "the bare [text] is body-coloured, not the syntax link blue").toBe(colours.plain);
});

// A bare `[text]` (no destination) is body-coloured on every surface (caret away, caret in, Source mode);
// a real `[text](url)` keeps its link colour. Compared by computed colour.
const colourOf = (line: import("@playwright/test").Locator, needle: string) =>
  line.evaluate((el: Element, s: string) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n: Node | null = null;
    while ((n = w.nextNode())) if (n.textContent?.includes(s)) return getComputedStyle(n.parentElement!).color;
    return null;
  }, needle);

test("on reveal and in Source a bare [text] is body-coloured and a real link is link-coloured", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const targetId = await createScratchPage(page, "Real Target");
  await openScratch(page, "pagelink-semantic-colour");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`plain [[not a link]] and [go](/p/${targetId}) done\n\ntail\n`);
  await sleep(400);

  const bareLine = page.locator("[data-pane=preview] .cm-line", { hasText: "not a link" }).first();

  // Caret in: raw Markdown, but a bare [text] is still body-coloured.
  await page.getByText("not a link").click();
  await sleep(200);
  expect(await colourOf(bareLine, "not a link"), "bare [text] is body colour while revealed").toBe(await colourOf(bareLine, "plain"));
  // The real link on the same line keeps its link colour.
  expect(await colourOf(bareLine, "go"), "a real [text](url) keeps its link colour on reveal").not.toBe(await colourOf(bareLine, "plain"));

  // Source mode: same colours.
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const srcLine = page.locator("[data-pane=preview] .cm-line", { hasText: "not a link" }).first();
  expect(await colourOf(srcLine, "not a link"), "bare [text] is body colour in Source").toBe(await colourOf(srcLine, "plain"));
  expect(await colourOf(srcLine, "go"), "a real [text](url) keeps its link colour in Source").not.toBe(await colourOf(srcLine, "plain"));
});
