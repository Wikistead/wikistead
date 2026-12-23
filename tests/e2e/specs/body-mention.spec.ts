import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The `@` member picker in the page body: a pick writes `[@Name](/members/<id>)`, and the
// published chip opens the member card. The only page viewer here is the author.

const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

test("@ picks a member, writes a mention link, and the chip opens the card", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "body-mention");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  // an email address does not open the picker
  await page.keyboard.type("mail alice@");
  await sleep(300);
  await expect(page.getByTestId("mention-picker-input")).toHaveCount(0);

  // Escape leaves the typed @
  await page.keyboard.type(" then @");
  await expect(page.getByTestId("mention-picker-input")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mention-picker-input")).toHaveCount(0);

  // a pick replaces the @ with the standard link
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("End");
  await page.keyboard.type(" ask @");
  await expect(page.getByTestId("mention-picker-input")).toBeVisible();
  const item = page.getByTestId("mention-picker-item").first();
  await expect(item).toBeVisible({ timeout: 8000 });
  const name = (await item.innerText()).trim();
  await item.click();
  await expect(page.getByTestId("mention-picker-input")).toHaveCount(0);
  await sleep(300);

  const s = await srcText(page);
  expect(s).toContain("mail alice@ then @ ask [@");
  const m = s.match(/\[@([^\]]+)\]\(\/members\/([0-9a-f-]{36})\)/);
  expect(m, `a standard member link in:\n${s}`).not.toBeNull();
  expect(m![1]).toBe(name);
  const memberId = m![2]!;

  // publish, then open the card from the chip
  await page.getByTestId("displaymode-live").click();
  await expect(page.getByTestId("publish-page")).toBeEnabled();
  await page.getByTestId("publish-page").click();
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  const chip = page.locator("[data-pane=preview] .cm-lp-mention[data-href]");
  await expect(chip).toHaveText(`@${name}`);
  await expect(chip).toHaveAttribute("data-href", `/members/${memberId}`);
  await page.evaluate(() => { (window as Window & { __opened?: string[] }).__opened = []; window.open = ((u: string) => { (window as Window & { __opened?: string[] }).__opened!.push(u); return null; }) as typeof window.open; });
  await chip.click();
  expect(await page.evaluate(() => (window as Window & { __opened?: string[] }).__opened)).toEqual([`/members/${memberId}`]);

  await page.goto(`/members/${memberId}`);
  await expect(page.getByTestId("member-card-name")).toHaveText(name);
  await page.goto("/members/00000000-0000-4000-8000-000000000000");
  await expect(page.getByTestId("member-card-not-found")).toBeVisible();
});
