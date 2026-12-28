// @vitest-environment happy-dom
// The spaces around a link's URL and title are syntax. They used to be drawn at the end of the link.
import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, builtinMacroRegistry } from "@wikistead/macro-render";
import { renderMarkdownToDom } from "./md-render";
import "./index";

const ID = "11111111-2222-4333-8444-555555555555";

describe.each([
  ["HTML", (md: string) => { const el = document.createElement("div"); el.innerHTML = renderMarkdownToHtml(md, builtinMacroRegistry()).value; return el; }],
  ["DOM", (md: string) => { const el = document.createElement("div"); el.append(renderMarkdownToDom(md)); return el; }],
] as const)("the end of a link in the %s renderer", (_name, render) => {
  it.each([
    ['[a](https://example.com "T")b', "ab"],
    ["[a]( https://example.com )b", "ab"],
    ['[a](javascript:x "T")b', "ab"],
    [`[@A](/members/${ID} "T")b`, "@Ab"],
    ["[a **c**](https://example.com \"T\")b", "a cb"],
    ["[a ](https://example.com)b", "a b"],
  ])("draws %s without the spaces inside its parentheses", (md, text) => {
    expect(render(md).querySelector("p")!.textContent).toBe(text);
  });
});
