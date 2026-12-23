import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openDemo, sleep } from "../helpers";

// The roles tab and space grant picker offer every built-in role the server declares, and no
// single-verb role (composing one is a custom role).
const ROLES_SRC = resolve(import.meta.dirname, "../../../apps/server/src/routes/roles.ts");

/** Single-verb role names that must not appear. */
const RETIRED_NOUNS = ["access-manager", "deleter", "sharer", "settings-editor"];

test("built-in roles match across screens with no single-verb roles", async ({ page }) => {
  const src = readFileSync(ROLES_SRC, "utf8");
  const builtIns = [...src.matchAll(/\{\s*name:\s*'([a-z-]+)',\s*capabilities:/g)].map((m) => m[1]!);
  expect(builtIns, "the server role list was read").toContain("manager");
  for (const n of RETIRED_NOUNS) {
    expect(builtIns, `${n} is not a built-in`).not.toContain(n);
  }

  await openDemo(page);

  // The Roles tab
  await page.goto("/admin/roles");
  await expect(page.getByTestId("roles-list-resource")).toBeVisible({ timeout: 10_000 });
  await sleep(400);
  const listed = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-testid^='builtin-role-']"))
      .map((el) => el.getAttribute("data-testid")!.replace(/^builtin-role-/, "")),
  );
  for (const n of builtIns) {
    expect([...new Set(listed)], `the Roles tab names the built-in ${n}`).toContain(n);
  }
  for (const n of RETIRED_NOUNS) {
    expect([...new Set(listed)], `${n} is gone from the Roles tab`).not.toContain(n);
  }

  // The space grant picker, seen by a manager
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });
  await sleep(300);
  // the DS Select portals its listbox, so the options exist only while it is open
  await page.getByTestId("space-grant-capability").click();
  await sleep(400);
  const offered = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[role=option]")).map((o) => o.textContent!.trim()),
  );
  expect(offered.length, "the listbox opened").toBeGreaterThan(3);
  for (const n of RETIRED_NOUNS) {
    expect(offered, `the picker does not offer ${n}`).not.toContain(n);
  }
  // One-directional: extra entries are custom roles.
  for (const n of builtIns) {
    expect(offered, `the picker offers the built-in ${n}`).toContain(n);
  }
});
