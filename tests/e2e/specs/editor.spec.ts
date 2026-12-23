import { test, expect, type Browser } from "@playwright/test";
import { openDemo, resetDoc, paneText, charAfterCaret, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Single live-preview editor: Markdown decorations, reveal on cursor, cross-client sync, and remote
// carets landing on the same character despite hidden markers.
test("decorations, sync, and cross-client presence", async ({ browser }: { browser: Browser }) => {
  const A = await (await newContext(browser)).newPage();
  const B = await (await newContext(browser)).newPage();
  await openDemo(A);
  await openDemo(B);
  await enterEdit(A);
  await enterEdit(B);
  await resetDoc(A);

  // Markdown decorations, with the caret off the construct lines.
  await A.click("[data-pane=preview] .cm-content");
  for (const line of ["# Heading", "a **bold** b", "`code`", "[text](url)", "- item", "> quote", "~~struck~~", ""]) {
    await A.keyboard.type(line);
    await A.keyboard.press("Enter");
  }
  await sleep(300);
  const deco = await A.evaluate(() => {
    const q = (s: string) => document.querySelector(s);
    const line = (t: string) => [...document.querySelectorAll("[data-pane=preview] .cm-line")].find((l) => (l as HTMLElement).innerText.includes(t)) as HTMLElement | undefined;
    return {
      h1: !!q("[data-pane=preview] .cm-lp-h1"),
      strong: q("[data-pane=preview] .cm-lp-strong")?.textContent,
      code: q("[data-pane=preview] .cm-lp-inline-code")?.textContent,
      bullet: !!q("[data-pane=preview] .cm-lp-bullet"),
      link: q("[data-pane=preview] .cm-lp-link")?.textContent,
      quote: !!q("[data-pane=preview] .cm-lp-quote"),
      strike: q("[data-pane=preview] .cm-lp-strike")?.textContent,
      // .trim(): list and quote auto-continuation leaves an indent on this line.
      strikeLine: line("struck")?.innerText.replace(/[​⁠]/g, "").trim(),
      boldLine: line("bold")?.innerText.replace(/[​⁠]/g, ""),
    };
  });
  expect(deco.h1).toBe(true);
  expect(deco.strong).toBe("bold");
  expect(deco.boldLine).toBe("a bold b"); // '**' hidden
  expect(deco.code).toBe("code");
  expect(deco.bullet).toBe(true);
  expect(deco.link).toContain("text");
  expect(deco.quote).toBe(true);
  expect(deco.strike).toBe("struck");
  expect(deco.strikeLine).toBe("struck"); // '~~' hidden

  // Cross-client sync. Checked before the reveal click, after which A's caret label splits the
  // "bold" text node on B.
  await B.waitForFunction(() => (document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? "").includes("bold"), undefined, { timeout: 5000 });
  expect(await paneText(B, "preview")).toContain("bold");

  // Clicking the bold text reveals its raw '**'.
  await A.locator("[data-pane=preview] .cm-lp-strong").first().click();
  await sleep(200);
  const revealed = await A.evaluate(() => [...document.querySelectorAll("[data-pane=preview] .cm-line")].find((l) => (l as HTMLElement).innerText.includes("bold"))?.textContent ?? "");
  expect(revealed).toContain("**");

  // Presence: A's caret at offset 5 (the 'o' of "bold").
  await resetDoc(A);
  await A.keyboard.type("a **bold** b");
  await A.keyboard.press("Enter");
  await A.keyboard.type("second line");
  await sleep(250);
  await B.waitForFunction(() => (document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? "").includes("second"), undefined, { timeout: 5000 });

  // B parks on line 2, so line 1 renders with '**' hidden.
  await B.evaluate(() => {
    const l = [...document.querySelectorAll("[data-pane=preview] .cm-line")].find((x) => (x as HTMLElement).innerText.includes("second")) as HTMLElement;
    const r = l.getBoundingClientRect();
    (document.elementFromPoint(r.x + 6, r.y + r.height / 2) as HTMLElement)?.click();
  });

  // Clicking line 1 reveals its raw Markdown, so Home plus 5 ArrowRight reaches offset 5 exactly.
  await A.locator("[data-pane=preview] .cm-line").filter({ hasText: "bold" }).first().click();
  await sleep(150);
  await A.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await A.keyboard.press("ArrowRight");
  await A.bringToFront();
  await sleep(450);

  await B.waitForFunction(
    () => !!document.querySelector("[data-pane=preview] .cm-ySelectionCaret"),
    undefined,
    { timeout: 6000 },
  );
  // Same logical character on B. Poll to absorb awareness latency.
  await expect.poll(async () => (await B.evaluate(charAfterCaret(), "[data-pane=preview]")).char, { timeout: 6000 }).toBe("o");
});
