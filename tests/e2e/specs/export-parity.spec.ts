import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";

// The exported document matches the app: the same computed styles on both surfaces, and diagrams
// arrive as drawn figures.

const FIXTURE = [
  "# Heading one",
  "",
  "ordinary body text",
  "",
  "::::tabs",
  ":::tab[Alpha]",
  "alpha pane text",
  ":::",
  ":::tab[Beta]",
  "beta pane text",
  ":::",
  "::::",
  "",
  "::::columns",
  ":::column",
  "left column text",
  ":::",
  ":::column",
  "right column text",
  ":::",
  "::::",
  "",
  ":::details[Folded]",
  "folded body text",
  ":::",
  "",
  ":::note[Label]",
  "callout body",
  ":::",
  "",
  "| H1 | H2 |",
  "| --- | --- |",
  "| a | b |",
  "",
  '```js title="app.js" showLineNumbers {2}',
  "const x = 1;",
  "const y = 2;",
  "```",
  "",
  "```mermaid",
  "graph TD; A-->B;",
  "```",
  "",
  "```plantuml",
  "@startuml",
  "A -> B",
  "@enduml",
  "```",
  "",
].join("\n");

// Styles compared between the app and the export.
const PROBES: { name: string; selector: string; props: string[] }[] = [
  { name: "heading", selector: "h1, .cm-lp-h1", props: ["color", "fontFamily", "fontWeight"] },
  { name: "body text", selector: "p", props: ["fontFamily", "fontSize", "lineHeight"] },
  { name: "callout box", selector: "[class*=cm-lp-callout]", props: ["backgroundColor", "backgroundImage"] },
  // The callout's left bar is a background gradient (a border would not follow the radius).
  { name: "table cell", selector: "td", props: ["borderTopColor", "borderTopWidth", "padding"] },
];

type Probe = Record<string, Record<string, string> | null>;

const readProbes = `(root, probes) => {
  const out = {};
  for (const p of probes) {
    const el = root.querySelector(p.selector);
    if (!el) { out[p.name] = null; continue }
    const cs = getComputedStyle(el);
    const vals = {};
    for (const prop of p.props) vals[prop] = cs[prop];
    out[p.name] = vals;
  }
  return out;
}`;

// The e2e stack runs no plantuml service, so the render route is stubbed with a 1x1 PNG.
const PLANTUML_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("the exported document and the app render the same document", async ({ page }) => {
  test.setTimeout(150_000);
  const plantumlAsks: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/plantuml/render")) plantumlAsks.push(r.url()) });
  await page.route("**/plantuml/render", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PLANTUML_PNG }));
  const id = await openScratch(page, `exportparity-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Dispatched, because typing a fence info string triggers auto-closing quotes and braces.
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, FIXTURE);
  await sleep(1500);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1500);

  // Print the way the user does and read the document out of the print frame.
  await page.addInitScript(() => { /* the print frame is harmless in headless */ });
  await page.keyboard.press("Control+p");
  await sleep(8000); // live macros draw, then the surface settles before it is serialized
  const html = await page.evaluate(() =>
    Array.from(document.querySelectorAll("iframe")).map((f) => (f as HTMLIFrameElement).srcdoc || "").filter(Boolean).pop() ?? "");
  expect(html.length, "the export document was built").toBeGreaterThan(0);

  // Paper has no tab strip, so every tab's content must be in the file.
  expect(html, "the visible tab").toContain("alpha pane text");
  expect(html, "the hidden tab").toContain("beta pane text");
  expect(html, "tab labels").toContain("Alpha");
  expect(html).toContain("Beta");

  // Columns keep the app's layout class and the callout keeps its panel structure.
  expect(html, "the left column").toContain("left column text");
  expect(html, "the right column").toContain("right column text");
  expect(html, "the columns class").toContain("cm-lp-columns");
  expect(html, "the callout panel").toContain("cm-lp-callout-panel");
  expect(html, "the callout label").toContain("Label");

  // The disclosure is exported open so nothing is hidden on paper.
  expect(html, "an open details element").toMatch(/<details[^>]*\sopen/);
  expect(html).toContain("Folded");
  expect(html, "the details body").toContain("folded body text");

  // The fence keeps its filename tab, line numbers and highlighted line.
  expect(html, "the filename tab").toContain("app.js");
  expect(html, "line numbers").toContain("cm-lp-code-numbered");
  expect(html, "line number values").toContain('data-linenum="2"');
  expect(html, "the highlighted line").toContain("cm-lp-code-hl");

  // mermaid draws in the browser. plantuml is drawn by the host, so the export must request it and
  // embed the result as data (a blob: URL would be dead in the saved file).
  expect(html, "mermaid is drawn as a figure").toContain("<svg");
  expect(html, "mermaid source is absent").not.toContain("graph TD; A--&gt;B;");
  // A host-rendered diagram (plantuml) is drawn by the server. The route above answers for the absent
  // service so the surface really gets a picture. Two ways it can fail: the export never asks the host,
  // or the picture travels as a blob: URL: alive in the print frame, dead in the saved file. So both
  // halves are checked: the ask happens, and the picture
  // reaches the file as bytes, with no blob: reference left anywhere in it.
  expect(plantumlAsks.length, "the export asked the host to draw the plantuml block").toBeGreaterThan(0);
  expect(html, "the plantuml figure is embedded as data").toContain("data:image/png");
  expect(html, "no blob: image URLs").not.toContain('src="blob:');

  // `data-print-root` hides its element on screen, so the export root must not carry it.
  expect(html, "no data-print-root on the export root").not.toMatch(/<main[^>]*data-print-root/);
  expect(html, "the export root class").toContain('<main class="wks-export-doc wks-prose"');

  const appProbes = (await page.evaluate(
    ({ fn, probes }) => (new Function("return " + fn)())(document.querySelector("[data-pane=preview]") ?? document.body, probes),
    { fn: readProbes, probes: PROBES },
  )) as Probe;

  // Load the export into its own frame so its <style> applies.
  const exported = (await page.evaluate(async ({ fn, probes, doc }) => {
    const f = document.createElement("iframe");
    f.style.cssText = "position:fixed;left:-10000px;top:0;width:900px;height:900px;";
    document.body.appendChild(f);
    await new Promise<void>((resolve) => { f.addEventListener("load", () => resolve(), { once: true }); f.srcdoc = doc });
    await new Promise((r) => setTimeout(r, 400));
    const root = f.contentDocument!.body;
    const res = (new Function("return " + fn)())(root, probes);
    f.remove();
    return res;
  }, { fn: readProbes, probes: PROBES, doc: html })) as Probe;

  // The editor draws a fence as decorated lines with no card element, so compare the code font
  // against the app's --font-code token.
  const codeFace = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--font-code").trim());
  const exportedCode = await page.evaluate(async ({ doc }) => {
    const f = document.createElement("iframe");
    f.style.cssText = "position:fixed;left:-10000px;top:0;width:900px;height:900px;";
    document.body.appendChild(f);
    await new Promise<void>((resolve) => { f.addEventListener("load", () => resolve(), { once: true }); f.srcdoc = doc });
    await new Promise((r) => setTimeout(r, 300));
    const el = f.contentDocument!.body.querySelector(".cm-lp-fence-card pre, pre");
    const family = el ? getComputedStyle(el).fontFamily : null;
    f.remove();
    return family;
  }, { doc: html });
  expect(exportedCode, "the exported code block exists").not.toBeNull();
  expect(exportedCode!.replace(/\s+/g, ""), "the app's code font").toBe(codeFace.replace(/\s+/g, ""));

  // The keyword colour is read from the running app, resolved through a probe element so both sides
  // are computed rgb() values.
  const keywordColour = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--hl-keyword)";
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  const exportedColours = await page.evaluate(async ({ doc }) => {
    const f = document.createElement("iframe");
    f.style.cssText = "position:fixed;left:-10000px;top:0;width:900px;height:900px;";
    document.body.appendChild(f);
    await new Promise<void>((resolve) => { f.addEventListener("load", () => resolve(), { once: true }); f.srcdoc = doc });
    await new Promise((r) => setTimeout(r, 400));
    const spans = Array.from(f.contentDocument!.body.querySelectorAll("pre code span"));
    const out = spans.map((s) => ({ text: s.textContent || "", colour: getComputedStyle(s).color }));
    f.remove();
    return out;
  }, { doc: html });
  expect(exportedColours.length, "the exported code is tokenised, not one flat run of text").toBeGreaterThan(0);
  const constToken = exportedColours.find((c) => c.text.trim() === "const");
  expect(constToken, `the keyword is its own token (got ${JSON.stringify(exportedColours.slice(0, 6))})`).toBeTruthy();
  expect(keywordColour.length, "the app defines a keyword colour to compare against").toBeGreaterThan(0);
  expect(constToken!.colour, "the app's keyword colour").toBe(keywordColour);

  for (const probe of PROBES) {
    const a = appProbes[probe.name];
    const b = exported[probe.name];
    expect(a, `${probe.name}: missing on the app surface (fixture or selector is wrong, not the export)`).not.toBeNull();
    expect(b, `${probe.name}: missing from the exported document`).not.toBeNull();
    expect(b, `${probe.name}: the export does not match the screen`).toEqual(a);
  }
});
