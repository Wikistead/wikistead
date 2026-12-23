import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, resetDoc, sleep } from "../helpers";

// Code follows vim the same way prose does, checked by computed font-family.
// `.wks-prose code/pre` only exists in the editor for nested renders, so the fixture uses `::::columns`.

const insertNested = (page: import("@playwright/test").Page) =>
  page.keyboard.insertText(
    "::::columns\n:::column\nnested `code` here\n\n```\nfence\n```\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n",
  );

const family = (page: import("@playwright/test").Page, sel: string) =>
  page.locator(sel).first().evaluate((el) => getComputedStyle(el).fontFamily);

async function setup(page: import("@playwright/test").Page, lang: string, title: string) {
  await page.addInitScript((l) => {
    try {
      localStorage.setItem("wks.lang", l);
      localStorage.removeItem("wks.editorVim");
    } catch {
      /* private */
    }
  }, lang);
  await openScratch(page, title);
  await enterEdit(page);
  await resetDoc(page);
  await insertNested(page);
  await expect(page.locator(".cm-lp-column.wks-prose").first()).toBeVisible({ timeout: 5000 });
  await sleep(300);
}

async function turnVimOn(page: import("@playwright/test").Page, expectSubstring: string) {
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-vim-on", "");
    document.documentElement.setAttribute("data-vim-mono", "");
  });
  await page.waitForFunction(
    (s) => {
      const el = document.querySelector(".cm-content");
      return !!el && getComputedStyle(el).fontFamily.includes(s);
    },
    expectSubstring,
    { timeout: 15_000 },
  );
}

test("with vim off, code uses Wikistead Code", async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page, "ja", `fonts-code-off-${Date.now()}`);

  const codeFace = await family(page, ".wks-prose code");
  const preFace = await family(page, ".wks-prose pre");
  expect(codeFace, "inline code, vim off").toContain("Wikistead Code");
  expect(preFace, "fenced code, vim off").toContain("Wikistead Code");
  expect(codeFace, "not the vim grid").not.toContain("Sarasa");
  expect(preFace, "not the vim grid").not.toContain("Sarasa");
});

test("with vim on, code matches the vim body font, then reverts", async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page, "ja", `fonts-code-on-${Date.now()}`);

  await turnVimOn(page, "Sarasa Fixed J");
  const proseFace = await family(page, ".cm-content"); // the chain --font-body-vim resolves to
  const codeFace = await family(page, ".wks-prose code");
  const preFace = await family(page, ".wks-prose pre");
  expect(codeFace, "inline code matches prose").toBe(proseFace);
  expect(preFace, "fenced code matches prose").toBe(proseFace);
  expect(codeFace, "the Sarasa chain is in use").toContain("Sarasa Fixed J");

  // revert
  await page.evaluate(() => document.documentElement.removeAttribute("data-vim-mono"));
  await sleep(300);
  const codeFaceOff = await family(page, ".wks-prose code");
  expect(codeFaceOff, "back to Wikistead Code").toContain("Wikistead Code");
  expect(codeFaceOff, "not Sarasa").not.toContain("Sarasa");
});

for (const [lang, sarasaVariant] of [
  ["zh-Hans", "Sarasa Fixed SC"],
  ["ko", "Sarasa Fixed K"],
] as const) {
  test(`with vim on in ${lang}, code matches that locale's vim font`, async ({ page }) => {
    test.setTimeout(120_000);
    await setup(page, lang, `fonts-code-${lang}-${Date.now()}`);

    await turnVimOn(page, sarasaVariant);
    const proseFace = await family(page, ".cm-content");
    const codeFace = await family(page, ".wks-prose code");
    const preFace = await family(page, ".wks-prose pre");
    expect(proseFace, `prose uses the ${lang} variant`).toContain(sarasaVariant);
    expect(codeFace, `code matches ${lang}'s prose chain exactly`).toBe(proseFace);
    expect(preFace, `fenced code matches ${lang}'s prose chain exactly`).toBe(proseFace);
  });
}
