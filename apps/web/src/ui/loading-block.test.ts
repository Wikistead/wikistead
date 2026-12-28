// @vitest-environment happy-dom
// The shared loading state: nothing for a fast load, the sentence only for a long wait, a held height
// for content drawn before, and nothing in print or in motion for readers who ask for less.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SKELETON_DELAY_MS, SKELETON_LABEL_MS, loadingBlock, showLoading, clearLoading, imageLoading, coverFrame,
  stripLoading, rememberSize, recallSize, resetSizesForTests,
} from "./loading-block";

beforeEach(() => { vi.useFakeTimers(); resetSizesForTests(); document.body.replaceChildren(); });
afterEach(() => { vi.useRealTimers(); });

const failure = { sentence: "Image: could not be shown", retry: { label: "Retry", run: () => {} } };
const host = () => document.body.appendChild(document.createElement("div"));

describe("loadingBlock", () => {
  it("appears after the delay and says what is loading only once the wait is long", () => {
    const el = loadingBlock({ shape: "diagram", label: "Mermaid diagram: loading…" });
    expect(el.getAttribute("role")).toBe("status");
    expect(el.getAttribute("aria-busy")).toBe("true");
    expect(el.getAttribute("data-state")).toBe("pending");
    expect(el.textContent).toBe("");
    vi.advanceTimersByTime(SKELETON_DELAY_MS - 1);
    expect(el.getAttribute("data-state")).toBe("pending");
    vi.advanceTimersByTime(1);
    expect(el.getAttribute("data-state")).toBe("shown");
    vi.advanceTimersByTime(SKELETON_LABEL_MS - SKELETON_DELAY_MS);
    expect(el.getAttribute("data-state")).toBe("long");
    expect(el.textContent).toBe("Mermaid diagram: loading…");
    expect(el.querySelectorAll("rect").length).toBeGreaterThan(2);
  });

  it("holds the sentence's line from the start, so its arrival moves nothing", () => {
    const el = loadingBlock({ shape: "diagram", label: "x" });
    // Present before the sentence is, with the same children afterwards. Its height is fixed in the
    // stylesheet (loading-block.repo.test.ts).
    const before = el.querySelector(".wks-loading-label");
    expect(before).not.toBeNull();
    vi.advanceTimersByTime(SKELETON_LABEL_MS);
    expect(el.querySelector(".wks-loading-label")).toBe(before);
  });

  it("holds the height it is given", () => {
    expect(loadingBlock({ shape: "rect", label: "x", height: 212.4 }).style.height).toBe("212px");
    expect(loadingBlock({ shape: "rect", label: "x" }).style.height).toBe("");
  });

  it("marks its container while loading and leaves nothing behind", () => {
    const c = host();
    showLoading(c, { shape: "rows", label: "x" });
    expect(c.getAttribute("data-wks-placeholder")).toBe("loading");
    clearLoading(c);
    expect(c.hasAttribute("data-wks-placeholder")).toBe(false);
    expect(c.childElementCount).toBe(0);
  });

  it("turns into its sentence in a serialized copy", () => {
    const c = host();
    showLoading(c, { shape: "diagram", label: "Mermaid diagram: loading…" });
    const img = c.appendChild(document.createElement("img"));
    imageLoading(img, { key: "k", label: "Image: loading…", sibling: true, failure });
    stripLoading(c);
    expect(c.querySelector(".wks-loading")).toBeNull();
    expect(c.textContent).toBe("Mermaid diagram: loading…");
    expect(img.classList.contains("wks-loading-target")).toBe(false);
    expect(img.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("images", () => {
  it("stands in until the bytes arrive, then remembers the size", () => {
    const img = host().appendChild(document.createElement("img"));
    imageLoading(img, { key: "img:1", label: "Image: loading…", sibling: true, failure });
    expect(img.previousElementSibling!.classList.contains("wks-loading")).toBe(true);
    expect(img.classList.contains("wks-loading-target")).toBe(true);
    Object.defineProperty(img, "offsetWidth", { value: 320 });
    Object.defineProperty(img, "offsetHeight", { value: 180 });
    img.dispatchEvent(new Event("load"));
    expect(document.querySelector(".wks-loading")).toBeNull();
    expect(img.classList.contains("wks-loading-target")).toBe(false);
    expect(recallSize("img:1")).toEqual({ width: 320, height: 180 });

    const again = host().appendChild(document.createElement("img"));
    imageLoading(again, { key: "img:1", label: "x", sibling: true, failure });
    expect((again.previousElementSibling as HTMLElement).style.height).toBe("180px");
  });

  it("says so and retries when the source never arrives", () => {
    const run = vi.fn();
    const img = host().appendChild(document.createElement("img"));
    imageLoading(img, { key: "img:2", label: "x", sibling: true, failure: { sentence: "could not be shown", retry: { label: "Retry", run } } }).failed();
    expect(document.querySelector(".wks-loading")).toBeNull();
    expect(img.previousElementSibling!.textContent).toContain("could not be shown");
    document.querySelector<HTMLButtonElement>(".wks-failed-retry")!.click();
    expect(run).toHaveBeenCalledOnce();
    expect(document.querySelector(".wks-failed")).toBeNull();
    expect(document.querySelector(".wks-loading")).not.toBeNull();
  });

  it("paints an inline thumbnail itself, after the delay only", () => {
    const img = host().appendChild(document.createElement("img"));
    const l = imageLoading(img, { key: "img:3", label: "x", sibling: false, failure });
    expect(img.parentElement!.childElementCount).toBe(1);
    expect(img.classList.contains("wks-loading-media")).toBe(false);
    vi.advanceTimersByTime(SKELETON_DELAY_MS);
    expect(img.classList.contains("wks-loading-media")).toBe(true);
    l.failed();
    expect(img.classList.contains("wks-loading-media")).toBe(false);
  });
});

describe("frames", () => {
  it("covers a frame that is slow and uncovers it on load", () => {
    const frame = document.createElement("iframe");
    coverFrame(frame, "Embed: loading…");
    const parent = host();
    parent.appendChild(frame);
    expect(parent.querySelector(".wks-loading")).toBeNull();
    vi.advanceTimersByTime(SKELETON_DELAY_MS);
    expect(parent.querySelector(".wks-loading-cover")).not.toBeNull();
    frame.dispatchEvent(new Event("load"));
    expect(parent.querySelector(".wks-loading")).toBeNull();
  });

  it("draws nothing for a frame that loads at once", () => {
    const frame = host().appendChild(document.createElement("iframe"));
    coverFrame(frame, "x");
    frame.dispatchEvent(new Event("load"));
    vi.advanceTimersByTime(SKELETON_LABEL_MS);
    expect(document.querySelector(".wks-loading")).toBeNull();
  });
});

it("remembers a bounded number of sizes and ignores empty ones", () => {
  rememberSize("zero", { width: 10, height: 0 });
  expect(recallSize("zero")).toBeUndefined();
  for (let i = 0; i < 201; i++) rememberSize(`k${i}`, { width: 1, height: 1 });
  expect(recallSize("k0")).toBeUndefined();
  expect(recallSize("k200")).toBeDefined();
});
