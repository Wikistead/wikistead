// Import report: names each degraded node and skipped attachment, shows the draft notice, and renders
// `lossyTitles` as information, with no warning styling. Key sentences are also checked in the locale files.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import type { ImportReport } from "../data/exportApi";

// `t` returns the key, so assertions on node names cannot match translated text.
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("react-router-dom", () => ({
  Link: ({ children, ...rest }: { children?: unknown }) => createElement("a", rest as never, children as never),
}));

const { ImportReportView } = await import("./SpaceImportTab");

const REPORT: ImportReport = {
  degraded: [
    { node: "Weekly Review", what: "Dataview query", detail: "table from #daily" },
    { node: "Roadmap", what: "Dataview query" },
    { node: "Sketches", what: "Canvas file" },
  ],
  pagesCreated: 12,
  emptyPagesCreated: 1,
  attachmentsImported: 4,
  attachmentsSkipped: [{ name: "big.psd", reason: "storage quota" }],
  deadCrossLinks: 2,
  published: 0,
  lossyTitles: true,
};

const render = (report: ImportReport) =>
  renderToStaticMarkup(createElement(ImportReportView as never, { report, spaceId: "sp1" } as never));

describe("the import report names what did not survive", () => {
  it("renders every degraded node by name, under the shape that did not survive", () => {
    const html = render(REPORT);
    for (const d of REPORT.degraded) {
      expect(html, `the report did not name ${d.node}`).toContain(d.node);
    }
    // Grouped by `what`, so the shape is named once for all its rows.
    expect(html.split("Dataview query").length - 1, "group heading repeated per node").toBe(1);
    expect(html).toContain("Canvas file");
    expect(html).toContain("table from #daily");
  });

  it("does not render degradations as a bare count", () => {
    const html = render(REPORT);
    const withoutNames = REPORT.degraded.every((d) => !html.includes(d.node));
    expect(withoutNames, "no node named").toBe(false);
  });

  it("names skipped attachments with their reason", () => {
    const html = render(REPORT);
    expect(html).toContain("big.psd");
    expect(html).toContain("import.skippedQuota");
  });

  it("states the draft default when nothing was published", () => {
    expect(render(REPORT)).toContain("import.draftNotice");
  });

  it("does not state the draft default when the import published as it went", () => {
    const html = render({ ...REPORT, published: 12 });
    expect(html).not.toContain("import.draftNotice");
    expect(html).toContain("import.publishedNotice");
  });

  it("shows lossyTitles as a fact, not as a warning", () => {
    const html = render(REPORT);
    expect(html).toContain("import.lossyTitles");
    const line = /<p[^>]*data-testid="import-lossy-titles"[^>]*>/.exec(html)?.[0] ?? "";
    expect(line, "titles line uses the error style").not.toContain("text-destructive");
  });

  it("omits lossyTitles entirely when the archive carried its own titles", () => {
    expect(render({ ...REPORT, lossyTitles: false })).not.toContain("import.lossyTitles");
  });
});

describe("import copy", () => {
  const copy = {
    en: en as unknown as Record<string, Record<string, string>>,
    ja: ja as unknown as Record<string, Record<string, string>>,
  };

  it("explains that imported pages are drafts until published", () => {
    expect(copy.en.import!.draftNotice!.toLowerCase()).toContain("draft");
    expect(copy.en.import!.draftNotice!.toLowerCase()).toContain("publish");
    expect(copy.ja.import!.draftNotice!).toContain("下書き");
    expect(copy.ja.import!.draftNotice!).toContain("反映");
  });

  it("tells the user to reload when an import is already running", () => {
    // The 409 carries no import id, so there is nothing to link to.
    expect(copy.en.import!.busy!.toLowerCase()).toContain("reload");
    expect(copy.ja.import!.busy!).toContain("再読み込み");
  });
});
