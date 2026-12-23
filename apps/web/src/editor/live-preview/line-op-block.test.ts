// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { wholeBlockForLineOp } from "./decorations";
import "../macros"; // register the directive / fence macros the resolver looks up

// On a structure line of a revealed macro (its opening or closing fence, a GFM table's header or
// delimiter row) a vim line operation takes the whole block. On a body line it stays one line.
// Otherwise `dd` on `:::todo[…]` would remove only the opener and leave a dangling `:::`.

const mk = (doc: string) => EditorState.create({ doc, selection: EditorSelection.cursor(0), extensions: [markdownExtension()] });

const BLOCKS: Record<string, string> = {
  todo: ":::todo[Tasks]\n- [ ] one\n- [ ] two\n- [x] three\n:::",
  callout: ":::note[Title]\nline one\nline two\n:::",
  details: ":::details[Sum]\nline one\nline two\n:::",
  tagged: ":::tagged[x]\n:::",
  mermaid: "```mermaid\ngraph TD\nA-->B\n```",
  plantuml: "```plantuml\n@startuml\nA -> B\n@enduml\n```",
};

describe("wholeBlockForLineOp", () => {
  for (const [name, src] of Object.entries(BLOCKS)) {
    it(`resolves ${name} opening and closing fences to the whole block and body lines to one line`, () => {
      const doc = `top\n\n${src}\n\n:::note\nlater\n:::\n`;
      const st = mk(doc);
      const from = doc.indexOf(src);
      const to = from + src.length;
      expect(wholeBlockForLineOp(st, from)).toEqual({ from, to });
      expect(wholeBlockForLineOp(st, from + 3)).toEqual({ from, to }); // anywhere on the opener line
      const closeStart = doc.lastIndexOf("\n", to - 1) + 1;
      expect(wholeBlockForLineOp(st, closeStart)).toEqual({ from, to });
      const lines = src.split("\n");
      if (lines.length > 2) expect(wholeBlockForLineOp(st, from + lines[0]!.length + 1)).toBeNull(); // first body line
      expect(wholeBlockForLineOp(st, 0)).toBeNull(); // "top"
    });
  }

  it("takes the whole GFM table from a header or delimiter row but not from data rows", () => {
    const table = "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
    const doc = `top\n\n${table}\n\nbot\n`;
    const st = mk(doc);
    const from = doc.indexOf(table);
    const whole = { from, to: from + table.length };
    expect(wholeBlockForLineOp(st, from)).toEqual(whole);
    expect(wholeBlockForLineOp(st, doc.indexOf("| ---"))).toEqual(whole);
    expect(wholeBlockForLineOp(st, doc.indexOf("| 1"))).toBeNull();
    expect(wholeBlockForLineOp(st, doc.indexOf("| 3"))).toBeNull();
  });

  it("takes only a nested macro from its fence and nothing from a layout slot fence", () => {
    const doc = "::::columns\n:::column\n:::note\ninner\n:::\n:::\n:::column\nplain\n:::\n::::\n";
    const st = mk(doc);
    const note = doc.indexOf(":::note");
    const noteEnd = doc.indexOf("inner\n:::") + "inner\n:::".length;
    expect(wholeBlockForLineOp(st, note)).toEqual({ from: note, to: noteEnd });
    expect(wholeBlockForLineOp(st, doc.indexOf(":::column\nplain"))).toBeNull(); // a column's own fence
    expect(wholeBlockForLineOp(st, 0)).toEqual({ from: 0, to: doc.length - 1 }); // the container's opener
  });

  it("treats a plain code fence as text", () => {
    const doc = "```js\nconst a = 1;\n```\n";
    expect(wholeBlockForLineOp(mk(doc), 0)).toBeNull();
  });
});
