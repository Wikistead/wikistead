import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, setPublicSurface, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Print pagination. CodeMirror virtualizes, so printing the live surface gives one screenful. A
// body-level PrintSurface portal renders the full published Markdown; @media print shows only the portal,
// so long content paginates and title and callout colours are kept.
async function makePublic(id: string) {
  const r = await fetch(`${API}/pages/${id}/public`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ public: true }),
  });
  if (!r.ok) throw new Error(`makePublic ${r.status}`);
}

test("print shows the static portal with title and callout colour and hides the live app", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, `print-${Date.now().toString(36)}`);
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText(":::note[Label]\ncallout body five oh five\n:::\n\nplain text\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(1000);
  // Enable the public surface first: POST /pages/:id/public is 403 while it is off.
  await setPublicSurface(authed, true);
  await makePublic(id);

  // Outside print the portal is hidden (display:none).
  expect(await authed.locator("[data-print-root]").evaluate((el) => getComputedStyle(el).display), "off-print: portal hidden").toBe("none");

  await authed.emulateMedia({ media: "print" });
  await sleep(150);
  // In print the portal is shown and every other body child is hidden.
  expect(await authed.locator("[data-print-root]").evaluate((el) => getComputedStyle(el).display), "print: portal shown").toBe("block");
  const appHidden = await authed.evaluate(() =>
    [...document.body.children]
      .filter((c) => !c.hasAttribute("data-print-root"))
      .every((c) => getComputedStyle(c).display === "none"),
  );
  expect(appHidden, "print: the live app root is display:none").toBe(true);
  // So the live CM surface is not visible.
  expect(await authed.locator("[data-pane=preview]").first().isVisible(), "print: live surface not visible").toBe(false);
  // The title and the callout body are in the static render.
  await expect(authed.getByTestId("print-title"), "the title prints").toHaveText(/print-/);
  await expect(authed.locator("[data-print-root]"), "the callout body prints").toContainText("callout body five oh five");
  // Colour fidelity is forced on the portal root.
  const adjust = await authed.locator("[data-print-root]").evaluate((el) => {
    const cs = getComputedStyle(el) as CSSStyleDeclaration & { printColorAdjust?: string; webkitPrintColorAdjust?: string };
    return cs.printColorAdjust ?? cs.webkitPrintColorAdjust ?? "";
  });
  expect(adjust, "the portal forces exact colour").toBe("exact");
});

// A document longer than one sheet paginates: page.pdf() spans several sheets and includes the last
// paragraph.
test("a long page paginates across multiple sheets with the full content", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `print-long-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  let md = "# Long\n\nMARKER_TOP first.\n\n";
  for (let i = 0; i < 120; i++) md += `Paragraph ${i}: the quick brown fox jumps over the lazy dog to fill the sheet.\n\n`;
  md += "MARKER_BOTTOM final.\n";
  await page.keyboard.insertText(md);
  await sleep(600);
  await page.getByTestId("publish-page").click();
  await sleep(1200);

  // The portal has the whole document (both markers, one of which live CM would virtualise away).
  const body = page.locator("[data-print-root] [data-testid=print-body]");
  await expect(body).toContainText("MARKER_TOP");
  await expect(body).toContainText("MARKER_BOTTOM");

  // The PDF spans several sheets.
  const pdf = await page.pdf({ format: "A4" });
  const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
  expect(pages, "the long document paginated").toBeGreaterThan(1);
});
