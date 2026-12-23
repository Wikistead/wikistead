import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";
import { LOCKED_SPACE_ID, LOCKED_PAGE_ID } from "../fixtures";
test("attachments upload and download, and an inaccessible page is refused", async ({ page, request }) => {
  await openDemo(page);

  // open the attachments panel from the ⋯ menu, then upload (presign -> PUT -> confirm)
  await page.click("[data-testid=page-overflow-trigger]");
  await page.click("[data-testid=attachments-toggle]");
  await expect(page.getByTestId("attachments-panel")).toBeVisible();
  await sleep(200);
  await page.setInputFiles("[data-testid=attachments-panel] input[type=file]", {
    name: "hello-e2e.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hello from e2e"),
  });
  // the uploaded file appears in the list (robust to any pre-existing items)
  await page.waitForFunction(
    () => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes("hello-e2e.txt")),
    undefined,
    { timeout: 8000 },
  );

  // GET /download re-checks FGA `view` and returns a fresh presigned URL. The app navigates to it,
  // so CORS is not involved. Fetch it from node here.
  const downloadUrl = await page.evaluate(async (api) => {
    const list = await (await fetch(`${api}/spaces/demo_space/pages/demo/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json();
    const mine = list.find((a: { filename: string }) => a.filename === "hello-e2e.txt");
    const meta = await (await fetch(`${api}/attachments/${mine.id}/download`, { headers: { Authorization: "Bearer dev-token" } })).json();
    return meta.downloadUrl as string;
  }, PAGE_API);
  const body = await request.get(downloadUrl);
  expect(body.status()).toBe(200);
  expect(await body.text()).toBe("hello from e2e");

  // On a locked page (no FGA grant), uploading and listing are both refused.
  const forbidden = await page.evaluate(async ({ api, space, pageId }) => {
    const presign = await fetch(`${api}/spaces/${space}/pages/${pageId}/attachments/presign`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ filename: "x.txt", contentType: "text/plain" }),
    });
    const listing = await fetch(`${api}/spaces/${space}/pages/${pageId}/attachments`, { headers: { Authorization: "Bearer dev-token" } });
    return { presign: presign.status, list: listing.status };
  }, { api: PAGE_API, space: LOCKED_SPACE_ID, pageId: LOCKED_PAGE_ID });
  expect(forbidden.presign).toBe(403); // upload (edit) denied
  // Listing is view-gated and returns 404 so the page's existence is not revealed.
  expect(forbidden.list).toBe(404);
});
