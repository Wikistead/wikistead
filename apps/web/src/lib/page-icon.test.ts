import { describe, expect, it } from "vitest";
import { applyChange, extractFrontmatterIcon, iconChange, normalizePageIcon } from "./page-icon";
import { searchEmoji, pushRecent } from "../app/PageIcon";
import { EMOJI_CATEGORIES } from "./emoji-data";

// The page icon is the frontmatter `icon:` of the single Y.Text. Setting and removing it must
// round-trip through plain Markdown and leave every other byte of the document alone.

const set = (doc: string, icon: string | null) => {
  const c = iconChange(doc, icon);
  return c ? applyChange(doc, c) : doc;
};

describe("page icon frontmatter", () => {
  it("adds frontmatter to a document with none, and removing it restores the original", () => {
    const doc = "# Title\n\nBody text\n";
    const withIcon = set(doc, "📘");
    expect(withIcon).toBe("---\nicon: 📘\n---\n# Title\n\nBody text\n");
    expect(extractFrontmatterIcon(withIcon)).toBe("📘");
    expect(set(withIcon, null)).toBe(doc);
  });

  it("inserts into an existing frontmatter and keeps the other fields verbatim", () => {
    const doc = "---\ntags: [a, b]\ntitle: \"x\"\n---\nBody";
    const withIcon = set(doc, "🚀");
    expect(withIcon).toBe("---\nicon: 🚀\ntags: [a, b]\ntitle: \"x\"\n---\nBody");
    expect(set(withIcon, null)).toBe(doc);
  });

  it("replaces an existing icon in place", () => {
    const doc = "---\ntags: [a]\nicon: \"🌱\"\n---\nBody";
    expect(extractFrontmatterIcon(doc)).toBe("🌱");
    expect(set(doc, "🔥")).toBe("---\ntags: [a]\nicon: 🔥\n---\nBody");
    expect(iconChange(doc, "🌱")).toBeNull(); // no-op: nothing to write
  });

  it("reads multi-code-point emoji (ZWJ sequences, flags, keycaps)", () => {
    for (const e of ["👩‍💻", "🇯🇵", "1️⃣", "❤️"]) {
      expect(extractFrontmatterIcon(`---\nicon: ${e}\n---\n`)).toBe(e);
    }
  });

  it("ignores text, URLs, unterminated fences and a not-leading block", () => {
    expect(extractFrontmatterIcon("---\nicon: draft\n---\n")).toBeNull();
    expect(extractFrontmatterIcon("---\nicon: https://x.test/a.png\n---\n")).toBeNull();
    expect(extractFrontmatterIcon("---\nicon: 📘\nno closing fence")).toBeNull();
    expect(extractFrontmatterIcon("intro\n---\nicon: 📘\n---\n")).toBeNull();
    expect(normalizePageIcon("📘 notes")).toBeNull();
    expect(iconChange("body", "not an emoji")).toBeNull();
  });

  it("removing an icon from a document without one changes nothing", () => {
    expect(iconChange("# x", null)).toBeNull();
    expect(iconChange("---\ntags: [a]\n---\nx", null)).toBeNull();
  });
});

describe("emoji picker data", () => {
  it("ships a non-trivial dataset whose every entry is a valid page icon", () => {
    const all = EMOJI_CATEGORIES.flatMap((c) => c.items);
    expect(all.length).toBeGreaterThan(800);
    for (const [e] of all) expect(normalizePageIcon(e)).toBe(e);
  });

  it("searches by every word of the Unicode name", () => {
    const hits = searchEmoji(EMOJI_CATEGORIES, "rocket").map((h) => h[0]);
    expect(hits).toContain("🚀");
    expect(searchEmoji(EMOJI_CATEGORIES, "open book").map((h) => h[0])).toContain("📖");
    expect(searchEmoji(EMOJI_CATEGORIES, "zzzz-nothing")).toEqual([]);
  });

  it("keeps recents most-recent-first without duplicates", () => {
    expect(pushRecent(["a", "b", "c"], "b")).toEqual(["b", "a", "c"]);
  });
});
