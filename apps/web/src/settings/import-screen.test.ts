// The import screen resumes a job from `?import=<id>` (as after a reload), shows progress, the report
// or the failure, and defaults publishing to on.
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
// The job row is returned only when the screen passes an import id.
let spacePublic: boolean | undefined = false;
vi.mock("../data/queries", () => ({
  useImportStatus: (_spaceId: string, importId: string | null) => ({ data: importId ? row : null }),
  useSpacePublic: () => ({ data: spacePublic }),
  // No extension importers installed.
  useWorkspaceExtensions: () => ({ data: undefined }),
}));
vi.mock("../app/product-name", () => ({ useProductName: () => "Wikistead" }));

const { SpaceImportTab } = await import("./SpaceImportTab");
const render = () => renderToStaticMarkup(createElement(SpaceImportTab as never));

const REPORT = {
  degraded: [{ node: "Weekly Review", what: "Dataview query" }],
  pagesCreated: 900, emptyPagesCreated: 0, attachmentsImported: 0,
  attachmentsSkipped: [], deadCrossLinks: 0, published: 0, lossyTitles: false,
};

describe("import screen", () => {
  it("offers the upload form when the URL has no import id", () => {
    params = new URLSearchParams();
    row = null;
    const html = render();
    expect(html).toContain("space-import-input");
    expect(html).toContain("import-start");
    expect(html).not.toContain("import-running");
  });

  it("shows progress, not the form, for a running job in the URL", () => {
    params = new URLSearchParams("import=imp_1");
    row = { id: "imp_1", status: "running", nodesTotal: 900, nodesDone: 120, report: null, error: null };
    const html = render();
    expect(html).toContain("import-running");
    expect(html).toContain("import.progress");
    expect(html).toContain("import.resumable");
    expect(html, "no upload form while an import is running").not.toContain("import-start");
  });

  it("shows the report of a finished job in the URL", () => {
    params = new URLSearchParams("import=imp_1");
    row = { id: "imp_1", status: "done", nodesTotal: 900, nodesDone: 900, report: REPORT, error: null };
    const html = render();
    expect(html).toContain("import-report");
    expect(html).toContain("Weekly Review");
    expect(html).toContain("import-again");
  });

  it("shows a failure message for a failed job", () => {
    params = new URLSearchParams("import=imp_1");
    row = { id: "imp_1", status: "failed", nodesTotal: 900, nodesDone: 12, report: null, error: "unzip failed" };
    const html = render();
    expect(html).toContain("import-job-failed");
    expect(html).not.toContain("import-running");
  });

  it("shows the publish switch, on by default", () => {
    params = new URLSearchParams();
    row = null;
    const html = render();
    // Match the whole tag: attributes before the testid carry the state.
    const sw = /<button[^>]*data-testid="import-publish"[^>]*>/.exec(html)?.[0] ?? "";
    expect(sw, "publish switch present").not.toBe("");
    expect(sw, "publish switch on").toContain('aria-checked="true"');
  });

  it("shows the public-space note only for a public space", () => {
    params = new URLSearchParams();
    row = null;
    spacePublic = true;
    expect(render(), "public space").toContain("import-public-space-note");
    spacePublic = false;
    expect(render(), "private space").not.toContain("import-public-space-note");
    spacePublic = undefined;
    expect(render(), "unknown").not.toContain("import-public-space-note");
    spacePublic = false;
  });
});
