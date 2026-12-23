// @vitest-environment happy-dom
// useResolvedSpaceState passes `isError` through from the underlying query.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

interface QueryState { data: unknown; isPending: boolean; isError: boolean; refetch: () => void }
let queryState: QueryState;

vi.mock("@tanstack/react-query", () => ({ useQuery: () => queryState }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t" }) }));
vi.mock("./apiClient", () => ({ apiFetch: async () => ({ spaces: {} }), assetUrl: (p: string) => p }));

const { useResolvedSpaceState } = await import("./queries");

function Probe({ id }: { id: string | null }) {
  const s = useResolvedSpaceState(id);
  return createElement("div", {
    "data-testid": "probe",
    "data-error": String(s.isError),
    "data-pending": String(s.isPending),
    "data-data-is-undefined": String(s.data === undefined),
  });
}

afterEach(() => { vi.clearAllMocks(); });

describe("useResolvedSpaceState isError", () => {
  it("reports isError for a failed fetch", () => {
    queryState = { data: undefined, isPending: false, isError: true, refetch: () => {} };
    const html = renderToStaticMarkup(createElement(Probe, { id: "space-1" }));
    expect(html).toContain('data-error="true"');
    expect(html).toContain('data-data-is-undefined="true"');
  });

  it("reports isPending, not isError, while in flight", () => {
    queryState = { data: undefined, isPending: true, isError: false, refetch: () => {} };
    const html = renderToStaticMarkup(createElement(Probe, { id: "space-1" }));
    expect(html).toContain('data-error="false"');
    expect(html).toContain('data-pending="true"');
  });

  it("reports no error without an id", () => {
    queryState = { data: undefined, isPending: false, isError: true, refetch: () => {} };
    const html = renderToStaticMarkup(createElement(Probe, { id: null }));
    expect(html).toContain('data-error="false"');
  });
});
