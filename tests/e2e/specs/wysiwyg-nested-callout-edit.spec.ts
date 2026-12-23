import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is a hide-marks setting on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// A callout nested in columns/tabs gets its own hover edit button in WYSIWYG, since the syntax never
// reveals there.
test("a WYSIWYG callout inside columns has a hover edit button", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await openScratch(page, "wys-nested-callout");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(
    "::::columns\n:::column\n:::warning\nnested watch\n:::\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n",
  );
  await sleep(500);
  await enterHideMarks(page);
  await sleep(500);

  // the columns container renders the nested callout with no raw syntax
  const columns = page.locator("[data-pane=preview] [data-testid=macro-columns]").first();
  await expect(columns).toBeVisible();
  const nestedCallout = columns.locator(".cm-lp-callout-panel").first();
  await expect(nestedCallout).toBeVisible();
  const raw = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(raw).not.toContain(":::warning");

  // hovering the nested callout reveals its edit button
  await nestedCallout.hover();
  const edit = columns.getByTestId("nested-macro-edit").first();
  await expect(edit, "the nested callout has a hover edit button").toBeVisible();

  // clicking it mounts the callout editor in place
  await edit.click();
  await sleep(300);
  await expect(page.getByTestId("callout-edit-type")).toBeVisible();

  expect(errors, errors.join(" | ")).toHaveLength(0);
});
