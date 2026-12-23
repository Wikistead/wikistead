import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PAGE_API, enterEdit, FGA, openScratch, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The public page view (/pub/:pageId). An anonymous context renders a public page's title and
// sanitized body, and a non-public page shows the not-found screen. makePublic writes the FGA tuple
// (view_base@user:*) straight to the e2e OpenFGA.

const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();

async function makePublic(pageId: string) {
  const res = await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] },
      authorization_model_id: MODEL,
    }),
  });
  if (!res.ok) throw new Error(`fga write failed: ${res.status} ${await res.text()}`);
}

test("an anonymous visitor renders a public page at /pub/:id (title + sanitized body)", async ({ browser }) => {
  // Authed context: create and publish a page.
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-view");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Public Heading\n\npublic body text <script>alert(1)</script>\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800); // publish flush
  await makePublic(id);
  await setPublicSurface(authed, true); // the tenant-wide public switch must be on

  // A fresh anonymous context renders it.
  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-title")).toBeVisible();
  const body = anon.getByTestId("public-body");
  // Rendered by the CM6 engine: a heading is a `.cm-lp-h1` line, and the `#` marker is hidden.
  await expect(body.locator(".cm-lp-h1")).toContainText("Public Heading");
  await expect(body).toContainText("public body text");
  // XSS: the raw <script> degrades to escaped text, never a live element.
  expect(await body.locator("script").count()).toBe(0);
  await expect(body).toContainText("<script>alert(1)</script>");
});

// The public page has the member title band and a TOC with jump and scroll-sync.
test("the public page has the member title band and a working TOC", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-toc");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  // Several headings and tall bodies so the TOC has entries and jumping scrolls.
  const filler = Array.from({ length: 25 }, (_, i) => `para ${i}`).join("\n\n");
  await authed.keyboard.insertText(`# Top Title\n\n## Alpha Section\n\n\`\`\`js\nconst answer = 42;\n\`\`\`\n\n${filler}\n\n## Bravo Section\n\n${filler}\n\n## Charlie Section\n\n${filler}\n`);
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  // Wide viewport (≥1200px) so the TOC rail shows.
  const anon = await (await newContext(browser, { viewport: { width: 1360, height: 800 } })).newPage();
  await anon.goto(`/pub/${id}`);
  // The band renders the page title through the read-only PageTitle.
  await expect(anon.getByTestId("public-title")).toBeVisible();
  await expect(anon.getByTestId("public-title").getByTestId("page-title")).toHaveText("pub-toc"); // the page title
  const toc = anon.getByTestId("toc");
  await expect(toc).toBeVisible();
  const items = toc.getByTestId("toc-item");
  await expect(items).toHaveCount(4); // Top Title + Alpha/Bravo/Charlie

  // The rail must stay fixed while the content scrolls (it must not sit inside the scroll container).
  const firstItemTopBefore = await items.first().evaluate((el) => el.getBoundingClientRect().top);
  await anon.locator("[data-testid=public-body] .cm-scroller").evaluate((el) => { el.scrollTop = 800; });
  await sleep(200);
  const firstItemTopAfter = await items.first().evaluate((el) => el.getBoundingClientRect().top);
  expect(firstItemTopAfter).toBeGreaterThan(0); // still on screen after scrolling
  expect(Math.abs(firstItemTopAfter - firstItemTopBefore)).toBeLessThan(24); // barely moved, so it is fixed

  // The code-copy button is checked before the jump: the read surface virtualizes, so the top fence
  // is unmounted after jumping to the bottom.
  await anon.locator("[data-testid=public-body] .cm-scroller").evaluate((el) => { el.scrollTop = 0; });
  await expect(anon.getByTestId("public-body").locator(".cm-lp-code-copy")).toHaveCount(1);

  // A jumped-to heading must land below the frosted band (needs a scroll margin).
  await items.filter({ hasText: "Charlie" }).click();
  await sleep(600); // smooth-scroll settle
  const headingTop = await anon.getByTestId("public-body").locator(".cm-lp-h2", { hasText: "Charlie Section" }).evaluate((el) => el.getBoundingClientRect().top);
  const bandBottom = await anon.getByTestId("public-band").evaluate((el) => el.getBoundingClientRect().bottom);
  expect(headingTop).toBeLessThan(300); // scrolled near the top
  expect(headingTop).toBeGreaterThanOrEqual(bandBottom - 6); // but clears the band

  // The TOC toggle hides and shows the rail (device-local pref, as in the member view).
  await expect(anon.getByTestId("toc")).toBeVisible(); // on by default
  await anon.getByTestId("toc-toggle").click();
  await expect(anon.getByTestId("toc")).toHaveCount(0); // hidden
  await anon.getByTestId("toc-toggle").click();
  await expect(anon.getByTestId("toc")).toBeVisible(); // shown again
});

// On a narrow (900px) screen the toggle stays visible and a scroll overlay replaces the rail. Below
// md the overlay becomes a sheet (mobile-page-layout.spec.ts).
test("the public TOC works on a narrow screen (toggle + scroll overlay, member parity)", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-toc-narrow");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  const filler = Array.from({ length: 25 }, (_, i) => `para ${i}`).join("\n\n");
  await authed.keyboard.insertText(`# Top Title\n\n## Alpha Section\n\n${filler}\n\n## Bravo Section\n\n${filler}\n\n## Charlie Section\n\n${filler}\n`);
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  // Narrower than the rail breakpoint, wider than md (not the phone sheet).
  const anon = await (await newContext(browser, { viewport: { width: 900, height: 800 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-title")).toBeVisible();

  // The toggle must not be gated on the wide breakpoint.
  const toggle = anon.getByTestId("toc-toggle");
  await expect(toggle).toBeVisible();

  // The overlay TOC fades in while scrolling.
  const overlay = anon.locator('[data-testid=toc][data-variant=overlay]');
  await expect(overlay).toHaveCount(1);
  await anon.locator("[data-testid=public-body] .cm-scroller").evaluate((el) => { el.scrollTop = 500; });
  await sleep(150);
  await expect(overlay).toHaveCSS("opacity", "1"); // visible while scrolling
  await expect(overlay.getByTestId("toc-item")).toHaveCount(4);

  // Toggling off removes the overlay entirely.
  await toggle.click();
  await expect(anon.getByTestId("toc")).toHaveCount(0);
});

// Callouts and centered diagrams also render on the public page, outside the editing surface.
test("the public reader shows the callout box + centers a mermaid diagram", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-callout-mermaid");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Doc\n\n:::info\nHeads up **note**\n:::\n\n```mermaid\nflowchart TD\n  A --> B\n```\n");
  await sleep(500);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  const anon = await (await newContext(browser, { viewport: { width: 1360, height: 800 } })).newPage();
  await anon.goto(`/pub/${id}`);
  const body = anon.getByTestId("public-body");
  // The callout renders as a panel with a background tint and a left colour bar.
  const panel = body.locator("[data-testid=callout-panel]");
  await expect(panel).toHaveCount(1);
  const box = await panel.evaluate((el) => { const cs = getComputedStyle(el); return { bg: cs.backgroundColor, bar: cs.backgroundImage }; });
  expect(box.bg).not.toBe("rgba(0, 0, 0, 0)");
  // The bar is a background gradient: `border-left` would not follow the panel's border-radius.
  expect(box.bar, "the left colour bar is painted, in a colour").toMatch(/linear-gradient\(.*rgb/);
  // Mermaid is centered by default and the align class sits on the widget wrapper. Scoped to the public
  // body because the hidden print body carries a second `macro-mermaid`.
  await expect(body.getByTestId("macro-mermaid")).toBeVisible();
  await expect(body.locator(".cm-lp-align-center")).toHaveCount(1);
});

test("a non-public page shows not-found to an anonymous visitor (existence hidden)", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-hidden");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("secret\n");
  await sleep(300);
  await authed.getByTestId("publish-page").click();
  await sleep(600);
  await setPublicSurface(authed, true); // so the 404 below is about the page itself
  // Published but not public: anonymous 404, not-found screen.
  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-not-found")).toBeVisible();
  expect(await anon.getByTestId("public-title").count()).toBe(0);
});

// The tenant-wide public switch: off makes public pages 404 without touching their grants, so
// turning it back on restores them. Enforced by the server at read time.
test("the tenant public switch off hides an otherwise-public page (404), on restores it", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-switch");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Switchable\n\nvisible only while the surface is on\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);

  // Switch on: the public page renders.
  await setPublicSurface(authed, true);
  const anon1 = await (await newContext(browser)).newPage();
  await anon1.goto(`/pub/${id}`);
  await expect(anon1.getByTestId("public-title")).toBeVisible();

  // Switch off: the same page 404s with no grant change.
  await setPublicSurface(authed, false);
  const anon2 = await (await newContext(browser)).newPage();
  await anon2.goto(`/pub/${id}`);
  await expect(anon2.getByTestId("public-not-found")).toBeVisible();

  // Switch back on: restored.
  await setPublicSurface(authed, true);
  const anon3 = await (await newContext(browser)).newPage();
  await anon3.goto(`/pub/${id}`);
  await expect(anon3.getByTestId("public-title")).toBeVisible();
});

// Standalone /pub/:id: the TOC toggle sits in the band, no child tree renders even when public
// children exist, and the band is sticky (needs a bounded-height ancestor).
test("standalone /pub/:id has the member toggle in the band, no child tree and a sticky band", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-standalone");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  const filler = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n\n");
  await authed.keyboard.insertText(`# Solo Title\n\n## One Section\n\n${filler}\n`);
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  // A public, published child page that must not render a bottom tree.
  const childId = await authed.evaluate(async ({ api, id }) => {
    const page = await (await fetch(`${api}/pages/${id}`, { headers: { Authorization: "Bearer dev-token" } })).json();
    const r = await fetch(`${api}/spaces/${page.spaceId}/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "Solo Child", parentId: id }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, id });
  await authed.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id: childId });
  await makePublic(childId);
  await setPublicSurface(authed, true);

  const anon = await (await newContext(browser, { viewport: { width: 1360, height: 800 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-title")).toBeVisible();
  // The toggle is inside the band's PageStatus, with no second floating one.
  await expect(anon.locator("[data-testid=page-status] [data-testid=toc-toggle]")).toHaveCount(1);
  await expect(anon.getByTestId("toc-toggle")).toHaveCount(1);
  // No bottom child tree.
  await expect(anon.getByTestId("public-children")).toHaveCount(0);
  await expect(anon.locator(`[data-testid=public-child-${childId}]`)).toHaveCount(0);
  // Sticky: the band stays at the viewport top while scrolling.
  const yBefore = (await anon.getByTestId("public-band").boundingBox())!.y;
  await anon.locator("[data-testid=public-body] .cm-scroller").evaluate((el) => { el.scrollTop = 800; });
  await sleep(200);
  const yAfter = (await anon.getByTestId("public-band").boundingBox())!.y;
  expect(Math.abs(yAfter - yBefore), `band y ${yBefore} → ${yAfter} must stay put`).toBeLessThanOrEqual(2);
});

// The public page runs on the member CM6 engine, so editor-only behaviour must not leak in: the 740px
// reading column applies and block macros have no hover edit frame or edit button.
test("public reader has the reading column and no read-only macro edit affordances", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-readonly-chrome");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Wide Heading\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\ntail\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  const anon = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-title")).toBeVisible();
  const body = anon.getByTestId("public-body");

  // The 740px centred reading column applies.
  const contentW = await body.locator(".cm-content").evaluate((el) => parseFloat(getComputedStyle(el).maxWidth));
  expect(contentW, `public .cm-content max-width ${contentW}px is the 740px reading column`).toBeLessThanOrEqual(760);

  // The block macro renders but shows no hover edit frame or ✎ button.
  const wrap = body.locator(".cm-lp-macro-wrap").first();
  await expect(wrap).toBeVisible({ timeout: 10000 });
  await wrap.hover();
  await sleep(150);
  const outline = await wrap.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline, "a read-only macro shows no hover edit-frame outline").toBe("none");
  expect(await body.locator("[data-testid=macro-edit]").count(), "no ✎ edit button on a read-only surface").toBe(0);
});

// Editor and public page share mountPublishedView, so no public-only CSS may restyle tables (a
// `width: 100%` rule would stretch only the public one).
test("a table renders at the same (content) width in the editor and the public reader", async ({ browser }) => {
  const authed = await (await newContext(browser, { viewport: { width: 1300, height: 900 } })).newPage();
  const id = await openScratch(authed, "pub-table-width");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("| A | B |\n| --- | --- |\n| 1 | 2 |\n\ntail\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  // Editor view: the rendered table's width.
  await authed.goto(`/p/${id}`);
  await authed.waitForSelector("[data-pane=preview] .cm-lp-table", { timeout: 10000 });
  const editW = (await authed.locator("[data-pane=preview] .cm-lp-table").first().boundingBox())!.width;

  // Public page: the same table.
  const anon = await (await newContext(browser, { viewport: { width: 1300, height: 900 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await anon.waitForSelector("[data-testid=public-body] .cm-lp-table", { timeout: 10000 });
  const pubW = (await anon.locator("[data-testid=public-body] .cm-lp-table").first().boundingBox())!.width;

  expect(Math.abs(editW - pubW), `table width editor ${editW} vs public ${pubW} must match`).toBeLessThanOrEqual(2);
  // Sized to its content.
  expect(pubW, `public table ${pubW}px should be content-width, not the full reading column`).toBeLessThan(600);
});

// Footnote and ordinary links look the same on /pub and the member reading view (/p), which share one
// read engine. Compares computed colour and text-decoration-line.
test("footnote + real links match between the public reader and member Reading", async ({ browser }) => {
  const authed = await (await newContext(browser, { viewport: { width: 1300, height: 900 } })).newPage();
  const id = await openScratch(authed, "fn-link-parity");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("A body with a note[^1] and a [real link](https://example.com).\n\n[^1]: the note body\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  // Computed colour and underline of the footnote ref and a real link.
  const linkStyles = (page: import("@playwright/test").Page, root: string) => page.evaluate((root) => {
    const scope = document.querySelector(root) as HTMLElement;
    const fn = scope?.querySelector(".cm-lp-footnote-ref a") as HTMLElement | null;
    const real = scope?.querySelector('a[href="https://example.com"], a[data-href="https://example.com"]') as HTMLElement | null;
    const read = (el: HTMLElement | null) => (el ? { color: getComputedStyle(el).color, deco: getComputedStyle(el).textDecorationLine } : null);
    return { fn: read(fn), real: read(real) };
  }, root);

  // Member reading view shows the published page on open. Publish is disabled while nothing changed,
  // so do not click it again.
  await authed.goto(`/p/${id}`);
  await authed.waitForSelector("[data-pane=preview] .cm-content");
  await authed.waitForSelector("[data-pane=preview] .cm-lp-footnote-ref a", { timeout: 10000 });
  const member = await linkStyles(authed, "[data-pane=preview] .cm-content");

  // Public page (/pub).
  const anon = await (await newContext(browser, { viewport: { width: 1300, height: 900 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await anon.waitForSelector("[data-testid=public-body] .cm-lp-footnote-ref a", { timeout: 10000 });
  const pub = await linkStyles(anon, "[data-testid=public-body]");

  expect(member.fn, "footnote ref link exists on both").not.toBeNull();
  expect(pub.fn, "footnote ref link exists on both").not.toBeNull();
  expect(pub.fn!.color, `footnote link colour public ${pub.fn!.color} vs member ${member.fn!.color}`).toBe(member.fn!.color);
  expect(pub.fn!.deco, `footnote link underline public ${pub.fn!.deco} vs member ${member.fn!.deco}`).toBe(member.fn!.deco);
  if (member.real && pub.real) {
    expect(pub.real.color, `real link colour public ${pub.real.color} vs member ${member.real.color}`).toBe(member.real.color);
    expect(pub.real.deco, `real link underline public ${pub.real.deco} vs member ${member.real.deco}`).toBe(member.real.deco);
  }
});

// An anonymous visitor can switch light/dark on /pub. The choice is stored in localStorage and
// survives a reload.
test("the anonymous /pub reader can switch light/dark and the choice persists", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-theme");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("theme toggle body\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-body")).toContainText("theme toggle body");
  // The toggle lives in the minimal public header.
  const corner = anon.getByTestId("public-header");
  await expect(corner).toBeVisible();
  // Pick dark. Items are picked by position (light, dark, system) because labels are localized.
  await corner.getByTestId("theme-toggle").click();
  await anon.getByTestId("theme-menu").locator('[role="menuitem"]').nth(1).click();
  await expect(anon.locator("html")).toHaveAttribute("data-theme", "dark");
  // Survives a reload (localStorage).
  await anon.reload();
  await expect(anon.getByTestId("public-body")).toContainText("theme toggle body");
  await expect(anon.locator("html")).toHaveAttribute("data-theme", "dark");
  // And back to light.
  await corner.getByTestId("theme-toggle").click();
  await anon.getByTestId("theme-menu").locator('[role="menuitem"]').nth(0).click();
  await expect(anon.locator("html")).toHaveAttribute("data-theme", "light");
});

// The public header holds the brand and theme toggle. The free plan shows "Powered by Wikistead"
// (white-label tenants hide it). No member chrome (search, bell, user menu, sidebar toggle).
test("the public page has a minimal header and no member chrome", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await openScratch(authed, "pub-header");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Header Test\n\nbody\n");
  await sleep(300);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(id);
  await setPublicSurface(authed, true);

  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  const header = anon.getByTestId("public-header");
  await expect(header).toBeVisible({ timeout: 10000 });
  // Powered-by follows the live whitelabel value, so the check is plan-agnostic.
  const wl = (await (await anon.request.get("/api/branding")).json()).whitelabel as boolean;
  if (wl) await expect(header.getByTestId("powered-by")).toHaveCount(0);
  else await expect(header.getByTestId("powered-by")).toBeVisible();
  // Theme and language toggles are in the header, and language switches.
  await expect(header.getByTestId("theme-toggle")).toBeVisible();
  await header.getByTestId("language-toggle").click();
  await anon.getByTestId("language-ja").click();
  await expect(anon.locator("html")).toHaveAttribute("lang", "ja"); // throwaway context, no switch-back
  // None of the member controls exist on the anonymous surface.
  for (const tid of ["sidebar-toggle", "search-open", "notification-bell", "user-menu", "edit-toggle", "new-page"]) {
    await expect(anon.getByTestId(tid), tid).toHaveCount(0);
  }
  // The page body still renders below the header.
  await expect(anon.getByTestId("public-title")).toBeVisible();

  // The space identity belongs to the tenant, so it shows on every plan, including white-label
  // tenants where the brand mark and name are suppressed.
  const spaceCtx = header.getByTestId("public-space-context");
  await expect(spaceCtx, "the space context is present regardless of white-labelling").toBeVisible({ timeout: 8000 });
  await expect(spaceCtx.getByTestId("public-space-icon"), "the space has an icon (image or initials)").toBeVisible();
  const spaceLabel = (await spaceCtx.innerText()).trim();
  expect(spaceLabel.length, `the space name renders (got "${spaceLabel}")`).toBeGreaterThan(0);
  // Check the left slot itself: header.innerText() includes the right-side toggles.
  const brandOrSpace = await header.getByTestId("public-brand").count() + await header.getByTestId("public-brand-logo").count()
    + await header.getByTestId("public-space-context").count();
  expect(brandOrSpace, "the header's left slot carries a brand or the space identity").toBeGreaterThan(0);

  // TenantBrand fills the icon and name slots independently.
  await expect(header.getByTestId("public-brand"), "the name slot is always present").toBeVisible();
  const iconSlot = await header.getByTestId("brand-mark").count() + await header.getByTestId("public-brand-logo").count();
  expect(iconSlot, "the icon slot is filled independently of the name slot").toBe(1);
});

// White-labelling replaces the Wikistead brand, so a tenant with nothing set
// gets the default brand. Uses the real branding endpoint, no response mocking.
test("the public header falls back to the Wikistead brand until the tenant sets its own", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  const pageId = await openScratch(member, "pub-brand");
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.insertText("# Brand Test\n\nbody\n");
  await sleep(300);
  await member.getByTestId("publish-page").click();
  await sleep(800);
  await makePublic(pageId);
  await setPublicSurface(member, true);
  const before = await (await member.request.get("/api/branding")).json() as { displayName: string | null; accentKey: string | null };
  // PATCH writes both fields and nulls missing ones, so carry the accent through.
  const setName = async (displayName: string | null) => member.evaluate(async (b) => {
    const r = await fetch("/api/admin/branding", { method: "PATCH", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify(b) });
    return r.status;
  }, { displayName, accentKey: before.accentKey });

  try {
    // (1) Nothing set: the default Wikistead brand.
    expect(await setName(null), "clearing the display name").toBe(204);
    const anon = await (await newContext(browser)).newPage();
    await anon.goto(`/pub/${pageId}`);
    const header = anon.getByTestId("public-header");
    await expect(header).toBeVisible({ timeout: 10000 });
    await expect(header.getByTestId("brand-mark"), "the Wikistead mark stands in for an unset brand").toBeVisible();
    await expect(header.getByTestId("public-brand")).toHaveText("Wikistead");

    // (2) A custom name fills the name slot only and the icon slot keeps the default mark. (A custom
    // logo needs an upload entitlement, so the name is the plan-independent case.)
    expect(await setName("Acme Docs"), "setting a display name").toBe(204);
    await anon.reload();
    await expect(header.getByTestId("public-brand"), "the tenant's own name fills the name slot").toHaveText("Acme Docs");
    await expect(header.getByTestId("brand-mark"), "the icon slot keeps the default mark").toBeVisible();

    // (3) The attribution follows the entitlement, whatever identity is set.
    const wl = (await (await anon.request.get("/api/branding")).json()).whitelabel as boolean;
    await expect(header.getByTestId("powered-by")).toHaveCount(wl ? 0 : 1);
  } finally {
    await setName(before.displayName);
  }
});
