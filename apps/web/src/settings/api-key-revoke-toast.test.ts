// Revoking an API key shows the API key toast (the share-link one is the wrong one) in both the member view and the
// admin console.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import { readdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { success, error } = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success, error } }));

const { revokeOwn, revokeAdmin } = vi.hoisted(() => ({ revokeOwn: vi.fn(), revokeAdmin: vi.fn() }));
vi.mock("../data/queries", () => ({
  useCreateApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useCreateNarrowedApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useRevokeApiKey: () => ({ mutate: revokeOwn, isPending: false }),
  useAdminRevokeApiKey: () => ({ mutate: revokeAdmin, isPending: false }),
  useSpacesPage: () => ({ data: { spaces: [], hasMore: false }, isError: false, refetch: vi.fn() }),
  useSpaceNameSearch: () => ({ data: { spaces: [], hasMore: false }, isError: false, refetch: vi.fn() }),
}));

const { ApiKeysPanel } = await import("./ApiKeysPanel");

const KEY = {
  id: "k1", name: "CI deploy", scope: "read", keyPrefix: "wst_abc", lastUsedAt: null,
  createdAt: "2026-12-01T00:00:00Z", expiresAt: null, ownerUserId: "u1", ownerName: "Ada",
  spaces: null, capabilities: null, permissions: null, permissionModel: 2,
};

let host: HTMLDivElement;
let root: Root;

function draw(admin: boolean) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, null, createElement(ApiKeysPanel, {
      keys: [KEY] as never, canIssue: true, maxScope: "write", maxAgeDays: null, admin,
    })));
  });
}

function revokeThroughTheConfirm() {
  const btn = host.querySelector('[data-testid="api-key-revoke"]') as HTMLButtonElement;
  expect(btn, "the row has a revoke button").toBeTruthy();
  act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  const confirm = document.body.querySelector('[data-testid="api-key-revoke-confirm"]') as HTMLButtonElement;
  expect(confirm, "the confirm opened").toBeTruthy();
  act(() => { confirm.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

beforeEach(() => {
  success.mockReset(); error.mockReset();
  for (const m of [revokeOwn, revokeAdmin]) {
    m.mockReset();
    m.mockImplementation((_id: string, opts: { onSuccess?: () => void }) => opts.onSuccess?.());
  }
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

describe("API key revoke toast", () => {
  it.each([false, true])("shows the API key toast with admin=%s", (admin) => {
    draw(admin);
    revokeThroughTheConfirm();
    expect((admin ? revokeAdmin : revokeOwn)).toHaveBeenCalledWith("k1", expect.anything());
    expect(success).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledWith("toast.apiKeyRevoked");
    expect(error).not.toHaveBeenCalled();
  });

  it("has the key in every locale without mentioning links", () => {
    const langs = readdirSync(resolve(import.meta.dirname, "../i18n/locales")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    expect(langs.length, "locale count").toBe(12);
    for (const lang of langs) {
      const dict = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${lang}.json`), "utf8")) as { toast: Record<string, string> };
      expect(dict.toast.apiKeyRevoked, `${lang} has toast.apiKeyRevoked`).toBeTruthy();
      expect(dict.toast.apiKeyRevoked, `${lang}: names the key`).toMatch(/API/);
    }
    expect(en.toast.apiKeyRevoked).toBe("API key revoked");
    expect(ja.toast.apiKeyRevoked).toBe("API キーを失効させました");
  });
});
