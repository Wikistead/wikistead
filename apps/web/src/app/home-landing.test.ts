// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readLastPage, recordLastPage } from "./last-page";

const went: string[] = [];
const get = vi.fn<(path: string) => Promise<unknown>>();

vi.mock("react-router-dom", async (original) => ({
  ...(await original<typeof import("react-router-dom")>()),
  Navigate: ({ to }: { to: string }) => { went.push(to); return null; },
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ status: "authed", tenantId: "t", sub: "me", token: "tok", logout: () => {} }) }));
vi.mock("./AppShell", () => ({ AppShell: ({ children }: { children: unknown }) => children }));
vi.mock("../data/apiClient", async (original) => ({ ...(await original<object>()), apiFetch: (path: string) => get(path) }));

const { HomeLanding } = await import("./routes");

let root: Root;
let client: QueryClient;
beforeEach(() => {
  went.length = 0;
  localStorage.clear();
  recordLastPage("t", "me", "p1");
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000, networkMode: "always" } } });
  // As left behind by the page that was open a moment ago.
  client.setQueryData(["page", "p1"], { id: "p1" });
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

/** Opens the start page and answers where it first sends the visitor. */
const open = async () => {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(HomeLanding))));
  await vi.waitFor(() => act(async () => expect(went).not.toEqual([])));
  return went[0];
};
const answer = (page: () => Promise<unknown>) => get.mockImplementation((path) =>
  path === "/pages/p1" ? page() : Promise.resolve({ spaces: [{ id: "s1" }], nextCursor: null }));

describe("the start page", () => {
  it("does not reopen a page that was removed a moment ago", async () => {
    answer(() => Promise.reject(Object.assign(new Error("not found"), { status: 404 })));
    expect(await open()).toBe("/spaces/s1");
    expect(readLastPage("t", "me")).toBeNull();
  });

  it("reopens the last page", async () => {
    answer(() => Promise.resolve({ id: "p1" }));
    expect(await open()).toBe("/p/p1");
  });
});
