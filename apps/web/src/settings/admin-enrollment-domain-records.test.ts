// Auto-enrolment email domains show their DNS TXT record like custom domains do, and removal asks for
// confirmation since re-adding issues a new challenge.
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

describe("removing a verified email domain", () => {
  beforeEach(() => {
    stored.policy = "domain";
    stored.domains = [{ domain: "corp.example.com", verified: true, challengeRecord: "_wikistead-challenge.corp.example.com", challengeValue: "tok" }];
  });

  it("confirms first, then removes that domain", () => {
    draw();
    click(q("enroll-domain-remove"));
    expect(remove, "not removed on the first click").not.toHaveBeenCalled();
    expect(q("confirm-message")!.textContent).toBe("adminEnroll.removeDomainBody");
    click(q("enroll-domain-remove-confirm"));
    expect(remove).toHaveBeenCalledWith("corp.example.com", expect.anything());
  });

  it("paints the trigger red at rest", () => {
    draw();
    expect(q("enroll-domain-remove")!.className).toContain("text-destructive");
  });
});

describe("pending email domain record", () => {
  it("labels type, host and value, and copies host and value separately", () => {
    stored.policy = "domain";
    stored.domains = [{ domain: "corp.example.com", verified: false, challengeRecord: "_wikistead-challenge.corp.example.com", challengeValue: "tok123" }];
    draw();
    expect(q("enroll-domain-challenge-type")!.textContent).toBe("adminDomains.dnsType");
    expect(q("enroll-domain-challenge-host")!.textContent).toBe("_wikistead-challenge.corp.example.com");
    expect(q("enroll-domain-challenge-value")!.textContent).toBe("tok123");
    for (const k of ["type", "host", "value"]) expect(q(`enroll-domain-challenge-${k}-label`)).toBeTruthy();
    expect(q("enroll-domain-challenge-host-copy")).toBeTruthy();
    expect(q("enroll-domain-challenge-value-copy")).toBeTruthy();
    expect(q("enroll-domain-challenge-type-copy"), "the type is picked from a dropdown, not pasted").toBeNull();
    expect(q("enroll-domain-status")!.textContent).toBe("adminDomains.pending");
  });
});
