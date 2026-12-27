// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contextMenu } from "./context-menu";

afterEach(() => { document.body.replaceChildren(); });

describe("the editor's right-click menu", () => {
  it("is announced as a menu, with every entry a menu item", () => {
    const view = new EditorView({
      parent: document.body.appendChild(document.createElement("div")),
      state: EditorState.create({ doc: "text", extensions: [contextMenu({})] }),
    });
    view.contentDOM.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const menu = document.querySelector('[data-testid="context-menu"]')!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.querySelectorAll("button").length).toBeGreaterThan(0);
    for (const button of Array.from(menu.querySelectorAll("button"))) expect(button.getAttribute("role")).toBe("menuitem");
    view.destroy();
  });
});
