// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { renderMarkdownToDom } from "./macros/md-render";
import "./macros"; // register embed-page etc.
import en from "../i18n/locales/en.json";

// Transcluded content renders through renderMarkdownToDom, where `:::embed-page` is a static
// placeholder that never fetches. Transclusion is therefore one level deep, and cycles cannot recurse.
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (() => { throw new Error("a nested embed must never fetch"); }) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });

describe("nested transclusion is limited to one level", () => {
  it("renders an :::embed-page inside transcluded content as a static placeholder", () => {
    // Same call the transclude widget makes with resolved content.
    const transcludedContent = "outer text\n\n:::embed-page\nsome-other-page-id\n:::\n\ntail";
    const d = document.createElement("div");
    d.appendChild(renderMarkdownToDom(transcludedContent)); // poisoned fetch throws if anything fetches
    const embed = d.querySelector("[data-testid=macro-embed-page]");
    expect(embed, "the nested embed renders as the registry placeholder").not.toBeNull();
    expect(embed!.textContent, "the placeholder names the macro").toMatch(new RegExp(en.macro.name.pageEmbed, "i"));
    expect(embed!.textContent, "not the referenced page").not.toContain("some-other-page-id");
    expect(d.textContent).toContain("outer text");
    expect(d.textContent).toContain("tail");
  });

  it("renders content that embeds its own id as the same placeholder", () => {
    const selfId = "self-cycle-page";
    const content = `:::embed-page\n${selfId}\n:::`;
    const d = document.createElement("div");
    d.appendChild(renderMarkdownToDom(content));
    expect(d.querySelector("[data-testid=macro-embed-page]")?.textContent).toMatch(new RegExp(en.macro.name.pageEmbed, "i"));
  });
});
