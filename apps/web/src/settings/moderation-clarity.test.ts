// Moderation settings: the pane heading, the mass-delete guard entered as a percentage
// (stored as shrink ratio 1 - X/100), guest rate limits, and the space tab's two sections.
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { percentTextToRatio, ratioToPercentText } from "./moderation-percent";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${JSON.stringify(o)}` : k),
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../notifications/feedLabels", () => ({ eventLabel: () => "event" }));

const state = {
  filter: { shrinkRatio: 0.25 as number | null, bannedWords: ["spam"] },
  limits: { publishPerLink: 30, publishPerSession: null, searchPerLink: null, searchPerSession: null, createPagePerLink: null, createPagePerSession: 3, attachPerLink: 8, attachPerSession: null, connectPerLink: null, connectPerSession: 20, attachMaxBytes: 1234567 } as Record<string, number | null>,
  queue: [] as unknown[],
  space: undefined as unknown,
};
const filterSave = vi.fn();
const limitsSave = vi.fn();
const spaceSave = vi.fn();
vi.mock("../data/queries", () => ({
  useAbuseFilterConfig: () => ({ data: state.filter, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdateAbuseFilterConfig: () => ({ isPending: false, mutateAsync: (v: unknown) => { filterSave(v); return Promise.resolve(v); } }),
  useGuestLimits: () => ({ data: { limits: state.limits, windowSeconds: 60 }, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdateGuestLimits: () => ({ isPending: false, mutateAsync: (v: unknown) => { limitsSave(v); return Promise.resolve(undefined); } }),
  useSpaceAbuseFilterConfig: () => ({ data: state.space, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdateSpaceAbuseFilterConfig: () => ({ isPending: false, mutateAsync: (v: unknown) => { spaceSave(v); return Promise.resolve(v); } }),
}));
// The shared review queue is stubbed because it has its own tests in review/review-queue.test.ts.
vi.mock("../review/useReviewQueue", () => ({
  useReviewQueue: () => ({ data: state.queue, isLoading: false, isError: false, error: null, refetch: vi.fn() }),
}));
vi.mock("../review/ReviewQueue", () => ({
  ReviewQueue: ({ spaceId }: { spaceId?: string }) => createElement("div", { "data-testid": "review-queue-stub", "data-space": spaceId }),
}));

const { AdminModerationTab } = await import("./AdminModerationTab");
const { SpaceModerationTab } = await import("./SpaceModerationTab");

let host: HTMLDivElement;
let root: Root;
function draw(el: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(el); });
  return host;
}
const drawAdmin = () => draw(createElement(MemoryRouter, null, createElement(AdminModerationTab)));
const drawSpace = () => draw(createElement(MemoryRouter, { initialEntries: ["/spaces/s1/settings/moderation"] },
  createElement(Routes, null, createElement(Route, { path: "/spaces/:spaceId/settings/moderation", element: createElement(SpaceModerationTab) }))));
beforeEach(() => { filterSave.mockReset(); limitsSave.mockReset(); spaceSave.mockReset(); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  act(() => { el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function click(el: Element | null) {
  expect(el).toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}
const $ = <T extends Element = HTMLElement>(el: Element, id: string) => el.querySelector<T>(`[data-testid="${id}"]`);

describe("Mass-delete guard percentage", () => {
  it("maps the share a publish may remove to the stored shrink ratio and back", () => {
    expect(percentTextToRatio("80")).toBe(0.2);
    expect(percentTextToRatio("75")).toBe(0.25);
    expect(percentTextToRatio("33.3")).toBe(0.667);
    expect(percentTextToRatio("")).toBeNull();
    expect(percentTextToRatio("  ")).toBeNull();
    for (const bad of ["100", "-5", "-0.5", "150", "abc"]) expect(percentTextToRatio(bad), bad).toBeUndefined();
    // 0% is the strictest setting: stored ratio 1, refusing any shortening
    expect(percentTextToRatio("0")).toBe(1);
    expect(ratioToPercentText(1)).toBe("0");
    expect(ratioToPercentText(0.2)).toBe("80");
    expect(ratioToPercentText(0.25)).toBe("75");
    expect(ratioToPercentText(null)).toBe("");
    for (const r of [0.05, 0.2, 0.333, 0.5, 0.95, 1]) expect(percentTextToRatio(ratioToPercentText(r)), String(r)).toBe(r);
  });
});

describe("Moderation copy", () => {
  it("uses the tab name as the pane heading in every locale", () => {
    const dir = resolve(import.meta.dirname, "../i18n/locales");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(12);
    for (const f of files) {
      const d = JSON.parse(readFileSync(resolve(dir, f), "utf8"));
      expect(d.adminModeration.title, f).toBe(d.adminNav.moderation);
    }
  });
});

describe("AdminModerationTab", () => {
  it("heads the pane with adminModeration.title and opens with the purpose statement", () => {
    const el = drawAdmin();
    const pane = $(el, "admin-moderation")!;
    expect(pane.textContent).toContain("adminModeration.title");
    expect(pane.textContent).toContain("adminModeration.body");
    expect(pane.querySelectorAll("section[data-settings-section]").length).toBe(2);
  });

  it("shows a stored ratio as a percentage and saves a percentage as the same stored ratio", async () => {
    const el = drawAdmin();
    const pct = $<HTMLInputElement>(el, "abuse-shrink-percent")!;
    expect(pct.value).toBe("75"); // stored 0.25
    typeInto(pct, "80");
    expect(el.textContent).toContain('adminModeration.shrinkHintOn|{"percent":"80"}');
    await click($(el, "abuse-save"));
    expect(filterSave).toHaveBeenCalledWith({ shrinkRatio: 0.2, bannedWords: ["spam"] });
  });

  it("loads a stored ratio of 1 as 0% and keeps it on an unrelated save", async () => {
    const prev = state.filter;
    state.filter = { shrinkRatio: 1, bannedWords: ["spam"] };
    try {
      const el = drawAdmin();
      const pct = $<HTMLInputElement>(el, "abuse-shrink-percent")!;
      expect(pct.value).toBe("0");
      expect(pct.getAttribute("aria-invalid"), "not marked invalid").toBeNull();
      expect(el.textContent).toContain("adminModeration.shrinkHintAny");
      expect(el.textContent).not.toContain("adminModeration.percentInvalid");
      typeInto($<HTMLTextAreaElement>(el, "abuse-banned-words")!, "spam\nscam");
      await click($(el, "abuse-save"));
      expect(filterSave).toHaveBeenCalledWith({ shrinkRatio: 1, bannedWords: ["spam", "scam"] });
    } finally {
      state.filter = prev;
    }
  });

  it("rejects an out-of-range percentage with an error", async () => {
    const el = drawAdmin();
    const pct = $<HTMLInputElement>(el, "abuse-shrink-percent")!;
    typeInto(pct, "100");
    expect(pct.getAttribute("aria-invalid")).toBe("true");
    expect(el.textContent).toContain("adminModeration.percentInvalid");
    await click($(el, "abuse-save"));
    expect(filterSave).not.toHaveBeenCalled();
  });

  it("loads guest limits, treats blank as unlimited, and saves whole numbers", async () => {
    const el = drawAdmin();
    expect(el.textContent).toContain('adminModeration.guestBody|{"seconds":60}');
    expect($<HTMLInputElement>(el, "guest-limit-publishPerLink")!.value).toBe("30");
    expect($<HTMLInputElement>(el, "guest-limit-searchPerLink")!.value).toBe("");
    expect($<HTMLInputElement>(el, "guest-limit-searchPerLink")!.placeholder).toBe("adminModeration.unlimited");

    typeInto($<HTMLInputElement>(el, "guest-limit-searchPerSession")!, "0");
    expect(el.textContent).toContain("adminModeration.limitInvalid");
    await click($(el, "guest-limits-save"));
    expect(limitsSave, "zero cap not sent").not.toHaveBeenCalled();

    typeInto($<HTMLInputElement>(el, "guest-limit-searchPerSession")!, "12");
    typeInto($<HTMLInputElement>(el, "guest-limit-publishPerLink")!, "");
    await click($(el, "guest-limits-save"));
    expect(limitsSave).toHaveBeenCalledWith({
      publishPerLink: null, publishPerSession: null, searchPerLink: null, searchPerSession: 12,
      createPagePerLink: null, createPagePerSession: 3,
      attachPerLink: 8, attachPerSession: null, connectPerLink: null, connectPerSession: 20,
      attachMaxBytes: 1234567, // untouched, so the stored bytes go back as they were without rounding through MB
    });
  });

  it("shows connect and attachment guest limits, with size in MB", async () => {
    const el = drawAdmin();
    expect($<HTMLInputElement>(el, "guest-limit-attachPerLink")!.value).toBe("8");
    expect($<HTMLInputElement>(el, "guest-limit-connectPerSession")!.value).toBe("20");
    expect($<HTMLInputElement>(el, "guest-limit-attachMaxBytes")!.value).toBe("1.18"); // 1234567 B
    const size = $<HTMLInputElement>(el, "guest-limit-attachMaxBytes")!;
    typeInto(size, "-1");
    expect(size.getAttribute("aria-invalid")).toBe("true");
    await click($(el, "guest-limits-save"));
    expect(limitsSave).not.toHaveBeenCalled();
    typeInto(size, "25");
    typeInto($<HTMLInputElement>(el, "guest-limit-connectPerLink")!, "100");
    await click($(el, "guest-limits-save"));
    expect(limitsSave).toHaveBeenCalledWith(expect.objectContaining({ attachMaxBytes: 25 * 1024 * 1024, connectPerLink: 100, connectPerSession: 20 }));
  });
});

describe("SpaceModerationTab", () => {
  const space = (hasEditShareLink: boolean | undefined) => ({
    space: { shrinkRatio: null, bannedWords: null },
    tenantFloor: { shrinkRatio: 0.2, bannedWords: ["a", "b"] },
    effective: { shrinkRatio: 0.2, bannedWords: ["a", "b"] },
    ...(hasEditShareLink === undefined ? {} : { hasEditShareLink }),
  });

  it("has review queue and extra rules sections with headings", () => {
    state.space = space(true);
    const el = drawSpace();
    const sections = Array.from(el.querySelectorAll("section[data-settings-section]"));
    expect(sections.map((s) => s.querySelector("h2,h3,h4")?.textContent)).toEqual(["spaceModeration.queueTitle", "spaceModeration.abuseTitle"]);
    expect($(el, "review-queue-stub")!.getAttribute("data-space"), "queue scoped to this space").toBe("s1");
    expect($(el, "space-abuse-floor")!.textContent).toContain('"ratio":"spaceModeration.percentValue|{\\"percent\\":80}"');
  });

  it("notes when the space has no edit-enabled share link", () => {
    state.space = space(false);
    let el = drawSpace();
    expect($(el, "moderation-no-edit-link")?.textContent).toBe("spaceModeration.noEditLink");
    act(() => root.unmount()); host.remove();

    state.space = space(true);
    el = drawSpace();
    expect($(el, "moderation-no-edit-link")).toBeNull();
    act(() => root.unmount()); host.remove();

    state.space = space(undefined); // unknown (an older server), so say nothing instead of guessing
    el = drawSpace();
    expect($(el, "moderation-no-edit-link")).toBeNull();
  });

  it("loads a space ratio of 1 as 0% and keeps it on a word save", async () => {
    state.space = {
      space: { shrinkRatio: 1, bannedWords: null },
      tenantFloor: { shrinkRatio: 1, bannedWords: [] },
      effective: { shrinkRatio: 1, bannedWords: [] },
      hasEditShareLink: true,
    };
    const el = drawSpace();
    const pct = $<HTMLInputElement>(el, "space-abuse-shrink-percent")!;
    expect(pct.value).toBe("0");
    expect(pct.getAttribute("aria-invalid")).toBeNull();
    expect($(el, "space-abuse-floor")!.textContent).toContain("spaceModeration.percentAny");
    typeInto($<HTMLTextAreaElement>(el, "space-abuse-words")!, "banana");
    await click($(el, "space-abuse-save"));
    expect(spaceSave).toHaveBeenCalledWith({ shrinkRatio: 1, bannedWords: ["banana"] });
  });

  it("saves the space layer's percentage as the stored ratio", async () => {
    state.space = space(true);
    const el = drawSpace();
    typeInto($<HTMLInputElement>(el, "space-abuse-shrink-percent")!, "50");
    await click($(el, "space-abuse-save"));
    expect(spaceSave).toHaveBeenCalledWith({ shrinkRatio: 0.5, bannedWords: null });
  });
});
