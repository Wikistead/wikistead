// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from "vitest";
import { applyVimMono, refreshVimMono, vimMonoEnabled } from "./FontProvider";

// Vim's monospace grid is a single marker on <html>; the stylesheet decides which surfaces it affects,
// so the CSS is checked directly.
describe("vim's typography is a marker, not a face", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-vim-mono");
    try { localStorage.clear(); } catch { /* private mode */ }
  });

  it("marks the document when vim's grid applies, and unmarks it otherwise", () => {
    applyVimMono(true);
    expect(document.documentElement.hasAttribute("data-vim-mono")).toBe(true);
    applyVimMono(false);
    expect(document.documentElement.hasAttribute("data-vim-mono")).toBe(false);
  });

  it("writes no font-family itself", () => {
    applyVimMono(true);
    // an inline `--font-body` would apply to every surface, including print
    expect(document.documentElement.style.getPropertyValue("--font-body")).toBe("");
    expect(document.documentElement.style.fontFamily).toBe("");
  });

  it("applies the grid only when vim, editing and the toggle are all on", () => {
    const root = document.documentElement;
    const set = (vim: boolean, editing: boolean, toggle: boolean) => {
      vim ? root.setAttribute("data-vim-on", "") : root.removeAttribute("data-vim-on");
      editing ? root.setAttribute("data-editing", "") : root.removeAttribute("data-editing");
      localStorage.setItem("wks.vimMono", toggle ? "1" : "0");
      refreshVimMono();
      return root.hasAttribute("data-vim-mono");
    };
    expect(set(true, true, true), "vim, editing, kept").toBe(true);
    expect(set(true, false, true), "vim on but only reading").toBe(false);
    expect(set(false, true, true), "editing without vim").toBe(false);
    expect(set(true, true, false), "vim and editing, but the user turned it off").toBe(false);
    root.removeAttribute("data-vim-on");
    root.removeAttribute("data-editing");
  });

  it("defaults to on", () => {
    expect(vimMonoEnabled(), "never touched").toBe(true);
    localStorage.setItem("wks.vimMono", "0");
    expect(vimMonoEnabled(), "turned off").toBe(false);
    localStorage.setItem("wks.vimMono", "1");
    expect(vimMonoEnabled(), "turned back on").toBe(true);
  });
});
