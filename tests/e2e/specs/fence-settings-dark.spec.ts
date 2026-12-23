import { test, expect, type Browser } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The code-settings panel (body, frame, arrow) follows the dark theme, and light stays light.
// CM's `&light .cm-tooltip` outranks single-class rules, and the panel itself is the tooltip with the
// arrow as its child.
interface Faces {
  bg: [number, number, number];
  border: [number, number, number];
  arrowFill: [number, number, number];
  arrowLine: [number, number, number];
}

async function panelFaces(browser: Browser, theme: "dark" | "light"): Promise<Faces> {
  const ctx = await newContext(browser);
  const p = await ctx.newPage();
  await p.addInitScript((t) => localStorage.setItem("wks.theme", t), theme);
  await openScratch(p, `fence-theme-${theme}-${Date.now()}`);
  await enterEdit(p);
  await p.click("[data-pane=preview] .cm-content");
  await p.keyboard.insertText("```ts\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);
  await p.getByText("const a = 1", { exact: true }).click({ button: "right" });
  await expect(p.getByTestId("ctx-item-codesettings")).toBeVisible({ timeout: 8000 });
  await p.getByTestId("ctx-item-codesettings").click();
  await expect(p.getByTestId("fence-settings-panel")).toBeVisible({ timeout: 8000 });
  const faces = await p.evaluate(() => {
    const rgb = (s: string): [number, number, number] => {
      const m = s.match(/\d+/g)!.map(Number);
      return [m[0]!, m[1]!, m[2]!];
    };
    const panel = document.querySelector<HTMLElement>(".cm-lp-fence-settings")!;
    const cs = getComputedStyle(panel);
    const arrow = document.querySelector<HTMLElement>(".cm-lp-fence-settings > .cm-tooltip-arrow")!;
    return {
      bg: rgb(cs.backgroundColor),
      border: rgb(cs.borderTopColor),
      arrowFill: rgb(getComputedStyle(arrow, "::after").borderBottomColor),
      arrowLine: rgb(getComputedStyle(arrow, "::before").borderBottomColor),
    };
  });
  await ctx.close();
  return faces;
}

test("the code-settings panel follows the dark theme", async ({ browser }) => {
  const f = await panelFaces(browser, "dark");
  // Dark tokens: --panel #252526, --border #3a3a3a.
  expect(f.bg[0], "panel body").toBeLessThan(80);
  expect(f.border[0], "panel frame").toBeLessThan(80);
  expect(f.arrowFill[0], "arrow fill").toBeLessThan(80);
  expect(f.arrowLine[0], "arrow outline").toBeLessThan(80);
});

test("the code-settings panel stays light in the light theme", async ({ browser }) => {
  const f = await panelFaces(browser, "light");
  expect(f.bg[0], "panel body").toBeGreaterThan(200); // --panel #f6f8fa
  expect(f.arrowFill[0], "arrow fill").toBeGreaterThan(200);
  expect(f.border[0], "panel frame (--border #d0d7de)").toBeGreaterThan(150);
});
