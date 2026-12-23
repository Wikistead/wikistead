// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

interface ResolvedSpaceState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
}

const refetch = vi.fn();
let state: ResolvedSpaceState;

vi.mock("react-router-dom", () => ({
  useParams: () => ({ spaceId: "space-1" }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  useNavigate: () => vi.fn(),
  Navigate: () => null,
  Route: () => null,
  Routes: () => null,
  Link: (props: { children?: unknown }) => props.children ?? null,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: () => ({ data: undefined, isPending: true, isError: false }),
  useQueries: () => [],
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ status: "authed", logout: vi.fn(), token: "tok" }),
}));
vi.mock("./ActiveSpace", () => ({ useActiveSpace: () => ({ setActiveSpaceId: vi.fn() }) }));
// Render AppShell as just its children.
vi.mock("./AppShell", () => ({ AppShell: ({ children }: { children: unknown }) => children }));
vi.mock("../data/queries", () => ({ useResolvedSpaceState: () => state }));

const { SpaceHomeRoute } = await import("./routes");

afterEach(() => {
  vi.clearAllMocks();
});

describe("SpaceHomeRoute distinguishes loading, error, and empty-success", () => {
  it("does not show the failure panel while loading", () => {
    state = { data: undefined, isPending: true, isError: false, refetch };
    const html = renderToStaticMarkup(createElement(SpaceHomeRoute));
    expect(html, "failure panel shown while loading").not.toContain("space-home-failed");
  });

  it("shows the failure panel on error, and retry refetches", () => {
    state = { data: undefined, isPending: false, isError: true, refetch };
    const container = document.createElement("div");
    let root!: Root;
    act(() => {
      root = createRoot(container);
      root.render(createElement(SpaceHomeRoute));
    });
    expect(container.querySelector('[data-testid="space-home-failed"]'), "failure panel missing").not.toBeNull();
    expect(
      container.querySelector('[data-testid="space-home-empty"]'),
      "empty panel shown on error",
    ).toBeNull();
    const retry = container.querySelector('[data-testid="space-home-failed-retry"]');
    expect(retry, "retry button missing").not.toBeNull();
    act(() => {
      retry!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(refetch, "retry should call refetch").toHaveBeenCalledTimes(1);
    act(() => {
      root.unmount();
    });
  });

  it("shows the empty panel for a space without a home page", () => {
    state = { data: { id: "space-1", name: "Test Space", capability: "edit" }, isPending: false, isError: false, refetch };
    const html = renderToStaticMarkup(createElement(SpaceHomeRoute));
    expect(html, "empty panel missing").toContain("space-home-empty");
    expect(html, "failure panel shown on success").not.toContain("space-home-failed");
  });
});
