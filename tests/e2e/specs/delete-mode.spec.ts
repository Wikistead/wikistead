import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
// The page menu follows the delete mode: trash only (default and "both") or typed-confirmed permanent
// delete (direct_only).

const setSpaceMode = async (page: import("@playwright/test").Page, spaceId: string, mode: string | null) => {
  const res = await page.request.put(`${API}/spaces/${spaceId}/delete-mode`, {
    headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
    data: { deleteMode: mode },
  });
  expect(res.ok()).toBeTruthy();
};

test("the page menu offers only trash in trash_only and both modes", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "delete-mode-menu");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("delete mode target\n");
  await sleep(600);
  const pageInfo = await (await page.request.get(`${API}/pages/${pageId}`, { headers: { authorization: "Bearer dev-token" } })).json();
  const spaceId = pageInfo.spaceId as string;
  try {
    await page.getByTestId("page-overflow-trigger").click();
    await sleep(300);
    await expect(page.getByTestId("delete-page")).toHaveCount(1);
    await expect(page.getByTestId("delete-page-forever")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await sleep(200);

    // both: permanent delete lives only in the trash screen.
    await setSpaceMode(page, spaceId, "both");
    await page.reload({ waitUntil: "networkidle" });
    await sleep(800);
    await page.getByTestId("page-overflow-trigger").click();
    await sleep(300);
    await expect(page.getByTestId("delete-page")).toHaveCount(1);
    await expect(page.getByTestId("delete-page-forever")).toHaveCount(0);
    await page.keyboard.press("Escape");
  } finally {
    // Other specs expect an empty scratch tree.
    await page.request.delete(`${API}/pages/${pageId}?permanent=true`, { headers: { authorization: "Bearer dev-token" } }).catch(() => {});
    await setSpaceMode(page, spaceId, null);
  }
});

test("direct_only replaces trash with typed-confirmed permanent delete", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "delete-mode-direct");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("direct only target\n");
  await sleep(600);
  const pageInfo = await (await page.request.get(`${API}/pages/${pageId}`, { headers: { authorization: "Bearer dev-token" } })).json();
  const spaceId = pageInfo.spaceId as string;
  try {
    await setSpaceMode(page, spaceId, "direct_only");
    await page.reload({ waitUntil: "networkidle" });
    await sleep(800);
    await page.getByTestId("page-overflow-trigger").click();
    await sleep(300);
    await expect(page.getByTestId("delete-page")).toHaveCount(0);
    await expect(page.getByTestId("delete-page-forever")).toHaveCount(1);
    await page.keyboard.press("Escape");
    // Check the server refusal while the page still exists.
    const res = await page.request.delete(`${API}/pages/${pageId}`, { headers: { authorization: "Bearer dev-token" } });
    expect(res.status()).toBe(400);
    const body = await res.json();
    // Fastify serializes only the static message, which keeps the 400 free of details.
    expect(String(body.message ?? "")).toContain("disabled by policy");
    await page.getByTestId("page-overflow-trigger").click();
    await page.getByTestId("delete-page-forever").click();
    await sleep(400);
    const confirmBtn = page.getByTestId("confirm-delete-page-forever");
    await expect(confirmBtn).toBeDisabled();
    const title = (pageInfo.title as string) || "Untitled";
    await page.getByTestId("typed-confirm-input").fill(title);
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await sleep(900);
    const gone = await page.request.get(`${API}/pages/${pageId}`, { headers: { authorization: "Bearer dev-token" } });
    expect(gone.ok()).toBeFalsy();
  } finally {
    await page.request.delete(`${API}/pages/${pageId}?permanent=true`, { headers: { authorization: "Bearer dev-token" } }).catch(() => {});
    await setSpaceMode(page, spaceId, null);
  }
});
