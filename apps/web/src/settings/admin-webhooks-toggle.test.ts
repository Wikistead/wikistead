// @vitest-environment happy-dom
// Each webhook row has an on/off switch, and a disabled row says why (turned off by an admin, or
// after about a day of failures).
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o ? `${k}|${Object.values(o).join("|")}` : k), i18n: { language: "en" } }),
}));
const base = { eventFilter: null, failureCount: 0, createdAt: "2026-12-01T00:00:00Z", disabledAt: null, lastSuccessAt: null, lastFailureAt: null, lastFailure: null };
const hooks = [
  { ...base, id: "on", url: "https://on.example.test/h", active: true, disabledReason: null },
  { ...base, id: "manual", url: "https://manual.example.test/h", active: false, disabledReason: "manual", disabledAt: "2026-12-10T10:00:00Z" },
  { ...base, id: "failing", url: "https://failing.example.test/h", active: false, disabledReason: "failing", disabledAt: "2026-12-10T10:00:00Z", lastFailure: "503" },
  { ...base, id: "legacy", url: "https://legacy.example.test/h", active: false, disabledReason: null },
];
const setActive = vi.fn();
vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useWebhooks: () => ({ data: hooks, isLoading: false, isError: false, refetch: vi.fn() }),
  useCreateWebhook: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteWebhook: () => ({ mutate: vi.fn(), isPending: false }),
  useSetWebhookActive: () => ({ mutate: setActive, isPending: false }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { AdminWebhooksTab } = await import("./AdminWebhooksTab");

afterEach(() => { document.body.innerHTML = ""; setActive.mockClear(); });

function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(MemoryRouter, null, createElement(AdminWebhooksTab))); });
  return () => { act(() => root.unmount()); host.remove(); };
}
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="webhook-item"]'));
const sw = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('[data-testid="webhook-toggle"]')!;

describe("Webhook switches", () => {
  it("gives each row a switch labelled with the action and URL", () => {
    const unmount = render();
    expect(rows()).toHaveLength(4);
    expect(rows().map((r) => sw(r).getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(sw(rows()[0]!).getAttribute("aria-label")).toBe("adminWebhooks.turnOff|https://on.example.test/h");
    expect(sw(rows()[1]!).getAttribute("aria-label")).toBe("adminWebhooks.turnOn|https://manual.example.test/h");
    unmount();
  });

  it("toggles the hook's state when flipped", () => {
    const unmount = render();
    act(() => { sw(rows()[0]!).click(); });
    expect(setActive).toHaveBeenLastCalledWith({ id: "on", active: false }, expect.anything());
    act(() => { sw(rows()[2]!).click(); });
    expect(setActive).toHaveBeenLastCalledWith({ id: "failing", active: true }, expect.anything());
    unmount();
  });

  it("explains why a disabled row is off", () => {
    const unmount = render();
    const badge = (i: number) => rows()[i]!.querySelector('[data-testid="webhook-disabled"]')?.textContent ?? null;
    expect(badge(0)).toBeNull();
    expect(badge(1)).toBe("adminWebhooks.stoppedManual");
    expect(badge(2)).toBe("adminWebhooks.stoppedFailing");
    expect(badge(3), "no recorded reason").toBe("adminWebhooks.disabled");
    const detail = rows()[2]!.querySelector('[data-testid="webhook-disabled-detail"]')?.textContent ?? "";
    expect(detail).toContain("adminWebhooks.stoppedOn");
    expect(detail).toContain("adminWebhooks.lastError|503");
    unmount();
  });
});

describe("Webhook switch copy", () => {
  const dir = resolve(import.meta.dirname, "../i18n/locales");
  const KEYS = ["turnOff", "turnOn", "stoppedManual", "stoppedFailing", "stoppedOn", "lastError"];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  it("reads twelve locale files", () => { expect(files).toHaveLength(12); });
  for (const f of files) {
    it(`${f} has every key with the same placeholders`, () => {
      const wh = (JSON.parse(readFileSync(resolve(dir, f), "utf8")) as { adminWebhooks: Record<string, string> }).adminWebhooks;
      for (const k of KEYS) expect(wh[k], `${f} adminWebhooks.${k}`).toBeTruthy();
      expect(wh.turnOff).toContain("{{url}}");
      expect(wh.turnOn).toContain("{{url}}");
      expect(wh.stoppedOn).toContain("{{date}}");
      expect(wh.lastError).toContain("{{error}}");
      if (f !== "en.json") for (const k of ["stoppedManual", "stoppedFailing"]) {
        const en = (JSON.parse(readFileSync(resolve(dir, "en.json"), "utf8")) as { adminWebhooks: Record<string, string> }).adminWebhooks;
        expect(wh[k], `${f} adminWebhooks.${k} is translated`).not.toBe(en[k]);
      }
    });
  }
});
