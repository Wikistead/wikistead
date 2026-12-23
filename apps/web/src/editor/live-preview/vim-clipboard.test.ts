// @vitest-environment happy-dom
// vim clipboard integration: only plain normal-mode `p`/`P` in 'paste' mode read the OS clipboard
// (linkified like Ctrl+V). Counts, named registers, visual mode, mode 'off' and an empty or denied
// clipboard fall back to vim's own paste. Keys are dispatched as DOM keydowns because the
// integration is a DOM listener, and the clipboard is a stub on navigator.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { vim, Vim, getCM } from "@replit/codemirror-vim";
import { vimClipboardPaste, setVimClipboardMode, clipboardPastePayload } from "./vim-clipboard";

let view: EditorView;
let readText: ReturnType<typeof vi.fn>;

function mount(doc: string, opts?: { nested?: boolean }) {
  view = new EditorView({
    state: EditorState.create({ doc, extensions: [vim(), vimClipboardPaste(opts?.nested === true)] }),
    parent: document.body,
  });
  view.focus();
}

function key(k: string) {
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
}

// The clipboard read resolves asynchronously, so wait for the replayed paste.
const settle = () => new Promise((r) => setTimeout(r, 1));

function setRegister(text: string, linewise: boolean) {
  Vim.getRegisterController().getRegister().setText(text, linewise);
}

beforeEach(() => {
  readText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
  setVimClipboardMode("off");
});

afterEach(() => {
  view?.destroy();
  document.body.innerHTML = "";
  setVimClipboardMode("off");
  setRegister("", false); // the register controller is module-global
});

describe("mode 'off' (default)", () => {
  it("pastes the vim register without reading the clipboard", async () => {
    readText.mockResolvedValue("OS-CONTENT");
    mount("ab\n");
    setRegister("REG", false);
    key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("aREGb\n");
    expect(readText).not.toHaveBeenCalled();
  });
});

describe("mode 'paste'", () => {
  beforeEach(() => setVimClipboardMode("paste"));

  it("p pastes the clipboard text after the cursor", async () => {
    readText.mockResolvedValue("CLIP");
    mount("ab\n");
    key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("aCLIPb\n");
  });

  it("P pastes the clipboard text before the cursor", async () => {
    readText.mockResolvedValue("CLIP");
    mount("ab\n");
    key("P");
    await settle();
    expect(view.state.doc.toString()).toBe("CLIPab\n");
  });

  it("linkifies a bare URL like Ctrl+V", async () => {
    readText.mockResolvedValue("https://example.com/x");
    mount("\n");
    key("p");
    await settle();
    expect(view.state.doc.toString()).toContain("[https://example.com/x](https://example.com/x)");
  });

  it("pastes multi-line text with a trailing newline linewise below the line", async () => {
    readText.mockResolvedValue("one\ntwo\n");
    mount("top\nbottom\n");
    key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("top\none\ntwo\nbottom\n");
  });

  it("does not write the clipboard on y or d", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { value: { readText, writeText }, configurable: true });
    mount("word here\n");
    key("y"); key("y"); // linewise yank
    key("d"); key("d"); // linewise delete
    await settle();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("leaves 3p to vim's paste", async () => {
    readText.mockResolvedValue("OS");
    mount("x\n");
    setRegister("R", false);
    key("3"); key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("xRRR\n");
    expect(readText).not.toHaveBeenCalled();
  });

  it('leaves "ap to vim\'s paste', async () => {
    readText.mockResolvedValue("OS");
    mount("x\n");
    Vim.getRegisterController().getRegister("a").setText("NAMED", false);
    key('"'); key("a"); key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("xNAMED\n");
    expect(readText).not.toHaveBeenCalled();
  });

  it("falls back to a linewise register when the clipboard is empty", async () => {
    // No `j` here: vim's j moves by visual line, which happy-dom cannot measure.
    readText.mockResolvedValue("");
    mount("aaa\nbbb\n");
    key("y"); key("y"); // yank the first line, linewise
    key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("aaa\naaa\nbbb\n");
  });

  it("falls back to the vim register when clipboard access is denied", async () => {
    readText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    mount("ab\n");
    setRegister("SAFE", false);
    key("p");
    await settle();
    expect(view.state.doc.toString()).toBe("aSAFEb\n");
  });

  it("leaves visual-mode p to vim", async () => {
    readText.mockResolvedValue("OS");
    mount("abc\n");
    setRegister("R", false);
    key("v"); key("p");
    await settle();
    expect(readText).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("Rbc\n");
  });

  it("does not intercept p in insert mode", async () => {
    readText.mockResolvedValue("OS");
    mount("\n");
    key("i");
    const cm = getCM(view)!;
    expect(cm.state.vim!.insertMode).toBe(true);
    key("p"); // happy-dom does not insert the text itself
    await settle();
    expect(readText).not.toHaveBeenCalled();
  });

  it("does nothing special on a read-only surface", async () => {
    readText.mockResolvedValue("OS");
    view = new EditorView({
      state: EditorState.create({ doc: "ab\n", extensions: [vim(), vimClipboardPaste(false), EditorState.readOnly.of(true)] }),
      parent: document.body,
    });
    view.focus();
    key("p");
    await settle();
    expect(readText).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("ab\n");
  });
});

describe("clipboardPastePayload", () => {
  it("turns a bare URL into a Markdown link in the page body", () => {
    expect(clipboardPastePayload("https://a.example/", false)).toBe("[https://a.example/](https://a.example/)");
  });
  it("passes text through unchanged in a nested island, like Ctrl+V", () => {
    expect(clipboardPastePayload("https://a.example/", true)).toBe("https://a.example/");
  });
  it("passes non-URL text through unchanged", () => {
    expect(clipboardPastePayload("plain words", false)).toBe("plain words");
    expect(clipboardPastePayload("plain words", true)).toBe("plain words");
  });
});
