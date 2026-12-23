// English and Japanese carry the same keys.
import { describe, it, expect } from "vitest";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

type Tree = { [k: string]: string | Tree };

const flatten = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return typeof v === "string" ? [[key, v] as [string, string]] : flatten(v, key);
  });

describe("locale key parity", () => {
  it("has the same keys in both locales", () => {
    // Plural suffixes differ per language (Japanese has only `_other`), and `_zero` is a special
    // case rather than a plural category, so all three are stripped before comparing.
    const keysOf = (t: Tree) => [...new Set(flatten(t).map(([k]) => k.replace(/_(one|other|zero)$/, "")))].sort();
    const [e, j] = [keysOf(en as Tree), keysOf(ja as Tree)];
    expect(e.filter((k) => !j.includes(k)), "English keys with no Japanese").toEqual([]);
    expect(j.filter((k) => !e.includes(k)), "Japanese keys with no English").toEqual([]);
  });
});
