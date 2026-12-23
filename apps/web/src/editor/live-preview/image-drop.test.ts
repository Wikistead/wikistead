// @vitest-environment happy-dom
// uploadFiles reports failures instead of swallowing them and never inserts a broken reference.
// Runs against a real EditorView with `notify.error` spied and uploaders that throw real error shapes.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { uploadFiles } from "./image-drop";
import { ApiError } from "../../data/apiClient";
import { notify } from "../../ui/toast";
import type { ImageUploader } from "./commands";

vi.mock("../../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const file = (name = "shot.png", type = "image/png") => new File(["x"], name, { type });

function mountView(): EditorView {
  return new EditorView({ state: EditorState.create({ doc: "" }), parent: document.body });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("uploadFiles failure reporting", () => {
  it("inserts the reference without a toast on success", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => ({ ref: "wks-attachment:abc", alt: "shot.png" });
    await uploadFiles(view, upload, [file()]);
    expect(view.state.doc.toString()).toContain("wks-attachment:abc");
    expect(notify.error).not.toHaveBeenCalled();
    view.destroy();
  });

  it("stays quiet when the uploader declines with null", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => null;
    await uploadFiles(view, upload, [file()]);
    expect(view.state.doc.toString()).toBe(""); // no broken reference inserted
    expect(notify.error).not.toHaveBeenCalled(); // a decline is not a failed attempt
    view.destroy();
  });

  it("reports 'too large' for a 413 ApiError and inserts nothing", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => { throw new ApiError(413, "/x/presign", "too big"); };
    await uploadFiles(view, upload, [file()]);
    expect(view.state.doc.toString()).toBe("");
    expect(notify.error).toHaveBeenCalledWith("That file is too large to upload");
    view.destroy();
  });

  it("reports 'too large' for a 413 from the plain-Error PUT step", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => { throw new Error("upload failed (413)"); };
    await uploadFiles(view, upload, [file()]);
    expect(notify.error).toHaveBeenCalledWith("That file is too large to upload");
    view.destroy();
  });

  it("reports 'unsupported type' for a 415", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => { throw new ApiError(415, "/x/presign", "bad type"); };
    await uploadFiles(view, upload, [file("x.exe", "application/x-msdownload")]);
    expect(notify.error).toHaveBeenCalledWith("That file type can't be uploaded");
    view.destroy();
  });

  it("reports an unreachable server when there is no status", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => { throw new TypeError("Failed to fetch"); };
    await uploadFiles(view, upload, [file()]);
    // The title names what failed and the description says why.
    expect(notify.error).toHaveBeenCalledWith("Couldn't upload the file", { description: "Could not reach the server. Check your connection and try again." });
    view.destroy();
  });

  it("inserts successes and reports failures in a batch by count", async () => {
    const view = mountView();
    let n = 0;
    const upload: ImageUploader = async (f) => {
      n++;
      if (n === 2) throw new ApiError(413, "/x", "too big");
      if (n === 3) throw new Error("upload failed (500)");
      return { ref: `wks-attachment:${f.name}`, alt: f.name };
    };
    await uploadFiles(view, upload, [file("a.png"), file("b.png"), file("c.png"), file("d.png")]);
    const doc = view.state.doc.toString();
    expect(doc).toContain("wks-attachment:a.png");
    expect(doc).toContain("wks-attachment:d.png");
    expect(doc).not.toContain("b.png](wks-attachment"); // the two failures never got a reference
    expect(doc).not.toContain("c.png](wks-attachment");
    expect(notify.error).toHaveBeenCalledTimes(1);
    expect(notify.error).toHaveBeenCalledWith("2 files couldn't be uploaded"); // one summed toast
    view.destroy();
  });

  it("reports when every file fails", async () => {
    const view = mountView();
    const upload: ImageUploader = async () => { throw new Error("network down"); };
    await uploadFiles(view, upload, [file("a.png"), file("b.png")]);
    expect(notify.error).toHaveBeenCalledWith("2 files couldn't be uploaded");
    view.destroy();
  });
});
