// @vitest-environment happy-dom
// Orphaned-draft handoff: the new owner is picked from a member search. A claimed draft stays listed
// until reassigned (claiming makes it no longer an orphan on the server). On the members page the
// section loads nothing until opened.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, v?: Record<string, unknown>) => (v && "count" in v ? `${k}:${v.count}` : k), i18n: { language: "en" } }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

type Draft = { id: string; title: string; createdAt: string };
let serverList: Draft[] = [];
const listEnabled: boolean[] = [];
const claimMutate = vi.fn();
const reassignMutate = vi.fn();
vi.mock("../data/queries", () => ({
  useOrphanDrafts: (enabled = true) => {
    listEnabled.push(enabled);
    return enabled
      ? { data: serverList, isLoading: false, isError: false, refetch: vi.fn() }
      : { data: undefined, isLoading: false, isError: false, refetch: vi.fn() };
  },
  // The real hook refetches on success, and tests simulate that by editing `serverList`.
  useClaimOrphanDraft: () => ({ isPending: false, mutate: claimMutate }),
  useReassignOrphanDraft: () => ({ isPending: false, mutate: reassignMutate }),
}));
const listMembersMock = vi.fn(async (_t: string, _o: { q?: string }) => ({
  members: [
    { sub: "sub-ada", displayName: "Ada Lovelace", email: "ada@x.test", deactivatedAt: null },
    { sub: "sub-gone", displayName: "Ada Suspended", email: "ada2@x.test", deactivatedAt: "2026-01-01T00:00:00Z" },
  ],
  nextCursor: null,
}));
vi.mock("../data/membersApi", () => ({ listMembers: listMembersMock }));

const { OrphanDraftsSection, AdminOrphanDraftsTab } = await import("./AdminOrphanDraftsTab");

const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
let host: HTMLDivElement | null = null;
let root: Root | null = null;
async function render(el: Parameters<typeof createElement>[0]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host!); root.render(createElement(el)); });
  return host;
}
const rerender = async (el: Parameters<typeof createElement>[0]) => { await act(async () => { root!.render(createElement(el)); }); };

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.useRealTimers();
  claimMutate.mockReset();
  reassignMutate.mockReset();
  listMembersMock.mockClear();
  serverList = [];
  listEnabled.length = 0;
});

const DRAFT: Draft = { id: "p1", title: "Q3 plan", createdAt: "2026-09-01T00:00:00Z" };

const openSection = async (el: HTMLElement) => {
  await act(async () => { (el.querySelector('[data-testid="members-orphans-toggle"]') as HTMLButtonElement).click(); });
};

describe("Members page orphaned drafts section", () => {
  it("starts closed with no count and loads only when opened", async () => {
    serverList = [DRAFT];
    const el = await render(OrphanDraftsSection);
    expect(listEnabled.length, "list hook mounted").toBeGreaterThan(0);
    expect(listEnabled.every((e) => e === false), "list hook disabled").toBe(true);
    expect(el.querySelector('[data-testid="admin-orphan-row"]')).toBeNull();
    expect(el.textContent).not.toContain("Q3 plan");
    expect(el.querySelector('[data-testid="members-orphans-toggle"]')?.textContent).toBe("adminOrphans.showList");
    expect(el.querySelector('[data-testid="members-orphans"]')?.textContent, "no count when closed").not.toMatch(/\d/);
    await openSection(el);
    expect(listEnabled[listEnabled.length - 1]).toBe(true);
    expect(el.querySelectorAll('[data-testid="admin-orphan-row"]').length).toBe(1);
  });

  it("opens a draft already claimed by this admin on the owner picker", async () => {
    serverList = [{ ...DRAFT, claimed: true } as Draft];
    const el = await render(OrphanDraftsSection);
    await openSection(el);
    expect(el.querySelector('[data-testid="admin-orphan-claim"]'), "no claim button").toBeNull();
    expect(el.querySelector('[data-testid="admin-orphan-owner-input"]')).not.toBeNull();
  });
});

describe("Orphaned draft handoff", () => {
  it("keeps a claimed draft listed and hands it to the picked member", async () => {
    serverList = [DRAFT];
    const el = await render(OrphanDraftsSection);
    await openSection(el);

    claimMutate.mockImplementation((_id: string, opts: { onSuccess: () => void }) => {
      serverList = []; // the moment between the claim and the refetch that lists it back as claimed
      opts.onSuccess();
    });
    await act(async () => { (el.querySelector('[data-testid="admin-orphan-claim"]') as HTMLButtonElement).click(); });
    await rerender(OrphanDraftsSection);
    expect(el.querySelectorAll('[data-testid="admin-orphan-row"]').length, "claimed row still listed").toBe(1);

    vi.useFakeTimers();
    const input = el.querySelector('[data-testid="admin-orphan-owner-input"]') as HTMLInputElement;
    await act(async () => { setValue.call(input, "Ada"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(300); });
    vi.useRealTimers();
    await act(async () => { await Promise.resolve(); });
    expect(listMembersMock).toHaveBeenCalledWith("tok", { q: "Ada" });
    const options = Array.from(el.querySelectorAll('[data-testid="admin-orphan-owner-candidate"]'));
    expect(options.map((o) => o.textContent), "suspended members excluded").toEqual(["Ada Lovelace"]);

    const reassign = el.querySelector('[data-testid="admin-orphan-reassign"]') as HTMLButtonElement;
    expect(reassign.disabled, "disabled until a member is picked").toBe(true);
    await act(async () => { (options[0] as HTMLButtonElement).click(); });
    expect(reassign.disabled).toBe(false);

    reassignMutate.mockImplementation((_a: unknown, opts: { onSuccess: () => void }) => opts.onSuccess());
    await act(async () => { reassign.click(); });
    expect(reassignMutate.mock.calls[0]![0], "sends the picked member's sub").toEqual({ pageId: "p1", to: "sub-ada" });
    expect(el.querySelectorAll('[data-testid="admin-orphan-row"]').length, "row removed after handoff").toBe(0);
  });
});

describe("Standalone orphaned drafts route", () => {
  it("shows an empty state when there are no drafts", async () => {
    serverList = [];
    const el = await render(AdminOrphanDraftsTab);
    expect(el.querySelector('[data-testid="admin-orphans-empty"]')).not.toBeNull();
  });
});
