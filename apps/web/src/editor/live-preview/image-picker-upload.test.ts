// @vitest-environment happy-dom
// The slash-command image picker reports upload failures the same way drag and paste do, and inserts
// no broken reference. Drives the picker's hidden file input through a `change` event.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { slashPalette } from "./palette";
import { ApiError } from "../../data/apiClient";
import { notify } from "../../ui/toast";
import type { ImageUploader } from "./commands";

vi.mock("../../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const file = (name = "shot.png", type = "image/png") => new File(["x"], name, { type });

function mountWithPicker(uploadImage: ImageUploader): { view: EditorView; input: HTMLInputElement; container: HTMLElement } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const view = new EditorView({ state: EditorState.create({ doc: "", extensions: [slashPalette({ uploadImage, container })] }), parent: document.body });
  const input = container.querySelector<HTMLInputElement>('[data-testid="lp-image-input"]');
  if (!input) throw new Error("picker did not inject its file input");
  return { view, input, container };
}

// FileList can't be constructed, and the handler only reads `input.files?.[0]`.
function pick(input: HTMLInputElement, f: File): void {
  Object.defineProperty(input, "files", { value: [f], configurable: true });
  input.dispatchEvent(new Event("change"));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("image picker upload failures", () => {
  it("inserts the reference without a toast on success", async () => {
    const upload: ImageUploader = async () => ({ ref: "wks-attachment:abc", alt: "shot.png" });
    const { view, input, container } = mountWithPicker(upload);
    pick(input, file());
    await Promise.resolve(); // let uploadFiles' async body run
    await Promise.resolve();
    expect(view.state.doc.toString()).toContain("wks-attachment:abc");
    expect(notify.error).not.toHaveBeenCalled();
    view.destroy(); container.remove();
  });

  it("shows the 'too large' toast on 413 and inserts no reference", async () => {
    const upload: ImageUploader = async () => { throw new ApiError(413, "/x/presign", "too big"); };
    const { view, input, container } = mountWithPicker(upload);
    pick(input, file());
    await Promise.resolve();
    await Promise.resolve();
    expect(view.state.doc.toString()).toBe("");
    expect(notify.error).toHaveBeenCalledWith("That file is too large to upload");
    view.destroy(); container.remove();
  });

  it("shows the generic toast on a failure without status", async () => {
    const upload: ImageUploader = async () => { throw new TypeError("Failed to fetch"); };
    const { view, input, container } = mountWithPicker(upload);
    pick(input, file());
    await Promise.resolve();
    await Promise.resolve();
    expect(view.state.doc.toString()).toBe("");
    // Same title, with the reason as its description
    expect(notify.error).toHaveBeenCalledWith("Couldn't upload the file", { description: "Could not reach the server. Check your connection and try again." });
    view.destroy(); container.remove();
  });
});
