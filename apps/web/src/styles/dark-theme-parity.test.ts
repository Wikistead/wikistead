// @vitest-environment happy-dom
// Dark is declared twice: for the explicit choice and for the default "system" theme on a dark OS. A
// token added to one and not the other keeps its light value for most readers, so both must resolve
// every dark token alike.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = document.documentElement;
const read = (theme: string, names: string[]) => {
  root.setAttribute("data-theme", theme);
  const style = getComputedStyle(root);
  return Object.fromEntries(names.map((n) => [n, style.getPropertyValue(n).trim()]));
};

describe("dark theme tokens", () => {
  let names: string[] = [];
  beforeAll(() => {
    (window as unknown as { happyDOM: { settings: { device: { prefersColorScheme: string } } } })
      .happyDOM.settings.device.prefersColorScheme = "dark";
    const sheet = document.createElement("style");
    sheet.textContent = readFileSync(resolve(__dirname, "tokens.css"), "utf8");
    document.head.appendChild(sheet);
    const dark = Array.from(document.styleSheets[0]!.cssRules).find(
      (r) => (r as CSSStyleRule).selectorText === ':root[data-theme="dark"]',
    ) as CSSStyleRule;
    names = [...dark.style.cssText.matchAll(/(?:^|;)\s*(--[\w-]+)\s*:/g)].map((m) => m[1]!);
  });

  it("resolves every dark token the same way on a dark system as with dark chosen", () => {
    expect(names).toContain("--callout-note");
    expect(names.length).toBeGreaterThan(30);
    expect(read("system", names)).toEqual(read("dark", names));
  });
});
