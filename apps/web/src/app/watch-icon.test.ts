// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { Eye, EyeOff } from "lucide-react";
import { overflowItems } from "./PageControls";

// The watch item's icon matches its action label ("watch" → Eye, "unwatch" → EyeOff). The
// checkmark shows the current state.
const t = (k: string) => k;
const props = (watching: boolean) => [
  { pageId: "p1" } as unknown as Parameters<typeof overflowItems>[0],
  t,
  { page: { watching, disabled: false, toggle: () => {} } } as unknown as Parameters<typeof overflowItems>[2],
] as const;

describe("watch menu item icon", () => {
  it("offers 'watch' with Eye when not watching", () => {
    const item = overflowItems(...props(false)).find((i) => i.testId === "watch-toggle")!;
    expect(item.label).toBe("watch.watch");
    expect((item.icon as { type: unknown }).type, "the icon is the action's").toBe(Eye);
    expect(item.checked).toBe(false);
  });

  it("offers 'unwatch' with EyeOff and a checkmark while watching", () => {
    const item = overflowItems(...props(true)).find((i) => i.testId === "watch-toggle")!;
    expect(item.label).toBe("watch.unwatch");
    expect((item.icon as { type: unknown }).type, "icon should match the action").toBe(EyeOff);
    expect(item.checked).toBe(true);
  });
});
