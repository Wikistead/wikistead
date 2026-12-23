import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";

// The shortcut and the menu print the same document, built in the browser from the rendered surface.
// Nothing is fetched from the server.
test("Ctrl+P prints the browser-built document, and asks the server for nothing", async ({ page }) => {
  const requested: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/export.html")) requested.push(r.url()); });
  // The document is printed from an offscreen frame, so its srcdoc shows what was printed. It is read at
  // assertion time because the srcdoc is set after the frame is appended. Uses a published page, since
  // the server export is of the published version.
  const id = await openScratch(page, `printshortcut-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Printed\n\nbody text\n");
  await sleep(1000);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  // Reload so the app re-reads the published body (the publish went straight to the API).
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(800);
  await page.keyboard.press("Control+p");
  await sleep(6000); // the body renders with live macros and waits for them before serializing

  const docs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("iframe")).map((f) => (f as HTMLIFrameElement).srcdoc || ""));
  expect(docs.filter(Boolean).length, "the shortcut built a document to print").toBeGreaterThan(0);
  const doc = docs.filter(Boolean).pop()!;
  expect(doc, "…and it is the export document, wearing the app's own markup").toContain("wks-export-doc");
  expect(doc, "…carrying the page's content").toContain("body text");
  expect(requested, "nothing was fetched from the server to print it").toEqual([]);
});

// The same shortcut on a never-published page: there is no server export, and a title-only document would
// print a blank sheet.
test("Ctrl+P on an unpublished page prints the draft itself, not the application", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __printed: number }).__printed = 0;
    window.print = () => { (window as unknown as { __printed: number }).__printed += 1; };
  });
  const id = await openScratch(page, `printdraft-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Draft only\n\nnever published\n");
  await sleep(900);

  const status = await page.evaluate(async ({ api, pageId }) => {
    const r = await fetch(`${api}/pages/${pageId}/export.html`, { headers: { Authorization: "Bearer dev-token" } });
    return r.status;
  }, { api: PAGE_API, pageId: id });
  expect(status, "the server has no published version to export").toBe(404);

  // The draft still prints: the browser builds the document from the surface and leaves out the app chrome.
  await page.keyboard.press("Control+p");
  await sleep(7000);
  const docs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("iframe")).map((f) => (f as HTMLIFrameElement).srcdoc || "").filter(Boolean));
  expect(docs.length, "the draft produced a document of its own").toBeGreaterThan(0);
  expect(docs.pop()!, "…carrying what the author is looking at").toContain("never published");
});
