// The `open` auto-enrolment policy lets anyone who can sign in through a public method (Google, the
// shared platform sign-in) join and take a seat. It sits under a collapsed Advanced section, warns and
// asks for confirmation while a public method is enabled (also when that cannot be determined), and is
// expanded when already stored.
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && "doors" in o ? `${k}[${String(o.doors)}]` : k),
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

type Conn = { preset: string | null; enabled: boolean };
let stored: { policy: string; allowedGroups: string[]; policies: string[]; domains: { domain: string; verified: boolean; challengeRecord: string; challengeValue: string }[] };
let conns: { data: Conn[] | undefined; isError: boolean; isPending: boolean };
let methods: { data: unknown; isError: boolean; isPending: boolean };
const save = vi.fn();
const remove = vi.fn();
vi.mock("../data/queries", () => ({
  useEnrollment: () => ({ data: stored, isLoading: false, isError: false, refetch: vi.fn() }),
  useSetEnrollPolicy: () => ({ isPending: false, mutate: (...a: unknown[]) => save(...a) }),
  useAddEnrollDomain: () => ({ isPending: false, mutate: vi.fn() }),
  useVerifyEnrollDomain: () => ({ isPending: false, mutate: vi.fn() }),
  useRemoveEnrollDomain: () => ({ isPending: false, mutate: (...a: unknown[]) => remove(...a) }),
  useAdminConnections: () => conns,
  useLoginMethods: () => methods,
}));

const mod = await import("./AdminEnrollmentSection");
const { publicSignInDoors } = mod;

let host: HTMLDivElement;
let root: Root;
function draw(Component: () => ReturnType<typeof createElement> = mod.AdminEnrollmentSection as never) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(Component)); });
  return host;
}
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (el: Element | null) => {
  expect(el, "element to click is missing").toBeTruthy();
  act(() => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
};
const savedPolicy = () => { click(q("enroll-save")); return (save.mock.lastCall?.[0] as { policy: string }).policy; };

beforeEach(() => {
  stored = { policy: "invite_only", allowedGroups: [], policies: ["open", "domain", "groups", "invite_only"], domains: [] };
  conns = { data: [{ preset: "google", enabled: true }], isError: false, isPending: false };
  methods = { data: { methods: { "platform-oidc": { effective: false } } }, isError: false, isPending: false };
  save.mockReset();
  remove.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
});

describe("publicSignInDoors", () => {
  const m = (effective: boolean, label?: string | null) => ({ "platform-oidc": { effective, label } }) as never;
  it("names an enabled Google connection and an effective platform sign-in", () => {
    expect(publicSignInDoors([{ preset: "google", enabled: true }], m(true, "Acme Cloud"))).toEqual(["Google", "Acme Cloud"]);
    expect(publicSignInDoors([], m(true, null)), "unnamed platform sign-in is null").toEqual([null]);
  });
  it("leaves out disabled Google, Microsoft (always one Entra tenant) and custom OIDC", () => {
    expect(publicSignInDoors([
      { preset: "google", enabled: false }, { preset: "microsoft", enabled: true }, { preset: null, enabled: true },
    ], m(false))).toEqual([]);
    expect(publicSignInDoors(undefined, undefined)).toEqual([]);
  });
});

describe("the `open` policy with a public sign-in method enabled", () => {
  it("sits in a collapsed Advanced section", () => {
    draw();
    const details = q("enroll-advanced") as HTMLDetailsElement;
    expect(details.tagName).toBe("DETAILS");
    expect(details.open, "collapsed by default").toBe(false);
    expect(details.contains(q("enroll-policy-open")), "open option is inside Advanced").toBe(true);
    for (const p of ["domain", "groups", "invite_only"]) expect(details.contains(q(`enroll-policy-${p}`))).toBe(false);
  });

  it("names the public sign-in methods in a danger notice", () => {
    methods = { data: { methods: { "platform-oidc": { effective: true, label: null } } }, isError: false, isPending: false };
    draw();
    const band = q("enroll-open-warning")!;
    expect(band.getAttribute("data-notice-kind")).toBe("danger");
    expect(band.textContent).toContain("adminEnroll.openWarning[Google and adminEnroll.platformDoor]");
  });

  it("asks before selecting it", () => {
    draw();
    click(q("enroll-policy-open"));
    expect(q("confirm-dialog"), "confirmation shown").toBeTruthy();
    expect(q("confirm-message")!.textContent).toContain("adminEnroll.openConfirmBody[Google]");
    expect(savedPolicy(), "not selected until confirmed").toBe("invite_only");
  });

  it("selects it once confirmed", () => {
    draw();
    click(q("enroll-policy-open"));
    click(q("enroll-open-confirm"));
    expect(savedPolicy()).toBe("open");
  });

  it("still asks when the sign-in methods cannot be read", () => {
    conns = { data: undefined, isError: true, isPending: false };
    draw();
    expect(q("enroll-open-warning")!.textContent).toContain("adminEnroll.openWarningUnknown");
    click(q("enroll-policy-open"));
    expect(q("confirm-dialog")).toBeTruthy();
    expect(savedPolicy()).toBe("invite_only");
  });

  it("selects it directly when no public sign-in method is enabled", () => {
    conns = { data: [{ preset: "microsoft", enabled: true }], isError: false, isPending: false };
    draw();
    expect(q("enroll-open-warning")).toBeNull();
    click(q("enroll-policy-open"));
    expect(q("confirm-dialog")).toBeNull();
    expect(savedPolicy()).toBe("open");
  });

  it("is shown expanded when it is the stored policy", () => {
    stored.policy = "open";
    draw();
    expect((q("enroll-advanced") as HTMLDetailsElement).open).toBe(true);
  });

  // Two Radix radiogroups. Tab enters a group only at an item with tabIndex 0, so each needs exactly one.
  for (const current of ["invite_only", "domain", "open"]) {
    it(`keeps every option reachable by keyboard while the policy is ${current}`, () => {
      stored.policy = current;
      draw();
      const details = q("enroll-advanced") as HTMLDetailsElement;
      act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
      const groups = Array.from(document.querySelectorAll('[role="radiogroup"]'));
      expect(groups).toHaveLength(2);
      for (const g of groups) {
        const stops = Array.from(g.querySelectorAll('[role="radio"]')).filter((r) => (r as HTMLElement).tabIndex === 0);
        expect(stops, `group "${g.getAttribute("aria-label")}" has one Tab stop`).toHaveLength(1);
      }
      const all = Array.from(document.querySelectorAll('[role="radio"]')).map((r) => r.getAttribute("data-testid"));
      expect(all.sort()).toEqual(["enroll-policy-domain", "enroll-policy-groups", "enroll-policy-invite_only", "enroll-policy-open"]);
    });
  }
});
