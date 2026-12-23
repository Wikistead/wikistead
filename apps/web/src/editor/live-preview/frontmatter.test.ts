// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { parseFrontmatterRange, parseFmTags, setTagsInFrontmatter } from "./frontmatter";

// Frontmatter helpers: fence detection at position 0, the `tags:` parse (matching the server's
// extractFrontmatterTags), and the one-line tags rewrite that keeps every other line verbatim.
describe("FrontmatterWidget with only a page icon", () => {
  it("draws nothing when the block only has `icon:`", async () => {
    const { FrontmatterWidget } = await import("./frontmatter");
    const el = new FrontmatterWidget("---\nicon: 📘\n---", false, false).toDOM(null as never);
    expect(el.hasAttribute("data-icon-only")).toBe(true);
    expect(el.textContent).toBe("");
  });
  it("still draws the tags row when the block has tags too", async () => {
    const { FrontmatterWidget } = await import("./frontmatter");
    const el = new FrontmatterWidget("---\nicon: 📘\ntags: [a]\n---", false, false).toDOM(null as never);
    expect(el.hasAttribute("data-icon-only")).toBe(false);
    expect(el.querySelector('[data-testid="fm-tag-a"]')).not.toBeNull();
  });
});

describe("parseFrontmatterRange", () => {
  it("captures the leading fence and its inner text", () => {
    const r = parseFrontmatterRange("---\ntags: [a]\ntitle: x\n---\nbody");
    expect(r).not.toBeNull();
    expect(r!.from).toBe(0);
    expect(r!.inner).toBe("tags: [a]\ntitle: x");
    expect("---\ntags: [a]\ntitle: x\n---\nbody".slice(0, r!.to)).toBe("---\ntags: [a]\ntitle: x\n---");
  });
  it("is position-0-only and requires a closing fence", () => {
    expect(parseFrontmatterRange("intro\n---\ntags: [a]\n---")).toBeNull();
    expect(parseFrontmatterRange("---\ntags: [a]")).toBeNull(); // a lone --- is a thematic break
    expect(parseFrontmatterRange("")).toBeNull();
  });
});

describe("parseFmTags", () => {
  it("parses inline array / dash list / scalar, strips quotes, dedupes case-insensitively", () => {
    expect(parseFmTags('tags: [Recipes, "b c", recipes]')).toEqual([
      { tag: "recipes", display: "Recipes" }, { tag: "b c", display: "b c" },
    ]);
    expect(parseFmTags("tags:\n  - one\n  - two")).toEqual([
      { tag: "one", display: "one" }, { tag: "two", display: "two" },
    ]);
    expect(parseFmTags("tags: solo")).toEqual([{ tag: "solo", display: "solo" }]);
    expect(parseFmTags("title: x")).toEqual([]);
  });
});

describe("setTagsInFrontmatter", () => {
  it("replaces an existing inline tags line in place", () => {
    expect(setTagsInFrontmatter("---\ntitle: x\ntags: [a]\ndate: y\n---", ["a", "b"]))
      .toBe("---\ntitle: x\ntags: [a, b]\ndate: y\n---");
  });
  it("collapses a dash-list entry into the inline form", () => {
    expect(setTagsInFrontmatter("---\ntags:\n  - a\n  - b\ntitle: x\n---", ["c"]))
      .toBe("---\ntags: [c]\ntitle: x\n---");
  });
  it("inserts a tags line after the opening fence when none exists", () => {
    expect(setTagsInFrontmatter("---\ntitle: x\n---", ["a"])).toBe("---\ntags: [a]\ntitle: x\n---");
  });
  it("removes the tags line for an empty tag list", () => {
    expect(setTagsInFrontmatter("---\ntags: [a]\ntitle: x\n---", [])).toBe("---\ntitle: x\n---");
    expect(setTagsInFrontmatter("---\ntitle: x\n---", [])).toBe("---\ntitle: x\n---");
  });
  it("quotes a tag containing YAML metacharacters", () => {
    expect(setTagsInFrontmatter("---\n---", ["a,b", 'say "hi"'])).toBe('---\ntags: ["a,b", "say \\"hi\\""]\n---');
  });
  it("round-trips the display strings from setTags through parseFmTags", () => {
    const block = setTagsInFrontmatter("---\n---", ["Recipes", "week night"]);
    const r = parseFrontmatterRange(block + "\nbody")!;
    expect(parseFmTags(r.inner).map((t) => t.display)).toEqual(["Recipes", "week night"]);
  });
});
