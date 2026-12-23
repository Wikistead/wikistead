import { test, expect, type Page } from "@playwright/test";
import { readFileSync, readdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openScratch, enterEdit, sleep, PAGE_API, setPublicSurface } from "../helpers";
import { fileURLToPath } from "node:url";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The public surface is gated by an FGA tuple. Write it straight into the e2e store, the same way
// public-page.spec.ts does, because the product has no "make this public" button for this test to drive.
const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const FGA_STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const FGA_MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();
// Read the URL from the same env file as the store id. A hardcoded port could name another stack.
const FGA_URL = /OPENFGA_API_URL=(.+)/.exec(repoEnv)![1]!.trim();
async function makePublic(pageId: string): Promise<void> {
  const res = await fetch(`${FGA_URL}/stores/${FGA_STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] },
      authorization_model_id: FGA_MODEL,
    }),
  });
  if (!res.ok && !(await res.text()).includes("already exists")) throw new Error(`could not publish ${pageId}`);
}

// Render parity: every registered element must survive the HTML export, the print portal and the
// public page. The element list is discovered from the macro registry source, so a new macro is
// checked without editing this file.
//
// KNOWN_RED lists known defects, compared for equality.
const KNOWN_RED = {
  // Embeds rendered as a "…" placeholder.
  placeholders: [] as string[],
  // Resource loads the opened file may fail (none expected).
  failedRequests: [] as RegExp[],
  // Registered macros that fell back to the generic box: present, but nothing rendered them.
  unrendered: [] as string[],
  // Elements the saved document does not carry under their own name. A transform that rebuilds a macro's
  // element on the way out (tabs are flattened into titled sections) has to carry the name across.
  unidentified: [] as string[],
  // Elements whose typography (face, size, line height, weight, slant) differs between the app and the
  // saved file. Layout is not compared (see the rule at the assertion).
  typographyDrift: [] as string[],
  // Text in the saved file that fails the 3:1 floor against its own background.
  illegible: [] as string[],
  // Named elements whose box collapses under print media (present and visible, but occupying nothing,
  // which a display-value check cannot see).
  flatOnPaper: [] as string[],
  // Elements the public page does not carry under their own name.
  missingPublicly: [] as string[],
  // Elements whose structure differs between surfaces: present, complete and correctly named, but a
  // different kind of thing (e.g. a table that draws borders only inside the editor).
  structureDrift: [] as string[],
  // The print portal (the browser's File → Print). Known limitation: a page embed prints "loading",
  // because resolving an embed needs an authenticated fetch the portal cannot make.
  onPaper: ["embed-page: printed a placeholder (loading)"] as string[],
} as const;

// Macros that render nothing with this fixture's data (an empty query draws no box).
const RENDERS_NOTHING_WITHOUT_DATA = ["tagged", "children"];

const MACRO_DIR = resolve(import.meta.dirname, "../../../apps/web/src/editor/macros");

interface Element { kind: "fence" | "directive"; name: string; body: string }

/** The registry, read from source. A new macro shows up here without this file being edited. */
function discoverMacros(): Element[] {
  const found = new Map<string, Element>();
  for (const file of readdirSync(MACRO_DIR).filter((f) => f.endsWith(".ts") && !f.includes(".test."))) {
    const src = readFileSync(join(MACRO_DIR, file), "utf8");
    // Generous window: comment lines between `kind:` and the name must not drop the element.
    for (const m of src.matchAll(/kind:\s*"fence"[\s\S]{0,800}?\blang:\s*"([a-z0-9-]+)"/g)) {
      found.set(`fence:${m[1]}`, { kind: "fence", name: m[1]!, body: bodyFor(m[1]!) });
    }
    for (const m of src.matchAll(/kind:\s*"directive"[\s\S]{0,800}?\bname:\s*"([a-z0-9-]+)"/g)) {
      found.set(`directive:${m[1]}`, { kind: "directive", name: m[1]!, body: bodyFor(m[1]!) });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Filled in before the fixture is built: an embed-page needs a page to embed. */
const TRANSCLUDE_TARGET = { ref: "" };

const EXCALIDRAW = JSON.stringify({
  type: "excalidraw", version: 2, appState: {}, files: {},
  elements: [{
    id: "r1", type: "rectangle", x: 0, y: 0, width: 90, height: 60, angle: 0, strokeColor: "#1e1e1e",
    backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1,
    opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
    isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
  }],
});

/** A body each macro can actually render. Unknown macros get prose, which every renderer accepts. */
function bodyFor(name: string): string {
  switch (name) {
    case "mermaid": return "graph TD; A-->B;";
    case "plantuml": return "@startuml\nA -> B\n@enduml";
    case "excalidraw": return EXCALIDRAW;
    // `:::table`'s body is HTML by design (pipe syntax is the ordinary GFM table, a different element);
    // pipe syntax here would render zero rows.
    case "table": return "<table><tr><th>H</th></tr><tr><td>c</td></tr></table>";
    case "columns": return ":::column\nleft column text\n:::\n:::column\nright column text\n:::";
    case "tabs": return ":::tab[Alpha]\nalpha pane text\n:::\n:::tab[Beta]\nbeta pane text\n:::";
    case "embed": return "https://example.com/thing";
    // An embed-page needs a real target, so the test publishes one first (set at run time).
    case "embed-page": return TRANSCLUDE_TARGET.ref;
    default: return `${name} body text`;
  }
}

const fixture = (elements: Element[]): string => [
  "# Parity heading",
  "",
  "ordinary body text",
  "",
  ...elements.flatMap((e) => e.kind === "fence"
    // a container directive needs one more colon than the deepest nesting inside it
    ? ["```" + e.name, e.body, "```", ""]
    : [(e.name === "tabs" || e.name === "columns" ? "::::" : ":::") + e.name + (e.name === "details" ? "[Folded]" : ""), e.body, e.name === "tabs" || e.name === "columns" ? "::::" : ":::", ""]),
  "| H1 | H2 |",
  "| --- | --- |",
  "| a | b |",
  "",
].join("\n");

const PLANTUML_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function authorAndPublish(page: Page, md: string): Promise<string> {
  const id = await openScratch(page, `parity-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // through CM's dispatch: typing a fence info string trips auto-closing quotes (export-parity)
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, md);
  await sleep(1500);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(2000);
  return id;
}

test("every registered element survives the export, the file, and the page", async ({ page, browser }) => {
  test.setTimeout(300_000);
  // Discovered twice: the embed-page body needs TRANSCLUDE_TARGET.ref, which is filled in below.
  expect(discoverMacros().length, "the registry scan found macros").toBeGreaterThan(8);
  expect(discoverMacros().map((m) => m.name), "the walk sees an element whose name sits far from its `kind:`").toContain("embed-external");

  await page.route("**/plantuml/render", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PLANTUML_PNG }));

  const target = await openScratch(page, `parity-target-${Date.now()}`);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: target });
  TRANSCLUDE_TARGET.ref = target;

  const elements = discoverMacros(); // now every body can name what it needs
  const fixturePageId = await authorAndPublish(page, fixture(elements));

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // Markdown / HTML / Print·PDF live in the Export submenu
  const dl = page.waitForEvent("download");
  await page.getByTestId("export-page-html").click();
  const savedPath = join(mkdtempSync(join(tmpdir(), "wks-parity-")), "export.html");
  await (await dl).saveAs(savedPath);
  const bytes = readFileSync(savedPath, "utf8");

  // ---- 1. the element survives: no raw marker, no placeholder ----
  for (const e of elements) {
    const marker = e.kind === "fence" ? "```" + e.name : ":::" + e.name;
    expect(bytes, `${e.kind} ${e.name}: its raw marker reached the file`).not.toContain(marker);
  }
  // Placeholders are checked against the DOM below: a stylesheet may legitimately contain an ellipsis.

  // ---- open the saved file with the app closed ----
  const ctx = await newContext(browser);
  const opened = await ctx.newPage();
  const failed: string[] = [];
  opened.on("requestfailed", (r) => failed.push(`${r.failure()?.errorText ?? "failed"} ${r.url().slice(0, 120)}`));
  await opened.goto(`file://${savedPath}`);
  await sleep(700);

  // ---- 1a. a registered macro that ended up in the generic box ----
  // The generic fallback stamps `data-wks-el-fallback` instead of `data-wks-el`, so an identity check
  // alone misses it. Checked in the app as well as in the file.
  const fellBackOn = async (p: Page, where: string) => (await p.evaluate(() =>
    [...new Set([...document.querySelectorAll("[data-wks-el-fallback]")].map((el) => el.getAttribute("data-wks-el-fallback") ?? ""))]))
    .filter((name) => elements.some((e) => e.name === name))
    .map((name) => `${name}: nothing rendered it in the ${where} (generic box)`);
  const unrendered = [...await fellBackOn(opened, "saved file"), ...await fellBackOn(page, "app")].sort();
  expect(
    unrendered,
    "a registered macro fell through to the generic box; it is not wired to that surface. " +
    "If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.unrendered].sort());

  // ---- 1a′. per-element identity in the saved document ----
  // Compared by the stamped `data-wks-el` name, since CSS markers differ between editor and export.
  const identified = await opened.evaluate(() =>
    [...new Set([...document.querySelectorAll("main.wks-export-doc [data-wks-el]")].map((el) => el.getAttribute("data-wks-el") ?? ""))]);
  const missing = elements
    .map((e) => e.name)
    .filter((name) => !identified.includes(name))
    .filter((name) => !RENDERS_NOTHING_WITHOUT_DATA.includes(name))
    .sort();
  expect(
    missing,
    `an element is not in the exported document under its own name (present: ${identified.sort().join(", ")}). ` +
    "If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.unidentified].sort());

  // ---- 1c. typography parity, element by element ----
  // Compares typeface, size, line height, weight and slant. Layout and colour are not compared: the
  // editor chrome and the theme legitimately differ (legibility is checked in 1d).
  const TYPOGRAPHY = ["fontFamily", "fontSize", "lineHeight", "fontWeight", "fontStyle"] as const;
  const typographyOf = (p: Page) => p.evaluate((props: readonly string[]) =>
    Object.fromEntries([...document.querySelectorAll("[data-wks-el]")].map((el) => {
      const cs = getComputedStyle(el);
      const read = (k: string) => {
        const v = cs.getPropertyValue(k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())) || "";
        // the family list is a fallback chain whose first entry is the face the document asked for
        return k === "fontFamily" ? v.split(",")[0]!.replace(/["']/g, "").trim() : v.trim();
      };
      return [el.getAttribute("data-wks-el") ?? "", props.map((k) => `${k}=${read(k)}`).join(" ")];
    })), TYPOGRAPHY as unknown as string[]);
  const exportType = await typographyOf(opened);
  const readType = await typographyOf(page); // the app, still open on the same document
  const shared = Object.keys(exportType).filter((name) => readType[name]);
  expect(shared.length, "there are named elements on both surfaces to compare").toBeGreaterThan(3);
  const drift = shared
    .filter((name) => readType[name] !== exportType[name])
    .map((name) => `${name}: app [${readType[name]}] vs file [${exportType[name]}]`)
    .sort();
  expect(
    drift,
    "an element does not read the same in the saved file as in the app. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.typographyDrift].sort());

  // ---- 1c2. an element is still the same kind of thing ----
  // A table that loses its cell borders still passes every other check. One structural signal per
  // named element: does anything inside it draw a border?
  const structureOf = (p: Page, scope: string) => p.evaluate((sel: string) => {
    const out: Record<string, boolean> = {};
    for (const el of document.querySelectorAll(sel)) {
      const name = el.getAttribute("data-wks-el") ?? "";
      let bordered = false;
      for (const node of [el, ...el.querySelectorAll("*")]) {
        const cs = getComputedStyle(node);
        if ([cs.borderTopWidth, cs.borderBottomWidth, cs.borderLeftWidth, cs.borderRightWidth].some((w) => parseFloat(w) > 0)) { bordered = true; break; }
      }
      // Several elements of one name (tab panels): bordered if any is.
      out[name] = (out[name] ?? false) || bordered;
    }
    return out;
  }, scope);
  // Scope the app side to `.cm-editor`. An unscoped `[data-wks-el]` would match the print portal and
  // compare the file with itself.
  const exportStructure = await structureOf(opened, "main.wks-export-doc [data-wks-el]");
  const appStructure = await structureOf(page, ".cm-editor [data-wks-el]");
  // The portal is compared against the editor too.
  const portalStructure = await structureOf(page, "[data-print-root] [data-wks-el]");
  const structureShared = Object.keys(exportStructure).filter((name) => name in appStructure);
  expect(structureShared.length, "named elements exist on both surfaces to compare").toBeGreaterThan(3);
  const structureDrift = [
    ...structureShared
      .filter((name) => appStructure[name] !== exportStructure[name])
      .map((name) => `${name}: draws internal borders in the ${appStructure[name] ? "app" : "saved file"} and none in the ${appStructure[name] ? "saved file" : "app"}`),
    ...Object.keys(portalStructure).filter((name) => name in appStructure)
      .filter((name) => appStructure[name] !== portalStructure[name])
      .map((name) => `${name}: draws internal borders in the ${appStructure[name] ? "app" : "print portal"} and none in the ${appStructure[name] ? "print portal" : "app"}`),
  ].sort();
  expect(
    structureDrift,
    "an element is a different kind of thing in the saved file. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.structureDrift].sort());

  // ---- 1d. the text is legible against its background ----
  // Uses WCAG's large-text contrast ratio (3:1) as a floor for invisible text, e.g. a dark-theme
  // colour baked into a light document.
  const illegible = await opened.evaluate(() => {
    const lum = (c: string): number => {
      const [r, g, b] = (c.match(/[\d.]+/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number) as [number, number, number];
      const ch = [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    };
    const opaqueBg = (el: Element): string => {
      for (let n: Element | null = el; n; n = n.parentElement) {
        const bg = getComputedStyle(n).backgroundColor;
        const a = Number((bg.match(/[\d.]+/g) ?? [])[3] ?? "1");
        if (a > 0.5 && bg !== "transparent") return bg;
      }
      return "rgb(255, 255, 255)"; // the page's own paper
    };
    const bad: string[] = [];
    for (const el of document.querySelectorAll("main.wks-export-doc [data-wks-el], main.wks-export-doc [data-wks-el] *")) {
      const text = [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
      if (!text) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const l1 = lum(cs.color), l2 = lum(opaqueBg(el));
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 3) bad.push(`${el.closest("[data-wks-el]")?.getAttribute("data-wks-el") ?? "?"}: ${cs.color} on ${opaqueBg(el)} = ${ratio.toFixed(2)}:1`);
    }
    return [...new Set(bad)].sort();
  });
  expect(
    illegible,
    "text in the saved file cannot be read against its own background. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.illegible].sort());

  // ---- 1b. no element rendered as an ellipsis placeholder ----
  const placeholders = await opened.evaluate(() => Array.from(document.querySelectorAll("main.wks-export-doc *"))
    .filter((el) => el.children.length === 0 && (el.textContent ?? "").trim() === "…")
    .map((el) => `${el.className || el.tagName}`));
  expect(
    [...new Set(placeholders)].sort(),
    "an element rendered as an ellipsis. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.placeholders].sort());

  // ---- 3. a diagram is a picture ----
  for (const name of ["mermaid", "plantuml", "excalidraw"]) {
    if (!elements.some((e) => e.name === name)) continue;
    const drawn = await opened.evaluate((n) => {
      const host = document.querySelector(`.cm-lp-${n}`) ?? document.querySelector(`[data-testid="macro-${n}"]`);
      if (!host) return "missing";
      return host.querySelector("svg, img") ? "figure" : "source";
    }, name);
    expect(drawn, `${name}: the saved file carries its source, not a figure`).toBe("figure");
  }

  // ---- 1e. the public page gets the same elements ----
  // Read from an anonymous context, because a signed-in fetch takes a different code path.
  await makePublic(fixturePageId);
  await setPublicSurface(page, true); // the tenant switch gates the whole surface
  const anon = await newContext(browser);
  const anonPage = await anon.newPage();
  await anonPage.goto(`/pub/${fixturePageId}`);
  await sleep(800);
  const publicNames = await anonPage.evaluate(() =>
    [...new Set([...document.querySelectorAll("[data-wks-el]")].map((el) => el.getAttribute("data-wks-el") ?? ""))]);
  const missingPublicly = elements
    .map((e) => e.name)
    .filter((name) => !publicNames.includes(name))
    .filter((name) => !RENDERS_NOTHING_WITHOUT_DATA.includes(name))
    .sort();
  expect(publicNames.length, "the public page rendered named elements").toBeGreaterThan(3);
  expect(
    missingPublicly,
    `an element is not on the public page under its own name (present: ${publicNames.sort().join(", ")}). ` +
    "If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.missingPublicly].sort());
  await anon.close();

  // ---- 1f. the print portal ----
  // File → Print uses `PrintSurface`, a second renderer that can hide tab panels, print diagram
  // source or print an embed placeholder.
  await page.emulateMedia({ media: "print" }); // the portal only becomes the document under print media
  await sleep(400);
  const portal = await page.evaluate(() => {
    const root = document.querySelector("[data-print-root]");
    if (!root) return { missing: true, bad: [] as string[] };
    const bad: string[] = [];
    for (const el of root.querySelectorAll("[data-wks-el]")) {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const name = el.getAttribute("data-wks-el") ?? "?";
      if (cs.display === "none" || cs.visibility === "hidden") bad.push(`${name}: hidden on paper`);
      else if (r.width < 1 || r.height < 1) bad.push(`${name}: occupies nothing on paper`);
    }
    // Text hidden inside any container (closed <details>, display:none panels) must appear somewhere
    // visible. Some hidden text is expected: <style> in mermaid SVGs, tab labels re-printed as headings.
    const visibleText = (root as HTMLElement).innerText; // innerText is layout-aware: hidden text is absent
    for (const el of root.querySelectorAll("*")) {
      if (/^(STYLE|SCRIPT|TEMPLATE|TITLE|DEFS)$/i.test(el.tagName)) continue;
      const ownText = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join("").trim();
      if (ownText.length < 3) continue;
      // checkVisibility(): a closed <details> body is hidden via content-visibility while still
      // reporting display:block and a full-width rect.
      const r = el.getBoundingClientRect();
      const hidden = !(el as Element & { checkVisibility(): boolean }).checkVisibility() || (r.width < 1 && r.height < 1);
      if (hidden && !visibleText.includes(ownText)) {
        bad.push(`text is lost on paper: "${ownText.slice(0, 24)}"`);
      }
    }
    // no "this surface cannot show it" sentence
    for (const el of root.querySelectorAll("[data-wks-placeholder]")) {
      bad.push(`${el.closest("[data-wks-el]")?.getAttribute("data-wks-el") ?? "?"}: printed a placeholder (${el.getAttribute("data-wks-placeholder")})`);
    }
    // a diagram is a picture here too
    for (const name of ["mermaid", "plantuml", "excalidraw"]) {
      const host = root.querySelector(`.cm-lp-${name}, [data-testid="macro-${name}"]`);
      if (host && !host.querySelector("svg, img")) bad.push(`${name}: printed its source, not a figure`);
    }
    return { missing: false, bad: [...new Set(bad)].sort() };
  });
  expect(portal.missing, "the print portal is on the page").toBe(false);
  expect(
    portal.bad,
    "the browser's own File → Print would lose or mangle this. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.onPaper].sort());
  await page.emulateMedia({ media: "screen" });

  // ---- 1g. paper diagrams are light, even when the screen is dark ----
  // Diagrams bake the theme in at render time, so reload with a dark screen and check the mermaid
  // node fill in the portal.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.reload();
  await page.waitForSelector("[data-print-root]", { state: "attached", timeout: 20_000 });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await sleep(2500); // the portal's diagrams fill in asynchronously
  const darkPaper = await page.evaluate(() => {
    const root = document.querySelector("[data-print-root]");
    const svg = root?.querySelector(".cm-lp-mermaid svg, [data-wks-el='mermaid'] svg");
    if (!svg) return { missing: true, fills: [] as string[] };
    const fills = new Set<string>();
    for (const el of svg.querySelectorAll("rect, polygon, path, circle")) {
      const f = getComputedStyle(el).fill;
      if (f && f !== "none") fills.add(f);
    }
    return { missing: false, fills: [...fills] };
  });
  expect(darkPaper.missing, "the portal's mermaid rendered").toBe(false);
  // Light node fill is rgb(236,236,255), dark is rgb(31,32,32). Only the node fill differs by theme.
  expect(darkPaper.fills, "the light node fill is present: the paper render is forced light").toContain("rgb(236, 236, 255)");
  expect(darkPaper.fills, "the dark theme's node fill must not reach paper").not.toContain("rgb(31, 32, 32)");
  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await page.reload();
  await page.waitForSelector("[data-print-root]", { state: "attached", timeout: 20_000 });
  await sleep(400);
  await page.emulateMedia({ media: "screen" });

  // ---- 2. nothing is invisible on paper ----
  await opened.emulateMedia({ media: "print" });
  await sleep(300);
  const hidden = await opened.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("main.wks-export-doc *"))) {
      if (!(el instanceof HTMLElement)) continue;
      if (!el.textContent?.trim()) continue;
      const c = getComputedStyle(el);
      if (c.display === "none" || c.visibility === "hidden") out.push(`${el.className || el.tagName}: ${el.textContent.trim().slice(0, 30)}`);
    }
    return out;
  });
  expect(hidden, "print media hides content that is on screen").toEqual([]);

  // A block can be visible yet occupy nothing (collapsed height, zero width).
  const flattened = await opened.evaluate(() =>
    [...document.querySelectorAll("main.wks-export-doc [data-wks-el]")]
      .map((el) => ({ name: el.getAttribute("data-wks-el") ?? "?", r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width < 1 || r.height < 1)
      .map(({ name, r }) => `${name}: ${Math.round(r.width)}x${Math.round(r.height)} on paper`)
      .sort());
  expect(
    flattened,
    "an element occupies nothing on paper. If one is fixed, remove it from KNOWN_RED",
  ).toEqual([...KNOWN_RED.flatOnPaper].sort());
  await opened.emulateMedia({ media: "screen" });

  // ---- 4. the file is self-contained ----
  const unexpectedFailures = failed.filter((f) => !KNOWN_RED.failedRequests.some((re) => re.test(f)));
  expect(unexpectedFailures, "the opened file asked for something it did not carry").toEqual([]);

  await ctx.close();
});
