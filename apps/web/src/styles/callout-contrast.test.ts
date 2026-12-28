// Callout titles sit on a wash of the callout's hue. Tip and warning set a darker title colour, because the
// hue itself is too faint as text on a light page. Every type must reach WCAG AA (4.5:1) in light, dark, print and HTML export.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(__dirname, path), "utf8");
const tokens = read("tokens.css");
const blockOf = (css: string, start: string) => css.slice(css.indexOf(start), css.indexOf("\n}", css.indexOf(start)));
const surfaces: Record<string, string> = {
  light: blockOf(tokens, ':root,\n:root[data-theme="light"] {'),
  dark: blockOf(tokens, ':root[data-theme="dark"] {'),
  print: read("print.css"),
  export: read("../../../server/src/render/html-export.ts"),
};
const wash = { note: 0.08, info: 0.1, tip: 0.1, warning: 0.13, danger: 0.1 };

function valueOf(css: string, name: string): string {
  const value = css.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();
  if (!value) throw new Error(`${name} is not declared`);
  const ref = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  return ref ? valueOf(css, ref) : value;
}
// Every type sets its own title colour, or one callout inside another would inherit the outer one's.
const rules: Record<string, string> = { export: surfaces.export! };
const screenRules = read("callout-icons.css");
function titleOf(surface: string, type: string): string {
  const title = (rules[surface] ?? screenRules).match(new RegExp(`\\.(?:cm-lp-)?callout-${type}\\{[^}]*?--cb-title:([^;]+);`))?.[1];
  if (!title) throw new Error(`callout-${type} sets no title colour`);
  const ref = title.match(/^var\((--[\w-]+)\)$/)?.[1];
  return ref ? valueOf(surfaces[surface]!, ref) : title;
}
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const luminance = (channels: number[]) => {
  const [r, g, b] = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

describe.each(Object.keys(surfaces))("callout titles in %s", (surface) => {
  it.each(Object.entries(wash))("%s is readable on its own background", (type, share) => {
    const css = surfaces[surface]!;
    const title = rgb(titleOf(surface, type));
    const hue = rgb(valueOf(css, `--callout-${type}`));
    const page = rgb(valueOf(css, "--bg"));
    const box = hue.map((c, i) => share * c + (1 - share) * page[i]!);
    const [low, high] = [luminance(title), luminance(box)].sort((a, b) => a - b) as [number, number];
    expect((high + 0.05) / (low + 0.05)).toBeGreaterThanOrEqual(4.5);
  });
});
