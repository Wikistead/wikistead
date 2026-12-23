import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { openDemo, sleep } from "../helpers";

// `/admin/roles` shows what each built-in role can do, including capabilities reached through the
// closure (e.g. manager → moderate), via the RoleTip hover window. The expected sets come from the
// tables in `role-capability-list.test.ts` (kept equal to a real OpenFGA store) and the labels from the
// locale file, so neither is hand-copied here.
const WEB = resolve(import.meta.dirname, "../../../apps/web/src");

function parseTable(src: string, name: string): Record<string, string[]> {
  const block = new RegExp(`${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(src)?.[1];
  expect(block, `${name} is rendered`).toBeTruthy();
  const out: Record<string, string[]> = {};
  for (const m of block!.matchAll(/^\s*(\w+):\s*\[([^\]]*)\]/gm)) {
    out[m[1]!] = [...m[2]!.matchAll(/"(\w+)"/g)].map((c) => c[1]!);
  }
  return out;
}

test("the roles list's hover window lists each built-in role's capabilities", async ({ page }) => {
  const nouns = readFileSync(resolve(WEB, "settings/role-nouns.ts"), "utf8");
  const measured = parseTable(nouns, "BUILTIN_EFFECTIVE_CAPS");
  const tiers = parseTable(nouns, "TENANT_TIER_CAPS");
  const capNoun = Object.fromEntries(
    [...(/CAP_NOUN[^=]*=\s*\{([\s\S]*?)\n\};/.exec(nouns)?.[1] ?? "").matchAll(/(\w+):\s*"(\w+)"/g)].map((m) => [m[1]!, m[2]!]),
  );
  const locale = JSON.parse(readFileSync(resolve(WEB, "i18n/locales/en.json"), "utf8")) as {
    adminRoles: { cap: Record<string, string> };
  };
  const labelOf = (cap: string) => {
    const label = locale.adminRoles.cap[cap];
    expect(label, `the vocabulary names "${cap}"`).toBeTruthy();
    return label!;
  };
  expect(Object.keys(measured).length, "the capability table was read").toBeGreaterThan(3);
  expect(tiers.admin?.length, "the tenant tier table was read").toBeGreaterThan(1);

  await openDemo(page);
  await page.goto("/admin/roles");
  await expect(page.getByTestId("roles-list-resource")).toBeVisible({ timeout: 10_000 });
  await sleep(400);

  // Read one window: tap the name (the same toggle a touch user has), read the list items from the
  // tooltip layer (Radix also keeps an offscreen copy for aria), then tap again to close it.
  const readWindow = async (name: string): Promise<string[]> => {
    const tip = page.getByTestId(`role-tip-${name}`);
    await expect(tip, `${name} is drawn as its name`).toBeVisible();
    await tip.click();
    const panel = page.getByRole("tooltip").getByTestId(`role-tip-${name}-content`);
    await expect(panel, `${name}'s name raises its window`).toBeVisible({ timeout: 5000 });
    const items = await panel.locator("li").allInnerTexts();
    // A second tap toggles off, but hover keeps it open while the pointer rests on the trigger, so move
    // the pointer away first.
    await page.keyboard.press("Escape");
    await page.mouse.move(4, 4);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    return items.map((s) => s.trim());
  };

  // Every space/page built-in rendered as a row.
  for (const [cap, noun] of Object.entries(capNoun)) {
    if ((await page.getByTestId(`builtin-role-${noun}`).count()) === 0) continue;
    const got = await readWindow(noun);
    const expected = (measured[cap] ?? []).map(labelOf);
    expect([...got].sort(), `${noun}: the window lists the role's capabilities`).toEqual([...expected].sort());
  }

  // The tenant tier row: admin's window lists the tier table.
  const adminGot = await readWindow("admin");
  expect([...adminGot].sort(), "admin: the window lists the tier structure").toEqual(
    [...(tiers.admin ?? []).map(labelOf)].sort(),
  );

  // Named explicitly: a manager moderates, through space#moderator = … or manager.
  expect((await readWindow("manager")).join("\n")).toContain(labelOf("moderate"));
});
