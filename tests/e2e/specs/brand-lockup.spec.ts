import { test, expect } from "@playwright/test";
import { WEB_REAL_PORT } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The brand name in the header and on the sign-in card is centred on the mark. It needs
// leading-none, because text-[15px] sets no line-height.
test("header brand name is vertically centred on the mark", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("brand")).toBeVisible();
  const m = await page.evaluate(() => {
    const mark = document.querySelector('[data-testid="brand-mark"], [data-testid="brand-logo"]')!;
    const name = document.querySelector('[data-testid="brand"]')!;
    const mc = mark.getBoundingClientRect();
    const nc = name.getBoundingClientRect();
    const cs = getComputedStyle(name);
    return {
      delta: Math.abs(mc.top + mc.height / 2 - (nc.top + nc.height / 2)),
      lineHeight: parseFloat(cs.lineHeight),
      fontSize: parseFloat(cs.fontSize),
    };
  });
  expect(m.lineHeight, "leading-none: line-height equals font-size").toBeCloseTo(m.fontSize, 1);
  expect(m.delta, "mark and name vertical centres coincide").toBeLessThanOrEqual(1);
});

test("the sign-in card uses the same brand lockup", async ({ browser }) => {
  // the real-auth web app shows the login screen to anonymous visitors
  const page = await (await newContext(browser)).newPage();
  await page.goto(`http://dev.localhost:${WEB_REAL_PORT}/`);
  await expect(page.getByTestId("login-brand")).toBeVisible({ timeout: 15_000 });
  const m = await page.evaluate(() => {
    const name = document.querySelector('[data-testid="login-brand"]')!;
    const cs = getComputedStyle(name);
    return { lineHeight: parseFloat(cs.lineHeight), fontSize: parseFloat(cs.fontSize) };
  });
  expect(m.lineHeight, "login name is leading-none too").toBeCloseTo(m.fontSize, 1);
});
