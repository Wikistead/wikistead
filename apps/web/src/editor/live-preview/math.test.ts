import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { findMath } from "./math";
// Display math lives in mathField, so it reaches vertical motion through the motionAtomProvider facet.
import { mathField } from "./math";
import { motionAtomProvider } from "./decorations";

// The $ delimiter follows the Pandoc rule so currency in prose is not math: the opening $ must be
// followed by a non-space character and the closing $ preceded by one.
const math = (doc: string) => findMath(EditorState.create({ doc }));

describe("math delimiter rule", () => {
  it("renders real inline math", () => {
    const m = math("energy is $x^2$ here");
    expect(m.length).toBe(1);
    expect(m[0]!.tex).toBe("x^2");
    expect(m[0]!.display).toBe(false);
  });

  it("does not treat '$5 and $6' as math", () => {
    expect(math("it costs $5 and $6 total")).toHaveLength(0);
  });

  it("does not treat common currency phrases as math", () => {
    expect(math("$5 and $6")).toHaveLength(0);
    expect(math("$10 for $20")).toHaveLength(0);
    expect(math("cost $5 and $6 today")).toHaveLength(0);
    // a closing $ followed by a digit is not a delimiter
    expect(math("$5 and$6")).toHaveLength(0);
    expect(math("$100$200")).toHaveLength(0);
    // a real formula amid currency still renders
    const m = math("a $5 and $6 b $x$");
    expect(m).toHaveLength(1);
    expect(m[0]!.tex).toBe("x");
  });

  it("does not open on '$ x$'", () => {
    expect(math("a $ x$ b")).toHaveLength(0);
  });

  it("renders block $$…$$ display math", () => {
    const m = math("$$\\int_0^1 x\\,dx$$");
    expect(m.length).toBe(1);
    expect(m[0]!.display).toBe(true);
  });

  it("ignores an escaped \\$ delimiter", () => {
    expect(math("price \\$5 to \\$9")).toHaveLength(0);
  });

  it("does not treat a lone $ as math", () => {
    expect(math("just $5 here")).toHaveLength(0);
  });
});

describe("motionAtomProvider wiring (display-math motion)", () => {
  it("exposes the $$…$$ block range through the motion-atom facet", () => {
    const doc = "before\n$$\n\\int_0^1 x\\,dx\n$$\nafter";
    const state = EditorState.create({ doc, extensions: [mathField] });
    const providers = state.facet(motionAtomProvider);
    expect(providers.length).toBeGreaterThan(0);
    const ranges = providers.flatMap((p) => p(state));
    // one atom spanning exactly the $$…$$ block
    expect(ranges).toHaveLength(1);
    const openAt = doc.indexOf("$$");
    const closeEnd = doc.lastIndexOf("$$") + 2;
    expect(ranges[0]!.from).toBe(openAt);
    expect(ranges[0]!.to).toBe(closeEnd);
  });

  it("adds no motion atom for inline $…$", () => {
    const state = EditorState.create({ doc: "energy is $x^2$ here", extensions: [mathField] });
    const ranges = state.facet(motionAtomProvider).flatMap((p) => p(state));
    expect(ranges).toHaveLength(0);
  });
});
