import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LANGS } from "./index";

// Locale JSON must not define a key twice in one object: JSON.parse keeps only the last value, so the
// earlier one is dead. Scans the raw text with a string-aware brace tracker, since values contain
// `{{...}}` interpolation braces.
function duplicateKeysAtSameLevel(json: string): string[] {
  type Frame = { isObject: boolean; keys: Set<string>; expectKey: boolean };
  const stack: Frame[] = [];
  const dupes: string[] = [];
  let i = 0;
  const n = json.length;
  const readString = (): string => {
    // i is at the opening quote; returns the decoded content, leaving i just past the closing quote.
    let out = "";
    i++; // skip opening quote
    while (i < n) {
      const c = json[i];
      if (c === "\\") { out += json[i] + (json[i + 1] ?? ""); i += 2; continue; }
      if (c === '"') { i++; return out; }
      out += c; i++;
    }
    throw new Error("unterminated string in fixture");
  };
  while (i < n) {
    const c = json[i];
    if (c === '"') {
      const start = i;
      const str = readString();
      const top = stack[stack.length - 1];
      if (top?.isObject && top.expectKey) {
        if (top.keys.has(str)) dupes.push(str);
        top.keys.add(str);
        top.expectKey = false;
      }
      void start;
      continue;
    }
    if (c === "{") { stack.push({ isObject: true, keys: new Set(), expectKey: true }); i++; continue; }
    if (c === "[") { stack.push({ isObject: false, keys: new Set(), expectKey: false }); i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); i++; continue; }
    if (c === ",") {
      const top = stack[stack.length - 1];
      if (top?.isObject) top.expectKey = true;
      i++; continue;
    }
    i++;
  }
  return dupes;
}

describe("locale JSON has no duplicate keys in one object", () => {
  it.each(LANGS as readonly string[])("%s.json has no duplicate keys", (lang) => {
    const path = resolve(import.meta.dirname, `locales/${lang}.json`);
    const src = readFileSync(path, "utf8");
    expect(duplicateKeysAtSameLevel(src), `${lang}.json redefines these keys in the same object`).toEqual([]);
  });

  it("detects a duplicate key, including near interpolation braces", () => {
    const withDup = '{"a": {"x": "uses {{count}} placeholders", "y": 1, "x": 2}}';
    expect(duplicateKeysAtSameLevel(withDup)).toEqual(["x"]);
    const withoutDup = '{"a": {"x": "uses {{count}} placeholders", "y": 1}, "b": {"x": "same key name, different object"}}';
    expect(duplicateKeysAtSameLevel(withoutDup), "the same key in a sibling object is not a duplicate").toEqual([]);
  });
});
