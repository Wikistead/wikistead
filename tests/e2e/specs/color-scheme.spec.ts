import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// `color-scheme` must follow the theme, so that browser-drawn chrome (date popups, spinners,
// file buttons, scrollbars, caret) is not rendered light in dark mode.

/** Input types with browser-drawn chrome. */
const NATIVE_TYPES = ["date", "datetime-local", "month", "week", "time", "number", "file", "color", "range"];

async function schemeOf(page: import("@playwright/test").Page) {
  return page.evaluate((types) => {
    const sel = types.map((t) => `input[type="${t}"]`).join(",");
    const found = [...document.querySelectorAll<HTMLInputElement>(sel)].map((el) => ({
      type: el.type,
      // computed on the control, since color-scheme inherits from the root
      scheme: getComputedStyle(el).colorScheme,
    }));
    return { root: getComputedStyle(document.documentElement).colorScheme, found };
  }, NATIVE_TYPES);
}

test("the theme reaches the chrome the browser draws", async ({ page }) => {
  test.setTimeout(120_000);
  await openDemo(page);
  // No screen here renders a visible native control, so inject probes to check that the
  // declaration on :root reaches them.
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 20_000 });
  await page.evaluate((types) => {
    const host = document.createElement("div");
    host.id = "scheme-probe";
    for (const t of types) {
      const i = document.createElement("input");
      i.type = t;
      host.appendChild(i);
    }
    document.body.appendChild(host);
  }, NATIVE_TYPES);
  await sleep(400);

  // explicit dark, as the theme switcher sets it
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await sleep(200);
  const dark = await schemeOf(page);
  expect(dark.found.length, "the fixture has native controls to measure").toBeGreaterThan(0);
  expect(dark.root, "the root declares the dark scheme").toBe("dark");
  for (const c of dark.found) expect(c.scheme, `the ${c.type} control draws its chrome dark`).toBe("dark");

  // explicit light
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await sleep(200);
  const light = await schemeOf(page);
  expect(light.root, "light when the theme is light").toBe("light");
  for (const c of light.found) expect(c.scheme, `the ${c.type} control draws its chrome light`).toBe("light");

  // following the OS, which is the default setting
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "system"));
  await page.emulateMedia({ colorScheme: "dark" });
  await sleep(200);
  expect((await schemeOf(page)).root, "following the OS into dark").toBe("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await sleep(200);
  expect((await schemeOf(page)).root, "and back out of it").toBe("light");

  // print stays light (print.css)
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.emulateMedia({ media: "print" });
  await sleep(200);
  expect((await schemeOf(page)).root, "print is light even from a dark screen").toBe("light");
  await page.emulateMedia({ media: null, colorScheme: null });
});
