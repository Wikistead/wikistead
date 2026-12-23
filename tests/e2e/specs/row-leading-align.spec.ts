import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// In one table a person's name and a group's name start at the same x: the 24px avatar and the group icon
// share one box. Rows are compared with each other. GET /members is stubbed to add a member
// with a `pictureUrl`, so an <img> and a drawn initial can be compared.
const WITH_PICTURE = {
  members: [
    { sub: "pic", email: "pic@x.test", displayName: "Has Picture", pictureUrl: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", role: "member", groups: ["wiki Editors"], createdAt: "2026-01-01T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
    { sub: "noimg", email: "noimg@x.test", displayName: "No Picture", pictureUrl: null, role: "member", groups: ["wiki Editors"], createdAt: "2026-01-02T00:00:00Z", identitySource: "oidc", hasPassword: false, deactivatedAt: null },
  ],
};

/** Left edge of an element, rounded. */
const leftOf = (l: import("@playwright/test").Locator) =>
  l.evaluate((el) => Math.round(el.getBoundingClientRect().left));

test("a group's name starts where a person's name starts", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("member-row-group").first()).toBeVisible({ timeout: 10_000 });
  await sleep(400);

  const personName = page.getByTestId("member-name").first();
  const groupName = page.getByTestId("group-name").first();
  await expect(groupName, "a group row names itself in a measurable element").toBeVisible();

  const [person, group] = await Promise.all([leftOf(personName), leftOf(groupName)]);
  expect(group, `name left edges must agree — person ${person}, group ${group}`).toBe(person);

  // The leading visuals (the first element in the identity cell) stay aligned too.
  const firstInCell = (row: import("@playwright/test").Locator) =>
    row.locator("td").first().locator("> span > *").first();
  const [pLead, gLead] = await Promise.all([
    leftOf(firstInCell(page.locator("tr").filter({ has: page.getByTestId("member-name") }).first())),
    leftOf(firstInCell(page.getByTestId("member-row-group").first())),
  ]);
  expect(gLead, `leading edges must stay together — person ${pLead}, group ${gLead}`).toBe(pLead);
});

test("an avatar image and a drawn initial occupy the same box", async ({ page }) => {
  await page.route("**/api/members", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(WITH_PICTURE) })
      : r.fallback());
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByText("Has Picture")).toBeVisible({ timeout: 10_000 });
  await sleep(400);

  const nameIn = (who: string) => page.locator("tr", { hasText: who }).getByTestId("member-name").first();
  const [withPic, without] = await Promise.all([leftOf(nameIn("Has Picture")), leftOf(nameIn("No Picture"))]);
  expect(withPic, `a picture must not move the name — ${withPic} vs ${without}`).toBe(without);
});
