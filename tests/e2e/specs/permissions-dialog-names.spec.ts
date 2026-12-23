import { test, expect } from "@playwright/test";
import postgres from "postgres";
import { openScratch, sleep, PAGE_API, openShareDialog, choosePageMenuItem } from "../helpers";
import { E2E } from "../fixtures";

// The page permissions dialog shows people's names, never a subject id. The principals are members with
// long subs, one with no name, seeded as members rows (the grant guard refuses non-members). The check is
// that the sub itself is not on screen, since a sub can be a UUID.
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");

test("the permissions dialog names people, never their subject id", async ({ page }) => {
  test.setTimeout(180_000);
  const sql = postgres(E2E.pgAdmin);
  // A member with no name: the dialog must not fall back to the id.
  const sub = hex(70);
  // A member with a name, to check that names resolve at all.
  const picked = { named: { sub: hex(64), display_name: `Named Reader ${Date.now().toString(36)}` } };
  try {
    await sql`INSERT INTO members (tenant_id, sub, email, display_name, role)
              VALUES (${E2E.tenant}, ${sub}, NULL, NULL, 'member'),
                     (${E2E.tenant}, ${picked.named.sub}, NULL, ${picked.named.display_name}, 'member')`;
    const pageId = await openScratch(page, `perm-names-${Date.now()}`);

    const seated = await page.evaluate(async ({ api, sub, named, id }) => {
      const grant = await fetch(`${api}/pages/${id}/access`, {
        method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ grantee: `user:${sub}`, relation: "view" }),
      });
      const grant2 = await fetch(`${api}/pages/${id}/access`, {
        method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ grantee: `user:${named}`, relation: "view" }),
      });
      const restrict = await fetch(`${api}/pages/${id}/restrict`, {
        method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ principal: `user:${sub}` }),
      });
      return { grant: grant.status, grant2: grant2.status, restrict: restrict.status, why: await grant.text().catch(() => "") };
    }, { api: PAGE_API, sub: sub!, named: picked.named!.sub, id: pageId });
    expect(seated.grant, `the fixture grant landed :: ${JSON.stringify(seated)}`).toBeLessThan(300);

    try {
      await page.reload();
      await openShareDialog(page); // the header's Share button
      await sleep(600);

      // The access list row exists and does not show the id.
      const grantText = (await page.getByTestId("grant-item").allTextContents()).join(" | ");
      expect(grantText, "the fixture grant is in the list").toContain("(");
      // A member with a name is shown by name.
      expect(grantText, `the named member is shown by name :: ${grantText}`).toContain(picked.named!.display_name!);
      expect(grantText, `the access list printed the subject id :: ${grantText}`).not.toContain(sub!);

      // The restrictions list renders principals separately, so check it too.
      if (seated.restrict < 300) {
        // Restrictions have their own dialog, opened from the page's ⋯ menu.
        await page.getByTestId("share-done").click();
        await choosePageMenuItem(page, "restrict-page");
        await sleep(400);
        const restrictText = (await page.getByTestId("restrict-item").allTextContents()).join(" | ");
        expect(restrictText, `the restriction list printed the subject id :: ${restrictText}`).not.toContain(sub!);
      }

      // And nowhere in the dialog.
      await page.keyboard.press("Escape");
      await openShareDialog(page);
      await sleep(600);
      const whole = (await page.getByTestId("share-dialog").textContent()) ?? "";
      expect(whole, `the subject id is visible somewhere in the dialog :: ${whole.slice(0, 300)}`).not.toContain(sub!);
    } finally {
      await page.evaluate(async ({ api, sub, named, id }) => {
        await fetch(`${api}/pages/${id}/restrict`, {
          method: "DELETE", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
          body: JSON.stringify({ principal: `user:${sub}` }),
        }).catch(() => {});
        for (const who of [sub, named]) {
          await fetch(`${api}/pages/${id}/access`, {
            method: "DELETE", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
            body: JSON.stringify({ grantee: `user:${who}`, relation: "view" }),
          }).catch(() => {});
        }
      }, { api: PAGE_API, sub: sub!, named: picked.named!.sub, id: pageId });
    }
  } finally {
    await sql`DELETE FROM members WHERE tenant_id = ${E2E.tenant} AND sub IN (${sub}, ${picked.named.sub})`;
    await sql.end();
  }
});
