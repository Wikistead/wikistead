// @vitest-environment happy-dom
// GET /me/sessions returns 404 for non-cookie sign-ins (API key, bearer token), which the sessions
// section shows as "no session list" (not as a load failure). A 5xx still shows the failure state.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "dev-token" }) }));

const { SessionsPanel } = await import("./SessionsPanel");
const { fetchMySessions } = await import("../data/queries");

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));

let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  host = null; root = null;
  vi.unstubAllGlobals();
});

async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SessionsPanel)));
  });
  // let the query settle
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return host;
}

describe("fetchMySessions", () => {
  it("treats a 404 as an unlistable sign-in, not an error", async () => {
    answer(404, { error: "not found" });
    await expect(fetchMySessions("dev-token")).resolves.toEqual({ sessions: [], more: 0, listable: false });
  });

  it("still throws on a real failure", async () => {
    answer(500, { error: "boom" });
    await expect(fetchMySessions("dev-token")).rejects.toMatchObject({ status: 500 });
  });

  it("marks a normal answer listable", async () => {
    answer(200, { sessions: [], more: 0 });
    await expect(fetchMySessions("")).resolves.toEqual({ sessions: [], more: 0, listable: true });
  });
});

describe("SessionsPanel", () => {
  it("explains when the sign-in has no session list", async () => {
    answer(404, { error: "not found" });
    const el = await render();
    expect(el.querySelector('[data-testid="sessions-unlistable"]')?.textContent).toBe("account.sessionsUnlistable");
    expect(el.querySelector('[data-testid="sessions-failed"]')).toBeNull();
  });

  it("shows the load failure on a real failure", async () => {
    answer(500, { error: "boom" });
    const el = await render();
    expect(el.querySelector('[data-testid="sessions-failed"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="sessions-unlistable"]')).toBeNull();
  });
});
