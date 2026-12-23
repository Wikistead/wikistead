import { test, expect } from "@playwright/test";
import { openDemo, enterEdit, sleep, PAGE_API } from "../helpers";

// A ![alt](wks-attachment:<id>) reference renders as an <img> with a fresh presigned URL from the
// FGA-checked download endpoint. The Y.Text holds only the id, so links do not expire and no bearer
// token lands in CRDT history.
const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("a wks-attachment image renders as <img> while the doc holds only the id", async ({ page }) => {
  await openDemo(page);

  // A separate page under demo_space so the image does not pollute the shared demo doc.
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "P3 image page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);

  // Upload an image through the attachments panel (presign, PUT, confirm).
  await page.click("[data-testid=page-overflow-trigger]");
  await page.click("[data-testid=attachments-toggle]");
  await page.waitForSelector("[data-testid=attachments-panel]");
  await sleep(200);
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", {
    name: "pic.png",
    mimeType: "image/png",
    buffer: Buffer.from(PNG_1x1, "base64"),
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes("pic.png")),
    undefined,
    { timeout: 8000 },
  );
  const attachmentId = await page.evaluate(async ({ api, pageId }) => {
    const list = await (await fetch(`${api}/spaces/demo_space/pages/${pageId}/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json();
    return (list.find((a: { filename: string }) => a.filename === "pic.png") as { id: string }).id;
  }, { api: PAGE_API, pageId });

  // Type the attachment reference into the page, then move the cursor off its line.
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type(`![pic](wks-attachment:${attachmentId})`);
  await page.keyboard.press("Enter");
  await page.keyboard.type("below the image");
  await sleep(500);

  // (1) Renders as an <img> that loads.
  const img = page.locator("[data-pane=preview] img.cm-lp-image");
  await expect(img).toBeVisible();
  await expect
    .poll(async () => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 6000 })
    .toBeGreaterThan(0);

  // The src is a presigned URL (the wks-attachment ref is resolved).
  const src = (await img.getAttribute("src")) ?? "";
  expect(src).toMatch(/^https?:\/\//);
  expect(src).not.toContain("wks-attachment");

  // A standalone image is an atom: moving the caret onto its line selects it. Revealing the raw
  // source needs Ctrl+Enter.
  await page.locator("[data-pane=preview] .cm-content").focus();
  await page.keyboard.press("Control+Home");
  await sleep(300);
  expect(await page.locator("[data-pane=preview] img.cm-lp-image").count(), "caret-on-line selects, not reveals").toBe(1);
  await expect(page.locator("[data-pane=preview] .cm-lp-image-wrap.cm-lp-atom-sel")).toHaveCount(1);
  // Ctrl+Enter reveals the raw Markdown.
  await page.keyboard.press("Control+Enter");
  await sleep(300);
  expect(await page.locator("[data-pane=preview] img.cm-lp-image").count()).toBe(0);

  // (4) The raw source holds only the id, never the presigned URL.
  const raw = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(raw).toContain(`wks-attachment:${attachmentId}`);
  expect(raw).not.toContain(src.split("?")[0]!);
});

test("the / image command uploads and inserts a wks-attachment reference", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "P3 image insert" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content"); // caret in the (empty) doc

  // Image is an insert command in the `/` palette. Choosing it removes the "/image" token and opens the
  // file picker. The chosen file is uploaded and inserted at the caret.
  page.once("filechooser", (fc) =>
    fc.setFiles({ name: "shot.png", mimeType: "image/png", buffer: Buffer.from(PNG_1x1, "base64") }),
  );
  await page.keyboard.type("/image");
  await expect(page.getByTestId("slash-item-image")).toBeVisible();
  await page.keyboard.press("Enter");

  // The inserted image renders as an atom and loads from the attachment.
  const img = page.locator("[data-pane=preview] img.cm-lp-image");
  await expect(img).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(async () => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 6000 })
    .toBeGreaterThan(0);
  // Revealing it (Ctrl+Home, Ctrl+Enter) shows the wks-attachment ref with the filename as alt text.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+Enter");
  await expect
    .poll(async () => page.locator("[data-pane=preview] .cm-content").innerText(), { timeout: 6000 })
    .toMatch(/!\[shot\.png\]\(wks-attachment:/);
});

test("drag-and-drop an image file onto the editor uploads and inserts it", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "P3 image drop" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content"); // caret in the (empty) doc

  // Dispatch a real drop carrying an image File, which the handler uploads and references.
  const dt = await page.evaluateHandle((b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([bytes], "dropped.png", { type: "image/png" }));
    return dataTransfer;
  }, PNG_1x1);
  await page.dispatchEvent("[data-pane=preview] .cm-content", "dragover", { dataTransfer: dt });
  await page.dispatchEvent("[data-pane=preview] .cm-content", "drop", { dataTransfer: dt });

  // The reference renders as a standalone image atom that loads.
  const img = page.locator("[data-pane=preview] img.cm-lp-image");
  await expect(img).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(async () => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 6000 })
    .toBeGreaterThan(0);
  // Revealing it shows the wks-attachment ref.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+Enter");
  await expect
    .poll(async () => page.locator("[data-pane=preview] .cm-content").innerText(), { timeout: 6000 })
    .toMatch(/!\[dropped\.png\]\(wks-attachment:/);
});

// Read-only view mode does not reveal on cursor, so a first-line image (the default selection is at 0)
// still renders as an <img>.
test("view mode renders a first-line image (reveal-on-cursor is off when read-only)", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "P3 image view-mode line1" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);

  // Upload an image via the attachments panel.
  await page.click("[data-testid=page-overflow-trigger]");
  await page.click("[data-testid=attachments-toggle]");
  await page.waitForSelector("[data-testid=attachments-panel]");
  await sleep(200);
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", {
    name: "hero.png", mimeType: "image/png", buffer: Buffer.from(PNG_1x1, "base64"),
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes("hero.png")),
    undefined, { timeout: 8000 });
  const id = await page.evaluate(async ({ api, pageId }) => {
    const list = await (await fetch(`${api}/spaces/demo_space/pages/${pageId}/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json();
    return (list.find((a: { filename: string }) => a.filename === "hero.png") as { id: string }).id;
  }, { api: PAGE_API, pageId });

  // Put the image on line 1.
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type(`![hero](wks-attachment:${id})`);
  await page.keyboard.press("Enter");
  await page.keyboard.type("caption below");
  await sleep(2800); // let the draft persist (collab debounce) before publishing

  // Publish so the view shows it, then reload into view with no prior caret.
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId });
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(600);

  // The image renders and the raw ref is not shown.
  const img = page.locator("[data-pane=preview] img.cm-lp-image");
  await expect(img).toBeVisible();
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("wks-attachment:");
});
