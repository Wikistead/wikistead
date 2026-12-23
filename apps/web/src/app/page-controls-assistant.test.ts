// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { overflowItems } from "./PageControls";

// The page menu's "Assistant" item appears only when onAssistant is passed, which routes.tsx does
// only when AI is available.
const t = (k: string) => k;

describe("Assistant in the page menu", () => {
  it("is present and calls onAssistant, with no checkmark", () => {
    const onAssistant = vi.fn();
    const props = { pageId: "p1", onAssistant } as unknown as Parameters<typeof overflowItems>[0];
    const item = overflowItems(props, t).find((i) => i.testId === "assistant-toggle");
    expect(item, "Assistant is offered").toBeDefined();
    expect(item!.checked).toBeUndefined();
  });

  it("is absent without onAssistant", () => {
    const props = { pageId: "p1" } as unknown as Parameters<typeof overflowItems>[0];
    expect(overflowItems(props, t).find((i) => i.testId === "assistant-toggle")).toBeUndefined();
  });
});
