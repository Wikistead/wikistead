import { test, expect, type Page } from "@playwright/test";

// Every role picker reveals what a role confers on hover and on the arrow-key highlight (Radix marks it
// `data-highlighted`), and each option stays a one-line name.
async function optionsOf(page: Page, trigger: string): Promise<{ name: string; revealed: string; insideRow?: boolean }[]> {
  const control = page.getByTestId(trigger).first();
  await control.scrollIntoViewIfNeeded();
  // Arrow keys pressed before focus enters the listbox fall through, so retry the open until it does.
  let inList = false;
  for (let attempt = 0; attempt < 3 && !inList; attempt++) {
    await control.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("[role=option]", { timeout: 5000 });
    inList = await page.waitForFunction(() => document.activeElement?.closest("[role=listbox]") !== null
      || document.activeElement?.getAttribute("role") === "option", undefined, { timeout: 3000 })
      .then(() => true, () => false);
    if (!inList) { await page.keyboard.press("Escape"); await page.waitForTimeout(200); }
  }
  if (!inList) throw new Error(`${trigger}: keyboard focus never entered the listbox`);
  const out: { name: string; revealed: string; insideRow?: boolean }[] = [];
  // Radix opens with the selected item highlighted, so rewind to the top with ArrowUp (it stops at the
  // first item).
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowUp");
  // Read before moving so the first item is included.
  for (let i = 0; i < 12; i++) {
    if (i > 0) await page.keyboard.press("ArrowDown");
    // The reveal is a floating panel, so the option is read for its name only.
    const seen = await page.evaluate(() => {
      const item = document.querySelector("[role=option][data-highlighted]") as HTMLElement | null;
      if (!item) return null;
      const panel = document.querySelector("[data-testid$='-hint'], [data-testid='select-hint']") as HTMLElement | null;
      const visible = panel && getComputedStyle(panel).visibility !== "hidden" && panel.getBoundingClientRect().width > 0;
      return {
        name: (item.textContent ?? "").trim(),
        revealed: visible ? (panel!.textContent ?? "").trim() : "",
        insideRow: item.querySelector(".wks-role-caps") !== null,
      };
    });
    if (seen && !out.some((o) => o.name === seen.name)) out.push(seen);
  }
  await page.keyboard.press("Escape");
  return out;
}

test("a role picker offers names, and points at what they confer", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 15_000 });

  // The row's own picker is on screen without opening the add flow.
  const options = await optionsOf(page, "space-member-role-select");
  expect(options.length, `the picker offered roles: ${JSON.stringify(options)}`).toBeGreaterThan(1);
  // Every option is a name, with no capability list in the label.
  for (const o of options) {
    expect(o.insideRow ?? false, `"${o.name}" draws its capabilities inside the option`).toBe(false);
    expect(o.name.split(/\s+/).length, `"${o.name}" reads as a name, not a list`).toBeLessThan(4);
  }
  // At least one option reveals its capabilities (built-ins have a capability table, a tenant tier has
  // none, see role-option-tips.tsx).
  expect(options.some((o) => o.revealed.length > 0), `no option raised a panel: ${JSON.stringify(options)}`).toBe(true);
  // The panel is the same one the row badges raise: a heading, then the capabilities.
  const withPanel = options.find((o) => o.revealed.length > 0)!;
  expect(withPanel.revealed.length, `the panel carries a heading and the capabilities: ${withPanel.revealed}`).toBeGreaterThan(4);
});

// The closed control also raises the panel, and it is the same element the open list raises.
async function panelOnHover(page: Page, trigger: string): Promise<{ text: string; testId: string | null }> {
  const control = page.getByTestId(trigger).first();
  await control.scrollIntoViewIfNeeded();
  await control.hover();
  // the panel is raised from a pointer event, so give it a frame to paint
  await page.waitForTimeout(300);
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>("[data-testid$='-hint'], [data-testid=select-hint]");
    const visible = panel && getComputedStyle(panel).visibility !== "hidden" && panel.getBoundingClientRect().width > 0;
    return { text: visible ? (panel!.textContent ?? "").trim() : "", testId: panel?.getAttribute("data-testid") ?? null };
  });
}

for (const [where, url, ready, trigger] of [
  ["the space members row", "/spaces/demo_space/settings/members", "space-members", "space-member-role-select"],
  ["the tenant members row", "/admin/members", "members-filter", "member-role-select"],
] as const) {
  test(`${where} says what the current role confers without being opened`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(url);
    await expect(page.getByTestId(ready)).toBeVisible({ timeout: 15_000 });

    const closed = await panelOnHover(page, trigger);
    expect(closed.text, `hovering the closed control raised nothing: ${JSON.stringify(closed)}`).not.toBe("");

    // Counted while the pointer is on the control.
    const whileHovering = await visibleDisclosures(page);
    expect(whileHovering, `one hover should raise one panel, saw ${JSON.stringify(whileHovering)}`).toHaveLength(1);

    // Opening it still works, with the same panel element.
    const open = await optionsOf(page, trigger);
    expect(open.some((o) => o.revealed.length > 0), `the open list stopped revealing: ${JSON.stringify(open)}`).toBe(true);
  });
}

// Counts both panel families (`ui/Select`'s `-hint` and the Radix tooltip's `-content`) so one hover
// showing two panels fails. Visibility is checked by geometry, since a closed tooltip stays in the DOM.
async function visibleDisclosures(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-testid$='-hint'], [data-testid=select-hint], [data-testid$='-content']"))
      .filter((el) => {
        const r = (el as HTMLElement).getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(el as HTMLElement).visibility !== "hidden"
      })
      .map((el) => el.getAttribute("data-testid") ?? "?"))
}

// Every option in the tenant picker explains itself, built-in and custom roles alike.
test("every option in the tenant picker reveals what it confers", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  const options = await optionsOf(page, "member-role-select");
  expect(options.length, `the picker offered roles: ${JSON.stringify(options)}`).toBeGreaterThan(1);
  const silent = options.filter((o) => o.revealed.length === 0).map((o) => o.name);
  expect(silent, "options with no capability panel").toEqual([]);
  for (const o of options) {
    expect(o.insideRow ?? false, `"${o.name}" draws its capabilities inside the option`).toBe(false);
    expect(o.name.split(/\s+/).length, `"${o.name}" reads as a name, not a list`).toBeLessThan(4);
  }
});

// Hidden capability text inside an option would widen the list beyond its names.
test("the list is as wide as its names, not as wide as an explanation", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 15_000 });
  const control = page.getByTestId("space-member-role-select").first();
  await control.scrollIntoViewIfNeeded();
  await control.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("[role=option]", { timeout: 5000 });
  const { list, longest } = await page.evaluate(() => {
    const box = document.querySelector("[data-slot=select-content]") as HTMLElement;
    const names = [...document.querySelectorAll("[role=option]")].map((o) => (o.textContent ?? "").trim());
    return { list: Math.round(box.getBoundingClientRect().width), longest: Math.max(...names.map((n) => n.length)) };
  });
  // a generous allowance for padding, the check mark and the font
  expect(list, `the list is ${list}px for names of at most ${longest} characters`).toBeLessThan(longest * 12 + 80);
  await page.keyboard.press("Escape");
});
