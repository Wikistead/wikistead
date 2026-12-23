import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Hide-marks is stored on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Cursor policy for atoms and typed bodies: `:::children` selects with a ring and reveals raw only
// on Ctrl+Enter. Atom bodies use `cursor: default`.

test(":::children is selected as an atom and reveals raw only on explicit entry", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "children-atom");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::children\n:::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  // An empty children block keeps a placeholder as its click target.
  const atom = page.locator("[data-pane=preview] [data-testid=macro-children-empty], [data-pane=preview] [data-testid=macro-children-placeholder]").first();
  await expect(atom).toHaveCount(1);
  await atom.click();
  await sleep(400);
  const revealed = await page.evaluate(() =>
    [...document.querySelectorAll("[data-pane=preview] .cm-line")].some((l) => (l.textContent || "").includes(":::children")));
  expect(revealed, "caret-in does not reveal the raw fences").toBe(false);
  await expect(page.locator("[data-pane=preview] .cm-lp-atom-sel"), "the atom ring shows").toHaveCount(1);
  await page.keyboard.press("Control+Enter");
  await sleep(400);
  const rawNow = await page.evaluate(() =>
    [...document.querySelectorAll("[data-pane=preview] .cm-line")].some((l) => (l.textContent || "").includes(":::children")));
  expect(rawNow, "explicit entry reveals raw").toBe(true);
});

test("vim dd on a selected :::children atom removes the whole block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "children-dd");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::children\n:::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click();
  await sleep(200);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  // gg then jj puts the caret on the atom.
  await page.keyboard.type("gg");
  await page.keyboard.type("jj");
  await sleep(300);
  await page.keyboard.type("dd");
  await sleep(400);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(src, "the whole block is gone (no orphan fence)").not.toContain(":::");
  expect(src).toContain("intro");
  expect(src).toContain("tail");
});

test("atom bodies use the default cursor and typed raw lines do not", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cursor-sweep");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::embed-page\nsome-page-id\n:::\n\n::::columns\n:::column\nL\n:::\n:::column\nR\n:::\n::::\n\n:::warning[w]\ntyped body\n:::\n\ntail\n");
  await sleep(900);
  await page.getByText("tail", { exact: true }).click();
  await sleep(400);
  const cursors = await page.evaluate(() => {
    const pick = (sel: string) => {
      const el = document.querySelector(`[data-pane=preview] ${sel}`);
      return el ? getComputedStyle(el).cursor : null;
    };
    return {
      embed: pick("[data-testid=macro-embed-page]"),
      columns: pick(".cm-lp-columns"),
      calloutPanel: pick(".cm-lp-callout-panel"),
    };
  });
  expect(cursors.embed, "embed atom body = default").toBe("default");
  expect(cursors.columns, "columns container = default").toBe("default");
  expect(cursors.embed).not.toBe("text");
  expect(cursors.columns).not.toBe("text");
  await page.getByText("typed body").click();
  await sleep(400);
  const rawCursor = await page.evaluate(() => {
    const line = [...document.querySelectorAll("[data-pane=preview] .cm-line")].find((l) => (l.textContent || "").includes("typed body"));
    return line ? getComputedStyle(line).cursor : null;
  });
  // Editable lines compute "auto" (rendered as an I-beam), so only rule out "default".
  expect(rawCursor, "typed-body raw keeps the text affordance").not.toBe("default");
});

// The hint must be reachable in account settings and match behaviour: ring and Ctrl+Enter apply to
// reference cards only, while layouts and callouts are click-to-edit.
test("account settings show the atom policy hint", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.goto("/settings/account/editor");
  const card = page.getByTestId("account-atom-policy");
  await expect(card, "the policy card renders for every member").toBeVisible({ timeout: 8000 });
  const text = (await card.innerText()).replace(/\s+/g, " ");
  expect(text, "names the entry key").toContain("Ctrl+Enter");
  expect(text, "ring is scoped to reference cards").toMatch(/reference cards/i);
  expect(text, "layouts and callouts are click-to-edit").toMatch(/layouts and callouts open for editing/i);
  expect(text, "layouts are not described as selecting as a unit").not.toMatch(/\(embeds, images, layouts/i);
});

// A ring-selected atom shows the Ctrl+Enter entry pill, since the ring alone does not hint at it.
test("selecting an atom reveals the Ctrl+Enter entry pill", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "atom-entry-pill");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::children\n:::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(600);
  // An empty `:::children` can render in any of these shapes.
  await page.locator([
    "[data-testid=macro-children]",
    "[data-testid=macro-children-slot]",
    "[data-testid=macro-children-empty]",
    "[data-testid=macro-children-placeholder]",
  ].join(", ")).first().click();
  await sleep(400);
  await expect(page.locator(".cm-lp-atom-sel")).toHaveCount(1);
  const pill = page.getByTestId("macro-entry-pill").first();
  await expect(pill).toBeAttached({ timeout: 5000 });
  const opacity = await pill.evaluate((el) => parseFloat(getComputedStyle(el).opacity));
  expect(opacity, "entry pill visible on the selected atom").toBeGreaterThanOrEqual(0.8);
});

// A plain click on a rendered callout does not open the edit form. Only the ✎ button or
// Ctrl+Enter does.
test("clicking a rendered callout does not open the edit form", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-click-noform");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::note[Hey]\ncallout body\n:::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(600);
  await page.getByTestId("callout-panel").first().click({ position: { x: 60, y: 40 } });
  await sleep(500);
  await expect(page.getByTestId("callout-edit-type")).toHaveCount(0);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain(":::note"); // in-place raw edit
  await page.getByText("tail", { exact: true }).click();
  await enterHideMarks(page);
  await sleep(600);
  await page.getByTestId("callout-panel").first().click({ position: { x: 60, y: 40 } });
  await sleep(500);
  await expect(page.getByTestId("callout-edit-type")).toHaveCount(0);
});
