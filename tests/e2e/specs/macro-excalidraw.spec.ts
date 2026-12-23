import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// ```excalidraw is a fence macro edited in a modal. liveRender previews with exportToSvg (no React in CM);
// the edit button opens a plain-DOM modal that mounts the real <Excalidraw> component under React 19.
// Save writes the scene back to the fence, and the source round-trips.
test("```excalidraw mounts Excalidraw in the modal, saves back and round-trips its source", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "excalidraw");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["```excalidraw", "```", "", "below"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);

  // The empty-scene preview renders (the empty-fence placeholder is covered in macro-fixes).
  const macro = page.locator("[data-pane=preview] [data-testid=macro-excalidraw]");
  await expect(macro).toBeVisible();

  // A body click only selects the atom (ring). The ✎ button opens the modal.
  await macro.click();
  await expect(macro.locator("xpath=ancestor::*[contains(@class,'cm-lp-atom-sel')]")).toHaveCount(1);
  await expect(page.getByTestId("macro-modal")).toHaveCount(0);
  await page.getByTestId("macro-edit").click();
  await expect(page.getByTestId("macro-modal")).toBeVisible();
  await expect(page.locator(".wks-macro-modal .excalidraw")).toBeVisible({ timeout: 20000 });

  // Save writes back and closes.
  await page.getByTestId("macro-modal-save").click();
  await expect(page.getByTestId("macro-modal")).toHaveCount(0);
  await sleep(200);

  // Round trip: the fence still renders as the macro after editing.
  await expect(page.locator("[data-pane=preview] [data-testid=macro-excalidraw]")).toBeVisible();
});
