import { test, expect } from "@playwright/test";

// Every sign-in method row (password, OIDC connections, "add a connection") shares one row shape:
// padding and the on/off control's position. Rows are found by `data-method-row` and compared by
// computed style.
test("every sign-in method is the same kind of row", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 15_000 });

  const measure = () => page.evaluate(() => {
    const list = document.querySelector("[data-testid=sign-in-methods-list]")!;
    return [...list.querySelectorAll<HTMLElement>("[data-method-row]")].map((row) => {
      const cs = getComputedStyle(row);
      // the row's first switch is the method's on/off. A connection row also has an MCP switch further down
      const sw = row.querySelector("[data-slot=switch], button[role=switch]");
      const head = row.firstElementChild;
      return {
        id: row.getAttribute("data-testid") ?? "?",
        pad: `${cs.paddingTop}/${cs.paddingRight}/${cs.paddingBottom}/${cs.paddingLeft}`,
        inList: list.contains(row),
        // the on/off control sits on the row's first line
        switchInHead: sw ? !!head?.contains(sw) : null,
      };
    });
  });

  const rows = await measure();
  expect(rows.length, "the list drew rows to compare").toBeGreaterThan(1);
  expect([...new Set(rows.map((r) => r.pad))], `rows disagree on padding: ${JSON.stringify(rows)}`).toHaveLength(1);
  expect(rows.filter((r) => r.switchInHead === false).map((r) => r.id), "every switch sits on the row's first line").toEqual([]);

  // Adding a connection extends the list. No card opens beside it.
  await page.getByTestId("admin-connection-add").click();
  await expect(page.getByTestId("admin-connection-form")).toBeVisible();
  const withForm = await measure();
  expect(withForm.some((r) => r.id === "admin-connection-form"), "the add form is a row in the list").toBe(true);
  expect([...new Set(withForm.map((r) => r.pad))], `the add row disagrees on padding: ${JSON.stringify(withForm)}`).toHaveLength(1);
});

// No text in a sign-in row is truncated, and a row states its off-reason once. Values marked
// `data-clip="value"` (such as an issuer URL) may be cut off, but any other overflowing text fails.
test("nothing in a sign-in row is cut off and the reason is stated once", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 15_000 });

  const clipped = await page.evaluate(() => {
    const list = document.querySelector("[data-testid=sign-in-methods-list]")!;
    const out: string[] = [];
    for (const row of list.querySelectorAll<HTMLElement>("[data-method-row]")) {
      for (const el of row.querySelectorAll<HTMLElement>("*")) {
        if (el.children.length > 0) continue; // leaves carry the text
        if (el.closest("[data-clip=value]")) continue; // a deliberate one-liner
        if (el.scrollWidth > el.clientWidth + 1) {
          out.push(`${row.getAttribute("data-testid")}: "${(el.textContent ?? "").trim().slice(0, 40)}"`);
        }
      }
    }
    return out;
  });
  expect(clipped, "text cut off inside a sign-in row").toEqual([]);

  // No row states its condition twice.
  const doubled = await page.evaluate(() => {
    const list = document.querySelector("[data-testid=sign-in-methods-list]")!;
    return [...list.querySelectorAll<HTMLElement>("[data-method-row]")]
      .map((row) => ({
        id: row.getAttribute("data-testid") ?? "?",
        reasons: row.querySelectorAll("[data-testid=sign-in-method-blocked], [data-testid=blocked-by-stance]").length,
      }))
      .filter((r) => r.reasons > 1)
      .map((r) => `${r.id}: ${r.reasons} reasons`);
  });
  expect(doubled, "a row saying the same thing twice").toEqual([]);
});

// The same checks with the SSO-required setting on. Only the read is stubbed, since enabling it needs an
// exempt member with a password. The writes are tested server-side in sso-required.
test("a blocked row says why once, and still fits its sentence", async ({ page }) => {
  test.setTimeout(120_000);
  await page.route("**/api/admin/login-methods", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    if (body?.methods?.local) {
      body.methods.local.selected = true;
      body.methods.local.effective = false;
      body.methods.local.blockedByStance = true;
    }
    if (body?.methods?.["platform-oidc"]) body.methods["platform-oidc"].blockedByStance = true;
    body.ssoRequired = { selected: true, biting: true };
    await route.fulfill({ response: res, body: JSON.stringify(body) });
  });

  try {
    await page.goto("/admin/auth");
    await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 15_000 });
    const row = page.getByTestId("sign-in-method-local");
    await expect(row, "the stubbed state reached the screen").toBeVisible();
    await expect(row.getByTestId("blocked-by-stance"), "the row says why it is off").toHaveCount(1);

    const shot = await page.evaluate(() => {
      const row = document.querySelector("[data-testid=sign-in-method-local]") as HTMLElement;
      const clipped: string[] = [];
      for (const el of row.querySelectorAll<HTMLElement>("*")) {
        if (el.children.length > 0 || el.closest("[data-clip=value]")) continue;
        if (el.scrollWidth > el.clientWidth + 1) clipped.push((el.textContent ?? "").trim().slice(0, 40));
      }
      return {
        clipped,
        reasons: row.querySelectorAll("[data-testid=sign-in-method-blocked], [data-testid=blocked-by-stance]").length,
      };
    });
    expect(shot.clipped, "the description survives the badges").toEqual([]);
    expect(shot.reasons, "one reason").toBe(1);

  // A blocked row reads as unusable: the reason is emphasised and the switch does not use the accent.
    const look = await page.evaluate(() => {
      const row = document.querySelector("[data-testid=sign-in-method-local]") as HTMLElement;
      const badge = row.querySelector("[data-testid=blocked-by-stance]") as HTMLElement;
      const track = row.querySelector("[data-testid=local-login-toggle]") as HTMLElement;
      // The knob is painted by the track's background-position (wks-switch, ds-controls.css), so
      // `data-state` gives its position. The muted colour comes from a probe so no constant is hard-coded.
      const probe = document.createElement("div");
      probe.style.background = "var(--panel-3)";
      document.body.appendChild(probe);
      const muted = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const b = getComputedStyle(badge);
      const t = getComputedStyle(track);
      return {
        badgeBorder: b.borderTopWidth,
        badgeColour: b.color,
        // the reason does not look like the row's ordinary text
        nameColour: getComputedStyle(row.querySelector(".font-medium") as HTMLElement).color,
        trackBg: t.backgroundColor,
        checked: track?.getAttribute("data-state") ?? track?.getAttribute("aria-checked"),
        disabled: (track as HTMLButtonElement)?.disabled ?? false,
        rowOpacity: getComputedStyle(row).opacity,
        muted,
      };
    });
  // The reason has a border and a different colour from the row's text.
    expect(parseFloat(look.badgeBorder), `the reason has no border: ${JSON.stringify(look)}`).toBeGreaterThan(0);
    expect(look.badgeColour, `the reason looks like the row's own text: ${JSON.stringify(look)}`)
      .not.toBe(look.nameColour);
  // The track does not use the accent, which would mean "on and working".
    expect(look.trackBg, `the blocked toggle does not use the muted track: ${JSON.stringify(look)}`)
      .toBe(look.muted);
  // The selection is preserved, the switch can be pressed, and the row is not dimmed.
    expect(String(look.checked), "the selection is still shown as made").toMatch(/checked|true/);
    expect(look.disabled, "the switch stays pressable").toBe(false);
    expect(look.rowOpacity, "the row is not dimmed").toBe("1");
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});
