// @vitest-environment happy-dom
// Upload placeholders. The reference lands at the placeholder's mapped position (the caret may have moved), and
// the placeholder never reaches the shared Y.Text. Uses a real EditorView bound through yCollab, with a
// second Y.Doc as the collaborator.
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as Y from "yjs";
import { yCollab } from "y-codemirror.next";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { uploadFiles, attachFileDrop } from "./image-drop";
import { pendingUploadsField } from "./upload-placeholder";
import { notify } from "../../ui/toast";
import type { ImageUploader } from "./commands";

vi.mock("../../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

function awarenessStub(doc: Y.Doc): unknown {
  const states = new Map<number, Record<string, unknown>>();
  return {
    doc, clientID: doc.clientID, states, meta: new Map(),
    getStates: () => states, getLocalState: () => ({}), setLocalState: () => {}, setLocalStateField: () => {},
    on: () => {}, off: () => {}, destroy: () => {},
  };
}

// Two docs relaying updates synchronously, like the collab server.
function collabView(seed: string) {
  const local = new Y.Doc();
  const remote = new Y.Doc();
  local.on("update", (u: Uint8Array, origin: unknown) => { if (origin !== "relay") Y.applyUpdate(remote, u, "relay"); });
  remote.on("update", (u: Uint8Array, origin: unknown) => { if (origin !== "relay") Y.applyUpdate(local, u, "relay"); });
  const ytext = local.getText("body");
  ytext.insert(0, seed);
  const view = new EditorView({
    state: EditorState.create({ doc: ytext.toString(), extensions: [yCollab(ytext, awarenessStub(local) as never)] }),
    parent: document.body,
  });
  return { view, ytext, remoteText: remote.getText("body") };
}

// An uploader whose completion the test decides, one deferred per call (in call order).
function controlledUploader() {
  const calls: { file: File; progress?: (l: number, t: number) => void; resolve: (v: { ref: string; alt: string } | null) => void; reject: (e: unknown) => void }[] = [];
  const upload: ImageUploader = (file, progress) =>
    new Promise((resolve, reject) => { calls.push({ file, progress, resolve, reject }); });
  return { upload, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const placeholders = (view: EditorView) => view.state.field(pendingUploadsField, false) ?? [];
const placeholderDom = (view: EditorView) => view.dom.querySelectorAll<HTMLElement>("[data-testid=upload-placeholder]");
const file = (name = "shot.png", type = "image/png", bytes = 2048) => new File([new Uint8Array(bytes)], name, { type });

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("upload placeholder", () => {
  it("appears at the drop position with name and size, leaving the document unchanged", async () => {
    const { view, ytext } = collabView("hello world");
    const { upload, calls } = controlledUploader();
    attachFileDrop(view, upload);
    view.posAtCoords = () => 6; // happy-dom has no layout, so the drop point is "before 'world'"
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(drop, "dataTransfer", { value: { files: [file("diagram.png")], items: [] } });
    Object.assign(drop, { clientX: 1, clientY: 1 });
    view.contentDOM.dispatchEvent(drop);
    await flush();

    expect(calls).toHaveLength(1);
    expect(placeholders(view).map((p) => p.pos)).toEqual([6]);
    const dom = placeholderDom(view);
    expect(dom).toHaveLength(1);
    expect(dom[0]!.textContent).toContain("diagram.png");
    expect(dom[0]!.textContent).toContain("2.0 KB");
    expect(view.state.doc.toString()).toBe("hello world");
    expect(ytext.toString()).toBe("hello world");
    view.destroy();
  });

  it("follows a remote insert and writes the reference at the mapped position", async () => {
    const { view, ytext, remoteText } = collabView("abc def");
    const { upload, calls } = controlledUploader();
    view.dispatch({ selection: { anchor: 4 } }); // before "def"
    const done = uploadFiles(view, upload, [file("a.png")]);
    await flush();
    expect(placeholders(view)[0]!.pos).toBe(4);

    remoteText.insert(0, "REMOTE "); // a collaborator types at the top while the upload runs
    expect(view.state.doc.toString()).toBe("REMOTE abc def");
    expect(placeholders(view)[0]!.pos).toBe(11); // 4 + "REMOTE ".length
    view.dispatch({ selection: { anchor: 0 } }); // the local caret moves away

    calls[0]!.resolve({ ref: "wks-attachment:a1", alt: "a.png" });
    await done;
    expect(view.state.doc.toString()).toBe("REMOTE abc ![a.png](wks-attachment:a1)def");
    expect(ytext.toString()).toBe("REMOTE abc ![a.png](wks-attachment:a1)def");
    expect(remoteText.toString()).toBe("REMOTE abc ![a.png](wks-attachment:a1)def");
    expect(placeholders(view)).toHaveLength(0);
    expect(placeholderDom(view)).toHaveLength(0);
    expect(view.state.selection.main.head).toBe(0); // the moved caret stays put
    view.destroy();
  });

  it("puts locally typed text before the placeholder so the file follows the sentence", async () => {
    const { view } = collabView("");
    const { upload, calls } = controlledUploader();
    const done = uploadFiles(view, upload, [file("x.pdf", "application/pdf")]);
    await flush();
    view.dispatch(view.state.replaceSelection("see: "));
    calls[0]!.resolve({ ref: "wks-attachment:x1", alt: "x.pdf" });
    await done;
    expect(view.state.doc.toString()).toBe("see: [x.pdf](wks-attachment:x1)");
    expect(view.state.selection.main.head).toBe(view.state.doc.length); // caret was at the placeholder, so it follows
    view.destroy();
  });

  it("removes the placeholder on failure, writes nothing, and shows a toast", async () => {
    const { view, ytext } = collabView("keep");
    const { upload, calls } = controlledUploader();
    const done = uploadFiles(view, upload, [file()]);
    await flush();
    expect(placeholderDom(view)).toHaveLength(1);
    calls[0]!.reject(new TypeError("Failed to fetch"));
    await done;
    expect(placeholders(view)).toHaveLength(0);
    expect(placeholderDom(view)).toHaveLength(0);
    expect(ytext.toString()).toBe("keep");
    expect(notify.error).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("shows one placeholder per file and writes the results in order", async () => {
    const { view, ytext } = collabView("[]");
    const { upload, calls } = controlledUploader();
    view.dispatch({ selection: { anchor: 1 } });
    const done = uploadFiles(view, upload, [file("1.png"), file("2.txt", "text/plain"), file("3.png")]);
    await flush();
    expect(placeholders(view).map((p) => p.name)).toEqual(["1.png", "2.txt", "3.png"]);
    expect(Array.from(placeholderDom(view)).map((el) => el.querySelector(".cm-lp-upload-name")!.textContent)).toEqual(["1.png", "2.txt", "3.png"]);
    calls[0]!.resolve({ ref: "wks-attachment:1", alt: "1.png" });
    await flush();
    calls[1]!.reject(new Error("upload failed (500)"));
    await flush();
    calls[2]!.resolve({ ref: "wks-attachment:3", alt: "3.png" });
    await done;
    expect(ytext.toString()).toBe("[![1.png](wks-attachment:1)\n![3.png](wks-attachment:3)]");
    expect(placeholders(view)).toHaveLength(0);
    view.destroy();
  });

  it("writes the file where the deletion was if the surrounding text is deleted", async () => {
    const { view, ytext, remoteText } = collabView("one two three");
    const { upload, calls } = controlledUploader();
    view.dispatch({ selection: { anchor: 6 } }); // inside "two"
    const done = uploadFiles(view, upload, [file()]);
    await flush();
    remoteText.delete(4, 4); // a collaborator deletes "two " around the anchor
    expect(placeholders(view)[0]!.pos).toBe(4);
    calls[0]!.resolve({ ref: "wks-attachment:z", alt: "shot.png" });
    await done;
    expect(ytext.toString()).toBe("one ![shot.png](wks-attachment:z)three");
    view.destroy();
  });

  it("repaints progress in place without a transaction or new widget", async () => {
    const { view } = collabView("");
    const { upload, calls } = controlledUploader();
    const done = uploadFiles(view, upload, [file()]);
    await flush();
    const el = placeholderDom(view)[0]!;
    expect(el.querySelector(".cm-lp-upload-bar")!.classList.contains("cm-lp-upload-bar-indeterminate")).toBe(true);
    const stateBefore = view.state;
    calls[0]!.progress!(512, 2048);
    expect(view.state).toBe(stateBefore);
    expect(placeholderDom(view)[0]).toBe(el);
    expect(el.querySelector(".cm-lp-upload-pct")!.textContent).toBe("25%");
    expect(el.querySelector<HTMLElement>(".cm-lp-upload-fill")!.style.width).toBe("25%");
    calls[0]!.resolve(null);
    await done;
    view.destroy();
  });

  it("never writes placeholder text to the shared Y.Text", async () => {
    const { view, ytext } = collabView("x");
    const seen: string[] = [];
    ytext.observe(() => seen.push(ytext.toString()));
    const { upload, calls } = controlledUploader();
    const done = uploadFiles(view, upload, [file("p.png")]);
    await flush();
    calls[0]!.progress!(1, 2);
    calls[0]!.resolve({ ref: "wks-attachment:p", alt: "p.png" });
    await done;
    expect(seen).toEqual(["![p.png](wks-attachment:p)x"]); // one edit: the reference
    view.destroy();
  });

  it("replaces a selection like a text paste", async () => {
    const { view, ytext } = collabView("aXXb");
    const { upload, calls } = controlledUploader();
    view.dispatch({ selection: { anchor: 1, head: 3 } });
    const done = uploadFiles(view, upload, [file()]);
    await flush();
    expect(ytext.toString()).toBe("ab");
    expect(placeholders(view)[0]!.pos).toBe(1);
    calls[0]!.resolve({ ref: "wks-attachment:s", alt: "shot.png" });
    await done;
    expect(ytext.toString()).toBe("a![shot.png](wks-attachment:s)b");
    view.destroy();
  });
});
