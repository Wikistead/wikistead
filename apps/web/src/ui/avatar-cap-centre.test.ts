// The initials chip centres letters on their cap height instead of the font's ascent and descent. The
// geometry needs a real browser, so this checks the rule: the scaled glyph box carries the text-box
// trim and is the only box inside the chip.
import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Avatar } from "./Avatar";

const TRIM = "[text-box:trim-both_cap_alphabetic]";

function glyphOf(html: string): { cls: string; text: string } {
  const m = /<span [^>]*role="img"[^>]*><span class="([^"]*)"[^>]*>([^<]*)<\/span><\/span>/.exec(html);
  if (!m) throw new Error(`no glyph span in ${html}`);
  return { cls: m[1]!, text: m[2]! };
}

describe("Avatar initials are centred on cap height", () => {
  for (const size of [18, 20, 24, 26, 28, 32]) {
    it(`trims the glyph box to cap height + baseline at size ${size}`, () => {
      const g = glyphOf(renderToStaticMarkup(createElement(Avatar, { name: "Ada Lovelace", size })));
      expect(g.text).toBe("AL");
      expect(g.cls.split(/\s+/)).toContain(TRIM);
    });
  }

  it("a CJK initial and a glyph override get the same trim", () => {
    expect(glyphOf(renderToStaticMarkup(createElement(Avatar, { name: "山田太郎" }))).cls.split(/\s+/)).toContain(TRIM);
    expect(glyphOf(renderToStaticMarkup(createElement(Avatar, { name: "x", glyph: "📘" }))).cls.split(/\s+/)).toContain(TRIM);
  });
});
