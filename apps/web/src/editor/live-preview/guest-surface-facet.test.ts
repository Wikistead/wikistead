// @vitest-environment happy-dom
// buildLivePreviewExtensions sets guestSurfaceFacet on the page editor and nested islands, so
// guests get the guest capacity message.
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import { guestSurfaceFacet } from "./decorations";
import "../macros";

describe("guestSurfaceFacet in buildLivePreviewExtensions", () => {
  it("defaults to false when opts.guestSurface is omitted", () => {
    const state = EditorState.create({ doc: "hello", extensions: buildLivePreviewExtensions({}, { nested: false }) });
    expect(state.facet(guestSurfaceFacet)).toBe(false);
  });

  it("is true on the page editor when opts.guestSurface is true", () => {
    const state = EditorState.create({
      doc: "hello",
      extensions: buildLivePreviewExtensions({ guestSurface: true }, { nested: false }),
    });
    expect(state.facet(guestSurfaceFacet)).toBe(true);
  });

  it("is true on a nested island too", () => {
    const state = EditorState.create({
      doc: "hello",
      extensions: buildLivePreviewExtensions({ guestSurface: true }, { nested: true, vim: false, displayMode: "live" }),
    });
    expect(state.facet(guestSurfaceFacet)).toBe(true);
  });
});
