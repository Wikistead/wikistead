// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { buildFenceHeader } from "./md-render";

// Code-settings button in the fence header, next to the copy button. Edit surface only.

describe("buildFenceHeader code-settings button", () => {
  it("renders the settings button left of the copy button when onSettings is given", () => {
    const onSettings = vi.fn();
    const row = buildFenceHeader({ lang: "ts", code: "x", canCopy: true, onSettings, settingsLabel: "Code settings" });
    const gear = row.querySelector<HTMLButtonElement>(".cm-lp-code-settings-btn");
    const copy = row.querySelector<HTMLButtonElement>(".cm-lp-code-copy");
    expect(gear).not.toBeNull();
    expect(copy).not.toBeNull();
    expect(gear!.getAttribute("data-testid")).toBe("fence-settings-hint");
    expect(gear!.getAttribute("aria-label")).toBe("Code settings");
    // DOM order puts it left of copy in the flex row
    expect(gear!.compareDocumentPosition(copy!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("calls onSettings on click", () => {
    const onSettings = vi.fn();
    const row = buildFenceHeader({ lang: "ts", code: "x", canCopy: true, onSettings });
    row.querySelector<HTMLButtonElement>(".cm-lp-code-settings-btn")!.click();
    expect(onSettings).toHaveBeenCalledTimes(1);
  });

  it("renders no settings button without onSettings", () => {
    const row = buildFenceHeader({ lang: "ts", code: "x", canCopy: true });
    expect(row.querySelector(".cm-lp-code-settings-btn")).toBeNull();
    expect(row.querySelector(".cm-lp-code-copy")).not.toBeNull();
  });

  it("shows the settings button on a fence without a language", () => {
    const onSettings = vi.fn();
    const row = buildFenceHeader({ lang: "", code: "x", canCopy: true, onSettings });
    expect(row.querySelector(".cm-lp-code-settings-btn")).not.toBeNull();
  });
});
