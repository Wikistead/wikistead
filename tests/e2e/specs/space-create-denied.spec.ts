import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A refused space creation explains why and keeps the dialog and typed name. The e2e user is a
// tenant admin, so the 403 is injected into the response.

const dialogInput = (page: import("@playwright/test").Page) => page.getByTestId("rename-dialog").getByRole("textbox");
const dialogSubmit = (page: import("@playwright/test").Page) => page.getByTestId("rename-dialog").getByRole("button", { name: /^(Create|作成)$/ });

async function openNewSpaceDialog(page: import("@playwright/test").Page) {
  await page.getByTestId("space-switcher").click();
  await page.getByTestId("space-new").click();
  await expect(page.getByTestId("rename-dialog")).toBeVisible();
}

test("a refused creation says why, and keeps the typed name", async ({ page }) => {
  await openDemo(page);
  await page.route("**/spaces", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ statusCode: 403, code: "space_creator", error: "Forbidden", message: "space creation is restricted" }) });
  });

  await openNewSpaceDialog(page);
  const typed = `denied-${Date.now()}`;
  await dialogInput(page).fill(typed);
  await dialogSubmit(page).click();

  await expect(page.getByText(/do not have permission to create spaces|スペースを作成する権限がありません/)).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("rename-dialog"), "the dialog stays open on failure").toBeVisible();
  await expect(dialogInput(page), "the typed name survives the failure").toHaveValue(typed);
});

test("the entry point is hidden when the member may not create spaces", async ({ page }) => {
  await page.route("**/me/capabilities", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ canCreateSpaces: false }) }));
  await openDemo(page);
  await page.getByTestId("space-switcher").click();
  await expect(page.getByTestId("space-new"), "no button when creation is not allowed").toHaveCount(0);
});

test("a stale allow flag still shows the error", async ({ page }) => {
  // the capability was revoked mid-session: the cached flag still shows the button
  await page.route("**/me/capabilities", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ canCreateSpaces: true }) }));
  await openDemo(page);
  await page.route("**/spaces", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ statusCode: 403, code: "space_creator", error: "Forbidden", message: "space creation is restricted" }) });
  });

  await openNewSpaceDialog(page);
  await dialogInput(page).fill(`stale-${Date.now()}`);
  await dialogSubmit(page).click();
  await expect(page.getByText(/do not have permission to create spaces|スペースを作成する権限がありません/)).toBeVisible({ timeout: 8000 });
});

test("creation works when allowed", async ({ page }) => {
  await openDemo(page);
  await openNewSpaceDialog(page);
  const name = `ok-${Date.now()}`;
  await dialogInput(page).fill(name);
  await dialogSubmit(page).click();
  await expect(page.getByTestId("rename-dialog"), "a successful creation closes the dialog").toHaveCount(0, { timeout: 10000 });
  await sleep(500);
  await page.getByTestId("space-switcher").click();
  await expect(page.getByTestId("space-menu")).toContainText(name, { timeout: 8000 });
});
