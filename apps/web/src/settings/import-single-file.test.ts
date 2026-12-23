// The import screen accepts single Markdown, HTML and Word files, and shows a localized message for
// failures with a known server code. Rendered with the import id in the URL, as after a reload.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ImportStatusRow } from "../data/exportApi";

let row: ImportStatusRow | null = null;
let params = new URLSearchParams();

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("react-router-dom", () => ({
  useOutletContext: () => ({ spaceId: "sp1", name: "Docs" }),
  useSearchParams: () => [params, vi.fn()],
  Link: ({ children, ...rest }: { children?: unknown }) => createElement("a", rest as never, children as never),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("../data/queries", () => ({
  useImportStatus: (_spaceId: string, importId: string | null) => ({ data: importId ? row : null }),
  useSpacePublic: () => ({ data: false }),
  useWorkspaceExtensions: () => ({ data: undefined }),
}));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead" }));

const { SpaceImportTab } = await import("./SpaceImportTab");
const render = () => renderToStaticMarkup(createElement(SpaceImportTab as never));
const failed = (errorCode: string | null): ImportStatusRow =>
  ({ id: "imp_1", status: "failed", nodesTotal: 1, nodesDone: 0, report: null, error: "detail for operators", errorCode });

describe("the import screen and single files", () => {
  it("accepts archives, Markdown, HTML and Word files", () => {
    params = new URLSearchParams();
    row = null;
    const html = render();
    const accept = /accept="([^"]*)"/.exec(html)?.[1] ?? "";
    for (const ext of [".zip", ".md", ".html", ".docx"]) expect(accept.split(","), ext).toContain(ext);
    expect(accept.split(","), ".doc is not offered").not.toContain(".doc");
  });

  it.each([
    ["conversion_timed_out", "import.conversionTimedOut"],
    ["docx_unreadable", "import.docxUnreadable"],
    ["not_utf8", "import.notUtf8"],
    ["unsupported_type", "import.unsupportedType"],
  ])("shows a localized message for %s", (code, key) => {
    params = new URLSearchParams("import=imp_1");
    row = failed(code);
    const html = render();
    expect(html).toContain("import-job-failed");
    expect(html).toContain(key);
    expect(html).not.toContain("import.failed");
    expect(html, "server detail not shown").not.toContain("detail for operators");
  });

  it("uses the general message for missing or unknown codes", () => {
    params = new URLSearchParams("import=imp_1");
    for (const code of [null, "something_new"]) {
      row = failed(code);
      expect(render(), String(code)).toContain("import.failed");
    }
  });
});
