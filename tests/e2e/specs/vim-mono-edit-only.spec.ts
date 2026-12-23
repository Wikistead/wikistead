import { test, expect, type Page } from "@playwright/test";
import { openDemo, openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// With vim on, the editor uses the monospace grid face only while editing, for members and guests.
// State is driven through the toolbar. Setting attributes would skip the wiring.
const bodyFace = () => `(() => {
  const el = document.querySelector('.cm-content');
  return el ? getComputedStyle(el).fontFamily : null;
})()`;

const readFace = (p: Page) => p.evaluate(bodyFace()) as Promise<string | null>;

// Face names come from the tokens in tokens.css.
const headFamily = (p: Page, token: string) =>
  p.evaluate((t) => {
    const v = getComputedStyle(document.documentElement).getPropertyValue(t);
    return (v.split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
  }, token);
async function grid(p: Page): Promise<string> {
  const g = await headFamily(p, "--font-body-vim");
  const prop = await headFamily(p, "--font");
  expect(g, "the vim grid token resolves").not.toBe("");
  expect(g, "the vim grid face is not the prose face").not.toBe(prop);
  return g;
}
async function prose(p: Page): Promise<string> {
  const f = await headFamily(p, "--font");
  expect(f, "the prose token resolves").not.toBe("");
  return f;
}

/** With `font-display: swap` the font file arrives after the rule, so wait for it. */
async function faceBecomes(p: Page, family: string) {
  await p.waitForFunction(`${bodyFace()}?.includes(${JSON.stringify(family)})`, undefined, { timeout: 12_000 })
    .catch(() => { /* the caller asserts */ });
}

test("reading a page keeps prose proportional, even with vim on", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.removeItem("wks.editorVim"); } catch { /* private */ } });
  await openScratch(page, `vim-mono-reading-${Date.now()}`);
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await sleep(400);
  await faceBecomes(page, await grid(page));
  expect(await readFace(page), "editing with vim on: the column grid").toContain(await grid(page));

  // Leaving the editor restores the prose face.
  await page.getByTestId("view-toggle").click();
  await sleep(800);
  const reading = await readFace(page);
  expect(reading, `left the editor with vim still on :: ${reading}`).toContain(await prose(page));
  expect(reading, "the grid face is gone").not.toContain(await grid(page));

  await enterEdit(page);
  await faceBecomes(page, await grid(page));
  expect(await readFace(page), "re-entering brings it back").toContain(await grid(page));
});

test("clicks still map to the right line after the grid face loads", async ({ page }) => {
  test.setTimeout(180_000);
  // The face changes after layout (`font-display: swap`). Click-to-line mapping must still agree with the
  // screen on a long document.
  await page.addInitScript(() => { try { localStorage.removeItem("wks.editorVim"); } catch { /* private */ } });
  await openScratch(page, `vimgeom-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: 25 }, (_, i) => `line ${i} of the document`).join("\n"));
  await sleep(600);
  await page.getByTestId("vim-toggle").click();
  await faceBecomes(page, await grid(page));
  await sleep(400);

  const landed = await page.evaluate(() => {
    const lines = [...document.querySelectorAll<HTMLElement>("[data-pane=preview] .cm-line")];
    const target = lines[20];
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { text: target.textContent, top: r.top, bottom: r.bottom, x: r.left + 4, y: r.top + r.height / 2 };
  });
  expect(landed, "the document really has twenty lines to click past").not.toBeNull();
  await page.mouse.click(landed!.x, landed!.y);
  await sleep(300);

  // Ask the editor's state: vim draws a block caret whose `.cm-cursor` rect can be zero.
  const decided = await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as
      { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as
      { state: { selection: { main: { head: number } }; doc: { lineAt(p: number): { number: number } } } } | undefined;
    if (!view) return null;
    return view.state.doc.lineAt(view.state.selection.main.head).number;
  });
  expect(decided, "the editor exposes its view").not.toBeNull();
  expect(decided, `clicked "${landed!.text}" (line 21) and the editor put the cursor on line ${decided}`)
    .toBe(21);
});

test("a share-link guest gets the same rule without a profile", async ({ browser }) => {
  test.setTimeout(180_000);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await member.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "guest vim mono page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);
  await member.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId });
  const share = await member.evaluate(async ({ api, pageId }) => {
    const r = await fetch(`${api}/share-links`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ resource: { type: "page", id: pageId }, capability: "edit", expiresInSeconds: null }),
    });
    return `/share/${(await r.json()).id}`;
  }, { api: PAGE_API, pageId });

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(share);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(600);

  // The vim toggle's default must not make an untouched guest's prose monospace.
  const onArrival = await readFace(guest);
  expect(onArrival, `a guest who has not touched anything :: ${onArrival}`).toContain(await prose(guest));

  await guest.getByTestId("edit-toggle").click();
  await sleep(500);
  expect(await readFace(guest), "editing without vim is still proportional").toContain(await prose(guest));

  await guest.getByTestId("vim-toggle").click();
  await faceBecomes(guest, await grid(guest));
  expect(await readFace(guest), "a guest's vim brings the grid with no server profile")
    .toContain(await grid(guest));

  // The face swap must not drop the guest's collab connection.
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.press("i");
  await guest.keyboard.type("GUESTSTILLCONNECTED");
  await guest.keyboard.press("Escape");
  await expect(guest.locator("[data-pane=preview] .cm-content"))
    .toContainText("GUESTSTILLCONNECTED", { timeout: 10_000 });
});
