import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import { directiveExtension } from "./macros/directive-parser";
import { highlightExtension, footnoteExtension, cjkFriendlyEmphasisExtension, spaceRunExtension, unendedHtmlExtension, linkEndExtension, linkReferenceExtension, quoteMarksExtension, markerLimitExtension, nestingLimitExtension } from "@wikistead/macro-render";

// Fence grammars load dynamically to keep the bundle small. Unknown languages stay plain.

// Official lezer packages.
const lang = (name: string, alias: string[], load: () => Promise<LanguageSupport>) =>
  LanguageDescription.of({ name, alias, load });

// Legacy stream modes. Each `load` spells out its path, as Vite can't rewrite a variable import.
const legacy = (name: string, alias: string[], load: () => Promise<StreamParser<unknown>>) =>
  LanguageDescription.of({ name, alias, load: () => load().then((parser) => new LanguageSupport(StreamLanguage.define(parser))) });

// Exported for read view, print and export.
export const codeLanguages: LanguageDescription[] = [
  lang("javascript", ["js", "jsx", "ts", "tsx", "typescript", "node"], () =>
    import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true, typescript: true }))),
  lang("python", ["py"], () => import("@codemirror/lang-python").then((m) => m.python())),
  lang("json", ["json5", "jsonc"], () => import("@codemirror/lang-json").then((m) => m.json())),
  lang("cpp", ["c", "c++", "h", "hpp", "cc"], () => import("@codemirror/lang-cpp").then((m) => m.cpp())),
  lang("java", [], () => import("@codemirror/lang-java").then((m) => m.java())),
  lang("rust", ["rs"], () => import("@codemirror/lang-rust").then((m) => m.rust())),
  lang("go", ["golang"], () => import("@codemirror/lang-go").then((m) => m.go())),
  lang("php", [], () => import("@codemirror/lang-php").then((m) => m.php())),
  lang("sql", ["postgres", "postgresql", "mysql"], () => import("@codemirror/lang-sql").then((m) => m.sql())),
  lang("html", ["htm"], () => import("@codemirror/lang-html").then((m) => m.html())),
  lang("css", [], () => import("@codemirror/lang-css").then((m) => m.css())),
  lang("xml", ["svg"], () => import("@codemirror/lang-xml").then((m) => m.xml())),
  lang("yaml", ["yml"], () => import("@codemirror/lang-yaml").then((m) => m.yaml())),
  lang("vue", [], () => import("@codemirror/lang-vue").then((m) => m.vue())),

  legacy("shell", ["bash", "sh", "zsh", "console"], () => import("@codemirror/legacy-modes/mode/shell").then((m) => m.shell)),
  legacy("ruby", ["rb"], () => import("@codemirror/legacy-modes/mode/ruby").then((m) => m.ruby)),
  legacy("lua", [], () => import("@codemirror/legacy-modes/mode/lua").then((m) => m.lua)),
  legacy("r", [], () => import("@codemirror/legacy-modes/mode/r").then((m) => m.r)),
  legacy("perl", ["pl"], () => import("@codemirror/legacy-modes/mode/perl").then((m) => m.perl)),
  legacy("haskell", ["hs"], () => import("@codemirror/legacy-modes/mode/haskell").then((m) => m.haskell)),
  legacy("toml", ["ini"], () => import("@codemirror/legacy-modes/mode/toml").then((m) => m.toml)),
  legacy("dockerfile", ["docker"], () => import("@codemirror/legacy-modes/mode/dockerfile").then((m) => m.dockerFile)),
  legacy("swift", [], () => import("@codemirror/legacy-modes/mode/swift").then((m) => m.swift)),
  legacy("clojure", ["clj"], () => import("@codemirror/legacy-modes/mode/clojure").then((m) => m.clojure)),
  legacy("csharp", ["cs", "c#"], () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.csharp)),
  legacy("kotlin", ["kt"], () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.kotlin)),
  legacy("scala", [], () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.scala)),
  legacy("objective-c", ["objc", "objectivec"], () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.objectiveC)),
  legacy("dart", [], () => import("@codemirror/legacy-modes/mode/clike").then((m) => m.dart)),
];

// GFM plus fence highlighting and the ::: directive extension, shared so source and live-preview
// parsers match.
export const markdownExtension = () => markdown({ base: markdownLanguage, codeLanguages, extensions: [directiveExtension, highlightExtension, footnoteExtension, cjkFriendlyEmphasisExtension, spaceRunExtension, unendedHtmlExtension, linkEndExtension, linkReferenceExtension, quoteMarksExtension, markerLimitExtension, nestingLimitExtension] });
