// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { buildExportDocument, inlineTransientImages, inlineCodeFontFaces, iconFromCssUrl } from "./exportDocument";

// The exported file is inert and carries the document without the app's controls.

const surface = (html: string): HTMLElement => {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
};

describe("the browser-built export document", () => {
  it("keeps the content and the classes the app styles it with", () => {
    const out = buildExportDocument({
      title: "My page",
      body: surface('<div class="cm-lp-callout cm-lp-callout-note"><p>body text</p></div>'),
      css: ".cm-lp-callout{border-left:3px solid red}",
    });
    expect(out).toContain("body text");
    expect(out, "the app's CSS targets this class").toContain("cm-lp-callout-note");
    expect(out, "and the app's stylesheet travels with it").toContain(".cm-lp-callout{border-left:3px solid red}");
    expect(out).toContain("<title>My page</title>");
  });

  it("drops the app's controls such as Copy buttons", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<div class="cm-lp-fence-card"><button class="cm-lp-code-copy">Copy</button><pre>x</pre></div>'),
      css: "",
    });
    expect(out).not.toContain("<button");
    expect(out).not.toContain("Copy");
    expect(out, "the content it decorated stays").toContain("<pre>x</pre>");
  });

  it("is inert, with no script, handler attribute or javascript: URL", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<p onclick="steal()">hi</p><script>steal()</script><a href="javascript:steal()">l</a><img src="x" onerror="steal()">'),
      css: "",
    });
    expect(out.toLowerCase()).not.toContain("<script");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("onerror");
    expect(out.toLowerCase()).not.toContain("javascript:");
    expect(out, "the text itself is still there").toContain("hi");
  });

  it("keeps a rendered diagram", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<div class="cm-lp-macro"><svg viewBox="0 0 10 10"><rect width="10" height="10"></rect></svg></div>'),
      css: "",
    });
    expect(out, "the figure travels as a figure, not as its source").toContain("<svg");
    expect(out).toContain("<rect");
  });

  it("keeps raster data URLs, drops every other data: scheme", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<img src="data:image/png;base64,AAA"><a href="data:text/html,<b>x</b>">l</a><img src="data:image/svg+xml,<svg onload=steal()></svg>">'),
      css: "",
    });
    expect(out).toContain("data:image/png;base64,AAA");
    expect(out).not.toContain("data:text/html");
    expect(out).not.toContain("data:image/svg");
  });

  // Checked as text so an svg data: URL inside <style> is caught too.
  it("allows a font data: URL but no svg data: URL anywhere", () => {
    const withFont = buildExportDocument({
      title: "t",
      body: surface("<p>x</p>"),
      css: '@font-face{font-family:"Wikistead Mono";src:url(data:font/woff2;base64,AAAA) format("woff2")}',
    });
    expect(withFont, "the code face is embedded").toContain("data:font/woff2;base64,AAAA");

    const withSvgInCss = buildExportDocument({
      title: "t",
      body: surface("<p>x</p>"),
      css: '.x{background:url("data:image/svg+xml,<svg onload=steal()></svg>")}',
    });
    expect(withSvgInCss, "an svg data: URL smuggled through CSS").not.toContain("data:image/svg");
  });

  it("drops a blob: URL, which cannot resolve outside the original document", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<img src="blob:http://localhost/abc" alt="diagram"><p>doc</p>'),
      css: "",
    });
    expect(out).not.toContain("blob:");
    expect(out, "the element stays; only the dead reference goes").toContain("<img");
    expect(out).toContain("doc");
  });

  it("keeps every tab's content, each under its label", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface(`<div class="cm-lp-tabs">
        <div class="cm-lp-tabbar"><button class="cm-lp-tab cm-lp-tab-active">One</button><button class="cm-lp-tab">Two</button></div>
        <div class="cm-lp-tabpanels">
          <div class="cm-lp-tabpanel cm-lp-tabpanel-active"><p>first pane</p></div>
          <div class="cm-lp-tabpanel"><p>second pane</p></div>
        </div>
      </div>`),
      css: "",
    });
    expect(out, "the visible tab's content is there").toContain("first pane");
    expect(out, "the hidden tab's content is there too").toContain("second pane");
    expect(out, "each pane keeps its label").toContain("One");
    expect(out).toContain("Two");
    expect(out, "the buttons themselves do not travel").not.toContain("<button");
    expect(out, "nor does the strip").not.toContain("cm-lp-tabbar");
  });

  // `css: ""` stands in for the app sheet, so the rule must come from the export's own <style>.
  it("styles the tab labels it adds", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface(`<div class="cm-lp-tabs">
        <div class="cm-lp-tabbar"><button class="cm-lp-tab cm-lp-tab-active">One</button><button class="cm-lp-tab">Two</button></div>
        <div class="cm-lp-tabpanels">
          <div class="cm-lp-tabpanel cm-lp-tabpanel-active"><p>first pane</p></div>
          <div class="cm-lp-tabpanel"><p>second pane</p></div>
        </div>
      </div>`),
      css: "",
    });
    const style = out.slice(out.indexOf("<style>", out.indexOf("</style>")));
    expect(style, "the invented label class is styled by the file itself").toContain(".cm-lp-tab-label{");
    expect(style, "…and it wears the accent underline the on-screen active tab wears").toMatch(
      /\.cm-lp-tab-label\{[^}]*border-bottom:2px solid var\(--accent\)/,
    );
    expect(style, "…and consecutive panes are separated").toMatch(/\.wks-export-tabs>\.cm-lp-tabpanel\+\.cm-lp-tabpanel\{[^}]*margin-top/);
  });

  it("keeps disclosures but exports them open", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface("<details><summary>More</summary><div><p>hidden body</p></div></details>"),
      css: "",
    });
    expect(out, "still looks like a disclosure").toContain("<details");
    expect(out).toContain("<summary>More</summary>");
    expect(out, "…but open, so the body is readable on paper").toMatch(/<details[^>]*\sopen/);
    expect(out).toContain("hidden body");
  });

  // The app stylesheet hides `data-print-root` on screen, so the file would open blank.
  it("marks the root with its own class, not the print portal attribute", () => {
    const out = buildExportDocument({ title: "t", body: surface("<p>content</p>"), css: "[data-print-root]{display:none}" });
    expect(out, "the portal attribute would hide the opened file").not.toMatch(/<main[^>]*data-print-root/);
    expect(out, "the export marker is the root's identity").toMatch(/<main class="wks-export-doc wks-prose"/);
    expect(out).toContain("content");
  });

  // e.g. the code fence header, which is contenteditable="false".
  it("keeps a non-editable decoration, dropping only the attribute", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface('<div class="cm-lp-fence-card"><div class="cm-lp-code-header" contenteditable="false"><span class="cm-lp-code-title">app.js</span></div><pre>x</pre></div>'),
      css: "",
    });
    expect(out, "the file name survives").toContain("app.js");
    expect(out, "…and its header element with it").toContain("cm-lp-code-header");
    expect(out, "the attribute does not travel").not.toContain("contenteditable");
  });

  it("drops an editable surface", () => {
    const out = buildExportDocument({ title: "t", body: surface('<div contenteditable="true">live editor</div><p>doc</p>'), css: "" });
    expect(out).not.toContain("live editor");
    expect(out).toContain("doc");
  });

  it("bakes a blob image into a data: URL before the document is built", async () => {
    const host = surface('<img src="blob:http://localhost/diagram"><img src="/api/att/1">');
    await inlineTransientImages(host, async () => "data:image/png;base64,BBB");
    const out = buildExportDocument({ title: "t", body: host, css: "" });
    expect(out, "the diagram is inlined as a data: URL").toContain("data:image/png;base64,BBB");
    expect(out).not.toContain("blob:");
    expect(out, "a non-blob src is not touched").toContain("/api/att/1");
  });

  it("leaves a blob image it cannot read for the inert pass to drop", async () => {
    const host = surface('<img src="blob:http://localhost/gone">');
    await inlineTransientImages(host, async () => null);
    const out = buildExportDocument({ title: "t", body: host, css: "" });
    expect(out).not.toContain("blob:");
  });

  it("refuses a loader result that is not a raster data: URL", async () => {
    const host = surface('<img src="blob:http://localhost/svg">');
    await inlineTransientImages(host, async () => "data:image/svg+xml,<svg onload=steal()></svg>");
    const out = buildExportDocument({ title: "t", body: host, css: "" });
    expect(out).not.toContain("data:image/svg");
    expect(out).not.toContain("blob:");
  });

  it("does not mutate the surface it was given", () => {
    const live = surface('<div><button class="cm-lp-code-copy">Copy</button><p onclick="x()">p</p></div>');
    buildExportDocument({ title: "t", body: live, css: "" });
    expect(live.querySelector("button"), "the live page still has its controls").not.toBeNull();
    expect(live.querySelector("p")?.getAttribute("onclick")).toBe("x()");
  });
});

// Only the face --font-code resolves to is embedded. Other @font-face rules are dropped.
describe("font faces embedded in the file", () => {
  const CSS = [
    '@font-face{font-family:"Wikistead Mono";font-weight:400;src:url(/assets/wikistead-mono.woff2) format("woff2")}',
    '@font-face{font-family:"UDEV Gothic";src:url(/assets/udevgothic.woff2) format("woff2")}',
    '@font-face{font-family:"Inter";src:url(/assets/inter.woff2) format("woff2")}',
    ".x{color:red}",
  ].join("\n");
  const fetchFont = async (url: string) => `data:font/woff2;base64,${url.includes("mono") ? "MONO" : "OTHER"}`;

  it("embeds the resolved code face and drops the rest", async () => {
    const out = await inlineCodeFontFaces(CSS, {
      codeStack: '"Wikistead Mono", ui-monospace, monospace',
      fetchFont,
    });
    expect(out, "the code face is inside the file").toContain("data:font/woff2;base64,MONO");
    expect(out, "no rule is left pointing at a path that will 404 from disk").not.toContain(".woff2)");
    expect(out, "the faces this file does not use are gone, not merely unfetched").not.toContain("UDEV Gothic");
    expect(out, "and the ordinary rules are untouched").toContain(".x{color:red}");
  });

  it("follows the user's code font setting", async () => {
    const out = await inlineCodeFontFaces(CSS, { codeStack: '"UDEV Gothic", monospace', fetchFont });
    expect(out).toContain("UDEV Gothic");
    expect(out).toContain("data:font/woff2;base64,OTHER");
    expect(out, "the face that is no longer resolved does not travel").not.toContain("Wikistead Mono");
  });

  it("embeds only the first family of the code stack, not its fallbacks", async () => {
    // The Japanese fallback would add megabytes.
    const css = [
      '@font-face{font-family:"Wikistead Code";font-weight:400;src:url(/assets/wikistead-code-latin.woff2) format("woff2")}',
      '@font-face{font-family:"Wikistead Sans JP";font-weight:400;src:url(/assets/wikistead-sans-jp-0.woff2) format("woff2")}',
      ".x{color:red}",
    ].join("\n");
    const fetched: string[] = [];
    const out = await inlineCodeFontFaces(css, {
      codeStack: '"Wikistead Code", "Wikistead Sans JP", ui-monospace, monospace',
      fetchFont: async (url) => { fetched.push(url); return "data:font/woff2;base64,MONO"; },
    });
    expect(fetched, "only the code face is fetched").toEqual(["/assets/wikistead-code-latin.woff2"]);
    expect(out).toContain('font-family:"Wikistead Code"');
    expect(out, "the proportional fallback does not travel").not.toContain("Wikistead Sans JP");
  });

  it("drops a face it cannot fetch", async () => {
    const out = await inlineCodeFontFaces(CSS, {
      codeStack: '"Wikistead Mono", monospace',
      fetchFont: async () => null,
    });
    expect(out).not.toContain("Wikistead Mono");
    expect(out).not.toContain(".woff2");
    expect(out, "and the document keeps its other CSS").toContain(".x{color:red}");
  });
});

// Re-parses the serialized output: <svg> and <style> are where re-parsing can differ (mXSS).
describe("inertness of the re-parsed output", () => {
  const parse = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

  it("has no script, handler attribute or javascript: URL after a re-parse", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface(
        '<p onclick="steal()">hi</p>' +
        '<svg><style>@import url(evil.css)</style><a xlink:href="javascript:steal()">x</a></svg>' +
        '<div><!--<img src=x onerror=steal()>--></div>',
      ),
      css: "",
    });
    const doc = parse(out);
    expect(doc.querySelectorAll("script"), "a script element after the parse").toHaveLength(0);
    const acting = Array.from(doc.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes).filter((a) => a.name.toLowerCase().startsWith("on")).map((a) => `${el.tagName}@${a.name}`));
    expect(acting, "an event-handler attribute after the parse").toEqual([]);
    const urls = Array.from(doc.querySelectorAll("*")).flatMap((el) =>
      ["href", "src", "xlink:href", "action"].map((n) => el.getAttribute(n) ?? "").filter(Boolean));
    expect(urls.filter((u) => /^\s*(javascript|vbscript):/i.test(u)), "an executable URL after the parse").toEqual([]);
    expect(doc.body.textContent, "and the document's own text is still there").toContain("hi");
  });

  it("does not let the stylesheet close its own <style> block", () => {
    const out = buildExportDocument({
      title: "t",
      body: surface("<p>doc</p>"),
      css: '.a{color:red}</style><img src=x onerror="steal()"><style>.b{color:blue}',
    });
    const doc = parse(out);
    expect(doc.querySelectorAll("img"), "the sheet broke out of its block").toHaveLength(0);
    const acting = Array.from(doc.querySelectorAll("*")).flatMap((el) =>
      Array.from(el.attributes).filter((a) => a.name.toLowerCase().startsWith("on")));
    expect(acting, "…and brought a handler with it").toEqual([]);
    expect(doc.body.textContent).toContain("doc");
  });
});

// Covers `)` and escaped quotes inside quoted URLs, and escaped schemes such as `\64 ata:`.
describe("CSS guard decodes values before checking", () => {
  const fileFor = (css: string): string =>
    buildExportDocument({ title: "t", body: surface("<p>doc</p>"), css });

  const SMUGGLED: Record<string, string> = {
    "plain quoted": `a{background:url("data:image/svg+xml,<svg onload='steal()'></svg>")}`,
    "escaped inner quotes":
      `a{background-image:url("data:image/svg+xml,<svg xmlns=\\"http://www.w3.org/2000/svg\\" onload=\\"steal()\\"></svg>")}`,
    "escaped inner single quotes":
      `a{background:url('data:image/svg+xml,<svg onload=\\'steal()\\'></svg>')}`,
    "hex-escaped scheme (\\64 ata: is data: to a parser)":
      `a{background:url("\\64 ata:image/svg+xml,<svg onload=steal()></svg>")}`,
    "unquoted with an escaped paren":
      `a{background:url(data:image/svg+xml,<svg onload=steal\\(\\)></svg>)}`,
    "a whole html document": `a{background:url("data:text/html,<script>steal()</script>")}`,
  };

  for (const [shape, css] of Object.entries(SMUGGLED)) {
    it(`drops an unsafe data: URL (${shape})`, () => {
      const file = fileFor(css);
      expect(file, "no scriptable markup in the file")
        .not.toMatch(/<svg|<script|onload/i);
      expect(file, "the unsafe scheme is removed")
        .not.toMatch(/data:image\/svg\+xml|data:text\/html/i);
    });
  }

  const CARRIED: Record<string, string> = {
    "png raster": `a{background:url("data:image/png;base64,iVBORw0KGgo=")}`,
    "webp raster": `a{background:url('data:image/webp;base64,UklGRg==')}`,
    "woff2 font": `@font-face{src:url("data:font/woff2;base64,d09GMg==")}`,
    "application/font-woff2": `@font-face{src:url(data:application/font-woff2;base64,d09GMg==)}`,
  };

  for (const [shape, css] of Object.entries(CARRIED)) {
    it(`still carries what the file needs (${shape})`, () => {
      expect(fileFor(css), "a raster or a font is what makes the saved file look like the app")
        .toContain("base64,");
    });
  }

  it("leaves an ordinary relative URL unchanged", () => {
    expect(fileFor(`a{background:url("./pic.png")}`)).toContain(`url("./pic.png")`);
  });
});

// Callout icons are rebuilt from an allow-list. Tested directly because happy-dom has no cascade to read
// `--cb-icon` from.
describe("callout icon rebuild", () => {
  const html = (el: SVGElement | null) => (el ? new XMLSerializer().serializeToString(el) : "");
  const url = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

  it("copies the drawing and strokes it with the callout colour", () => {
    const out = html(iconFromCssUrl(url(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2"><path d="M12 9v4"></path></svg>`), document));
    expect(out, "the shape travels").toContain('d="M12 9v4"');
    expect(out, "…and strokes with the inherited colour rather than the mask's black").toContain('stroke="currentColor"');
    expect(out, "…while a deliberate `none` stays none").toContain('fill="none"');
  });

  it("drops tags and attributes outside the allow-list", () => {
    const out = html(iconFromCssUrl(url(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="steal()">` +
      `<foreignObject><iframe src="http://evil.test"></iframe></foreignObject>` +
      `<image href="http://evil.test/x.png"></image><path d="M1 1" onclick="steal()"></path>` +
      `</svg>`), document));
    expect(out, "the harmless shape still arrives, so this does not pass by refusing everything").toContain('d="M1 1"');
    for (const forbidden of ["onload", "onclick", "foreignObject", "iframe", "image", "evil.test"]) {
      expect(out, `${forbidden} came through the icon path`).not.toContain(forbidden);
    }
  });

  it("rejects anything that is not an svg data URL", () => {
    expect(iconFromCssUrl('url("http://evil.test/icon.svg")', document), "a remote icon is not fetched").toBeNull();
    expect(iconFromCssUrl('url("data:image/png;base64,AAAA")', document), "a raster is not an icon element").toBeNull();
    expect(iconFromCssUrl("none", document), "and a holder with no icon is left alone").toBeNull();
  });
});
