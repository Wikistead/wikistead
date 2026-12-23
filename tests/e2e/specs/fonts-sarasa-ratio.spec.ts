import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The vendored Sarasa Fixed faces keep a 2:1 CJK/Latin advance in a real browser, measured on the
// specific family once document.fonts confirms it loaded.
test("Sarasa Fixed J keeps the 2:1 ratio", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); } catch { /* private */ } });
  await openScratch(page, `fonts-ratio-ja-${Date.now()}`);
  await sleep(500);

  const ratio = await page.evaluate(async () => {
    await document.fonts.load('16px "Sarasa Fixed J"');
    if (!document.fonts.check('16px "Sarasa Fixed J"')) return null;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.font = '16px "Sarasa Fixed J"';
    const full = ctx.measureText("日").width; // ideograph, in Sarasa Fixed J's subset
    const half = ctx.measureText("A").width;
    return full / half;
  });
  expect(ratio, "Sarasa Fixed J did not load in this browser").not.toBeNull();
  expect(ratio, `advance ratio ${ratio} is not 2:1`).toBeCloseTo(2, 1);
});

test("Sarasa Fixed SC keeps the 2:1 ratio in zh-Hans vim mode", async ({ page }) => {
  test.setTimeout(60_000);
  // Set the real vim preference: setting the attribute by hand bypasses applyVimMono.
  await page.addInitScript(() => {
    try {
      localStorage.setItem("wks.lang", "zh-Hans");
      localStorage.setItem("wks.editorVim", "1");
    } catch { /* private */ }
  });
  await openScratch(page, `fonts-ratio-sc-${Date.now()}`);
  await enterEdit(page);
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-vim-mono"), undefined, { timeout: 10_000 });
  await sleep(800);

  const ratio = await page.evaluate(async () => {
    await document.fonts.load('16px "Sarasa Fixed SC"');
    if (!document.fonts.check('16px "Sarasa Fixed SC"')) return null;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.font = '16px "Sarasa Fixed SC"';
    const full = ctx.measureText("门").width; // a GB2312 character that other CJK fonts may lack
    const half = ctx.measureText("A").width;
    return full / half;
  });
  expect(ratio, "Sarasa Fixed SC did not load in this browser").not.toBeNull();
  expect(ratio, `advance ratio ${ratio} is not 2:1`).toBeCloseTo(2, 1);
});

test("Sarasa Fixed K keeps the 2:1 ratio in ko vim mode", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    try {
      localStorage.setItem("wks.lang", "ko");
      localStorage.setItem("wks.editorVim", "1");
    } catch { /* private */ }
  });
  await openScratch(page, `fonts-ratio-ko-${Date.now()}`);
  await enterEdit(page);
  await page.waitForFunction(() => document.documentElement.hasAttribute("data-vim-mono"), undefined, { timeout: 10_000 });
  await sleep(800);

  const ratio = await page.evaluate(async () => {
    await document.fonts.load('16px "Sarasa Fixed K"');
    if (!document.fonts.check('16px "Sarasa Fixed K"')) return null;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.font = '16px "Sarasa Fixed K"';
    const full = ctx.measureText("가").width; // precomposed Hangul syllable
    const half = ctx.measureText("A").width;
    return full / half;
  });
  expect(ratio, "Sarasa Fixed K did not load in this browser").not.toBeNull();
  expect(ratio, `advance ratio ${ratio} is not 2:1`).toBeCloseTo(2, 1);
});
