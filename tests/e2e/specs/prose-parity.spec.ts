import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, resetDoc, sleep } from "../helpers";

// Computed-style parity between the CM surface (`.cm-lp-*` line decorations) and nested macro bodies
// (raw tags inside `.wks-prose`). Both use the same value tokens.
test("nested .wks-prose headings and code match the CM surface", async ({ page }) => {
  await openScratch(page, "Prose Parity");
  await enterEdit(page);
  await resetDoc(page);
  // insertText bypasses key handlers, so the editor does not auto-pair the ::: fences.
  await page.keyboard.insertText("# Top\n\nsome `inline` text\n\n::::columns\n:::column\n# Inside\n\nnested `code` here\n\n```\nfence\n```\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n");
  await sleep(800);

  // The container has the class.
  const col = page.locator(".cm-lp-column.wks-prose").first();
  await expect(col).toBeVisible({ timeout: 5000 });

  // 1) A nested <h1> has the same font size as .cm-lp-h1.
  const cmH1 = await page.$eval(".cm-lp-h1", (el) => getComputedStyle(el).fontSize);
  const nestedH1 = await col.locator("h1").first().evaluate((el) => getComputedStyle(el).fontSize);
  expect(nestedH1).toBe(cmH1);

  // 2) Nested inline code and fences have a background and radius.
  const codeBg = await col.locator("code").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(codeBg).not.toBe("rgba(0, 0, 0, 0)"); // not transparent
  // The fence's fill is on the card wrapping the <pre> (prose.css sets the <pre> to `background: none`).
  const fenceBg = await col.locator(".cm-lp-fence-card").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(fenceBg).not.toBe("rgba(0, 0, 0, 0)");
  // It matches the CM inline-code box.
  const cmCodeBg = await page.$eval(".cm-lp-inline-code", (el) => getComputedStyle(el).backgroundColor);
  expect(codeBg).toBe(cmCodeBg);

  // 3) The editor root never has .wks-prose.
  expect(await page.$$eval(".cm-content.wks-prose", (els) => els.length)).toBe(0);
});

// Top-level CM fence and table against the nested render: copy button, box, header background, cell
// padding and block spacing.
test("nested fence and table match the top-level CM surface", async ({ page }) => {
  await openScratch(page, "Prose Parity deep");
  await enterEdit(page);
  await resetDoc(page);
  await page.keyboard.insertText(
    "```js\nconst x = 1;\n```\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\n::::columns\n:::column\n```js\nconst x = 1;\n```\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n:::\n:::column\nplain\n:::\n::::\n\nbelow\n");
  await page.getByText("below", { exact: true }).click(); // caret out of every block so all render
  await sleep(800);

  const col = page.locator(".cm-lp-column.wks-prose").first();
  await expect(col).toBeVisible({ timeout: 5000 });

  // 1) The nested fence has the copy button and language tab.
  await expect(col.locator(".cm-lp-code-copy")).toHaveCount(1);
  await expect(col.locator(".cm-lp-code-lang")).toHaveText("JavaScript"); // readable name
  // The top-level fence header for reference.
  const topCopy = page.locator(".cm-content > .cm-line .cm-lp-code-copy, .cm-lp-code-header .cm-lp-code-copy").first();
  await expect(topCopy).toBeVisible();

  // 2) The nested card's fill, radius and border match the CM code card.
  const topLine = page.locator(".cm-lp-code-line").first();
  const topBg = await topLine.evaluate((el) => getComputedStyle(el).backgroundColor);
  const topBorder = await topLine.evaluate((el) => getComputedStyle(el).borderLeftColor);
  const topRadius = await page.locator(".cm-content > .cm-lp-code-head").first().evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
  const card = col.locator(".cm-lp-fence-card").first();
  expect(await card.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(topBg);
  expect(await card.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe(topRadius);
  expect(await card.evaluate((el) => getComputedStyle(el).borderLeftColor)).toBe(topBorder);

  // 3) Table header background is the panel token on both sides.
  const topTh = page.locator(".cm-lp-table th").first();
  const nestedTh = col.locator(".cm-lp-md-table th").first();
  const topThBg = await topTh.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await nestedTh.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(topThBg);

  // 4) td padding and font size match.
  const topTd = page.locator(".cm-lp-table td").first();
  const nestedTd = col.locator(".cm-lp-md-table td").first();
  expect(await nestedTd.evaluate((el) => getComputedStyle(el).padding)).toBe(await topTd.evaluate((el) => getComputedStyle(el).padding));
  expect(await nestedTd.evaluate((el) => getComputedStyle(el).fontSize)).toBe(await topTd.evaluate((el) => getComputedStyle(el).fontSize));

  // 5) The nested fence and table are separated by about the top-level gap (one blank line).
  const nestedFence = col.locator(".cm-lp-fence-card").first();
  const fenceBox = (await nestedFence.boundingBox())!;
  const tableBox = (await col.locator(".cm-lp-md-table").first().boundingBox())!;
  const nestedGap = tableBox.y - (fenceBox.y + fenceBox.height);
  expect(nestedGap, "fence and table are not flush").toBeGreaterThan(6);
  const topFenceLast = (await page.locator(".cm-lp-code-last").first().boundingBox())!;
  const topTable = (await page.locator(".cm-lp-table").first().boundingBox())!;
  const topGap = topTable.y - (topFenceLast.y + topFenceLast.height);
  expect(Math.abs(nestedGap - topGap), `nested gap ${nestedGap} ≈ top gap ${topGap}`).toBeLessThanOrEqual(8);
});
