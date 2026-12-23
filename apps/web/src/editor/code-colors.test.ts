// Code block language highlighting.
import { describe, it, expect } from "vitest";
import { highlightTree } from "@lezer/highlight";
import { codeLanguages } from "./markdown-config";
import { everforestHighlightStyle } from "./everforest-highlight";
const samples: Record<string, string> = {
  shell: "curl -s 'x' # note", ruby: "def a; 'x'; end", lua: "local a = 'x'", r: "a <- 'x' # note", perl: "my $a = 'x';", haskell: "a = \"x\" -- note",
  toml: "a = \"x\" # note", dockerfile: "FROM node:22\n# note", swift: "let a = \"x\"", clojure: "(def a \"x\")", csharp: "string a = \"x\";",
  kotlin: "val a = \"x\"", scala: "val a = \"x\"", "objective-c": "int a = 1; // note", dart: "var a = 'x';",
};

describe("code block colours", () => {
  it.each(Object.entries(samples))("%s gives its sample more than one colour", async (name, code) => {
    const desc = codeLanguages.find((l) => l.name === name);
    const support = await desc!.load();
    const classes = new Set<string>();
    highlightTree(support.language.parser.parse(code), everforestHighlightStyle, (_f, _t, cls) => { classes.add(cls); });
    expect(classes.size).toBeGreaterThan(1);
  });
});
