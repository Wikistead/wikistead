// The importer host half that needs no browser: an importer's payload is checked whole,
// and what passes is packed into the archive layout the host import path reads.
import { describe, expect, it } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { buildImportArchive, decodeBase64, parseImportResult } from "./import-result.js";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const page = (over: Record<string, unknown> = {}) => ({ path: "Guides", title: "Guides", markdown: "# Guides", ...over });
const ok = (pages: unknown[], maxBytes = 1_000_000) => parseImportResult({ pages }, { maxBytes });

describe("parseImportResult (refused whole on any fault)", () => {
  it("accepts pages with attachments", () => {
    const r = ok([page(), page({ path: "Guides/Setup", title: "Setup", attachments: [{ name: "a.png", base64: b64("png") }] })]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(new TextDecoder().decode(r.pages[1]!.attachments[0]!.bytes)).toBe("png");
  });
  it("refuses traversal, absolute, empty and reserved segments, whole payload included", () => {
    for (const path of ["../etc", "a/../b", "/abs", "a//b", "", "a/images", ".hidden", "a/b.", "x\\y"]) {
      expect(ok([page(), page({ path, title: "x" })]).ok, path).toBe(false);
    }
  });
  it("refuses bad attachment names, non-base64 bytes, duplicates and unknown fields", () => {
    expect(ok([page({ attachments: [{ name: "../x.png", base64: b64("x") }] })]).ok).toBe(false);
    expect(ok([page({ attachments: [{ name: "x.png", base64: "@@@@" }] })]).ok).toBe(false);
    expect(ok([page(), page({ path: "guides" })]).ok).toBe(false);
    expect(ok([page({ html: "<script>" })]).ok).toBe(false);
    expect(ok([]).ok).toBe(false);
  });
  it("refuses a payload over the importer's byte limit", () => {
    expect(ok([page({ markdown: "x".repeat(100) })], 50)).toEqual({ ok: false, reason: "the import is larger than the importer's limit" });
    expect(ok([page({ markdown: "x", attachments: [{ name: "big.bin", base64: b64("y".repeat(60)) }] })], 50).ok).toBe(false);
  });
});

describe("buildImportArchive", () => {
  it("writes the export layout of manifest titles, index.md per page and images beside it", () => {
    const r = ok([page({ title: "Guides & more" }), page({ path: "Guides/Setup", title: "Setup", markdown: "日本語", attachments: [{ name: "a.png", base64: b64("png") }] })]);
    if (!r.ok) throw new Error(r.reason);
    const files = unzipSync(buildImportArchive(r.pages));
    expect(Object.keys(files).sort()).toEqual(["Guides/Setup/images/a.png", "Guides/Setup/index.md", "Guides/index.md", "manifest.json"]);
    expect(strFromU8(files["Guides/Setup/index.md"]!)).toBe("日本語");
    expect(JSON.parse(strFromU8(files["manifest.json"]!)).pages.map((p: { title: string }) => p.title)).toEqual(["Guides & more", "Setup"]);
  });
  it("decodes standard base64 only", () => {
    expect(new TextDecoder().decode(decodeBase64(b64("ab"))!)).toBe("ab");
    expect(decodeBase64("YW=b")).toBeNull();
  });
});
