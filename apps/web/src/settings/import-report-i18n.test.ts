// @vitest-environment happy-dom
// The import report translates degrade reasons instead of showing the server's English, and its space
// link looks like a link. Uses the real locale bundles, and import-report.test.ts covers the rest.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ImportReport } from "../data/exportApi";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));

let lang = "ja";
/** the real lookup, including i18next's `defaultValue` and `{{var}}` interpolation */
const translate = (key: string, opts?: Record<string, unknown>) => {
  const hit = lookup(bundles[lang], key);
  const raw = typeof hit === "string" ? hit : (opts?.defaultValue as string | undefined) ?? key;
  return raw.replace(/\{\{(\w+)\}\}/g, (m, v: string) => (opts && v in opts ? String(opts[v]) : m));
};

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: translate, i18n: { language: lang } }) }));
vi.mock("react-router-dom", () => ({
  Link: ({ children, ...rest }: { children?: unknown }) => createElement("a", rest as never, children as never),
}));

const { ImportReportView } = await import("./SpaceImportTab");

/** a realistic report, in the shape the server sends */
const REPORT: ImportReport = {
  degraded: [
    {
      node: "Weekly Review", code: "dataviewKeptAsSource", params: { count: 1 },
      what: "Dataview query kept as source",
      detail: "1 block(s) — the query text is preserved and renders as a code block",
    },
    {
      node: "Weekly Review", code: "headingAnchorDropped", params: { target: "Roadmap", anchor: "#Q3" },
      what: "wikilink heading anchor dropped", detail: "Roadmap#Q3",
    },
    {
      node: "vault/Sketches.canvas", code: "canvasNotImported",
      what: "Canvas file not imported", detail: "Canvas has no Markdown representation",
    },
  ],
  pagesCreated: 2, emptyPagesCreated: 0, attachmentsImported: 0,
  attachmentsSkipped: [], deadCrossLinks: 0, published: 0, lossyTitles: false,
};

const textOf = (report: ImportReport, l: string) => {
  lang = l;
  document.body.innerHTML = renderToStaticMarkup(
    createElement(ImportReportView, { report, spaceId: "sp1" }));
  return document.body.textContent ?? "";
};

describe("Import report translation", () => {
  it("shows Japanese degrade reasons in Japanese", () => {
    const text = textOf(REPORT, "ja");
    for (const code of ["dataviewKeptAsSource", "headingAnchorDropped", "canvasNotImported"]) {
      expect(text, `ja heading for ${code}`).toContain(bundles.ja.import.degraded[code]);
    }
    expect(text, "no English kind name").not.toContain("Dataview query kept as source");
    expect(text, "no English canvas reason").not.toContain("Canvas file not imported");
    expect(text, "no English detail").not.toContain("has no Markdown representation");
  });

  it("interpolates variables into the sentence", () => {
    const text = textOf(REPORT, "ja");
    expect(text, "no unfilled placeholders").not.toMatch(/\{\{/);
    expect(text, "the count is in the Japanese detail").toContain("1 ブロック");
    expect(text, "the link target too").toContain("Roadmap#Q3");
  });

  it("still names the affected page", () => {
    const text = textOf(REPORT, "ja");
    expect(text).toContain("Weekly Review");
    expect(text).toContain("vault/Sketches.canvas");
  });

  it("uses the en bundle for English", () => {
    const text = textOf(REPORT, "en");
    expect(text).toContain(bundles.en.import.degraded.dataviewKeptAsSource);
    expect(text).toContain("Weekly Review");
    expect(text, "the count reads as English").toContain("1 block(s)");
  });

  it("falls back to the server's English when no code is sent", () => {
    // An older server sends no codes. Show its English. A raw translation key is the failure.
    const legacy: ImportReport = {
      ...REPORT,
      degraded: [{ node: "Old page", what: "some future kind of loss", detail: "with a detail" }],
    };
    const text = textOf(legacy, "ja");
    expect(text).toContain("some future kind of loss");
    expect(text).toContain("with a detail");
    expect(text, "no raw translation key").not.toContain("import.degraded");
  });

  it("falls back to the server's English for an unknown code", () => {
    const future: ImportReport = {
      ...REPORT,
      degraded: [{ node: "New page", code: "somethingAddedLater", what: "a kind this build has no words for" }],
    };
    const text = textOf(future, "ja");
    expect(text).toContain("a kind this build has no words for");
    expect(text).not.toContain("import.degraded.somethingAddedLater");
  });
});

describe("Import report space link", () => {
  it("uses the link colour and a permanent underline", () => {
    // A hover-only underline does not help on touch screens.
    textOf(REPORT, "en");
    const link = document.querySelector('[data-testid="import-open-space"]') as HTMLElement | null;
    expect(link, "the link is on the report").not.toBeNull();
    const cls = link?.getAttribute("class") ?? "";
    expect(cls, "link colour").toContain("var(--link)");
    expect(cls, "always underlined").toMatch(/(^|\s)underline(\s|$)/);
  });
});
