// @vitest-environment happy-dom
// :w publishes and stays in edit mode; :wq publishes and leaves. Runs through vim's own
// ex dispatcher (Vim.handleEx) on a real EditorView.
import { describe, it, expect, vi, afterEach } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { vim, Vim, getCM } from "@replit/codemirror-vim";
import { vimExCommands, type ExActions } from "./vim-ex";

let view: EditorView;

function mount(actions: ExActions) {
  view = new EditorView({
    state: EditorState.create({ doc: "hello", extensions: [vim(), vimExCommands(actions)] }),
    parent: document.body,
  });
  view.focus();
}

afterEach(() => {
  view?.destroy();
  document.body.innerHTML = "";
});

// getCM's return type is looser than Vim.handleEx's parameter. state.vim is set after mount and focus.
const ex = (input: string) => Vim.handleEx(getCM(view) as Parameters<typeof Vim.handleEx>[0], input);

describe("vim ex commands", () => {
  it(":w calls publishStay, not publish", () => {
    const publish = vi.fn();
    const publishStay = vi.fn();
    mount({ publish, publishStay });
    ex("w");
    expect(publishStay).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it(":wq calls publish, not publishStay", () => {
    const publish = vi.fn();
    const publishStay = vi.fn();
    mount({ publish, publishStay });
    ex("wq");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishStay).not.toHaveBeenCalled();
  });

  it(":q calls exitEdit and neither publish callback", () => {
    const publish = vi.fn();
    const publishStay = vi.fn();
    const exitEdit = vi.fn();
    mount({ publish, publishStay, exitEdit });
    ex("q");
    expect(exitEdit).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    expect(publishStay).not.toHaveBeenCalled();
  });

  it(":w does nothing when the host supplies no publishStay", () => {
    mount({ publish: vi.fn() });
    expect(() => ex("w")).not.toThrow();
  });
});
