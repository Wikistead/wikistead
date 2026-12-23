import { test, expect } from "@playwright/test";
import { openDemo, openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
// A sniffed PDF renders in our pdf.js inside `sandbox="allow-scripts"` without `allow-same-origin`,
// so attacker-supplied PDF bytes stay in an opaque origin. Server-side sniffing has its own tests.
// The PDF below is valid (xref table and content stream), so pdf.js really paints a canvas.
const MINIMAL_PDF = Buffer.from("JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAyMDAgMjAwXS9Db250ZW50cyA0IDAgUi9SZXNvdXJjZXM8PD4+Pj4KZW5kb2JqCjQgMCBvYmoKPDwvTGVuZ3RoIDMwPj5zdHJlYW0KMCAwIDEgcmcgMjAgMjAgMTIwIDEyMCByZSBmCmVuZHN0cmVhbQplbmRvYmoKeHJlZgowIDUKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTQgMDAwMDAgbiAKMDAwMDAwMDEwNSAwMDAwMCBuIAowMDAwMDAwMTk5IDAwMDAwIG4gCnRyYWlsZXI8PC9TaXplIDUvUm9vdCAxIDAgUj4+CnN0YXJ0eHJlZgoyNzMKJSVFT0YK", "base64");

test("a sniffed PDF renders in a sandboxed opaque-origin pdf.js frame", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  await enterEdit(page);

  // upload through the panel, where confirm sniffs inline_kind = pdf
  const name = `e2e-${Date.now().toString(36)}.pdf`;
  await page.click("[data-testid=page-overflow-trigger]");
  await page.click("[data-testid=attachments-toggle]");
  await expect(page.getByTestId("attachments-panel")).toBeVisible();
  await sleep(200);
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", { name, mimeType: "application/pdf", buffer: MINIMAL_PDF });
  await page.waitForFunction(
    (n) => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes(n)),
    name,
    { timeout: 8000 },
  );
  const pdfId = await page.evaluate(async ({ api, n }) => {
    const list = await (await fetch(`${api}/spaces/demo_space/pages/demo/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json();
    return (list.find((a: { filename: string }) => a.filename === n) as { id: string }).id;
  }, { api: PAGE_API, n: name });

  const linkName = `doc-${Date.now().toString(36)}.pdf`;
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${linkName}](wks-attachment:${pdfId})\n`);
  await page.keyboard.press("ArrowUp"); // caret off the line so the card renders
  await sleep(700);

  // the card mounts the viewer frame with the sandbox
  const pdfCard = page.locator("[data-pane=preview] [data-testid=attachment-card]").filter({ hasText: linkName });
  const frame = pdfCard.locator("[data-testid=attachment-inline-frame]");
  await expect(frame).toHaveCount(1, { timeout: 8000 });
  const sandbox = await frame.getAttribute("sandbox");
  expect(sandbox).toBe("allow-scripts");
  expect(sandbox).not.toContain("allow-same-origin"); // the frame is opaque-origin
  expect(await frame.getAttribute("src")).toContain("/pdf-frame.html");

  // The frame's module script and blob worker must load before pdf.js paints the canvas.
  const pdfFrame = page.frameLocator("[data-testid=attachment-inline-frame]");
  await expect(pdfFrame.locator("canvas")).toHaveCount(1, { timeout: 20000 });
  await expect(pdfFrame.locator("#msg")).toBeHidden();

  // Header click downloads. Only the preview area opens the lightbox.
  const pdfCursor = await pdfCard.locator(".cm-lp-attachment-card").evaluate((el) => getComputedStyle(el).cursor);
  expect(pdfCursor).toBe("pointer");
  const dl = page.waitForEvent("download", { timeout: 10000 });
  await pdfCard.locator(".cm-lp-attachment-name").click();
  await dl;
  await expect(page.getByTestId("attachment-lightbox"), "no lightbox from the header").toHaveCount(0);
});

// The inline chip shows hover and cursor feedback, and a read-mode click downloads non-PDFs.
test("the inline chip shows hover feedback and downloads in read mode", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "chip-affordance");
  await enterEdit(page);
  const name = `e2e-chip-${Date.now().toString(36)}.bin`;
  const binId = await uploadAttachment(page, pageId, name, "application/octet-stream", Buffer.from("binarybytes"));
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`some text [${name}](wks-attachment:${binId}) more\n`);
  await sleep(600);
  const chip = page.getByTestId("attachment-chip").first();
  await expect(chip).toBeVisible();
  expect(await chip.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");
  // publish, then click the chip on the read surface
  await page.getByTestId("publish-page").click();
  await sleep(800);
  const dl = page.waitForEvent("download", { timeout: 10000 });
  await page.getByTestId("attachment-chip").first().click();
  await dl;
});

// The card body opens a lightbox with the same sandbox. Escape closes it.
test("the PDF card opens a sandboxed lightbox and Escape closes it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "pdf-lightbox");
  await enterEdit(page);
  const name = `e2e-lb-${Date.now().toString(36)}.pdf`;
  const pdfId = await uploadAttachment(page, pageId, name, "application/pdf", MINIMAL_PDF);

  const linkName = `lb-${Date.now().toString(36)}.pdf`;
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${linkName}](wks-attachment:${pdfId})\n`);
  await page.keyboard.press("ArrowUp");
  await sleep(700);

  const pdfCard = page.locator("[data-pane=preview] [data-testid=attachment-card]").filter({ hasText: linkName });
  await expect(pdfCard.locator("[data-testid=attachment-inline-frame]")).toHaveCount(1, { timeout: 8000 });

  // the hover overlay (zoom-in) captures the expand click
  const expand = pdfCard.locator("[data-testid=attachment-expand]");
  await pdfCard.locator(".cm-lp-attachment-framebox").hover(); // the preview owns "open large"
  // on framebox hover the overlay gets pointer-events and a zoom-in cursor
  const hovered = await expand.evaluate((el) => ({ cursor: getComputedStyle(el).cursor, pe: getComputedStyle(el).pointerEvents }));
  expect(hovered.cursor).toBe("zoom-in");
  expect(hovered.pe).toBe("auto");
  // Click via the DOM: Playwright's actionability check races the pointer-events transition.
  await expand.evaluate((el) => (el as HTMLElement).click());

  // same sandbox in the lightbox
  const lb = page.locator("[data-testid=attachment-lightbox]");
  await expect(lb).toHaveCount(1, { timeout: 8000 });
  const lbFrame = lb.locator("[data-testid=attachment-lightbox-frame]");
  const sandbox = await lbFrame.getAttribute("sandbox");
  expect(sandbox).toBe("allow-scripts");
  expect(sandbox).not.toContain("allow-same-origin");
  expect(await lbFrame.getAttribute("src")).toContain("/pdf-frame.html");
  await expect(page.frameLocator("[data-testid=attachment-lightbox-frame]").locator("canvas")).toHaveCount(1, { timeout: 20000 });

  // Escape closes it
  await page.keyboard.press("Escape");
  await expect(lb).toHaveCount(0, { timeout: 4000 });
});

// Upload an attachment to `pageId` through the panel and return its id. mimeType drives the sniff.
async function uploadAttachment(page: import("@playwright/test").Page, pageId: string, name: string, mimeType: string, buffer: Buffer): Promise<string> {
  if ((await page.getByTestId("attachments-panel").count()) === 0) {
    await page.click("[data-testid=page-overflow-trigger]");
    await page.click("[data-testid=attachments-toggle]");
    await expect(page.getByTestId("attachments-panel")).toBeVisible();
    await sleep(150);
  }
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", { name, mimeType, buffer });
  await page.waitForFunction(
    (n) => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes(n)),
    name,
    { timeout: 8000 },
  );
  return page.evaluate(async ({ api, id, n }) => {
    const list = await (await fetch(`${api}/spaces/demo_space/pages/${id}/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json();
    return (list.find((a: { filename: string }) => a.filename === n) as { id: string }).id;
  }, { api: PAGE_API, id: pageId, n: name });
}

// The inline frame re-mounts after publish without a reload, so the widget must not revoke the
// resolver's cached blob URL.
test("the PDF inline frame re-mounts after publish without a reload", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "pdf-publish");
  await enterEdit(page);
  const name = `pub-${Date.now().toString(36)}.pdf`;
  const pdfId = await uploadAttachment(page, pageId, name, "application/pdf", MINIMAL_PDF);

  const linkName = `pub-doc-${Date.now().toString(36)}.pdf`;
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${linkName}](wks-attachment:${pdfId})\n`);
  await page.keyboard.press("ArrowUp");
  await sleep(700);

  await expect(page.locator("[data-testid=attachment-inline-frame]")).toHaveCount(1, { timeout: 8000 });

  // publish is async, so wait for view mode before asserting
  await page.click("[data-testid=publish-page]");
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 15000 }); // publish done → view mode
  // the published body renders one card with its frame
  await expect(page.locator("[data-testid=attachment-card]")).toHaveCount(1, { timeout: 10000 });
  await expect(page.locator("[data-testid=attachment-inline-frame]")).toHaveCount(1, { timeout: 10000 });
});

// A non-inline download card downloads on a click anywhere in its body.
test("a download card downloads on a full-body click", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "download-card");
  await enterEdit(page);
  const binName = `blob-${Date.now().toString(36)}.bin`;
  const binId = await uploadAttachment(page, pageId, binName, "application/octet-stream", Buffer.from("not a pdf, just bytes"));

  const linkName = `download-${Date.now().toString(36)}.bin`;
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${linkName}](wks-attachment:${binId})\n`);
  await page.keyboard.press("ArrowUp");
  await sleep(600);

  const card = page.locator("[data-pane=preview] [data-testid=attachment-card]").filter({ hasText: linkName });
  await expect(card).toBeVisible();
  await expect(card.locator("[data-testid=attachment-inline-frame]")).toHaveCount(0);

  // the card must look clickable: pointer cursor and a hover wash
  const cardBody = card.locator(".cm-lp-attachment-card");
  expect(await cardBody.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");
  const restingBg = await cardBody.evaluate((el) => getComputedStyle(el).backgroundColor);
  await cardBody.hover();
  const hoverBg = await cardBody.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(hoverBg).not.toBe(restingBg);

  // clicking the body (outside the button) downloads
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 8000 }),
    card.locator(".cm-lp-attachment-name").click(),
  ]);
  expect(download.suggestedFilename()).toBeTruthy();
});

// A PDF chip has no preview, so it downloads like other chips and never opens the lightbox.
test("a PDF inline chip downloads and never opens the lightbox", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "pdf-chip-download");
  await enterEdit(page);
  const name = `e2e-chip-${Date.now().toString(36)}.pdf`;
  const pdfId = await uploadAttachment(page, pageId, name, "application/pdf", MINIMAL_PDF);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`ref inline [${name}](wks-attachment:${pdfId}) here\n`);
  await sleep(800); // let the metadata sniff resolve
  const chip = page.getByTestId("attachment-chip").first();
  await expect(chip).toBeVisible();
  expect(await chip.evaluate((el) => getComputedStyle(el).cursor), "pointer cursor").toBe("pointer");
  await page.getByTestId("publish-page").click();
  await sleep(800);
  await sleep(400);
  const dl = page.waitForEvent("download", { timeout: 10000 });
  await page.getByTestId("attachment-chip").first().click();
  await dl;
  await expect(page.getByTestId("attachment-lightbox"), "the chip never opens the lightbox").toHaveCount(0);
});

// The inline PDF card has two targets (header downloads, preview expands), so hover feedback must
// apply only to the region under the pointer.
test("hovering dims the preview only while the pointer is over it, not over the header", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "pdf-hover-region");
  await enterEdit(page);
  const name = `e2e-hv-${Date.now().toString(36)}.pdf`;
  const pdfId = await uploadAttachment(page, pageId, name, "application/pdf", MINIMAL_PDF);
  const linkName = `hv-${Date.now().toString(36)}.pdf`;
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${linkName}](wks-attachment:${pdfId})\n`);
  await page.keyboard.press("ArrowUp");
  await sleep(700);

  const card = page.locator("[data-pane=preview] [data-testid=attachment-card]").filter({ hasText: linkName });
  await expect(card.locator("[data-testid=attachment-inline-frame]")).toHaveCount(1, { timeout: 8000 });
  const expand = card.locator("[data-testid=attachment-expand]");
  const header = card.locator(".cm-lp-attachment-card");
  const dl = card.locator(".cm-lp-attachment-dl");
  const overlay = () => expand.evaluate((el) => ({ opacity: getComputedStyle(el).opacity, pe: getComputedStyle(el).pointerEvents }));

  // preview hover: dim and expand icon
  await card.locator(".cm-lp-attachment-framebox").hover();
  await sleep(250);
  const onPreview = await overlay();
  expect(onPreview.opacity, "preview dims on hover").toBe("1");
  expect(onPreview.pe).toBe("auto");

  // header hover: the download affordance, with the overlay hidden again
  await header.hover();
  await sleep(250);
  const onHeader = await overlay();
  expect(onHeader.opacity, "preview untouched on header hover").toBe("0");
  expect(onHeader.pe, "overlay stays click-through").toBe("none");
  expect(await dl.evaluate((el) => getComputedStyle(el).opacity), "download icon is prominent").toBe("1");
});

// A download card has no preview, so hovering it anywhere lights the download icon.
test("a download card highlights its download icon on hover", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "download-hover");
  await enterEdit(page);
  const name = `e2e-dlh-${Date.now().toString(36)}.bin`;
  const binId = await uploadAttachment(page, pageId, name, "application/octet-stream", Buffer.from("binarybytes"));
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(`\n[${name}](wks-attachment:${binId})\n`);
  await page.keyboard.press("ArrowUp");
  await sleep(700);
  const card = page.locator("[data-pane=preview] [data-testid=attachment-card]").filter({ hasText: name });
  await expect(card).toHaveCount(1, { timeout: 8000 });
  await expect(card.locator("[data-testid=attachment-inline-frame]"), "no preview frame").toHaveCount(0);
  const dl = card.locator(".cm-lp-attachment-dl");
  expect(await dl.evaluate((el) => getComputedStyle(el).opacity), "faint before hover").not.toBe("1");
  await card.locator(".cm-lp-attachment-card").hover();
  await sleep(250);
  expect(await dl.evaluate((el) => getComputedStyle(el).opacity), "prominent on hover").toBe("1");
});
