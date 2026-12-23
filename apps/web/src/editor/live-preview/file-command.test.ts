// @vitest-environment happy-dom
// `/file` opens an unfiltered file picker, so phones without drag and drop can attach a PDF or any
// other file. It uses the same upload path as `/image`, and an image picked there still inserts as one.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { slashPalette } from "./palette";
import type { ImageUploader } from "./commands";

vi.mock("../../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

function mount(uploadImage?: ImageUploader) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const view = new EditorView({ state: EditorState.create({ doc: "", extensions: [slashPalette({ uploadImage, container })] }), parent: document.body });
  return { view, container };
}

function pick(input: HTMLInputElement, f: File): void {
  Object.defineProperty(input, "files", { value: [f], configurable: true });
  input.dispatchEvent(new Event("change"));
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("/file slash command", () => {
  it("is offered next to /image and opens an unfiltered picker", async () => {
    const upload: ImageUploader = async () => null;
    const { view, container } = mount(upload);
    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="lp-file-input"]')!;
    const imageInput = container.querySelector<HTMLInputElement>('[data-testid="lp-image-input"]')!;
    expect(fileInput).not.toBeNull();
    expect(fileInput.hasAttribute("accept")).toBe(false); // any file
    expect(imageInput.accept).toBe("image/*"); // /image keeps its camera/photos picker
    const clicked = vi.spyOn(fileInput, "click").mockImplementation(() => {});
    const imageClicked = vi.spyOn(imageInput, "click").mockImplementation(() => {});

    view.dispatch(view.state.replaceSelection("/file"));
    await flush();
    const row = view.dom.ownerDocument.querySelector<HTMLElement>('[data-testid="slash-item-file"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("File");
    row!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(imageClicked).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(""); // the "/file" token is consumed
    view.destroy();
  });

  it("is absent on a surface without an uploader (view-only guest, nested editor)", async () => {
    const { view, container } = mount(undefined);
    expect(container.querySelector('[data-testid="lp-file-input"]')).toBeNull();
    view.dispatch(view.state.replaceSelection("/file"));
    await flush();
    expect(view.dom.ownerDocument.querySelector('[data-testid="slash-item-file"]')).toBeNull();
    view.destroy();
  });

  it("inserts a PDF as an attachment link and an image as an image", async () => {
    const seen: File[] = [];
    const upload: ImageUploader = async (f) => { seen.push(f); return { ref: `wks-attachment:${f.name}`, alt: f.name }; };
    const { view, container } = mount(upload);
    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="lp-file-input"]')!;
    pick(fileInput, new File(["%PDF"], "report.pdf", { type: "application/pdf" }));
    await flush();
    expect(view.state.doc.toString()).toBe("[report.pdf](wks-attachment:report.pdf)");
    pick(fileInput, new File(["x"], "photo.png", { type: "image/png" }));
    await flush();
    expect(view.state.doc.toString()).toBe("[report.pdf](wks-attachment:report.pdf)![photo.png](wks-attachment:photo.png)");
    expect(seen.map((f) => f.name)).toEqual(["report.pdf", "photo.png"]); // the host's uploader ran for each
    view.destroy();
  });
});
