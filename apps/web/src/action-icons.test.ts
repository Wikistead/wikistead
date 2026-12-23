import { describe, expect, it } from "vitest";
import { ACTION_ICONS } from "./components/ui/action-icons";

describe("action icons", () => {
  it("every concept maps to a distinct icon", () => {
    const icons = Object.values(ACTION_ICONS);
    expect(new Set(icons).size).toBe(icons.length);
  });
});
