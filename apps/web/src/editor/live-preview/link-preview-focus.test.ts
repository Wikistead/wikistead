// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { titleLinkHover, linkPreviewSource, LINK_PREVIEW_DELAY_MS } from "./title-links-deco";
import type { ExcerptFetcher } from "./link-preview-cache";

// The caret resting on an internal link opens the same card the pointer does (keyboard access), Esc
// closes it without swallowing the key, and only `/p/<id>` links are previewable.
const DOC = "Read [the guide](/p/guide-1) or [elsewhere](https://example.com) today.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const card = () => document.querySelector('[data-testid="title-link-card"]');

let view: EditorView | null = null;
afterEach(() => { view?.destroy(); view = null; document.body.innerHTML = ""; });

function mount(excerpt = vi.fn<ExcerptFetcher>(async (id: string) => ({ title: `Title of ${id}`, excerpt: "Body text", space: "Engineering" }))) {
  const parent = document.createElement("div");
  document.body.append(parent);
  view = new EditorView({
    parent,
    state: EditorState.create({ doc: DOC, extensions: [markdownExtension(), titleLinkHover(), linkPreviewSource.of({ excerpt })] }),
  });
  view.focus();
  return { view, excerpt };
}

describe("link preview on caret focus", () => {
  it("opens the card after the delay with the space, title and excerpt", async () => {
    const { view: v, excerpt } = mount();
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") } });
    await sleep(LINK_PREVIEW_DELAY_MS / 2);
    expect(card(), "not before the delay").toBeNull();
    await sleep(LINK_PREVIEW_DELAY_MS);
    expect(excerpt).toHaveBeenCalledWith("guide-1");
    const c = card();
    expect(c).not.toBeNull();
    expect(c!.querySelector('[data-testid="link-card-space"]')?.textContent).toBe("Engineering");
    expect(c!.textContent).toContain("Title of guide-1");
    expect(c!.textContent).toContain("Body text");
  });

  it("closes when the caret leaves the link, and does not refetch on the way back", async () => {
    const { view: v, excerpt } = mount();
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).not.toBeNull();
    v.dispatch({ selection: { anchor: DOC.indexOf("today") } });
    await sleep(20);
    expect(card()).toBeNull();
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).not.toBeNull();
    expect(excerpt).toHaveBeenCalledTimes(1); // per-page-id cache
  });

  it("Esc closes the card and does not consume the key (vim still sees it)", async () => {
    const { view: v } = mount();
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).not.toBeNull();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    v.contentDOM.dispatchEvent(ev);
    await sleep(20);
    expect(card()).toBeNull();
    expect(ev.defaultPrevented).toBe(false);
    // it stays closed while the caret stays on that link
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") + 1 } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).toBeNull();
  });

  it("does not preview an external link", async () => {
    const { view: v, excerpt } = mount();
    v.dispatch({ selection: { anchor: DOC.indexOf("elsewhere") } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).toBeNull();
    expect(excerpt).not.toHaveBeenCalled();
  });

  it("shows no card for a page the viewer cannot see", async () => {
    const { view: v } = mount(vi.fn(async () => null));
    v.dispatch({ selection: { anchor: DOC.indexOf("guide") } });
    await sleep(LINK_PREVIEW_DELAY_MS + 100);
    expect(card()).toBeNull();
  });
});
