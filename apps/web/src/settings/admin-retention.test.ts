// @vitest-environment happy-dom
// The retention tab: the day field only when the plan has one, the server-computed cutoff shown as is,
// blank saved as null and other values validated, and the save bar's unsaved-changes guard.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Routes, Route, Link } from "react-router-dom";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

type DTO = { days: number | null; maxVersions: number | null; daysAxisAvailable: boolean; daysCeiling: number | null; maxVersionsCeiling: number; deleteCutoffDays: number | null };
type MutateOpts = { onSuccess?: () => void; onError?: (e: unknown) => void };
let dto: DTO;
// A save succeeds unless a test says otherwise.
const mutate = vi.fn((_body: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
const refetch = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../data/queries", () => ({
  useRevisionRetention: () => ({ data: dto, isLoading: false, isError: false, isSuccess: true, refetch: () => refetch() }),
  useUpdateRevisionRetention: () => ({ mutate, isPending: false }),
}));
const notifyError = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { success: () => {}, error: (m: string) => notifyError(m) } }));

const { AdminRetentionTab } = await import("./AdminRetentionTab");

afterEach(() => { document.body.innerHTML = ""; mutate.mockClear(); });

function render(d: DTO): { host: HTMLElement; unmount: () => void } {
  dto = d;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(MemoryRouter, { initialEntries: ["/admin/retention"] },
      createElement(Link, { to: "/elsewhere", "data-testid": "away" } as Parameters<typeof Link>[0], "away"),
      createElement(Routes, null,
        createElement(Route, { path: "/admin/retention", element: createElement(AdminRetentionTab) }),
        createElement(Route, { path: "*", element: createElement("p", { "data-testid": "elsewhere" }, "elsewhere") }))));
  });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}
const base: DTO = { days: 60, maxVersions: null, daysAxisAvailable: true, daysCeiling: null, maxVersionsCeiling: 200, deleteCutoffDays: 90 };
const type = (el: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};
const q = <E extends HTMLElement = HTMLElement>(id: string) => document.body.querySelector<E>(`[data-testid="${id}"]`);
const clickSave = async () => {
  const btn = q<HTMLButtonElement>("retention-save");
  expect(btn, "the save bar is showing").not.toBeNull();
  await act(async () => { btn!.click(); });
};

describe("AdminRetentionTab", () => {
  // Old versions stay visible until deleted, and changing plans never restores anything.
  it("shows the server's cutoff in one sentence, with the grace period behind a disclosure", () => {
    const { unmount } = render(base);
    const line = q("retention-cutoff")?.textContent ?? "";
    expect(line).toContain('"days":60,"cutoff":90');
    expect(q("retention-cutoff-detail"), "grace detail collapsed").toBeNull();
    const more = q<HTMLButtonElement>("retention-cutoff-more")!;
    expect(more.textContent).toContain("adminRetention.cutoffMore");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    act(() => { more.click(); });
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const detail = q("retention-cutoff-detail")!;
    expect(more.getAttribute("aria-controls")).toBe(detail.id);
    expect(detail.textContent).toBe('adminRetention.cutoffVisible:{"grace":30}');
    unmount();
  });

  it("renders the same sentence on every deployment", () => {
    // The entitlements query is not mocked, so using it would throw.
    const { unmount } = render({ ...base, days: 10, deleteCutoffDays: 40 });
    act(() => { q("retention-cutoff-more")!.click(); });
    expect(q("retention-cutoff")?.textContent).toContain('adminRetention.cutoffVisible:{"grace":30}');
    unmount();
  });

  it("has the cutoff copy in every locale", () => {
    const dir = resolve(__dirname, "../i18n/locales");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const j = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as { adminRetention: Record<string, string> };
      expect(j.adminRetention.cutoffVisible, `${f} has the sentence`).toContain("{{grace}}");
      expect(j.adminRetention.cutoffMore, `${f} names the disclosure`).toBeTruthy();
    }
  });

  it("hides the day field when the plan has no day limit", () => {
    const { unmount } = render({ ...base, days: null, daysAxisAvailable: false, daysCeiling: 7, deleteCutoffDays: null });
    expect(q("retention-days")).toBeNull();
    expect(q("retention-days-unavailable")).toBeTruthy();
    unmount();
  });

  it("labels each field and links its hint", () => {
    const { unmount } = render(base);
    for (const id of ["retention-days", "retention-versions"]) {
      const input = q<HTMLInputElement>(id)!;
      const label = document.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`);
      expect(label, `${id} has a label`).not.toBeNull();
      expect(document.getElementById(input.getAttribute("aria-describedby")!), `${id} has a hint`).not.toBeNull();
    }
    unmount();
  });

  it("shows Save only after a change, and Cancel restores the loaded values", () => {
    const { unmount } = render({ ...base, maxVersions: 30 });
    expect(q("retention-save"), "no save bar on a clean form").toBeNull();
    type(q<HTMLInputElement>("retention-versions")!, "40");
    expect(q("retention-save")).not.toBeNull();
    act(() => { q("retention-cancel")!.click(); });
    expect(q<HTMLInputElement>("retention-versions")!.value).toBe("30");
    expect(q("retention-save")).toBeNull();
    unmount();
  });

  it("saves blank fields as null and numbers as numbers", async () => {
    const { unmount } = render({ ...base, days: null, maxVersions: 30, deleteCutoffDays: null });
    type(q<HTMLInputElement>("retention-versions")!, "");
    await clickSave();
    expect(mutate.mock.calls[0]![0]).toEqual({ days: null, maxVersions: null });
    expect(q("retention-save"), "form clean after save").toBeNull();
    type(q<HTMLInputElement>("retention-versions")!, "25");
    await clickSave();
    expect(mutate.mock.calls[1]![0]).toEqual({ days: null, maxVersions: 25 });
    unmount();
  });

  it("rejects values that are not positive whole numbers", async () => {
    const { unmount } = render({ ...base, days: null, deleteCutoffDays: null });
    for (const bad of ["0", "-3", "2.5"]) { // a number input turns non-numeric text into "" (blank = no restriction), so text is not a case here
      type(q<HTMLInputElement>("retention-versions")!, bad);
      await clickSave();
    }
    expect(mutate).not.toHaveBeenCalled();
    expect(q("retention-form-error")).toBeTruthy();
    expect(q("retention-save"), "edits and save bar kept").not.toBeNull();
    unmount();
  });

  // Save is a plain button (there is no form submit), so the browser does not enforce the input's `max`.
  it("rejects a value above the plan's ceiling before sending", async () => {
    const { unmount } = render({ ...base, days: null, daysCeiling: 90, deleteCutoffDays: null });
    type(q<HTMLInputElement>("retention-versions")!, "500");
    await clickSave();
    expect(mutate).not.toHaveBeenCalled();
    expect(q("retention-form-error")?.textContent).toBe('adminRetention.tooHigh:{"max":200}');
    type(q<HTMLInputElement>("retention-versions")!, "");
    type(q<HTMLInputElement>("retention-days")!, "91");
    await clickSave();
    expect(mutate).not.toHaveBeenCalled();
    expect(q("retention-form-error")?.textContent).toBe('adminRetention.tooHigh:{"max":90}');
    unmount();
  });

  // Each 400 `code` gets its own message, inline and as a toast. Plan-dependent errors refetch so the
  // hints and day field reflect the server's current state.
  const save = async (err: unknown) => {
    mutate.mockImplementationOnce((_body: unknown, opts?: MutateOpts) => opts?.onError?.(err));
    notifyError.mockClear();
    refetch.mockClear();
    const { unmount } = render({ ...base, days: null, deleteCutoffDays: null });
    type(q<HTMLInputElement>("retention-versions")!, "150");
    await clickSave();
    expect(mutate).toHaveBeenCalledTimes(1);
    const shown = q("retention-form-error")?.textContent;
    expect(q<HTMLInputElement>("retention-versions")!.value, "typed value kept").toBe("150");
    expect(q("retention-save"), "save bar kept").not.toBeNull();
    unmount();
    mutate.mockClear();
    return shown;
  };
  const cases: { name: string; body: Record<string, unknown>; shown: string; refetches: boolean }[] = [
    { name: "above_ceiling uses the server's ceiling", body: { error: "maxVersions must be at most 120", code: "above_ceiling", field: "maxVersions", ceiling: 120 }, shown: 'adminRetention.tooHigh:{"max":120}', refetches: true },
    { name: "no_days_axis says the plan has no day limit", body: { error: "the day axis is not available on this plan", code: "no_days_axis", field: "days" }, shown: "adminRetention.daysUnavailable", refetches: true },
    { name: "not_integer asks for a whole number", body: { error: "maxVersions must be a positive whole number, or null", code: "not_integer", field: "maxVersions" }, shown: "adminRetention.invalid", refetches: false },
    { name: "a 400 with no code falls back to the neutral sentence", body: { error: "maxVersions must be at most 200" }, shown: "adminRetention.refused", refetches: true },
    { name: "above_ceiling without a ceiling also falls back", body: { error: "x", code: "above_ceiling" }, shown: "adminRetention.refused", refetches: true },
  ];
  for (const c of cases) {
    it(`handles a 400 (${c.name})`, async () => {
      const { apiErrorFrom } = await import("../data/apiClient");
      const shown = await save(apiErrorFrom(400, "/admin/revision-retention", c.body));
      expect(shown).toBe(c.shown);
      expect(notifyError).toHaveBeenCalledWith(c.shown);
      expect(refetch).toHaveBeenCalledTimes(c.refetches ? 1 : 0);
    });
  }

  it("reports a non-400 failure as a failed action, not a refused value", async () => {
    const { apiErrorFrom } = await import("../data/apiClient");
    const shown = await save(apiErrorFrom(500, "/admin/revision-retention", null));
    expect(shown).toBe("toast.actionFailed");
    expect(notifyError).toHaveBeenCalledWith("toast.actionFailed");
    expect(refetch).not.toHaveBeenCalled();
  });

  it("has the too-high and refused copy in every locale", () => {
    const dir = resolve(__dirname, "../i18n/locales");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      const j = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as { adminRetention: Record<string, string> };
      expect(j.adminRetention.tooHigh, `${f} has the sentence`).toContain("{{max}}");
      expect(j.adminRetention.refused, `${f} has the refused sentence`).toBeTruthy();
      expect(j.adminRetention.refused, `${f}: refused differs from invalid`).not.toBe(j.adminRetention.invalid);
    }
  });
});

describe("AdminRetentionTab unsaved changes", () => {
  const dialog = () => q("confirm-dialog");
  const fireBeforeUnload = () => {
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };

  it("does not block navigation when nothing was edited", () => {
    const { unmount } = render(base);
    expect(fireBeforeUnload()).toBe(false);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    expect(dialog()).toBeNull();
    unmount();
  });

  it("confirms before navigating away from an edit, and staying keeps it", () => {
    const { unmount } = render(base);
    type(q<HTMLInputElement>("retention-versions")!, "12");
    expect(fireBeforeUnload(), "beforeunload prompts").toBe(true);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere"), "navigation blocked").toBeNull();
    expect(dialog()?.textContent).toContain("settingsForm.leaveMessage");
    const stay = Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === "common.cancel")!;
    act(() => { stay.click(); });
    expect(dialog()).toBeNull();
    expect(q<HTMLInputElement>("retention-versions")!.value).toBe("12");
    unmount();
  });

  it("navigates after the discard is confirmed", () => {
    const { unmount } = render(base);
    type(q<HTMLInputElement>("retention-days")!, "30");
    act(() => { q("away")!.click(); });
    act(() => { q("retention-leave-confirm")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    unmount();
  });

  it("does not block navigation after saving", async () => {
    const { unmount } = render(base);
    type(q<HTMLInputElement>("retention-versions")!, "12");
    await clickSave();
    expect(fireBeforeUnload()).toBe(false);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    unmount();
  });
});
