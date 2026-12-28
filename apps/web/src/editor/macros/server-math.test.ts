import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, findMathSpans, renderMathHtml } from "@wikistead/macro-render";

// Math and task lists in the DOM-free renderer used by export, public pages and print. The math
// delimiter rules are the editor's: both use findMathSpans.
describe("math spans on the static path", () => {
  const texOf = (s: string) => findMathSpans(s).map((m) => `${m.display ? "block" : "inline"}:${m.tex}`);

  it("finds inline and block math", () => {
    expect(texOf("before $x^2$ after")).toEqual(["inline:x^2"]);
    expect(texOf("$$\n\\int_0^1 x\\,dx\n$$")).toEqual(["block:\\int_0^1 x\\,dx"]);
  });

  it("leaves prose about money alone (the Pandoc guards)", () => {
    expect(texOf("it costs $5 and $6 total"), "closing $ preceded by a space").toEqual([]);
    expect(texOf("$5 and$6"), "opening $ followed by a digit is fine, but the pair must not span prose").toEqual([]);
    expect(texOf("$100$200"), "closing $ runs into a digit").toEqual([]);
  });

  it("never starts or ends math at a dollar sign in code or an address", async () => {
    const shown = async (md: string) => (await renderMarkdownToHtml(md)).value;
    expect(await shown("Set `$HOME` and `$PATH` here.")).toBe("<p>Set <code>$HOME</code> and <code>$PATH</code> here.</p>");
    expect(await shown("Costs $5 and `$X` then")).toBe("<p>Costs $5 and <code>$X</code> then</p>");
    expect(await shown("**`$A`** then $x^2$ and `$B`")).toMatch(/<code>\$A<\/code><\/strong> then <span class="katex">.*<\/span> and <code>\$B<\/code>/);
    expect(await shown("[a](https://x.example/$b) or `$c`")).toContain("or <code>$c</code>");
  });

  it("respects an escaped delimiter", () => {
    expect(texOf("\\$x^2\\$")).toEqual([]);
  });

  it("does not chop a block in half with the inline scan", () => {
    expect(texOf("$$a+b$$")).toEqual(["block:a+b"]);
  });

  it("renders to self-contained MathML", () => {
    const out = renderMathHtml("x^2", false)!.toString();
    expect(out).toContain("<math");
    expect(out, "no stylesheet/font dependency travels with the export").not.toContain("stylesheet");
  });

  it("renders an unknown command instead of throwing", () => {
    expect(renderMathHtml("\\thisIsNotACommand{}", false)).not.toBeNull();
  });
});

describe("math in the canonical HTML", () => {
  it("renders math in prose instead of emitting the TeX", () => {
    const out = renderMarkdownToHtml("Euler: $e^{i\\pi}+1=0$ done").toString();
    expect(out, "the export used to print the dollars verbatim").toContain("<math");
    expect(out).not.toContain("$e^{i\\pi}+1=0$");
  });

  it("leaves a code fence alone", () => {
    const out = renderMarkdownToHtml("```\nprice = $x$ dollars\n```").toString();
    expect(out, "a fence body never reaches the text sink").not.toContain("<math");
    expect(out).toContain("price = $x$ dollars");
  });

  it("leaves an inline code span alone too", () => {
    const out = renderMarkdownToHtml("use `$x$` literally").toString();
    expect(out).not.toContain("<math");
  });

  // With trust:false KaTeX emits no <a> for \href. The URL remains only as escaped text in the
  // <annotation>, so the check looks for links. The string "javascript:" may legitimately appear there.
  it("does not let TeX become a link (trust:false disables \\href)", () => {
    const out = renderMarkdownToHtml("$\\href{javascript:alert(1)}{x}$").toString();
    expect(out, "no anchor is produced at all").not.toMatch(/<a[\s>]/);
    expect(out, "and no href attribute").not.toMatch(/href\s*=/);
    expect(out).not.toContain("<script");
  });

  it("does not let markup in the TeX escape into the document", () => {
    for (const tex of ["</math><script>alert(1)</script>", "x</annotation><img src=x onerror=alert(1)>", "\\text{<script>alert(1)</script>}"]) {
      const out = renderMarkdownToHtml(`$${tex}$`).toString();
      expect(out, tex).not.toMatch(/<script/i);
      expect(out, tex).not.toMatch(/<img/i); // escaped to &lt;img: text, with no element
    }
  });
});

// The static parser needs TaskList, or `- [ ] todo` prints as literal brackets.
describe("task lists on the static path", () => {
  it("renders checkboxes instead of literal [ ] / [x]", () => {
    const out = renderMarkdownToHtml("- [ ] todo\n- [x] done").toString();
    expect(out).toContain('<input type="checkbox" disabled>');
    expect(out).toContain('<input type="checkbox" disabled checked>');
    expect(out, "the literal marker must be gone").not.toContain("[ ]");
    expect(out, "…and the stray span the old parse produced").not.toMatch(/<span>x<\/span>/);
    expect(out).toContain("todo");
    expect(out).toContain("done");
  });

  it("renders the checkbox disabled", () => {
    const out = renderMarkdownToHtml("- [x] done").toString();
    expect(out).toMatch(/<input[^>]*\sdisabled/);
  });

  it("leaves a plain bullet alone", () => {
    const out = renderMarkdownToHtml("- plain item").toString();
    expect(out).not.toContain("checkbox");
    expect(out).toContain("plain item");
  });

  it("does not turn a bracket in prose into a checkbox", () => {
    const out = renderMarkdownToHtml("see [ ] in the text").toString();
    expect(out).not.toContain("checkbox");
  });
});

// Markdown emits an `Escape` node per backslash, so math is resolved over the whole node's source
// rather than per text run.
describe("math spans survive markdown escape nodes", () => {
  it("renders block math containing backslash commands", () => {
    const out = renderMarkdownToHtml("$$\\int_0^1 x\\,dx$$").toString();
    expect(out).toContain("<math");
    expect(out.replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, ""), "no raw delimiters left").not.toContain("$$");
  });

  it("renders inline math containing backslash commands", () => {
    const out = renderMarkdownToHtml("before $\\alpha\\,\\beta$ after").toString();
    expect(out).toContain("<math");
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  it("still leaves inline code alone when it holds a dollar", () => {
    expect(renderMarkdownToHtml("`$x$` code").toString()).not.toContain("<math");
  });
});
