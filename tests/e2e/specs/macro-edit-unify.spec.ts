import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, leaveHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Every macro edit button (editUI, richEditUI, raw reveal, nested) has the same face (pencil icon and a
// visible "Ctrl+↵" hint) and sits at the block's top-left with the same offset in Live and hide-marks.

// "wysiwyg" is Live plus the hide-marks account setting, so it is toggled through that setting.
let marksHidden = false;
test.afterEach(async () => { marksHidden = false; await setHideMarks(false); });
const setMode = async (page: import("@playwright/test").Page, m: string) => {
  if (m === "wysiwyg") { await enterHideMarks(page); marksHidden = true; return; }
  if (marksHidden) { await leaveHideMarks(page); marksHidden = false; }
  await page.getByTestId(`displaymode-${m}`).click();
  await sleep(250);
  await expect(page.getByTestId("displaymode-segment")).toHaveAttribute("data-mode", m);
};

// Button position relative to its macro block, rounded, for comparing modes.
async function relPos(btn: import("@playwright/test").Locator, block: import("@playwright/test").Locator) {
  const b = await btn.boundingBox();
  const w = await block.boundingBox();
  if (!b || !w) throw new Error("boundingBox unavailable");
  return { dx: Math.round(b.x - w.x), dy: Math.round(b.y - w.y) };
}

test("mermaid shows the edit button with icon and Ctrl+↵ hint", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "unify-mermaid");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\ngraph TD; A-->B\n```\nbelow\n");
  await sleep(600);
  const macro = page.locator("[data-pane=preview] [data-testid=macro-mermaid]");
  await expect(macro).toBeVisible();
  await macro.hover();
  await sleep(300);
  const editBtn = page.getByTestId("macro-edit").first();
  // Icon and visible key hint.
  await expect(editBtn.locator("svg")).toHaveCount(1);
  await expect(editBtn.locator(".cm-lp-macro-richui-key")).toHaveText("Ctrl+↵");
});

test("the edit button sits at the same top-left offset in Live and WYSIWYG", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "unify-pos");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro paragraph\n\n```mermaid\ngraph TD; A-->B\n```\ntail\n");
  await sleep(600);

  const macro = page.locator("[data-pane=preview] [data-testid=macro-mermaid]");
  await setMode(page, "live");
  await page.keyboard.press("Control+End"); // caret away so the macro renders as a widget
  await macro.hover();
  await sleep(300);
  const live = await relPos(page.getByTestId("macro-edit").first(), macro);

  await setMode(page, "wysiwyg");
  await macro.hover();
  await sleep(300);
  const wys = await relPos(page.getByTestId("macro-edit").first(), macro);

  // Same offset in both modes: the button starts at the block's left edge and floats above its top.
  expect(Math.abs(live.dx - wys.dx), `left offset differs live=${live.dx} wys=${wys.dx}`).toBeLessThanOrEqual(2);
  expect(Math.abs(live.dy - wys.dy), `top offset differs live=${live.dy} wys=${wys.dy}`).toBeLessThanOrEqual(2);
  expect(live.dx, "button should hug the block's left edge").toBeLessThanOrEqual(4);
  expect(live.dy, "button should float above the block top").toBeLessThan(0);
});

test("a nested macro's edit button has the same face at the slot's top-left", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "unify-nested");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::columns\n::: column\n```mermaid\ngraph TD; A-->B\n```\n:::\n::: column\nright\n:::\n:::\nafter\n");
  await sleep(800);
  await setMode(page, "wysiwyg"); // WYSIWYG draws the hover pencil on every editable nested slot
  const columns = page.locator("[data-pane=preview] [data-testid=macro-columns]").first();
  await expect(columns).toBeVisible();
  const nestedBtn = columns.getByTestId("nested-macro-edit").first();
  await expect(nestedBtn).toHaveCount(1);
  // Same face on the nested variant.
  await expect(nestedBtn.locator(".cm-lp-macro-richui-key")).toHaveText("Ctrl+↵");
  // At its slot's top-left.
  const slot = columns.locator("[data-mac-pos]").first();
  const rel = await relPos(nestedBtn, slot);
  expect(rel.dx, "nested button hugs the slot's left edge").toBeLessThanOrEqual(4);
  expect(rel.dy, "nested button floats above the slot top").toBeLessThan(0);
});

// Details and typed callouts use the same top-left position, inside the block, in both modes.
test("details and warning callout edit buttons sit at the top-left, inside the block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "unify-callout");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::details My summary\nhidden body\n:::\n\n:::warning\nwatch out\n:::\n\ntail\n");
  await sleep(700);

  for (const mode of ["live", "wysiwyg"] as const) {
    await setMode(page, mode);
    await page.keyboard.press("Control+End"); // caret away so widgets render
    await sleep(200);

    const details = page.locator("[data-pane=preview] [data-testid=macro-details]").first();
    await expect(details, mode).toBeVisible();
    await details.hover();
    await sleep(250);
    const dBtn = page.getByTestId("details-edit").first();
    const dRel = await relPos(dBtn, details);
    const dBox = (await dBtn.boundingBox())!;
    const dBlock = (await details.boundingBox())!;
    expect(dRel.dx, `${mode}: details button hugs the left edge`).toBeLessThanOrEqual(4);
    expect(dRel.dy, `${mode}: details button floats above the block top`).toBeLessThan(0);
    expect(dBlock.x + dBlock.width - (dBox.x + dBox.width), `${mode}: details button stays inside the block (dRight>0)`).toBeGreaterThan(0);

    const callout = page.locator("[data-pane=preview] .cm-lp-callout-panel.cm-lp-callout-warning").first();
    await expect(callout, mode).toBeVisible();
    await callout.hover();
    await sleep(250);
    const cBtn = page.getByTestId("callout-panel-edit").first();
    const cRel = await relPos(cBtn, callout);
    const cBox = (await cBtn.boundingBox())!;
    const cBlock = (await callout.boundingBox())!;
    expect(cRel.dx, `${mode}: warning button hugs the left edge`).toBeLessThanOrEqual(4);
    expect(cRel.dy, `${mode}: warning button floats above the block top`).toBeLessThan(0);
    expect(cBlock.x + cBlock.width - (cBox.x + cBox.width), `${mode}: warning button stays inside the panel`).toBeGreaterThan(0);
    // Visible on hover inside the viewport.
    expect(await cBtn.evaluate((el) => Number(getComputedStyle(el).opacity)), `${mode}: warning hint visible on hover`).toBeGreaterThan(0.9);
    // The same face on both.
    await expect(cBtn.locator(".cm-lp-macro-richui-key")).toHaveText("Ctrl+↵");
    await expect(dBtn.locator(".cm-lp-macro-richui-key")).toHaveText("Ctrl+↵");
  }

  // The warning button still opens the callout editUI.
  await page.getByTestId("callout-panel-edit").first().click();
  await sleep(300);
  await expect(page.getByTestId("callout-edit-type")).toBeVisible();
  await page.keyboard.press("Escape");
  await sleep(200);
  // The details button opens the panel editUI (Source mode is the raw path).
  await setMode(page, "live");
  const details = page.locator("[data-pane=preview] [data-testid=macro-details]").first();
  await details.hover();
  await sleep(250);
  await page.getByTestId("details-edit").first().click();
  await sleep(300);
  await expect(page.getByTestId("details-editui")).toBeVisible({ timeout: 5000 });
  expect(await page.locator("[data-pane=preview] .cm-content").innerText(), "no raw fences while editing").not.toContain(":::details");
});
