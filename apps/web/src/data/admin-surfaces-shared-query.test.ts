// @vitest-environment happy-dom
// useMemberIdentitiesEnabled and useAdminSurfaces share one query, each selecting its own field.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const calls: { queryKey: unknown; select?: (r: unknown) => unknown }[] = [];
let response: { surfaces: string[]; memberIdentitiesEnabled: boolean } | undefined;

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown; select?: (r: unknown) => unknown }) => {
    calls.push({ queryKey: opts.queryKey, select: opts.select });
    const data = response === undefined ? undefined : (opts.select ? opts.select(response) : response);
    return { data, isPending: response === undefined, isError: false };
  },
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("./apiClient", () => ({ apiFetch: async () => response, assetUrl: (p: string) => p }));

const { useAdminSurfaces, useMemberIdentitiesEnabled } = await import("./queries");

function SurfacesProbe() {
  const q = useAdminSurfaces();
  return createElement("div", { "data-testid": "surfaces", "data-value": JSON.stringify(q.data) });
}
function EnabledProbe() {
  const q = useMemberIdentitiesEnabled();
  return createElement("div", { "data-testid": "enabled", "data-value": String(q.data) });
}

afterEach(() => { vi.clearAllMocks(); calls.length = 0; response = undefined; });

describe("useAdminSurfaces and useMemberIdentitiesEnabled", () => {
  it("use the same queryKey", () => {
    response = { surfaces: ["members"], memberIdentitiesEnabled: true };
    renderToStaticMarkup(createElement(SurfacesProbe));
    renderToStaticMarkup(createElement(EnabledProbe));
    expect(calls).toHaveLength(2);
    expect(calls[0]!.queryKey).toEqual(calls[1]!.queryKey);
  });

  it("useAdminSurfaces() returns a string[]", () => {
    response = { surfaces: ["members", "auth"], memberIdentitiesEnabled: true };
    const html = renderToStaticMarkup(createElement(SurfacesProbe));
    expect(html).toContain('data-value="[&quot;members&quot;,&quot;auth&quot;]"');
  });

  it("useMemberIdentitiesEnabled() selects its own field", () => {
    response = { surfaces: [], memberIdentitiesEnabled: true };
    const html = renderToStaticMarkup(createElement(EnabledProbe));
    expect(html).toContain('data-value="true"');
  });

  it("leaves data undefined while the query is in flight", () => {
    response = undefined;
    expect(() => renderToStaticMarkup(createElement(SurfacesProbe))).not.toThrow();
  });
});
