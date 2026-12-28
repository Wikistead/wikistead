// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contextMenu, cutSelection, pasteFromClipboard } from "./context-menu";
import type { ImageUploader } from "./commands";

function clipboardItem(entries: Record<string, Blob>): ClipboardItem {
  return {
    types: Object.keys(entries),
    getType: async (type: string) => entries[type]!,
    presentationStyle: "unspecified",
  } as ClipboardItem;
}

function setClipboard(items: ClipboardItem[], plain = ""): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { read: vi.fn().mockResolvedValue(items), readText: vi.fn().mockResolvedValue(plain) },
  });
}

function editor(uploadImage?: ImageUploader): EditorView {
  return new EditorView({
    parent: document.body.appendChild(document.createElement("div")),
    state: EditorState.create({ extensions: [contextMenu({ uploadImage })] }),
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("context-menu image paste", () => {
  it("uploads an image-only clipboard through the editor uploader", async () => {
    setClipboard([clipboardItem({ "image/png": new Blob(["png"], { type: "image/png" }) })]);
    const upload = vi.fn<ImageUploader>().mockResolvedValue({ ref: "wks-attachment:a1", alt: "shot" });
    const view = editor(upload);

    await pasteFromClipboard(view);

    expect(upload).toHaveBeenCalledOnce();
    const file = upload.mock.calls[0]![0];
    expect(file).toBeInstanceOf(File);
    expect(file.type).toBe("image/png");
    expect(view.state.doc.toString()).toBe("![shot](wks-attachment:a1)");
    view.destroy();
  });

  it("keeps multiple images in clipboard order and does not also insert accompanying text", async () => {
    setClipboard([
      clipboardItem({ "image/png": new Blob(["one"], { type: "image/png" }), "text/plain": new Blob(["ignored"], { type: "text/plain" }) }),
      clipboardItem({ "image/jpeg": new Blob(["two"], { type: "image/jpeg" }) }),
    ]);
    const upload = vi.fn<ImageUploader>()
      .mockResolvedValueOnce({ ref: "wks-attachment:1", alt: "one" })
      .mockResolvedValueOnce({ ref: "wks-attachment:2", alt: "two" });
    const view = editor(upload);

    await pasteFromClipboard(view);

    expect(upload.mock.calls.map(([file]) => file.type)).toEqual(["image/png", "image/jpeg"]);
    expect(view.state.doc.toString()).toBe("![one](wks-attachment:1)\n![two](wks-attachment:2)");
    view.destroy();
  });

  it("keeps text-only paste unchanged", async () => {
    setClipboard([clipboardItem({ "text/plain": new Blob(["plain text"], { type: "text/plain" }) })]);
    const view = editor(vi.fn<ImageUploader>());

    await pasteFromClipboard(view);

    expect(view.state.doc.toString()).toBe("plain text");
    view.destroy();
  });

  it("does nothing for an image when the surface has no uploader", async () => {
    setClipboard([clipboardItem({ "image/png": new Blob(["png"], { type: "image/png" }) })]);
    const view = editor();

    await pasteFromClipboard(view);

    expect(view.state.doc.length).toBe(0);
    view.destroy();
  });

  // A ClipboardItem's types are alternate representations of one image, as with Ctrl+V.
  it("uploads once per ClipboardItem even when it exposes the same image under multiple types", async () => {
    setClipboard([clipboardItem({
      "image/png": new Blob(["png"], { type: "image/png" }),
      "image/svg+xml": new Blob(["svg"], { type: "image/svg+xml" }),
      "text/html": new Blob(["<img>"], { type: "text/html" }),
    })]);
    const upload = vi.fn<ImageUploader>().mockResolvedValue({ ref: "wks-attachment:a1", alt: "shot" });
    const view = editor(upload);

    await pasteFromClipboard(view);

    expect(upload).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("![shot](wks-attachment:a1)");
    view.destroy();
  });

  // Nested surfaces (table cells, callout bodies) have no uploader, so text pasted with an image
  // must still be inserted.
  it("falls through to inserting the accompanying text when the surface has no uploader", async () => {
    setClipboard([clipboardItem({
      "image/png": new Blob(["png"], { type: "image/png" }),
      "text/plain": new Blob(["important text"], { type: "text/plain" }),
    })]);
    const view = editor();

    await pasteFromClipboard(view);

    expect(view.state.doc.toString()).toBe("important text");
    view.destroy();
  });
});

describe("context-menu cut", () => {
  const select = (view: EditorView) => view.dispatch({ changes: { from: 0, insert: "keep me" }, selection: { anchor: 0, head: 7 } });

  it("keeps the text when it could not be copied", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    const view = editor();
    select(view);
    await cutSelection(view);
    expect(view.state.doc.toString()).toBe("keep me");
    view.destroy();
  });

  it("removes the text once it was copied", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
    const view = editor();
    select(view);
    await cutSelection(view);
    expect(view.state.doc.toString()).toBe("");
    view.destroy();
  });
});
