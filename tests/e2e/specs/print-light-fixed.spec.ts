import { test, expect, type Browser } from "@playwright/test";
import { openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Print is always a white sheet with dark text. Dropping the dark stylesheet is not enough: the dark --fg
// is light grey, and a plain `:root` override loses to `:root[data-theme="dark"]` in tokens.css.
async function printedColours(browser: Browser, theme: "dark" | "light") {
  const ctx = await newContext(browser);
  const p = await ctx.newPage();
  await p.addInitScript((t) => localStorage.setItem("wks.theme", t), theme);
  await openScratch(p, `print-${theme}-${Date.now()}`);
  await sleep(400);
  await p.emulateMedia({ media: "print" });
  const out = await p.evaluate(() => {
    const rgb = (s: string) => (s.match(/\d+/g) ?? ["0"]).map(Number);
    const root = document.querySelector("[data-print-root]") as HTMLElement | null;
    const cs = root ? getComputedStyle(root) : getComputedStyle(document.body);
    return { bg: rgb(cs.backgroundColor), fg: rgb(cs.color), hasRoot: !!root };
  });
  await ctx.close();
  return out;
}

for (const theme of ["dark", "light"] as const) {
  test(`the ${theme}-theme print surface is a white sheet with dark text`, async ({ browser }) => {
    const c = await printedColours(browser, theme);
    expect(c.bg[0], "white sheet").toBeGreaterThan(240);
    expect(c.fg[0], "dark text — a light --fg here prints faint and unreadable").toBeLessThan(90);
  });
}
