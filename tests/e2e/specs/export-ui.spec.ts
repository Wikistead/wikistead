import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import { openDemo, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The space and tenant Markdown ZIP exports download from the UI, including the 413 size-budget message.
async function makeSpaceWithPublishedPage(page: Page, spaceName: string, pageTitle: string): Promise<{ spaceId: string }> {
  return page.evaluate(async ({ api, spaceName, pageTitle }) => {
    const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const sp = await (await fetch(`${api}/spaces`, { method: "POST", headers: H, body: JSON.stringify({ name: spaceName }) })).json() as { id: string };
    const pg = await (await fetch(`${api}/spaces/${sp.id}/pages`, { method: "POST", headers: H, body: JSON.stringify({ title: pageTitle }) })).json() as { id: string };
    // A published page appears as <title>/index.md even with an empty body.
    await fetch(`${api}/pages/${pg.id}/publish`, { method: "POST", headers: H });
    return { spaceId: sp.id };
  }, { api: PAGE_API, spaceName, pageTitle });
}

async function zipEntriesOf(download: import("@playwright/test").Download): Promise<string[]> {
  const path = await download.path();
  const entries = unzipSync(new Uint8Array(readFileSync(path!)));
  return Object.keys(entries);
}

test("space export downloads a ZIP with <root-page>/index.md", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const spaceName = `Export Space ${Date.now()}`;
  const pageTitle = "Exported Page";
  await makeSpaceWithPublishedPage(page, spaceName, pageTitle);
  await page.reload();
  await page.waitForSelector("[data-testid=sidebar]");

  await page.getByTestId("space-switcher").click();
  await page.getByTestId("space-search").fill(spaceName);
  await page.getByTestId("space-option").first().click();
  await sleep(400);

  await page.getByTestId("space-switcher").click();
  await page.getByTestId("space-menu-settings").click();
  await expect(page.getByTestId("space-export-section")).toBeVisible();
  const dl = page.waitForEvent("download");
  await page.getByTestId("space-export").click();
  const download = await dl;
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const names = await zipEntriesOf(download);
  expect(names.some((n) => n.includes("Exported") && n.endsWith("index.md")), `entries: ${names.join(", ")}`).toBe(true);
  await expect(page.getByText("Export downloaded")).toBeVisible();
});

test("tenant export downloads a ZIP with <space>/<page>/index.md", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const spaceName = `Tenant Export ${Date.now()}`;
  await makeSpaceWithPublishedPage(page, spaceName, "Tenant Page");

  await page.goto("/settings/account/data");
  await expect(page.getByTestId("tenant-export-card")).toBeVisible();
  const dl = page.waitForEvent("download");
  await page.getByTestId("tenant-export").click();
  await expect(page.getByTestId("tenant-export")).toBeDisabled();
  const download = await dl;
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const names = await zipEntriesOf(download);
  // Spaces are top-level directories.
  const hit = names.find((n) => n.includes("Tenant-Export") || n.includes("Tenant Export"));
  expect(hit, `no entry for the created space; sample: ${names.slice(0, 10).join(", ")}`).toBeTruthy();
  expect(names.some((n) => n.endsWith("index.md"))).toBe(true);
  await expect(page.getByTestId("tenant-export")).toBeEnabled();
});

test("a 413 shows the too-large message rather than the generic error", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  // Simulate the server's size-budget rejection.
  await page.route("**/spaces/*/export", (route) => route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "export too large" }) }));
  await page.getByTestId("space-switcher").click();
  await page.getByTestId("space-menu-settings").click();
  await page.getByTestId("space-export").click();
  await expect(page.getByText("The export exceeds the size limit", { exact: false })).toBeVisible();
});
