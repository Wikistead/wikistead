import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, html, tableHtmlRender, type MacroHtmlRegistry } from "@wikistead/macro-render";
import { activeExtensions, EMPTY_STATE, workspaceHtmlRegistry } from "@wikistead/extensions";

// The server registry is the core table plus active extensions. All bundled extensions,
// including mermaid, are on by default.
const builtinMacroRegistry = (): MacroHtmlRegistry => workspaceHtmlRegistry(activeExtensions(EMPTY_STATE));

// Server-side markdown → HTML renderer used for published and static export.
const out = (src: string, macros?: MacroHtmlRegistry) => renderMarkdownToHtml(src, macros).value;

describe("renders standard markdown with renderMarkdownToHtml", () => {
  it("renders headings, paragraphs, inline emphasis/code and lists", () => {
    const h = out("# Title\n\npara **bold** _i_ `c`\n\n- a\n- b\n");
    expect(h).toContain("<h1>Title</h1>");
    expect(h).toContain("<strong>bold</strong>");
    expect(h).toContain("<em>i</em>");
    expect(h).toContain("<code>c</code>");
    expect(h).toContain("<ul><li><p>a</p></li>\n<li><p>b</p></li></ul>"); // @lezer wraps item content in <p>
  });

  it("renders a safe link and rel-hardens it", () => {
    const h = out("[text](https://example.com)");
    expect(h).toContain('<a href="https://example.com" rel="noopener noreferrer nofollow">text</a>');
  });

  it("renders a plain code fence as <pre><code> (escaped)", () => {
    const h = out("```\n<not a tag>\n```");
    expect(h).toContain("<pre><code>&lt;not a tag&gt;");
  });
});

describe("resists XSS in renderMarkdownToHtml", () => {
  it("escapes raw HTML in text", () => {
    const h = out("hello <img src=x onerror=alert(1)> world");
    expect(h).not.toContain("<img src=x");
    expect(h).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("renders a javascript: link as a plain span", () => {
    const h = out("[click](javascript:alert(1))");
    expect(h).not.toContain("href=\"javascript:");
    expect(h).toContain("<span>click</span>"); // href rejected → not an anchor
  });
});

// The renderer only emits a fixed set of tags, and raw HTML degrades to escaped text. Table cells with
// block content go through it too, so a raw iframe in a cell must not bypass the embed checks.
describe("keeps renderMarkdownToHtml to its tag allowlist", () => {
  it("renders allowed block and inline tags", () => {
    const h = out("# H\n\npara\n\n> quote\n\n- a\n- b\n\n1. x\n\n**s** _e_ `c` [l](https://ok.example)");
    for (const tag of ["<h1>", "<p>", "<blockquote>", "<ul>", "<li>", "<ol>", "<strong>", "<em>", "<code>"]) {
      expect(h, `allowlisted ${tag} must render`).toContain(tag);
    }
    expect(h).toContain('<a href="https://ok.example" rel="noopener noreferrer nofollow">');
  });

  // External-resource, script and form tags degrade to escaped text.
  const FORBIDDEN = ["iframe", "object", "embed", "script", "form", "input", "button", "style", "link", "base", "meta", "svg", "math", "template", "img"];
  for (const tag of FORBIDDEN) {
    it(`escapes a raw <${tag}> instead of emitting it`, () => {
      const h = out(`before\n\n<${tag} src="https://evil.example" onerror="alert(1)">x</${tag}>\n\nafter`);
      expect(h, `<${tag}> must not appear as a live tag`).not.toMatch(new RegExp(`<${tag}[\\s>]`, "i"));
      expect(h).toContain(`&lt;${tag}`);
      expect(h).toContain("<p>before</p>");
      expect(h).toContain("<p>after</p>");
    });
  }

  it("never emits on* attributes or javascript:/data:/vbscript: URLs", () => {
    // on* may appear only inside escaped text, never as a live attribute.
    const h = out('text <span onclick="alert(1)">y</span>\n\n[a](javascript:alert(1)) [b](data:text/html,x) [c](vbscript:x)');
    expect(h).not.toMatch(/<[a-z]+[^>]*\son(?:click|error|load|mouseover)=/i);
    expect(h).not.toContain('href="javascript:');
    expect(h).not.toContain('href="data:');
    expect(h).not.toContain('href="vbscript:');
  });

  it("renders an embed directive through its macro, never as a raw iframe", () => {
    // Without a registry, the unknown directive becomes an escaped generic box.
    const h = out(":::embed-external\nhttps://evil.example\n:::");
    expect(h).not.toMatch(/<iframe[\s>]/i);
    // With a registry, the embed macro's own htmlRender handles it.
    const gated: MacroHtmlRegistry = {
      fence: () => undefined,
      directive: (name) => (name === "embed-external" ? { exportFidelity: "degrade", htmlRender: (b) => html`<a class="wks-embed-degrade" href="${b.trim()}">${b.trim()}</a>` } : undefined),
    };
    const h2 = out(":::embed-external\nhttps://ok.example\n:::", gated);
    expect(h2).toContain('class="wks-embed-degrade"');
    expect(h2).not.toMatch(/<iframe[\s>]/i);
  });
});

// Cells hold inline text that cellTextToHtml already escaped, and tableHtmlRender emits the body as-is
// and the export sanitizer runs afterwards.
describe("emits cell bodies from tableHtmlRender as they are", () => {
  it("passes the table body through unchanged", () => {
    const body = '<table><tbody><tr><td>a &amp; b</td><td>&lt;iframe&gt;</td></tr></tbody></table>';
    const out = tableHtmlRender(body).value;
    expect(out).toBe(body);
    expect(out).not.toMatch(/<iframe[\s>]/i);
  });
});

// A registry with a preserve macro, a degrade macro, and a throwing macro.
const macros: MacroHtmlRegistry = {
  fence: (lang) =>
    lang === "keepme" ? { exportFidelity: "preserve", htmlRender: (b) => html`<figure class="keep">${b}</figure>` }
    : lang === "boom" ? { exportFidelity: "degrade", htmlRender: () => { throw new Error("nope"); } }
    : undefined,
  directive: (name) =>
    name === "simplified" ? { exportFidelity: "degrade", htmlRender: (b) => html`<div class="s">${b}</div>` }
    : undefined,
};

describe("dispatches macros from renderMarkdownToHtml", () => {
  it("dispatches a fence macro to its htmlRender without a badge", () => {
    const h = out("```keepme\ndiagram source\n```", macros);
    expect(h).toContain('<figure class="keep">diagram source</figure>');
    expect(h).not.toContain("wks-fidelity-degrade");
  });

  // Degrade macros render like any other, so the export looks like the screen.
  it("renders a degrade directive macro without a badge or wrapper", () => {
    const h = out(":::simplified\nbody text\n:::", macros);
    expect(h).toContain('<div class="s">body text</div>');
    expect(h).not.toContain("wks-fidelity");
    expect(h).not.toContain("data-fidelity");
  });

  it("falls back to plain code when a macro throws", () => {
    const h = out("intro\n\n```boom\nx\n```\n\nafter", macros);
    expect(h).toContain("<pre><code>x");
    expect(h).toContain("<p>intro</p>");
    expect(h).toContain("<p>after</p>");
  });

  it("renders an unknown directive as a generic box with its content", () => {
    const h = out(":::whoknows\nkept content\n:::", macros);
    expect(h).toContain('<div class="wks-directive">');
    expect(h).toContain("kept content");
  });
});

describe("renders a GFM table with renderMarkdownToHtml", () => {
  it("renders a pipe table as a <table> (th header + td body)", () => {
    const h = out("| A | B |\n| - | - |\n| 1 | 2 |\n");
    expect(h).toContain("<table>");
    expect(h).toContain("<thead><tr><th>A</th><th>B</th></tr></thead>");
    expect(h).toContain("<td>1</td>");
    expect(h).toContain("<td>2</td>");
  });
  it("escapes cell content", () => {
    const h = out('| h |\n| - |\n| <script>boom()</script> |\n');
    expect(h).not.toContain("<script>boom()</script>");
    expect(h).toContain("&lt;script&gt;");
  });
});

// Uses the real built-in htmlRenders from @wikistead/macro-render via builtinMacroRegistry().
describe("renders built-in directives with renderMarkdownToHtml", () => {
  const reg = builtinMacroRegistry();
  it("renders every column's content in order", () => {
    const h = out(":::::columns\n:::column\nleft body\n:::\n:::column\nright body\n:::\n:::::", reg);
    expect(h).toContain('<div class="columns">');
    expect(h.indexOf("left body")).toBeGreaterThanOrEqual(0);
    expect(h.indexOf("right body")).toBeGreaterThan(h.indexOf("left body"));
  });
  it("renders each tab as a heading followed by its body", () => {
    const h = out("::::::tabs\n:::tab[Setup]\nstep one\n:::\n:::tab[Usage]\nrun it\n:::\n::::::", reg);
    expect(h).toContain('<div class="tabs">');
    expect(h).toContain('<h3 class="tab-label">Setup</h3>');
    expect(h).toContain('<h3 class="tab-label">Usage</h3>');
  });
  it("renders details as <details> with the label as <summary>", () => {
    const h = out(":::details[More info]\nhidden body\n:::", reg);
    expect(h).toContain("<summary>More info</summary>");
    expect(h).toContain("hidden body");
  });
  it("details with no [label] falls back to <summary>Details</summary>", () => {
    expect(out(":::details\nbody\n:::", reg)).toContain("<summary>Details</summary>");
  });
  it("escapes the details label", () => {
    const h = out(":::details[<script>alert(1)</script>]\nbody\n:::", reg);
    expect(h).not.toContain("<script>alert(1)</script>");
    expect(h).toContain("&lt;script&gt;");
  });
  it("wraps typed callouts per type and escapes the body", () => {
    expect(out(":::note\nheads up\n:::", reg)).toContain('<div class="callout callout-note">');
    expect(out(":::warning\n<b>careful</b>\n:::", reg)).toContain('<div class="callout callout-warning">');
    expect(out(":::warning\n<b>careful</b>\n:::", reg)).not.toContain("<b>careful</b>");
  });
  it("renders mermaid and plantuml fences as <pre> without a badge", () => {
    const m = out("```mermaid\ngraph TD; A-->B\n```", reg);
    expect(m).toContain('<pre class="mermaid">graph TD; A--&gt;B'); // body escaped inside pre
    expect(m).not.toContain("wks-fidelity");
    const p = out("```plantuml\n@startuml\n@enduml\n```", reg);
    expect(p).toContain('<pre class="plantuml">');
    expect(p).not.toContain("wks-fidelity");
  });
  it("renders :::embed-page as a data-page placeholder with the ref escaped", () => {
    expect(out(":::embed-page\npage-123\n:::", reg)).toContain('<div class="embed-page" data-page="page-123">');
  });
  it("renders :::embed-external as an escaped link, not an iframe", () => {
    const h = out(":::embed-external\nhttps://youtube.com/embed/x\n:::", reg);
    expect(h).toContain('<a class="embed-link" href="https://youtube.com/embed/x"');
    expect(h.toLowerCase()).not.toContain("<iframe");
    expect(h).not.toContain("data-fidelity");
  });
  it("renders a non-http(s) :::embed-external url as plain text", () => {
    const h = out(":::embed-external\njavascript:alert(1)\n:::", reg);
    expect(h.toLowerCase()).not.toContain('href="javascript:');
    expect(h).toContain('<span class="embed-link">');
  });
});

// lezer closes a parent directive at the first inner close marker, so render.ts uses
// resolveDirectiveRanges to recover the full nested range.
describe("resolves nested directive ranges in renderMarkdownToHtml", () => {
  const reg = builtinMacroRegistry();
  it("renders both tabs of a nested :::tabs without a stray ':::'", () => {
    const src = "::::tabs\n:::tab[One]\nAlpha content\n:::\n:::tab[Two]\nBravo content\n:::\n::::";
    const h = out(src, reg);
    expect(h).toContain("Alpha content");
    expect(h).toContain("Bravo content");
    expect(h).not.toContain(":::");
    expect(h).not.toContain("wks-directive");
  });

  it("still renders the blocks after a simple directive", () => {
    const h = out(":::columns\nc1\n:::\n\nAfter the block.", reg);
    expect(h).toContain("After the block.");
  });
});

describe("renders nested directive bodies in renderMarkdownToHtml", () => {
  const reg = builtinMacroRegistry();

  it("renders a pipe table inside a callout as a <table>", () => {
    const h = out(":::note\n| A | B |\n| - | - |\n| x | y |\n:::\n", reg);
    expect(h).toContain("<table>");
    expect(h).toContain("<td>x</td>");
    expect(h).not.toContain("| A | B |");
  });

  it("renders markdown inside a :::columns column", () => {
    const h = out("::::columns\n:::column\n- one\n- two\n:::\n:::column\ntext\n:::\n::::\n", reg);
    expect(h).toContain("<ul>");
    expect(h).toContain("<li>");
    expect(h).not.toContain("- one");
  });

  it("renders markdown inside each tab", () => {
    const h = out("::::tabs\n:::tab[One]\n**bold in a tab**\n:::\n:::tab[Two]\n| C | D |\n| - | - |\n| 1 | 2 |\n:::\n::::\n", reg);
    expect(h).toContain("<strong>bold in a tab</strong>");
    expect(h).toContain("<table>");
  });

  it("escapes a <script> nested in a callout body", () => {
    const h = out(":::note\n<script>alert(1)</script>\n:::\n", reg);
    expect(h).not.toContain("<script>alert(1)</script>");
    expect(h).toContain("&lt;script&gt;");
  });
});

describe("renders footnotes with renderMarkdownToHtml", () => {
  it("renders a numbered superscript link and collects the definition into a section", () => {
    const h = out("Text with a note[^1].\n\n[^1]: the note body\n");
    expect(h).toContain('<sup class="cm-lp-footnote-ref" id="fnref-1"><a href="#fn-1">1</a></sup>');
    expect(h).toContain('<section class="cm-lp-footnotes" data-testid="footnotes">');
    expect(h).toContain('<li class="cm-lp-footnote-item" id="fn-1">');
    expect(h).toContain("the note body");
    expect(h).toContain('<a href="#fnref-1" class="cm-lp-footnote-back">↩</a>');
    expect(h).not.toContain("[^1]:");
  });

  it("numbers by first-reference order and shares a number across repeated references", () => {
    const h = out("a[^b] then a[^a] then again[^b].\n\n[^a]: A\n[^b]: B\n");
    // [^b] is referenced first, so it gets 1 regardless of definition order.
    expect(h).toContain('id="fnref-1"><a href="#fn-1">1</a>');
    expect(h).toContain('id="fnref-2"><a href="#fn-2">2</a>');
    expect(h.indexOf("#fn-1")).toBeLessThan(h.indexOf("#fn-2"));
  });

  it("renders an undefined reference as a muted ?", () => {
    const h = out("orphan[^missing] here\n");
    expect(h).toContain('<sup class="cm-lp-footnote-ref cm-lp-footnote-undef">?</sup>');
    expect(h).not.toContain("[^missing]");
    expect(h).not.toContain("#fn-");
  });

  it("does not treat a link or reference link as a footnote", () => {
    const h = out("[text](https://example.com) and [ref][id]\n\n[id]: https://x.example\n");
    expect(h).toContain('<a href="https://example.com" rel="noopener noreferrer nofollow">text</a>');
    expect(h).not.toContain("cm-lp-footnote-ref");
  });

  it("escapes a <script> in a footnote definition", () => {
    const h = out("ref[^x]\n\n[^x]: <script>alert(1)</script>\n");
    expect(h).not.toContain("<script>alert(1)</script>");
    expect(h).toContain("&lt;script&gt;");
  });

  // :::backlinks is member-only and not registered for export, so it renders as an empty box.
  it("emits nothing for :::backlinks on export", () => {
    const reg = builtinMacroRegistry();
    const h = out(":::backlinks[関連ページ]\n\n:::\n", reg);
    expect(h).not.toContain(":::");
    expect(h).not.toContain("関連ページ");
    expect(h).not.toContain("cm-lp-backlinks");
  });

  // Footnotes inside a macro body stay literal. md-render.test.ts covers the DOM renderer.
  it("keeps a footnote inside a :::columns body out of the footnote section", () => {
    const reg = builtinMacroRegistry();
    const h = out(
      "top[^1]\n\n::::columns\n:::column\ninside[^2] here\n\n[^2]: nested note\n:::\n:::column\ntext\n:::\n::::\n\n[^1]: top note\n",
      reg,
    );
    // The top-level footnote is collected once.
    expect(h).toContain('id="fnref-1"');
    expect(h).toContain("top note");
    expect((h.match(/class="cm-lp-footnotes"/g) ?? []).length).toBe(1);
    // The nested [^2] is not numbered against the top level.
    expect(h).not.toContain("#fn-2");
    expect(h).not.toContain('id="fn-2"');
    expect(h).not.toContain("#fnref-2");
    expect(h).toContain("cm-lp-footnote-undef");
    // The nested definition stays in the body as text.
    expect(h).toContain("nested note");
  });
});

// `align=` maps to the same fixed .cm-lp-align-* classes the editor uses. The value only selects
// between class literals and is never interpolated.
describe("aligns content in renderMarkdownToHtml", () => {
  it("wraps :::table{align=left|right|center} in the fixed align class", () => {
    const left = out(":::table{align=left}\n<table><tbody><tr><td>x</td></tr></tbody></table>\n:::", builtinMacroRegistry());
    expect(left).toContain('<div class="cm-lp-align-left">');
    expect(left).toContain("</div>");
    const right = out(":::table{align=right}\n<table><tbody><tr><td>x</td></tr></tbody></table>\n:::", builtinMacroRegistry());
    expect(right).toContain('<div class="cm-lp-align-right">');
    const center = out(":::table{align=center}\n<table><tbody><tr><td>x</td></tr></tbody></table>\n:::", builtinMacroRegistry());
    expect(center, "an explicit center must reach the read/export sink, not just the editor").toContain('<div class="cm-lp-align-center">');
  });

  it("emits no wrapper without align, and a wrapper for center", () => {
    const none = out(":::table\n<table></table>\n:::", builtinMacroRegistry());
    expect(none).not.toContain("cm-lp-align-");
  });

  it("ignores a crafted or unknown align value", () => {
    // The attribute parser drops the quote-break attempt, and only fixed class literals are emitted.
    const crafted = out(':::table{align="left\u0022 onmouseover=\u0022evil()"}\n<table></table>\n:::', builtinMacroRegistry());
    expect(crafted).not.toContain("onmouseover");
    expect(crafted).not.toContain("evil");
    // An unknown value adds no wrapper.
    const nonEnum = out(":::table{align=evil}\n<table></table>\n:::", builtinMacroRegistry());
    expect(nonEnum).not.toContain("cm-lp-align-");
    expect(nonEnum).not.toContain("evil\"");
  });

  it("wraps an align= diagram fence (mermaid) in the same fixed class", () => {
    const aligned = out("```mermaid align=left\nflowchart TD\n```", builtinMacroRegistry());
    expect(aligned).toContain('<div class="cm-lp-align-left">');
    expect(aligned).toContain('<pre class="mermaid">');
    const plain = out("```mermaid\nflowchart TD\n```", builtinMacroRegistry());
    expect(plain).not.toContain("cm-lp-align-");
  });
});
