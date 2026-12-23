// @vitest-environment happy-dom
// Audit table rows show the actor's name and email beside the raw principal and a sentence above the
// raw action code. Also covers the filters, filtered export and paging across filter changes.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";

const ROWS = [
  { seq: 3, at: "2026-03-03T10:00:00.000Z", actor: "user:af-alice", action: "member.added", target: "user:af-bob", actorProfile: { name: "Alice Example", email: "alice@af.test" } },
  { seq: 2, at: "2026-03-02T10:00:00.000Z", actor: "scim", action: "member.suspended", target: "user:af-carol" },
  { seq: 1, at: "2026-03-01T10:00:00.000Z", actor: "user:af-dan", action: "brand.new_code", target: "" },
];
const filters: unknown[] = [];
const ok: { data: unknown[]; error: null; isPending: false; isLoading: false; isError: false; isPlaceholderData?: boolean; refetch: () => void } = { data: ROWS, error: null, isPending: false, isLoading: false, isError: false, refetch: vi.fn() };
const idle = { mutate: vi.fn(), isPending: false };

vi.mock("../data/queries", () => ({
  useAuditLog: (_before: unknown, _enabled: unknown, filter: unknown) => { filters.push(filter); return ok; },
  useAuditVerify: () => idle,
}));
// Resolves dotted keys against en.json and honours defaultValue.
const lookup = (k: string): unknown => k.split(".").reduce<unknown>((o, p) => (o && typeof o === "object" ? (o as Record<string, unknown>)[p] : undefined), en);
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: { defaultValue?: string }) => (typeof lookup(k) === "string" ? lookup(k) : o?.defaultValue ?? k),
    i18n: { language: "en" },
  }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ sub: "u1", token: "tok", role: "admin", tenant: { plan: "team" } }) }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], error: null, isLoading: false }), useMutation: () => idle, useQueryClient: () => ({}) }));

const { AdminAuditTab } = await import("./AdminAuditTab");

let host: HTMLDivElement;
let root: Root;
afterEach(() => { act(() => root?.unmount()); host?.remove(); filters.length = 0; ok.data = ROWS; ok.isPlaceholderData = undefined; vi.unstubAllGlobals(); });

function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminAuditTab)); });
  return host;
}
const all = (sel: string) => Array.from(host.querySelectorAll(sel)).map((e) => e.textContent);

describe("audit rows", () => {
  it("show the actor's name and email next to the raw principal", () => {
    render();
    const [alice, scim] = Array.from(host.querySelectorAll('[data-testid="audit-actor"]'));
    expect(alice!.querySelector('[data-testid="audit-actor-name"]')!.textContent).toBe("Alice Example");
    expect(alice!.querySelector('[data-testid="audit-actor-email"]')!.textContent).toBe("alice@af.test");
    expect(alice!.querySelector('[data-testid="audit-actor-raw"]')!.textContent).toBe("af-alice");
    // Without a profile only the raw principal is shown.
    expect(scim!.querySelector('[data-testid="audit-actor-name"]')).toBeNull();
    expect(scim!.querySelector('[data-testid="audit-actor-raw"]')!.textContent).toBe("scim");
  });

  it("shows the action as a sentence above its code and leaves unknown codes as they are", () => {
    render();
    expect(all('[data-testid="audit-action-sentence"]')).toEqual(["Added a member", "Suspended a member", "brand.new_code"]);
    expect(all('[data-testid="audit-action-code"]')).toEqual(["member.added", "member.suspended", "brand.new_code"]);
  });
});

describe("audit filters", () => {
  it("apply to the query, and the export button says it exports the filtered set", () => {
    render();
    expect(host.querySelector('[data-testid="audit-export"]')!.textContent).toBe(en.adminAudit.export);
    expect(host.querySelector('[data-testid="audit-export-filtered-note"]')).toBeNull();

    const actor = host.querySelector('[data-testid="audit-filter-actor"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(actor, "alice@af.test");
      actor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { (host.querySelector('[data-testid="audit-filter-apply"]') as HTMLButtonElement).click(); });

    expect(filters[filters.length - 1]).toEqual({ actor: "alice@af.test" });
    expect(host.querySelector('[data-testid="audit-export"]')!.textContent).toBe(en.adminAudit.exportFiltered);
    expect(host.querySelector('[data-testid="audit-export-filtered-note"]')!.textContent).toBe(en.adminAudit.exportFilteredNote);

    act(() => { (host.querySelector('[data-testid="audit-filter-clear"]') as HTMLButtonElement).click(); });
    expect(filters[filters.length - 1]).toEqual({});
    expect(host.querySelector('[data-testid="audit-export"]')!.textContent).toBe(en.adminAudit.export);
  });
});

describe("paging across filter changes", () => {
  const fullPage = Array.from({ length: 50 }, (_, i) => ({ seq: 1000 - i, at: "2026-03-01T00:00:00.000Z", actor: "scim", action: "member.added", target: `user:p${i}` }));
  const submit = () => act(() => { (host.querySelector('[data-testid="audit-filter-apply"]') as HTMLButtonElement).click(); });
  const setActor = (v: string) => act(() => {
    const el = host.querySelector('[data-testid="audit-filter-actor"]') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("hides load more while placeholder rows are shown", () => {
    ok.data = fullPage;
    render();
    expect(host.querySelector('[data-testid="audit-load-more"]'), "a full page offers more").not.toBeNull();
    ok.isPlaceholderData = true;
    setActor("x@y.test"); // re-render with the placeholder flag set
    expect(host.querySelector('[data-testid="audit-load-more"]'), "no load more on placeholder rows").toBeNull();
  });

  it("drops a page requested under the previous filter", async () => {
    ok.data = fullPage;
    let resolveFetch!: (v: unknown) => void;
    const fetchMock = vi.fn(() => new Promise((r) => { resolveFetch = r; }));
    vi.stubGlobal("fetch", fetchMock);
    render();
    act(() => { (host.querySelector('[data-testid="audit-load-more"]') as HTMLButtonElement).click(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setActor("x@y.test");
    submit(); // new generation
    const older = Array.from({ length: 50 }, (_, i) => ({ seq: 900 - i, at: "2026-02-01T00:00:00.000Z", actor: "scim", action: "member.removed", target: `user:o${i}` }));
    await act(async () => { resolveFetch({ json: async () => older }); for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(host.querySelectorAll('[data-testid="audit-row"]').length, "the old filter's second page was not appended").toBe(50);
  });
});
