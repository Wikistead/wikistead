import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// Prose is proportional and vim switches to the monospace grid, which is only downloaded when used.
// Checked by the computed font-family and document.fonts.
const bodyFace = () => `(() => {
  const el = document.querySelector('.cm-content');
  return el ? getComputedStyle(el).fontFamily : null;
})()`;

/** Families the browser actually loaded. */
const loadedFamilies = () => `[...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family))].sort()`;

test("prose is proportional unless vim is on", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); localStorage.removeItem("wks.editorVim"); } catch { /* private */ } });
  await openScratch(page, `fonts-vim-${Date.now()}`);
  await enterEdit(page);
  await sleep(1200);

  const off = await page.evaluate(bodyFace());
  expect(off, "editor has a font").toBeTruthy();
  expect(off, "vim off: proportional").toContain("Inter");
  expect(off, "not monospace").not.toContain("Sarasa");

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-vim-on", "");
    document.documentElement.setAttribute("data-vim-mono", "");
  });
  // `font-display: swap`: wait for the face to switch.
  await page.waitForFunction(`${bodyFace()}?.includes('Sarasa Fixed J')`, undefined, { timeout: 10_000 });
  const on = await page.evaluate(bodyFace());
  expect(on, "vim on: monospace grid").toContain("Sarasa Fixed J");

  await page.evaluate(() => document.documentElement.removeAttribute("data-vim-mono"));
  await sleep(300);
  expect(await page.evaluate(bodyFace()), "proportional again").toContain("Inter");
});

// Code staying monospace is tested in FontProvider.test.ts and fonts-vim-mono-code.spec.ts.

test("the monospace font is downloaded only when vim is on", async ({ page }) => {
  test.setTimeout(180_000);
  // Sarasa Fixed J is about 1.5MB per weight, so it must be fetched only when vim needs it.
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); localStorage.removeItem("wks.editorVim"); } catch { /* private */ } });
  await openScratch(page, `fonts-vim-lazy-${Date.now()}`);
  await enterEdit(page);
  await sleep(1500);

  const atRest = (await page.evaluate(loadedFamilies())) as string[];
  expect(atRest.length, "fonts loaded").toBeGreaterThan(0);
  expect(atRest, `Sarasa fetched with vim off :: ${JSON.stringify(atRest)}`)
    .not.toContain("Sarasa Fixed J");

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-vim-on", "");
    document.documentElement.setAttribute("data-vim-mono", "");
  });
  await page.waitForFunction(`${loadedFamilies()}.includes('Sarasa Fixed J')`, undefined, { timeout: 15_000 })
    .catch(() => { /* asserted below */ });
  const afterVim = (await page.evaluate(loadedFamilies())) as string[];
  expect(afterVim, `Sarasa not fetched with vim on :: ${JSON.stringify(afterVim)}`).toContain("Sarasa Fixed J");
});
