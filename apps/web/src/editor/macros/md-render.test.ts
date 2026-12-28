// @vitest-environment happy-dom
import { describe, it, expect, beforeAll } from "vitest";
import { renderMarkdownToDom, renderCalloutPanel, appendMarkdownInto } from "./md-render";
import { renderMarkdownToHtml, builtinMacroRegistry } from "@wikistead/macro-render";
import { registerMacro } from "./registry";
import { tabsMacro } from "./layout-directives";
import { html, unsafeHtml } from "./safe-html";

function root(src: string): HTMLElement {
  const d = document.createElement("div");
  d.appendChild(renderMarkdownToDom(src));
  return d;
}

describe("renders a GFM table with renderMarkdownToDom", () => {
  it("renders a pipe table as a real <table> (thead th + tbody td)", () => {
    const d = root("| A | B |\n| - | - |\n| 1 | 2 |\n");
    const table = d.querySelector("table");
    expect(table).not.toBeNull();
    expect(Array.from(d.querySelectorAll("thead th")).map((c) => c.textContent)).toEqual(["A", "B"]);
    expect(Array.from(d.querySelectorAll("tbody td")).map((c) => c.textContent)).toEqual(["1", "2"]);
  });
  it("keeps a cell's raw HTML as inert text at the XSS boundary", () => {
    const d = root('| h |\n| - |\n| <img src=x onerror="boom()"> |\n');
    expect(d.querySelector("img")).toBeNull(); // no live element from cell text
    expect(d.querySelector("td")?.textContent).toContain("<img");
  });
});

describe("intercepts wks-attachment on the client side in renderMarkdownToDom", () => {
  it("a wks-attachment link renders as a chip, never a custom-scheme <a>", () => {
    const d = root("see [report.pdf](wks-attachment:abc-123) here");
    const chip = d.querySelector('[data-testid="attachment-ref"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("report.pdf");
    expect(d.querySelector('a[href^="wks-attachment"]')).toBeNull(); // no raw custom-scheme anchor
  });
  it("a normal https link still renders as an anchor (the intercept is scheme-scoped)", () => {
    const d = root("[site](https://example.com)");
    const a = d.querySelector("a");
    expect(a?.getAttribute("href")).toBe("https://example.com");
  });
});

// `==text==` → <mark> in both the DOM renderer and the server export renderer.
describe("turns `==text==` highlight into <mark>", () => {
  const serverHtml = (src: string) => renderMarkdownToHtml(src, builtinMacroRegistry()).value;

  it("renders `==foo==` as a <mark> holding just the text in the browser", () => {
    const d = root("mark ==foo== here\n");
    const m = d.querySelector("mark");
    expect(m?.textContent).toBe("foo");
    expect(d.querySelector("p")?.textContent).toBe("mark foo here"); // `==` delimiters hidden
  });

  it("renders `==foo==` as <mark>foo</mark> in the server export renderer too", () => {
    expect(serverHtml("mark ==foo== here")).toContain("<mark>foo</mark>");
  });

  it("keeps highlighted raw HTML as literal text in both renderers (XSS)", () => {
    const d = root("==<img src=x onerror=alert(1)>==\n");
    expect(d.querySelector("mark")).not.toBeNull();
    expect(d.querySelector("img"), "no img element is injected").toBeNull();
    const srv = serverHtml("==<img src=x onerror=alert(1)>==");
    expect(srv).toContain("<mark>");
    expect(srv).not.toContain("<img"); // escaped inside the mark
  });

  it("does not treat a lone `=`, spaced `= =` or `===` as a highlight", () => {
    expect(root("a = b and x === y\n").querySelector("mark"), "= / === are not marks").toBeNull();
    expect(serverHtml("a = b and x === y")).not.toContain("<mark>");
  });

  it("does not collide with emphasis / strikethrough on the same line", () => {
    const d = root("*em* ~~s~~ ==h==\n");
    expect(d.querySelector("em")?.textContent).toBe("em");
    expect(d.querySelector("s")?.textContent).toBe("s");
    expect(d.querySelector("mark")?.textContent).toBe("h");
  });

  // `==` follows markdown-it-mark and may open intraword, right next to punctuation.
  it("highlights an intraword run that starts with bold (word==**bold**==word)", () => {
    const d = root("前後あり==**太字**==つづき\n");
    const mark = d.querySelector("mark");
    expect(mark, "the `==` opens even though `**` (punctuation) immediately follows").not.toBeNull();
    expect(mark?.querySelector("strong")?.textContent).toBe("太字"); // the bold nests inside the mark
    expect(d.querySelector("p")?.textContent).toBe("前後あり太字つづき"); // `==` delimiters hidden
    const srv = serverHtml("前後あり==**太字**==つづき");
    expect(srv).toContain("<mark>");
    expect(srv).toContain("<strong>太字</strong>");
    expect(srv).not.toContain("=="); // no literal delimiter leaked
  });

  it("highlights ASCII intraword runs too (a==**b**==c)", () => {
    expect(root("a==**b**==c\n").querySelector("mark strong")?.textContent).toBe("b");
    expect(root("==**x**==\n").querySelector("mark strong")?.textContent).toBe("x"); // standalone
    expect(serverHtml("a==**b**==c")).toContain("<mark>");
  });

  it("keeps space-flanked `==` literal (a == b)", () => {
    expect(root("a == b\n").querySelector("mark")).toBeNull();
    expect(serverHtml("a == b")).not.toContain("<mark>");
  });
});

// Footnotes render as numbered superscript links plus an end-of-document section with back-links.
describe("renders `[^1]` footnotes with their `[^1]: body` definitions", () => {
  it("renders a reference as a numbered superscript link + an end section with a back-link", () => {
    const d = root("see [^1] here\n\n[^1]: the note body\n");
    const ref = d.querySelector("sup.cm-lp-footnote-ref a") as HTMLAnchorElement;
    expect(ref?.textContent).toBe("1");
    expect(ref?.getAttribute("href")).toBe("#fn-1");
    expect((d.querySelector("sup.cm-lp-footnote-ref") as HTMLElement)?.id).toBe("fnref-1");
    const item = d.querySelector("section.cm-lp-footnotes li#fn-1");
    expect(item?.textContent).toContain("the note body");
    expect(item?.querySelector("a.cm-lp-footnote-back")?.getAttribute("href")).toBe("#fnref-1");
    // The def appears only in the end section.
    expect(d.querySelectorAll("section.cm-lp-footnotes li").length).toBe(1);
  });

  it("numbers footnotes by first reference and reuses the number on repeats", () => {
    const d = root("[^b] then [^a] then [^b] again\n\n[^a]: A\n[^b]: B\n");
    const refs = Array.from(d.querySelectorAll("sup.cm-lp-footnote-ref a")).map((a) => a.textContent);
    expect(refs).toEqual(["1", "2", "1"]); // b=1 (first), a=2, b=1 again
    expect(d.querySelector("li#fn-1")?.textContent).toContain("B");
    expect(d.querySelector("li#fn-2")?.textContent).toContain("A");
  });

  it("shows an undefined reference as a muted unlinked '?' and still lists an unreferenced def", () => {
    const d = root("ref [^x] only\n\n[^y]: orphan note\n");
    const sup = d.querySelector("sup.cm-lp-footnote-ref");
    expect(sup?.classList.contains("cm-lp-footnote-undef")).toBe(true);
    expect(sup?.querySelector("a")).toBeNull(); // no target
    // The unreferenced def is still rendered, de-emphasised.
    const unref = d.querySelector("li.cm-lp-footnote-unref");
    expect(unref?.textContent).toContain("orphan note");
  });

  it("`[t](url)` and `[t][id]` stay links while `[^1]` is a footnote", () => {
    const d = root("a [link](https://x.example) and [^1] and [ref][id]\n\n[^1]: note\n");
    const link = Array.from(d.querySelectorAll("a")).find((a) => a.textContent === "link");
    expect(link, "the real link still parses as a link").toBeTruthy();
    expect(link!.getAttribute("href")).toContain("x.example");
    expect(d.querySelector("sup.cm-lp-footnote-ref a")?.textContent).toBe("1"); // `[^1]` is a footnote
  });

  it("keeps raw HTML in a def body as inert text (XSS)", () => {
    const d = root("x [^1]\n\n[^1]: <img src=x onerror=alert(1)> danger\n");
    expect(d.querySelector("section.cm-lp-footnotes img")).toBeNull();
    expect(d.querySelector("li#fn-1")?.textContent).toContain("danger");
  });

  // A footnote inside a macro body stays literal. The server export counterpart is in
  // server-render.test.ts.
  it("does not collect a footnote from inside a :::columns body", () => {
    const d = root("top[^1]\n\n::::columns\n:::column\ninside[^2] here\n\n[^2]: nested note\n:::\n:::column\ntext\n:::\n::::\n\n[^1]: top note\n");
    // the top-level footnote resolves and is collected exactly once
    expect((d.querySelector("sup#fnref-1 a"))?.getAttribute("href")).toBe("#fn-1");
    expect(d.querySelectorAll("section.cm-lp-footnotes").length).toBe(1); // one section, no nested duplicate
    const section = d.querySelector("section.cm-lp-footnotes")!;
    expect(section.textContent).toContain("top note");
    expect(section.textContent).not.toContain("nested note"); // nested def is not collected
    expect(section.querySelector("#fn-2")).toBeNull(); // no cross-boundary number
    // The nested ref has no id or target.
    expect(d.querySelector("#fn-2")).toBeNull();
    expect(d.querySelector("#fnref-2")).toBeNull();
    // The nested definition is kept as literal text.
    expect(d.textContent).toContain("nested note");
  });
});

describe("renderMarkdownToDom", () => {
  it("renders common Markdown to elements", () => {
    const d = root("# Title\n\npara **bold** _i_ `c`\n\n- a\n- b\n");
    expect(d.querySelector("h1")?.textContent).toBe("Title");
    expect(d.querySelector("strong")?.textContent).toBe("bold");
    expect(d.querySelector("em")?.textContent).toBe("i");
    expect(d.querySelector("code")?.textContent).toBe("c");
    expect(d.querySelectorAll("ul li").length).toBe(2);
    expect(d.querySelector("p")?.textContent).toContain("para");
  });

  // This renderer also draws column, tab and callout bodies, so every block type must be emitted.
  it("emits h1-h6, blockquote, hr, ordered list and code blocks", () => {
    const d = root("# a\n## b\n### c\n#### d\n##### e\n###### f\n\n> quote\n\n---\n\n1. one\n2. two\n\n```\ncode\n```\n");
    for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6"]) expect(d.querySelector(tag), tag).not.toBeNull();
    expect(d.querySelector("blockquote")?.textContent).toContain("quote");
    expect(d.querySelector("hr")).not.toBeNull();
    expect(d.querySelectorAll("ol li").length).toBe(2);
    expect(d.querySelector("pre code")?.textContent).toContain("code");
  });

  it("renders a safe link and drops a javascript: href, keeping the text", () => {
    const ok = root("[x](https://e.com)");
    expect(ok.querySelector("a")?.getAttribute("href")).toBe("https://e.com");
    expect(ok.querySelector("a")?.textContent).toBe("x");

    const bad = root("[x](javascript:alert(1))");
    expect(bad.querySelector("a")).toBeNull(); // dangerous scheme → not an anchor
    expect(bad.textContent).toContain("x"); // text preserved
  });

  it("drops data:, vbscript: and file: hrefs, keeping the text", () => {
    for (const [src, label] of [
      ["[d](data:text/html;base64,PHNjcmlwdD4=)", "data"],
      ["[v](vbscript:msgbox)", "vbscript"],
      ["[f](file:///etc/passwd)", "file"],
    ] as const) {
      const d = root(src);
      expect(d.querySelector("a"), `${label}: must not become an anchor`).toBeNull();
      expect(d.querySelector("span")?.textContent).toBe(label[0]); // link text preserved as a span
    }
  });

  it("blocks mixed-case scheme evasion", () => {
    const d = root("[x](JaVaScRiPt:alert)");
    expect(d.querySelector("a")).toBeNull(); // mixed-case javascript: still dropped
    expect(d.textContent).toContain("x");
  });

  it("allows mailto and relative links and sets rel on the anchor", () => {
    const mail = root("[m](mailto:a@b.com)");
    expect(mail.querySelector("a")?.getAttribute("href")).toBe("mailto:a@b.com");

    const rel = root("[r](/page/123)");
    const a = rel.querySelector("a");
    expect(a?.getAttribute("href")).toBe("/page/123"); // relative URL is kept
    expect(a?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
  });

  it("unwraps an angle-bracket destination <…> to a real href", () => {
    // The parser keeps the brackets on CommonMark angle-bracket destinations.
    const d = root("[x](<https://e.com/a b>)"); // spaces are why one uses <…> in the first place
    expect(d.querySelector("a")?.getAttribute("href")).toBe("https://e.com/a b");
  });

  it("blocks a dangerous scheme wrapped in <…>", () => {
    const d = root("[x](<javascript:alert(1)>)");
    expect(d.querySelector("a")).toBeNull(); // brackets stripped → scheme check sees javascript: → dropped
    expect(d.textContent).toContain("x");
  });

  it("blocks scheme evasion with control characters a browser strips (TAB/NUL/CR)", () => {
    // Browsers drop TAB/LF/CR/NUL before reading the scheme, so `java<TAB>script:` would run.
    for (const [label, src] of [
      ["tab", "[x](<java\u0009script:alert(1)>)"],
      ["nul", "[x](<java\u0000script:alert(1)>)"],
      ["cr", "[x](<java\u000Dscript:alert(1)>)"],
    ] as const) {
      const d = root(src);
      expect(d.querySelector("a"), `${label}: control-char evasion must be dropped`).toBeNull();
    }
  });

  it("renders raw HTML as literal text with no script or img element", () => {
    const d = root("<script>alert(1)</script>\n\nhi <img src=x onerror=alert(1)> there");
    expect(d.querySelector("script")).toBeNull();
    expect(d.querySelector("img")).toBeNull();
    expect(d.textContent).toContain("<script>"); // shown as literal text, never parsed as HTML
  });

  it("escapes angle brackets and ampersands in text", () => {
    const d = root("a < b & c > d");
    expect(d.innerHTML).toContain("&lt;");
    expect(d.innerHTML).toContain("&amp;");
    expect(d.querySelector("p")?.textContent).toBe("a < b & c > d"); // round-trips as text
  });

  it("a fenced code block renders as <pre><code> with its text verbatim (no highlight HTML)", () => {
    const d = root("```js\nconst x = 1 < 2;\n```\n");
    const code = d.querySelector("pre > code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain("const x = 1 < 2;");
    expect(code?.querySelector("*")).toBeNull(); // plain text, no nested HTML
  });
});

// Nested directives dispatch to their macro's liveRender. Unknown or throwing macros fall back to
// a generic box.
describe("dispatches nested macros from renderMarkdownToDom", () => {
  beforeAll(() => {
    document.documentElement.dataset.theme = "light"; // currentMacroTheme() → 'light' (no matchMedia)
    registerMacro({
      kind: "directive", name: "nestedtest", exportFidelity: "degrade",
      htmlRender: (b) => html`<div class="x">${b}</div>`,
      liveRender: (body) => { const d = document.createElement("div"); d.className = "nested-rendered"; d.textContent = body; return d; },
    });
    registerMacro({
      kind: "directive", name: "nestedthrow", exportFidelity: "degrade",
      htmlRender: () => unsafeHtml(""), liveRender: () => { throw new Error("boom"); },
    });
  });

  it("renders both tabs of a nested :::tabs", () => {
    registerMacro(tabsMacro);
    // lezer closes `::::tabs` at the first `:::tab` close, and the directive resolver corrects the range.
    const src = "::::tabs\n:::tab[One]\nAAA\n:::\n:::tab[Two]\nBBB\n:::\n::::";
    const r = root(src);
    const tabsEl = r.querySelector("[data-testid=macro-tabs]");
    expect(tabsEl, "the tabs widget rendered").toBeTruthy();
    expect(Array.from(tabsEl!.querySelectorAll(".cm-lp-tab")).map((b) => b.textContent)).toEqual(["One", "Two"]);
    expect(r.textContent).not.toContain(":::");
  });

  it("caps live directive nesting depth and renders deeper levels as plain content", () => {
    // Three levels of a self-nesting macro against MAX_NESTED_DIRECTIVE_DEPTH = 2.
    registerMacro({
      kind: "directive", name: "selfnest", exportFidelity: "degrade",
      htmlRender: (b) => html`<div>${b}</div>`,
      liveRender: (body) => { const d = document.createElement("div"); d.setAttribute("data-testid", "selfnest-live"); d.appendChild(renderMarkdownToDom(body)); return d; },
    });
    const src = ":::::::selfnest\n:::::selfnest\n:::selfnest\ndeep text\n:::\n:::::\n:::::::";
    const d = root(src);
    expect(d.querySelectorAll("[data-testid='selfnest-live']").length).toBe(2); // capped at 2 live levels
    expect(d.textContent).toContain("deep text");
  });

  it("dispatches a known directive to its macro's liveRender (not a generic box)", () => {
    const d = root(":::nestedtest\nhello body\n:::");
    const rendered = d.querySelector(".nested-rendered");
    expect(rendered).not.toBeNull();
    expect(rendered?.textContent).toBe("hello body"); // the inner body (between the ::: markers)
    expect(d.querySelector(".cm-lp-md-directive")).toBeNull();
  });

  it("keeps paragraphs and a dispatched macro as separate blocks in source order", () => {
    const d = root("before para\n\n:::nestedtest\nmacro body\n:::\n\nafter para");
    const kids = Array.from(d.children);
    expect(kids.length).toBe(3);
    expect(kids[0]!.tagName).toBe("P");
    expect(kids[0]!.textContent).toBe("before para");
    expect(kids[1]!.classList.contains("nested-rendered")).toBe(true);
    expect(kids[2]!.tagName).toBe("P");
    expect(kids[2]!.textContent).toBe("after para");
  });

  it("falls back to the generic box for an unknown directive", () => {
    const d = root(":::totallyunknownxyz\nfoo\n:::");
    expect(d.querySelector(".cm-lp-md-directive")).not.toBeNull();
    expect(d.querySelector(".nested-rendered")).toBeNull();
  });

  it("falls back to the generic box when liveRender throws", () => {
    const d = root(":::nestedthrow\nx\n:::");
    expect(d.querySelector(".cm-lp-md-directive")).not.toBeNull();
  });

  // data-wks-el names the macro only when it actually rendered, so the surface parity check can
  // spot a macro that falls back to the generic box.
  it("names a macro that rendered and marks one that fell back as a fallback", () => {
    registerMacro({
      kind: "directive", name: "wiredmacro", exportFidelity: "degrade",
      htmlRender: (b) => html`<div>${b}</div>`,
      liveRender: () => { const d = document.createElement("div"); d.className = "wiredmacro"; return d; },
    });
    registerMacro({
      kind: "directive", name: "unwiredmacro", exportFidelity: "degrade",
      htmlRender: (b) => html`<div>${b}</div>`,
      // Registered but draws nothing on this surface.
      liveRender: () => null as unknown as HTMLElement,
    });
    const d = root(":::wiredmacro\nx\n:::\n\n:::unwiredmacro\ny\n:::");
    expect(d.querySelector('[data-wks-el="wiredmacro"]'), "the macro that rendered carries its name").not.toBeNull();
    expect(d.querySelector('[data-wks-el="unwiredmacro"]'), "the macro that did not render is not named").toBeNull();
    expect(d.querySelector('[data-wks-el-fallback="unwiredmacro"]'), "it is named as a fallback").not.toBeNull();
  });

  it("dispatches a known fence macro to its liveRender instead of <pre><code>", () => {
    registerMacro({
      kind: "fence", lang: "testfence", exportFidelity: "degrade", summary: () => "fence",
      htmlRender: (b) => html`<div>${b}</div>`,
      liveRender: (body) => { const d = document.createElement("div"); d.className = "test-fence"; d.textContent = body; return d; },
    });
    const d = root("```testfence\ndiagram body\n```");
    const rendered = d.querySelector(".test-fence");
    expect(rendered).not.toBeNull();
    expect(rendered?.textContent).toBe("diagram body");
    expect(d.querySelector("pre > code")).toBeNull();
  });

  it("falls back to <pre><code> for an unknown fence language", () => {
    const d = root("```totallyunknownlang\nconst x = 1;\n```");
    const code = d.querySelector("pre > code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain("const x = 1;");
    expect(d.querySelector(".test-fence")).toBeNull();
  });

  it("falls back to <pre><code> when a fence macro's liveRender throws", () => {
    registerMacro({
      kind: "fence", lang: "testfencethrow", exportFidelity: "degrade", summary: () => "",
      htmlRender: () => unsafeHtml(""), liveRender: () => { throw new Error("boom"); },
    });
    const d = root("```testfencethrow\nkaboom\n```");
    const code = d.querySelector("pre > code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain("kaboom");
  });

  it("never dispatches an indented code block to a fence macro", () => {
    const d = root("    testfence not a fence\n    still code\n");
    expect(d.querySelector(".test-fence")).toBeNull();
    expect(d.querySelector("pre > code")).not.toBeNull();
  });

  it("keeps raw HTML in a dispatched macro's body as literal text", () => {
    const d = root(":::nestedtest\n<script>alert(1)</script>\n:::");
    expect(d.querySelector("script")).toBeNull();
    expect(d.querySelector(".nested-rendered")?.textContent).toContain("<script>");
  });
});

// A container directive with an icon renders as the shared callout panel (icon, title, Markdown
// body), both as the editor widget and when nested.
describe("callout panel (containerClass dispatch + renderCalloutPanel)", () => {
  beforeAll(() => {
    registerMacro({
      kind: "directive", name: "testcallout", exportFidelity: "preserve",
      containerClass: "cm-lp-callout cm-lp-callout-warning", icon: "triangle-alert",
      htmlRender: (b) => html`<div>${b}</div>`,
    });
  });

  it("renders a nested typed callout as a panel with icon, title and body", () => {
    const d = root(":::testcallout[Heads up]\nbody **text**\n:::");
    const panel = d.querySelector<HTMLElement>(".cm-lp-callout-panel");
    expect(panel).not.toBeNull();
    expect(d.querySelector(".cm-lp-md-directive")).toBeNull();
    expect(panel!.querySelector(".cm-lp-callout-panel-icon")?.getAttribute("data-icon")).toBe("triangle-alert");
    expect(panel!.querySelector(".cm-lp-callout-panel-title")?.textContent).toBe("Heads up");
    expect(panel!.querySelector(".cm-lp-callout-panel-body strong")?.textContent).toBe("text");
  });

  it("renders no title element when there is no [label]", () => {
    const d = root(":::testcallout\njust body\n:::");
    expect(d.querySelector(".cm-lp-callout-panel")).not.toBeNull();
    expect(d.querySelector(".cm-lp-callout-panel-title")).toBeNull();
    expect(d.querySelector(".cm-lp-callout-panel-body")?.textContent).toContain("just body");
  });

  it("renderCalloutPanel keeps label and body markup inert", () => {
    const el = renderCalloutPanel("cm-lp-callout cm-lp-callout-note", "pencil", "<img src=x onerror=1>", "<script>alert(1)</script>");
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector(".cm-lp-callout-panel-title")?.textContent).toBe("<img src=x onerror=1>");
  });

  it("drops a javascript: href in a nested callout body", () => {
    const d = root(":::testcallout\n[click](javascript:alert(1))\n:::");
    const panel = d.querySelector<HTMLElement>(".cm-lp-callout-panel");
    expect(panel).not.toBeNull();
    const bad = Array.from(panel!.querySelectorAll("a")).find((a) => (a.getAttribute("href") ?? "").toLowerCase().includes("javascript"));
    expect(bad).toBeUndefined();
    expect(panel!.querySelector(".cm-lp-callout-panel-body")?.textContent).toContain("click");
  });
});

describe("keeps the hover card light in renderMarkdownToDom staticMacros mode", () => {
  beforeAll(() => {
    document.documentElement.dataset.theme = "light";
    // Stand-ins for heavy widgets. Static mode must not call their liveRender.
    registerMacro({
      kind: "fence", lang: "staticfence", exportFidelity: "degrade", summary: () => "staticfence",
      htmlRender: () => unsafeHtml(""),
      liveRender: () => { const d = document.createElement("div"); d.className = "static-heavy-widget"; return d; },
    });
    registerMacro({
      kind: "directive", name: "staticdir", exportFidelity: "degrade",
      htmlRender: () => unsafeHtml(""),
      liveRender: () => { const d = document.createElement("div"); d.className = "static-heavy-widget"; return d; },
    });
  });
  const stat = (src: string) => {
    const d = document.createElement("div");
    d.appendChild(renderMarkdownToDom(src, undefined, { staticMacros: true }));
    return d;
  };

  it("renders a fence macro as a compact chip without calling liveRender", () => {
    const d = stat("intro\n\n```staticfence\ngraph TD\n```\n");
    expect(d.querySelector(".static-heavy-widget"), "no widget mounted").toBeNull();
    const chip = d.querySelector("[data-testid=static-macro-chip]");
    expect(chip?.textContent).toContain("staticfence");
    expect(d.textContent).not.toContain("graph TD");
  });

  it("renders a directive macro as a chip without calling liveRender", () => {
    const d = stat(":::staticdir\npayload\n:::\n");
    expect(d.querySelector(".static-heavy-widget")).toBeNull();
    expect(d.querySelector("[data-testid=static-macro-chip]")?.textContent).toContain("staticdir");
  });

  it("shows the plain body of Markdown containers such as tabs", () => {
    // tabsMacro was registered by the suite above.
    const d = stat("::::tabs\n:::tab[One]\nAAA body\n:::\n::::");
    expect(d.querySelector("[data-testid=macro-tabs]"), "no tabs widget in static mode").toBeNull();
    expect(d.textContent).toContain("AAA body");
  });

  it("applies static mode to macros nested in a container body", () => {
    const d = stat("::::tabs\n:::tab[One]\n:::staticdir\ndeep\n:::\n:::\n::::");
    expect(d.querySelector(".static-heavy-widget")).toBeNull();
    expect(d.querySelector("[data-testid=static-macro-chip]")?.textContent).toContain("staticdir");
  });

  it("still renders plain Markdown, and the default mode still dispatches widgets", () => {
    const d = stat("# Head\n\n**bold** and `code`\n");
    expect(d.querySelector("h1")?.textContent).toBe("Head");
    expect(d.querySelector("strong")?.textContent).toBe("bold");
    expect(d.querySelector("code")?.textContent).toBe("code");
    const dflt = document.createElement("div");
    dflt.appendChild(renderMarkdownToDom("```staticfence\nx\n```\n"));
    expect(dflt.querySelector(".static-heavy-widget"), "default mode unchanged").not.toBeNull();
    expect(dflt.querySelector("[data-testid=static-macro-chip]")).toBeNull();
  });
});

// appendMarkdownInto = renderMarkdownToDom plus the `.wks-prose` container class.
describe("appendMarkdownInto", () => {
  it("adds .wks-prose to the container and appends the rendered fragment", () => {
    const el = document.createElement("div");
    appendMarkdownInto(el, "# Hi\n\n`code`\n");
    expect(el.classList.contains("wks-prose")).toBe(true);
    expect(el.querySelector("h1")?.textContent).toBe("Hi");
    expect(el.querySelector("code")?.textContent).toBe("code");
  });

  it("a nested directive body gets .wks-prose via its emission point too", () => {
    const el = document.createElement("div");
    appendMarkdownInto(el, ":::unknowndir\n## Inside\n:::\n");
    const body = el.querySelector(".cm-lp-md-directive");
    expect(body).not.toBeNull();
    expect(body!.classList.contains("wks-prose")).toBe(true);
    expect(body!.querySelector("h2")?.textContent).toBe("Inside");
  });
});

describe("keeps task checkboxes through serialization in renderMarkdownToDom", () => {
  // HTML export and print serialize the DOM, which keeps attributes but not the checked property.
  it("serializes a checked GFM task item with the checked attribute and an open one without", () => {
    const html = root("- [x] done\n- [ ] open\n").innerHTML;
    const boxes = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toMatch(/\schecked(=|\s|>|$)/);
    expect(boxes[1]).not.toMatch(/\schecked/);
  });
  it("keeps the checked property in sync", () => {
    const boxes = root("- [x] done\n- [ ] open\n").querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect(Array.from(boxes).map((b) => b.checked)).toEqual([true, false]);
  });
  it("a :::todo body's checked item serializes with the checked attribute", () => {
    const html = root(":::todo Plan\n- [x] shipped\n- [ ] later\n:::\n").innerHTML;
    const boxes = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    expect(boxes.filter((b) => /\schecked/.test(b))).toHaveLength(1);
  });
});

describe("shared table visitor keeps empty cells in their column", () => {
  const cells = (d: ParentNode, sel: string) => Array.from(d.querySelectorAll(sel)).map((c) => c.textContent?.trim());
  const fromHtml = (src: string) => { const d = document.createElement("div"); d.innerHTML = String(renderMarkdownToHtml(src)); return d; };
  const SRC = "| A | B | C |\n| - | - | - |\n| 1 |   | 3 |\n|   | 5 |   |\n| 7 | 8 |\n";
  const rows = (d: ParentNode) => Array.from(d.querySelectorAll("tbody tr")).map((tr) => cells(tr, "td"));
  for (const [road, draw] of [["DOM renderer (view / print / browser export)", root], ["HTML renderer (server export)", fromHtml]] as const) {
    it(`keeps every ${road} body row as wide as the header, with the empty cell in place`, () => {
      const d = draw(SRC);
      expect(cells(d, "thead th")).toEqual(["A", "B", "C"]);
      expect(rows(d)).toEqual([["1", "", "3"], ["", "5", ""], ["7", "8", ""]]);
    });
  }
  it("a table nested in a callout keeps its empty middle cell", () => {
    const d = root(":::note\n| A | B | C |\n| - | - | - |\n| 1 |  | 3 |\n:::\n");
    expect(rows(d)).toEqual([["1", "", "3"]]);
  });
  it("keeps an empty middle cell without outer pipes and strips a lone leading pipe (GFM)", () => {
    const d = root("A | B | C\n--- | --- | ---\n1 | | 3\n | 2 | 3\n");
    expect(rows(d)).toEqual([["1", "", "3"], ["2", "3", ""]]);
  });
  it("an empty header cell keeps its column, and excess body cells are dropped (GFM)", () => {
    const d = root("| A |  | C |\n| - | - | - |\n| 1 | 2 | 3 | 4 |\n");
    expect(cells(d, "thead th")).toEqual(["A", "", "C"]);
    expect(rows(d)).toEqual([["1", "2", "3"]]);
  });
  it("an escaped pipe is not a column break", () => {
    const d = root("| A | B |\n| - | - |\n| x \\| y | |\n");
    const r = rows(d);
    expect(r[0]).toHaveLength(2);
    expect(r[0]![1]).toBe("");
  });
});

describe("attachment images go through the image host only", () => {
  it("with a host, an attachment image is an <img> with its alt, the id asked without its query", async () => {
    const { withImageHost } = await import("./md-render");
    const asked: string[] = [];
    const d = withImageHost({ resolve: async (id) => { asked.push(id); return "https://x.example/a.png"; } }, () => root("![chart](wks-attachment:abc?align=right)"));
    await Promise.resolve(); await Promise.resolve();
    expect(asked).toEqual(["abc"]);
    expect(d.querySelector("img")?.getAttribute("alt")).toBe("chart");
    expect(d.querySelector("img")?.getAttribute("src")).toBe("https://x.example/a.png");
  });
  it("without a host (and in the server renderer) the output is the Markdown text, as before", () => {
    expect(root("![chart](wks-attachment:abc)").querySelector("img")).toBeNull();
    expect(root("![chart](wks-attachment:abc)").textContent).toContain("![chart](wks-attachment:abc)");
    expect(String(renderMarkdownToHtml("![chart](wks-attachment:abc)"))).toBe("<p>![chart](wks-attachment:abc)</p>");
  });
  it("leaves an external image untouched", async () => {
    const { withImageHost } = await import("./md-render");
    const d = withImageHost({ resolve: async () => "https://x.example/a.png" }, () => root("![e](https://example.com/e.png)"));
    expect(d.querySelector("img")).toBeNull();
  });
});

// In a list item or a quote the parser splits the code into one CodeText per line, and the static
// renderers kept only the first, so a nested multi-line fence lost every line after its first.
describe("a fence nested in a list item or a quote keeps every line", () => {
  const SRC = "7. Erase it.\n   ```bash\n   pnpm erase\n     two\n   ```\n\n> ```js\n> q1\n>\n> q2\n> ```\n";
  const fromHtml = (src: string) => { const d = document.createElement("div"); d.innerHTML = String(renderMarkdownToHtml(src)); return d; };
  const codes = (d: HTMLElement) => Array.from(d.querySelectorAll("pre")).map((p) => p.textContent);

  it("in the DOM renderer", () => {
    expect(codes(root(SRC))).toEqual(["pnpm erase\n  two", "q1\n\nq2"]);
  });
  it("in the HTML renderer", () => {
    expect(codes(fromHtml(SRC))).toEqual(["pnpm erase\n  two", "q1\n\nq2"]);
  });
});
