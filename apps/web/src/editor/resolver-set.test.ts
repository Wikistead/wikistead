// Each resolver context gets exactly its intended resolvers.
import { describe, it, expect } from "vitest";
import { makeResolverSet } from "./resolver-set";

const keys = (o: object) => Object.keys(o).sort();

describe("makeResolverSet", () => {
  it("gives members and guests diagram and transclude resolvers only when given a pageId", () => {
    expect(keys(makeResolverSet({ kind: "page", token: "t", pageId: "p1" })))
      .toEqual(["renderDiagram", "resolveAttachment", "resolveImageUrl", "resolveTransclude"]);
    expect(keys(makeResolverSet({ kind: "page", token: "t", pageId: null })))
      .toEqual(["resolveAttachment", "resolveImageUrl"]);
  });

  it("gives templates only image and template diagram", () => {
    expect(keys(makeResolverSet({ kind: "template", token: "t", templateId: "tpl" })))
      .toEqual(["renderDiagram", "resolveImageUrl"]);
  });

  it("gives previews only image and diagram", () => {
    expect(keys(makeResolverSet({ kind: "preview", token: "t", pageId: "p1" })))
      .toEqual(["renderDiagram", "resolveImageUrl"]);
  });

  it("gives public pages image, diagram and transclude and never attachment", () => {
    const set = makeResolverSet({ kind: "public", pageId: "p1" });
    expect(keys(set)).toEqual(["renderDiagram", "resolveImageUrl", "resolveTransclude"]);
    expect("resolveAttachment" in set).toBe(false);
  });
});
