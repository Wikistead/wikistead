// The container macro list comes from the registry.
import { describe, it, expect } from "vitest";
import "./index"; // the registrations happen as a side effect of this module
import { registeredDirectiveNames, findDirectiveMacro } from "./registry";

/** Every registered macro that renders as a tinted container (the ones that can carry a bar). */
function containerMacros(): { name: string; containerClass: string }[] {
  const out: { name: string; containerClass: string }[] = [];
  for (const name of registeredDirectiveNames()) {
    const cls = findDirectiveMacro(name)?.containerClass;
    if (cls) out.push({ name, containerClass: cls });
  }
  return out;
}

describe("a container macro's left bar is a strip, not a border", () => {
  it("finds container macros in the registry", () => {
    const found = containerMacros();
    expect(found.length, `container macros: ${found.map((m) => m.name).join(", ")}`).toBeGreaterThanOrEqual(3);
    expect(found.map((m) => m.name)).toContain("todo");
    expect(found.some((m) => m.containerClass.includes("cm-lp-callout"))).toBe(true);
  });
});
