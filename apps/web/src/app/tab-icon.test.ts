// A browser may draw its tabs light or dark, so the tab icon needs a background of its own. The line mark
// (favicon.svg) has none and almost disappears on a dark tab.
import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

it("uses an SVG tab icon with a filled background", () => {
  const web = resolve(__dirname, "../..");
  const href = readFileSync(resolve(web, "index.html"), "utf8").match(/<link rel="icon" type="image\/svg\+xml" href="([^"]+)"/)?.[1];
  expect(href).toBeDefined();
  expect(readFileSync(resolve(web, `public${href}`), "utf8")).toMatch(/<rect width="48" height="48" [^>]*fill="(?!none)[^"]+"/);
});
