import { test, expect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { API, sleep, setPublicSurface } from "../helpers";
import { newContext, closeContexts } from "../contexts";

// Compares the member's view of each construct (every registered macro and the core Markdown
// constructs) with each way it leaves the app: the public page, the browser and server HTML exports,
// and the Markdown export, which must return the source as written. Only structure is compared, never
// styling. Known differences are listed per construct and route; delete a line once it is fixed.
// Slow (about 6 minutes), so run it on its own. PARITY_OUT=<dir> also writes the matrix and screenshots.

// Not serial, so one failing item does not skip the rest. Playwright replaces the worker after a
// failure and re-runs beforeAll, so results are cached per run (keyed by the runner's pid). The
// contexts opened in beforeAll are closed by the first afterEach, with afterAll as a fallback.
test.afterEach(closeContexts);
test.afterAll(closeContexts);

const H = { Authorization: "Bearer dev-token" };
const HJ = { ...H, "content-type": "application/json" };
const ROADS = ["public", "browserExport", "serverExport", "markdown"] as const;
type Road = (typeof ROADS)[number];
const TOKEN = /\bw[a-z]{2}\d{2}\b/g;

// ---------------------------------------------------------------------------------------------------
// Known differences. Key: `<construct> · <road>`. Value: what differs (used as the skip reason).
// ---------------------------------------------------------------------------------------------------
const KNOWN: Record<string, string> = {
  "headings · browserExport": "A setext heading (=== / ---) is not a heading on the screen, only in the exports",
  "headings · serverExport": "A setext heading (=== / ---) is not a heading on the screen, only in the exports",
  "code-fence · serverExport": "The server sink has no fence header (the filename tab is lost)",
  "frontmatter · serverExport": "The server sink does not strip frontmatter (its YAML becomes a setext h2)",
  "directive:tabs · serverExport": "The server sink turns tab labels into h3 headings (the browser export does not)",
  "directive:todo · serverExport": "The server sink drops the :::todo label",
  "image-attachment · serverExport": "/export.html does not resolve attachment images",
  "directive:embed-page · serverExport": "/export.html does not resolve :::embed-page",
  "fence:plantuml · browserExport": "The exported plantuml image has no alt text",
  "fence:mermaid · serverExport": "The server cannot draw mermaid (source instead of a figure)",
  "fence:excalidraw · serverExport": "The server cannot draw excalidraw (no figure)",
  "fence:plantuml · serverExport": "No plantuml service on the e2e stack, so the server export has no figure",
  "directive:tagged · public": "The anonymous list snapshot is baked at publish, before the page is made public",
  "directive:children · public": "The anonymous list snapshot is baked at publish, before the page is made public",
};

// ---------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------
interface Ctx { targetId: string; attachmentId: string; tag: string }
type Fixture = (c: Ctx) => string;

const lines = (...l: string[]) => l.join("\n");

const CORE: Record<string, Fixture> = {
  headings: () => lines(
    "# wha01 Title of the page", "", "Intro paragraph wpa01 under the title.", "",
    "## wha02 Second level with `wha03` code", "", "Body wpa02 of the section.", "",
    "### wha04 Third level", "", "Body wpa03.", "",
    "#### wha05 Fourth", "", "##### wha06 Fifth", "", "###### wha07 Sixth", "",
    "wha08 setext heading", "===", "", "Closing wpa04.",
  ),
  "inline-marks": () => lines(
    "A paragraph wim01 with **wim02 bold** and _wim03 italic_ and ~~wim04 struck~~ and ==wim05 marked== text.", "",
    "Nested **wim06 bold with _wim07 italic_ inside** and `wim08 code` and ***wim09 both***.", "",
    "A hard break after wim10  ", "continues wim11 here.\\", "And a backslash break wim12.", "",
    "An autolink https://example.com/wim13 and <https://example.com/wim14> end wim15.", "",
    "Escaped \\*wim16 not emphasis\\* and a raw <b>wim17</b> tag.", "",
    "日本語の段落 wim18 と **太字 wim19** を含む。",
  ),
  lists: () => lines(
    "- wls01 first bullet", "  - wls02 nested bullet", "    - wls03 deeper bullet", "- wls04 second bullet", "",
    "1. wls05 one", "2. wls06 two", "   1. wls07 two-one", "3. wls08 three", "",
    "3. wls09 starts at three", "4. wls10 four", "",
    "- wls11 loose item", "", "  wls12 second paragraph of the loose item", "", "- wls13 next loose item",
  ),
  "task-list": () => lines(
    "- [x] wtk01 done", "- [ ] wtk02 open", "  - [x] wtk03 nested done", "  - [ ] wtk04 nested open",
    "- [ ] wtk05 with a [wtk06 link](https://example.com/task)", "", "Between wtk07.", "",
    "1. [x] wtk08 ordered done", "2. [ ] wtk09 ordered open",
  ),
  blockquote: () => lines(
    "> wbq01 a quoted line", "> continuing wbq02", ">", "> > wbq03 nested quote", "", "Between wbq04.", "",
    "> - wbq05 list in a quote", "> - wbq06 second", ">", "> **wbq07** bold in a quote",
  ),
  links: (c) => lines(
    "An [wlk01 external link](https://example.com/wlk) and an [wlk02 internal page link](/p/" + c.targetId + ").", "",
    'A [wlk03 titled link](https://example.com/titled "the title") and a [wlk04 reference link][ref].', "",
    "Mail <mailto:wlk05@example.com> and a [wlk06 heading anchor](#wlk07-target).", "",
    "## wlk07 target", "", "End wlk08.", "",
    "[ref]: https://example.com/reference",
  ),
  "image-external": () => lines(
    "Before the image wie01.", "", "![wie02 external image](https://example.com/wie.png)", "",
    "Inline ![wie03 inline image](https://example.com/inline.png) in a sentence wie04.", "",
    "[![wie05 linked image](https://example.com/linked.png)](https://example.com/target)", "", "After wie06.",
  ),
  "image-attachment": (c) => lines(
    "Before the attachment wia01.", "", `![wia02 attached image](wks-attachment:${c.attachmentId})`, "",
    `A [wia03 file link](wks-attachment:${c.attachmentId}) to the same attachment.`, "", "After wia04.",
  ),
  "gfm-table": () => lines(
    "Before wgt01.", "",
    "| wgt02 left | wgt03 center | wgt04 right |", "| :--- | :---: | ---: |",
    "| wgt05 plain | **wgt06 bold** | `wgt07 code` |",
    "| wgt08 [link](https://example.com/cell) | wgt09 a \\| pipe | |",
    "| wgt10 | wgt11 | wgt12 |", "| wgt18 | | wgt19 middle cell empty |", "", "After wgt13.", "",
    "| wgt14 | wgt15 |", "| --- | --- |", "| wgt16 | wgt17 |",
  ),
  "code-fence": () => lines(
    "Before wcf01.", "", "```", "plain wcf02 fence", "  indented wcf03", "```", "",
    '```js title="wcf04.js" showLineNumbers {2}', "const wcf05 = 1;", "const wcf06 = 2;", "```", "",
    "~~~python", "def wcf07():", "    return 'wcf08'", "~~~", "",
    "    indented code block wcf09", "", "After wcf10.",
  ),
  math: () => lines(
    "Inline math $x^2 + y^2$ in a sentence wmt01.", "", "$$", "E = mc^2", "$$", "", "After wmt02 the block.",
  ),
  footnotes: () => lines(
    "A claim wfn01[^a] and another wfn02[^b].", "", "Body wfn03.", "",
    "[^a]: wfn04 the first note.", "[^b]: wfn05 the second note", "", "    wfn06 its second paragraph.", "",
    "[^c]: wfn07 an unreferenced note.",
  ),
  "horizontal-rule": () => lines("Above whr01.", "", "---", "", "Middle whr02.", "", "***", "", "Below whr03."),
  frontmatter: () => lines("---", "title: wfm01 front", "tags: [wfm02]", "---", "", "# wfm03 heading after frontmatter", "", "Body wfm04."),
};

const EXCALIDRAW = (text: string) => JSON.stringify({
  type: "excalidraw", version: 2, appState: {}, files: {},
  elements: [
    { id: "r1", type: "rectangle", x: 0, y: 0, width: 160, height: 80, angle: 0, strokeColor: "#1e1e1e",
      backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1,
      opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
      isDeleted: false, boundElements: null, updated: 1, link: null, locked: false },
    { id: "t1", type: "text", x: 20, y: 25, width: 120, height: 25, angle: 0, strokeColor: "#1e1e1e",
      backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 1,
      opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 2, version: 1, versionNonce: 2,
      isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, text, fontSize: 20,
      fontFamily: 1, textAlign: "left", verticalAlign: "top", containerId: null, originalText: text, lineHeight: 1.25, baseline: 18 },
  ],
});

const callout = (name: string): Fixture => () => {
  const t = (n: number) => `wc${name[0]}${String(n).padStart(2, "0")}`; // note → wcn01, info → wci01, …
  return lines(
    `Before ${t(1)}.`, "",
    `:::${name}[${t(2)} label]`, `Body ${t(3)} with **${t(4)} bold**.`, "", `- ${t(5)} item`, `- ${t(6)} item`, "",
    "```js", `const ${t(7)} = 1;`, "```", "", `| ${t(11)} | ${t(12)} | ${t(13)} |`, "| --- | --- | --- |", `| ${t(14)} | | ${t(15)} |`, ":::", "", `Between ${t(8)}.`, "",
    `:::${name}`, `${t(9)} unlabeled body`, ":::", "", `After ${t(10)}.`,
  );
};

const MACROS: Record<string, Fixture> = {
  "directive:details": () => lines(
    "Before wdt01.", "", ":::details[wdt02 summary]", "wdt03 folded body", "", "- [ ] wdt04 task inside", ":::", "",
    ":::details[wdt05 second]", "wdt06 second body", ":::", "", "After wdt07.",
  ),
  "directive:columns": () => lines(
    "Before wcl01.", "", ":::::columns", "::::column", "wcl02 left column", "", ":::note", "wcl03 nested callout", ":::", "::::",
    "::::column", "wcl04 right column", "", "- wcl05 list item", "::::", ":::::", "", "After wcl06.",
  ),
  "directive:tabs": () => lines(
    "Before wtb01.", "", "::::tabs", ":::tab[wtb02 Alpha]", "wtb03 alpha pane", "", "| wtb04 | wtb05 | wtb12 |", "| --- | --- | --- |", "| wtb06 | | wtb07 |", ":::",
    ":::tab[wtb08 Beta]", "wtb09 beta pane", "", "```", "wtb10 code", "```", ":::", "::::", "", "After wtb11.",
  ),
  "directive:todo": () => lines(
    "Before wto01.", "", ":::todo[wto02 checklist]", "- [ ] wto03 open", "- [x] wto04 done", "  - [ ] wto05 nested open", "- [x] wto06 done too", ":::", "", "After wto07.",
  ),
  "directive:table": () => lines(
    "Before wmt01.", "", ":::table",
    "<table><thead><tr><th>wmt02</th><th>wmt03</th></tr></thead><tbody><tr><td>wmt04</td><td><strong>wmt05</strong></td></tr><tr><td colspan=\"2\">wmt06 spanning</td></tr></tbody></table>",
    ":::", "", "After wmt07.",
  ),
  "fence:plantuml": () => lines("Before wpu01.", "", "```plantuml", "@startuml", "Alice -> Bob: wpu02", "@enduml", "```", "", "After wpu03."),
  "fence:excalidraw": () => lines("Before wex01.", "", "```excalidraw", EXCALIDRAW("wex02"), "```", "", "After wex03."),
  "fence:mermaid": () => lines(
    "Before wmm01.", "", "```mermaid", "graph TD; A[wmm02]-->B[wmm03];", "```", "", "Between wmm04.", "",
    "```mermaid", "sequenceDiagram", "  wmm05->>wmm06: wmm07", "```", "", "After wmm08.",
  ),
  "directive:tagged": (c) => lines("Before wtg01.", "", ":::tagged", c.tag, ":::", "", "After wtg02."),
  "directive:children": () => lines("Before wcd01.", "", ":::children", ":::", "", "After wcd02."),
  "directive:embed-page": (c) => lines("Before wep01.", "", ":::embed-page", c.targetId, ":::", "", "After wep02."),
  "directive:embed-external": () => lines(
    "Before wee01.", "", ":::embed-external", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", ":::", "",
    ":::embed-external", "https://example.com/wee02", ":::", "", "After wee03.",
  ),
};
for (const name of ["note", "info", "tip", "warning", "danger"]) MACROS[`directive:${name}`] = callout(name);

// ---------------------------------------------------------------------------------------------------
// The structural reading, run inside the browser on one root element.
// ---------------------------------------------------------------------------------------------------
type Ev = [kind: string, value: string];
const READ = `(root) => {
  const TOK = /\\bw[a-z]{2}\\d{2}\\b/g;
  const ev = [];
  // Only non-content is skipped. Buttons and aria-hidden subtrees stay (tab labels, collapsed details
  // bodies); chrome text cannot leak in because only sentinel tokens are read.
  const skip = (el) => el.matches('style, script, title, .cm-widgetBuffer, .wks-export-title');
  const normHref = (h) => {
    try { const u = new URL(h, 'http://x.invalid'); return (u.origin === 'http://x.invalid' || u.hostname.endsWith('localhost') ? '' : u.origin) + u.pathname.replace(/^\\/pub\\//, '/p/') + u.search; }
    catch { return h; }
  };
  // Inlined bytes (blob:/data:, needed because presigned attachment URLs expire) and resolved
  // attachment URLs both count as 'picture'.
  const normSrc = (s) => !s ? '' : /^(blob:|data:)/.test(s) || /attachments\\/|wks-attachment:/.test(s) ? 'picture' : normHref(s);
  const walk = (n) => {
    if (n.nodeType === 3) { for (const m of n.data.matchAll(TOK)) ev.push(['tok', m[0]]); return; }
    if (n.nodeType !== 1) return;
    const el = n;
    if (skip(el)) return;
    const tag = el.localName;
    const label = el.getAttribute('data-label');
    if (label) for (const m of label.matchAll(TOK)) ev.push(['tok', m[0]]);
    const cls = typeof el.className === 'string' ? el.className : '';
    const h = /^h([1-6])$/.exec(tag) || /(?:^|\\s)cm-lp-h([1-6])(?:\\s|$)/.exec(cls);
    if (h) ev.push(['h', 'h' + h[1]]);
    if (tag === 'input' && el.type === 'checkbox') ev.push(['chk', el.checked ? 'x' : ' ']);
    if (tag === 'img') ev.push(['img', (el.getAttribute('alt') || '') + ' <' + normSrc(el.getAttribute('src')) + '>']);
    if (tag === 'iframe') { let host = ''; try { host = new URL(el.getAttribute('src') || '').hostname } catch {} ev.push(['frame', host]); }
    const href = tag === 'a' ? el.getAttribute('href') : el.getAttribute('data-href');
    if (href && !href.startsWith('#fn')) ev.push(['link', normHref(href)]);
    if (tag === 'table') ev.push(['table', '']);
    if (tag === 'tr') ev.push(['row', '']);
    if (tag === 'td' || tag === 'th') { const span = Number(el.getAttribute('colspan') || 1); ev.push(['cell', ((el.textContent || '').match(TOK) || ['∅'])[0] + (span > 1 ? '×' + span : '')]); }
    for (const c of el.childNodes) walk(c);
  };
  walk(root);
  // a drawn figure: an svg / img / canvas big enough not to be an icon, outside chrome and math
  let figs = 0;
  for (const el of root.querySelectorAll('svg, img, canvas')) {
    if (el.closest('button, .katex, [data-icon], [data-export-icon], .cm-widgetBuffer') || el.parentElement?.closest('svg')) continue;
    const r = el.getBoundingClientRect();
    if (r.width >= 40 && r.height >= 30) figs++;
  }
  ev.push(['figs', String(figs)]);
  return ev;
}`;

interface Sig {
  tokens: string[]; headings: string[]; links: string[]; images: string[]; checks: string[];
  cells: string[]; frames: string[]; figures: number;
  /** per table, the cell count of each row (a row narrower than its header lost a cell) */
  tables: number[][];
}

function signature(ev: Ev[]): Sig {
  const s: Sig = { tokens: [], headings: [], links: [], images: [], checks: [], cells: [], frames: [], figures: 0, tables: [] };
  const nextTok = (i: number) => { for (let j = i + 1; j < ev.length; j++) if (ev[j]![0] === "tok") return ev[j]![1]; return "∅"; };
  const seen = new Set<string>();
  let row: string[] | null = null;
  const flush = () => { if (row) { s.cells.push(row.join(" | ")); s.tables.at(-1)?.push(row.reduce((w, c) => w + Number(/×(\d+)$/.exec(c)?.[1] ?? 1), 0)); } row = null; };
  ev.forEach(([k, v], i) => {
    if (k === "tok") { if (!seen.has(v)) { seen.add(v); s.tokens.push(v); } }
    else if (k === "h") s.headings.push(`${v} ${nextTok(i)}`);
    else if (k === "link") s.links.push(`${v} → ${nextTok(i)}`);
    else if (k === "img") s.images.push(v);
    else if (k === "chk") s.checks.push(`[${v}] ${nextTok(i)}`);
    else if (k === "frame") s.frames.push(v);
    else if (k === "table") { flush(); s.tables.push([]); }
    else if (k === "row") { flush(); row = []; }
    else if (k === "cell") { (row ??= []).push(v); }
    else if (k === "figs") s.figures = Number(v);
  });
  flush();
  return s;
}

// Intended transforms. Not skips: everything else on the construct is still compared.
const ORDER_FREE: Record<string, string> = {
  // Paper has no tab strip: exports print each label above its panel, the screen shows all labels first.
  "directive:tabs": "Tabs are flattened label → panel on paper",
};

function compare(ref: Sig, got: Sig, construct = ""): string[] {
  const out: string[] = [];
  const missing = ref.tokens.filter((t) => !got.tokens.includes(t));
  const extra = got.tokens.filter((t) => !ref.tokens.includes(t));
  if (missing.length) out.push(`text missing: ${missing.join(" ")}`);
  if (extra.length) out.push(`text only here: ${extra.join(" ")}`);
  const common = ref.tokens.filter((t) => got.tokens.includes(t));
  const commonGot = got.tokens.filter((t) => ref.tokens.includes(t));
  // inside a diagram the word order is the layout's, so order is compared for prose only
  if (ref.figures === 0 && !ORDER_FREE[construct] && common.join() !== commonGot.join()) out.push(`text order differs: [${commonGot.join(" ")}] vs view [${common.join(" ")}]`);
  for (const k of ["headings", "links", "images", "checks", "cells", "frames"] as const) {
    if (ref[k].join("\n") !== got[k].join("\n")) out.push(`${k}: [${got[k].join("; ")}] vs view [${ref[k].join("; ")}]`);
  }
  if ((ref.figures > 0) !== (got.figures > 0)) out.push(`figures: ${got.figures} drawn vs view ${ref.figures}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Driving the app
// ---------------------------------------------------------------------------------------------------
const PLANTUML_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAgCAIAAAAt/+nTAAAAKElEQVR42u3OMQEAAAgDoK1/aM3hHyRgQq4gICAgICAgICAgICAgIPAtDBiQAQGxV0nDAAAAAElFTkSuQmCC",
  "base64",
);

async function routes(ctx: import("@playwright/test").BrowserContext) {
  // the e2e stack runs no plantuml service, so answer for it to give every surface a picture
  await ctx.route("**/plantuml/render**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: PLANTUML_PNG }));
}

/** Wait until the root's markup stops changing (async macros: diagrams, embeds, lists), capped. */
async function settle(page: Page, selector: string, capMs = 9000) {
  const t0 = Date.now();
  let last = -1, stable = 0;
  while (Date.now() - t0 < capMs) {
    const n = await page.evaluate((s) => document.querySelector(s)?.innerHTML.length ?? -1, selector);
    stable = n === last && n > 0 ? stable + 1 : 0;
    if (stable >= 3) return;
    last = n;
    await sleep(400);
  }
}

async function api(path: string, init?: RequestInit) {
  const r = await fetch(`${API}${path}`, init);
  if (!r.ok && r.status !== 409) throw new Error(`${init?.method ?? "GET"} ${path} → ${r.status} ${await r.text()}`);
  return r;
}
const createPage = async (title: string, parentId?: string) =>
  ((await (await api(`/spaces/demo_space/pages`, { method: "POST", headers: HJ, body: JSON.stringify({ title, ...(parentId ? { parentId } : {}) }) })).json()) as { id: string }).id;
const makePublic = (id: string) => api(`/pages/${id}/public`, { method: "POST", headers: HJ, body: JSON.stringify({ public: true }) });

/** Open a URL and wait for its surface, with one retry because a loaded host sometimes drops the first load. */
async function open(page: Page, url: string, selector: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(url, { timeout: 45_000 });
      await page.waitForSelector(selector, { timeout: 45_000 });
      return;
    } catch (e) {
      if (attempt >= 1) throw e;
      console.log(`[parity] retrying a load that did not show ${selector}: ${url}`);
    }
  }
}

async function writeAndPublish(page: Page, id: string, md: string) {
  await open(page, `/p/${id}`, "[data-pane=preview] .cm-content");
  await page.click("[data-testid=edit-toggle]");
  await page.waitForSelector("[data-pane=preview] .cm-content[contenteditable=true]");
  // through CM's dispatch: typing trips auto-closing of brackets and quotes
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, md);
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    await api(`/pages/${id}/publish`, { method: "POST", headers: H });
    const pub = (await (await api(`/pages/${id}/published`, { headers: H })).json()) as { publishedMd: string | null };
    if ((pub.publishedMd ?? "").trim() === md.trim()) return;
  }
  throw new Error(`fixture for ${id} never reached the published version`);
}

async function uploadPng(pageId: string): Promise<string> {
  const p = (await (await api(`/pages/${pageId}/attachments/presign`, { method: "POST", headers: HJ, body: JSON.stringify({ filename: "wia.png", contentType: "image/png" }) })).json()) as { attachmentId: string; uploadUrl: string };
  const put = await fetch(p.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: PLANTUML_PNG });
  if (!put.ok) throw new Error(`attachment PUT ${put.status}`);
  await api(`/attachments/${p.attachmentId}/confirm`, { method: "POST", headers: H });
  return p.attachmentId;
}

interface Row { construct: string; kind: "core" | "macro"; fidelity?: string; pageId: string; source: string; sigs: Partial<Record<"view" | Road, Sig>>; markdown?: string; diffs: Partial<Record<Road, string[]>>; error?: string }
const ROWS = new Map<string, Row>();
let REGISTRY: { key: string; fidelity: string }[] = [];
const OUT = process.env.PARITY_OUT ?? "";
let timing = "";

async function readRoot(page: Page, selector: string): Promise<Sig> {
  const ev = (await page.evaluate(({ fn, sel }) => {
    const root = document.querySelector(sel);
    if (!root) return [["missing-root", sel]];
    return (new Function("return " + fn)())(root);
  }, { fn: READ, sel: selector })) as Ev[];
  if (ev[0]?.[0] === "missing-root") throw new Error(`no ${selector} on ${page.url()}`);
  return signature(ev);
}

async function measure(browser: Browser, member: Page, row: Row) {
  const shots = OUT ? join(OUT, "shots") : "";
  // The member's view mode
  await open(member, `/p/${row.pageId}`, "[data-pane=preview] .cm-content");
  await settle(member, "[data-pane=preview] .cm-content");
  row.sigs.view = await readRoot(member, "[data-pane=preview] .cm-content");

  // The browser-written HTML export, the way the user downloads it
  await member.click("[data-testid=page-overflow-trigger]");
  await member.getByTestId("export-menu").click();
  const dl = member.waitForEvent("download", { timeout: 60_000 });
  await member.getByTestId("export-page-html").click();
  const saved = join(mkdtempSync(join(tmpdir(), "wks-render-parity-")), "export.html");
  await (await dl).saveAs(saved);

  // The anonymous public page
  const anonCtx = await newContext(browser, { viewport: { width: 1280, height: 8000 } });
  anonCtx.setDefaultTimeout(30_000);
  await routes(anonCtx);
  const anon = await anonCtx.newPage();
  await open(anon, `/pub/${row.pageId}`, ".cm-content");
  await settle(anon, ".cm-content");
  row.sigs.public = await readRoot(anon, ".cm-content");

  // the saved file, opened on its own
  const fileCtx = await newContext(browser, { viewport: { width: 1280, height: 8000 } });
  fileCtx.setDefaultTimeout(30_000);
  const file = await fileCtx.newPage();
  await file.goto(`file://${saved}`);
  await sleep(500);
  row.sigs.browserExport = await readRoot(file, "main");

  // (c') the server's HTML export
  const html = await (await api(`/pages/${row.pageId}/export.html`, { headers: H })).text();
  const server = await fileCtx.newPage();
  await server.setContent(html, { waitUntil: "load" });
  row.sigs.serverExport = await readRoot(server, "main");

  // The Markdown export
  const res = await api(`/pages/${row.pageId}/export`, { headers: H });
  const buf = new Uint8Array(await res.arrayBuffer());
  if ((res.headers.get("content-type") ?? "").includes("zip")) {
    const files = unzipSync(buf);
    const mdName = Object.keys(files).find((n) => n.endsWith(".md"));
    row.markdown = mdName ? strFromU8(files[mdName]!) : "";
  } else row.markdown = strFromU8(buf);

  for (const r of ["public", "browserExport", "serverExport"] as const) row.diffs[r] = compare(row.sigs.view!, row.sigs[r]!, row.construct);
  // the one intended rewrite: a page with attachments exports as a ZIP whose Markdown points at the bundled copy
  const norm = (s: string) => s.replace(/\r/g, "").replace(/[ \t]+$/gm, "").replace(/\]\(images\/([0-9a-f-]{36})\.[a-z]+\)/g, "](wks-attachment:$1)").trim();
  row.diffs.markdown = norm(row.markdown) === norm(row.source) ? [] : [`markdown export differs from the source:\n${diffLines(norm(row.source), norm(row.markdown))}`];

  if (shots && ROADS.some((r) => row.diffs[r]!.length)) {
    mkdirSync(shots, { recursive: true });
    await member.screenshot({ path: join(shots, `${row.construct}-a-view.png`), fullPage: true });
    await anon.screenshot({ path: join(shots, `${row.construct}-b-public.png`), fullPage: true });
    await file.screenshot({ path: join(shots, `${row.construct}-c-browser-export.png`), fullPage: true });
    await server.screenshot({ path: join(shots, `${row.construct}-c2-server-export.png`), fullPage: true });
  }
  await anonCtx.close();
  await fileCtx.close();
}

function diffLines(a: string, b: string): string {
  const A = a.split("\n"), B = b.split("\n");
  const out: string[] = [];
  for (let i = 0; i < Math.max(A.length, B.length); i++) if (A[i] !== B[i]) out.push(`  line ${i + 1}: source ${JSON.stringify(A[i] ?? null)} → export ${JSON.stringify(B[i] ?? null)}`);
  return out.slice(0, 8).join("\n");
}

// PARITY_ONLY=headings,directive:tabs narrows a debugging run (the per-item tests then skip the rest).
const ONLY = (process.env.PARITY_ONLY ?? "").split(",").filter(Boolean);
function constructs(): { construct: string; kind: "core" | "macro"; fixture: Fixture; fidelity?: string }[] {
  return [
    ...Object.entries(CORE).map(([construct, fixture]) => ({ construct, kind: "core" as const, fixture })),
    ...REGISTRY.filter((m) => MACROS[m.key]).map((m) => ({ construct: m.key, kind: "macro" as const, fixture: MACROS[m.key]!, fidelity: m.fidelity })),
  ].filter((c) => !ONLY.length || ONLY.includes(c.construct));
}

const CACHE = join(tmpdir(), `wks-render-parity-${process.ppid}.json`);

test.beforeAll(async ({ browser }, info) => {
  info.setTimeout(30 * 60_000);
  try {
    const c = JSON.parse(readFileSync(CACHE, "utf8")) as { registry: typeof REGISTRY; rows: Row[]; timing: string };
    REGISTRY = c.registry;
    for (const r of c.rows) ROWS.set(r.construct, r);
    timing = c.timing;
    return;
  } catch { /* first worker of this run: measure */ }
  const t0 = Date.now();
  const memberCtx = await newContext(browser, { viewport: { width: 1280, height: 8000 }, acceptDownloads: true });
  await routes(memberCtx);
  memberCtx.setDefaultTimeout(30_000);
  const member = await memberCtx.newPage();
  await member.goto("/p/demo", { timeout: 120_000 });
  await member.waitForSelector("[data-pane=preview] .cm-content", { timeout: 120_000 }); // the first load compiles the app

  // Discovery from the running app's own registry instance (vite serves the module the app imported)
  REGISTRY = await member.evaluate(async () => {
    const reg = await import(/* @vite-ignore */ "/src/editor/macros/registry.ts" as string);
    return (reg.registeredMacros() as { kind: string; lang?: string; name?: string; exportFidelity: string }[])
      .map((m) => ({ key: `${m.kind}:${m.kind === "fence" ? m.lang : m.name}`, fidelity: m.exportFidelity }));
  });

  const prior = (await (await api(`/admin/public-settings`, { headers: H })).json()) as { enabled?: boolean };
  await setPublicSurface(member, true);
  try {
    // shared data: a page to embed / link to, tagged pages, an attachment
    const stamp = Date.now();
    const targetId = await createPage(`render-parity-target-${stamp}`);
    await writeAndPublish(member, targetId, lines("wxt01 the embedded page body.", "", "- wxt02 its list item", "- wxt03 another"));
    await makePublic(targetId);
    const tag = `wtq${String(stamp % 100).padStart(2, "0")}`;
    for (const n of ["01", "02"]) {
      const id = await createPage(`wtp${n} render-parity-tagged-${stamp}`);
      await writeAndPublish(member, id, lines("---", `tags: [${tag}]`, "---", "", `a tagged page body.`));
      await makePublic(id);
    }

    for (const c of constructs()) {
      const pageId = await createPage(`render-parity-${c.construct.replace(/[^a-z0-9-]/gi, "-")}-${stamp}`);
      const attachmentId = c.construct === "image-attachment" ? await uploadPng(pageId) : "";
      if (c.construct === "directive:children") {
        const a = await createPage(`wch01 first child ${stamp}`, pageId);
        const b = await createPage(`wch02 second child ${stamp}`, pageId);
        const g = await createPage(`wch03 grandchild ${stamp}`, a);
        for (const id of [a, b, g]) { await writeAndPublish(member, id, `child body ${id.slice(0, 4)}`); await makePublic(id); }
      }
      const source = c.fixture({ targetId, attachmentId, tag });
      const row: Row = { construct: c.construct, kind: c.kind, fidelity: c.fidelity, pageId, source, sigs: {}, diffs: {} };
      ROWS.set(c.construct, row);
      const t1 = Date.now();
      try {
        await writeAndPublish(member, pageId, source);
        await makePublic(pageId);
        await measure(browser, member, row);
      } catch (e) {
        // an unreadable route is a finding, so keep measuring the rest
        row.error = String(e).split("\n")[0]!;
        await member.keyboard.press("Escape").catch(() => {});
      }
      console.log(`[parity] ${c.construct}: ${Math.round((Date.now() - t1) / 1000)}s${row.error ? ` ERROR ${row.error}` : ""}`);
    }
  } finally {
    await setPublicSurface(member, prior.enabled ?? false);
    await memberCtx.close();
  }
  timing = `${ROWS.size} constructs measured in ${Math.round((Date.now() - t0) / 1000)}s`;
  console.log(`[parity] ${timing}`);
  writeFileSync(CACHE, JSON.stringify({ registry: REGISTRY, rows: [...ROWS.values()], timing }));
  if (OUT) writeReport();
});

function writeReport() {
  mkdirSync(OUT, { recursive: true });
  const cell = (r: Row, road: Road) => {
    const d = r.diffs[road] ?? [];
    const known = KNOWN[`${r.construct} · ${road}`];
    return d.length ? `${known ? "KNOWN " : ""}differs` : known ? "same (KNOWN line is stale)" : "same";
  };
  const md = [
    `# Render parity matrix`, "", timing, "",
    `| construct | fidelity | ${ROADS.join(" | ")} |`, `| --- | --- | ${ROADS.map(() => "---").join(" | ")} |`,
    ...[...ROWS.values()].map((r) => `| ${r.construct} | ${r.fidelity ?? "core"} | ${r.error ? `BROKEN: ${r.error}` : ROADS.map((road) => cell(r, road)).join(" | ")} |`),
    "", "## Details", "",
    ...[...ROWS.values()].flatMap((r) => ROADS.filter((road) => r.diffs[road]?.length).map((road) => `### ${r.construct} · ${road}\n\n${r.diffs[road]!.map((d) => `- ${d}`).join("\n")}\n`)),
  ].join("\n");
  writeFileSync(join(OUT, "matrix.md"), md);
  writeFileSync(join(OUT, "matrix.json"), JSON.stringify([...ROWS.values()], null, 2));
}

test("every registered macro has a fixture", () => {
  expect(REGISTRY.length, "the live registry returned macros").toBeGreaterThan(10);
  const missing = REGISTRY.map((m) => m.key).filter((k) => !MACROS[k]);
  expect(missing, "add a fixture for each of these to MACROS").toEqual([]);
  const stale = Object.keys(MACROS).filter((k) => !REGISTRY.some((m) => m.key === k));
  expect(stale, "these fixtures name a macro the registry no longer has").toEqual([]);
});

test("the fixtures were read on every route", () => {
  expect(ROWS.size).toBe(constructs().length);
  for (const r of ROWS.values()) {
    expect(r.error, `${r.construct}: every route could be read`).toBeUndefined();
    expect(r.sigs.view!.tokens.length, `${r.construct}: the view rendered the fixture's words`).toBeGreaterThan(1);
  }
});

const shapeOf = (row: Row) => (["view", ...ROADS.filter((r) => r !== "markdown")] as const).flatMap((road) =>
  (row.sigs[road]?.tables ?? []).filter((t) => t.some((n) => n !== t[0])).map((t) => `${road}: row widths ${t.join(",")}`));

// A KNOWN line whose difference is gone must be deleted so the item runs again.
test("no KNOWN line is stale", () => {
  const stale = Object.keys(KNOWN).filter((key) => {
    const [construct, road] = key.split(" · ") as [string, string];
    const row = ROWS.get(construct);
    if (!row) return false;
    return road === "table shape" ? shapeOf(row).length === 0 : (row.diffs[road as Road] ?? []).length === 0;
  });
  expect(stale, "these differences are fixed; delete their KNOWN lines").toEqual([]);
});

const ALL = [...Object.keys(CORE), ...Object.keys(MACROS)];
for (const construct of ALL) {
  // An absolute check: a defect every route shares is invisible to a comparison.
  test(`${construct} · table shape`, () => {
    const key = `${construct} · table shape`;
    const known = KNOWN[key];
    test.skip(!!known, known);
    const row = ROWS.get(construct);
    test.skip(!row, `${construct} was not measured in this run`);
    expect(shapeOf(row!), "every table row is as wide as its header").toEqual([]);
  });
  for (const road of ROADS) {
    const key = `${construct} · ${road}`;
    test(key, () => {
      const known = KNOWN[key];
      test.skip(!!known, known);
      const row = ROWS.get(construct);
      test.skip(!row, `${construct} was not measured in this run (PARITY_ONLY, or not in this build's registry)`);
      expect(row!.error, `${construct}: a road could not be read`).toBeUndefined();
      expect(row!.diffs[road], `${key} differs from the member's view`).toEqual([]);
    });
  }
}
