import { describe, expect, it } from "vitest";
import { countDocStats, countKindFor, countText, readableText, CJK_CHARS_PER_MINUTE, WORDS_PER_MINUTE } from "./doc-stats";

// One count per UI language. `chars` (ja / zh) counts every non-whitespace readable character. `words`
// counts each CJK character as one word and other scripts by word. `cjkChars` feeds the reading time.
describe("countText", () => {
  it("counts English by words", () => {
    expect(countText("The quick brown fox jumps over the lazy dog.")).toMatchObject({ cjkChars: 0, words: 9, chars: 36 });
  });

  it("keeps contractions, hyphenated words and decimals as one word", () => {
    expect(countText("Don't re-run e-mail checks at 3.14 o’clock").words).toBe(7);
  });

  it("counts Japanese by characters, not as one space-free word", () => {
    // eight kanji/hiragana; the full stop counts as a character too (never as a word).
    expect(countText("日本語の文章です。")).toMatchObject({ cjkChars: 8, words: 8, chars: 9 });
  });

  it("counts katakana with the long-vowel mark and the iteration mark as characters", () => {
    expect(countText("コーヒー 人々").cjkChars).toBe(6);
  });

  it("counts Chinese by characters", () => {
    expect(countText("我们今天学习中文").cjkChars).toBe(8);
  });

  it("counts Korean by words (Hangul is written with spaces)", () => {
    expect(countText("안녕하세요 오늘 날씨가 좋네요")).toMatchObject({ cjkChars: 0, words: 4, chars: 13 });
  });

  it("counts Cyrillic and accented Latin by words", () => {
    expect(countText("Привет мир, ça va très bien").words).toBe(6);
  });

  it("counts mixed Japanese and English", () => {
    // 10 Latin letters + 5 kana/kanji = 15 characters; 1 English word + 5 CJK characters = 6 words.
    expect(countText("CodeMirror で編集する")).toMatchObject({ cjkChars: 5, words: 6, chars: 15 });
    // punctuation, Latin letters and digits inside Japanese are characters too (all of them count).
    expect(countText("バージョン2.0では、APIが変わります。")).toMatchObject({ chars: 21 });
  });

  it("a combining accent is part of its letter, not a character of its own", () => {
    expect(countText("cafe\u0301").chars).toBe(4);
  });

  it("picks characters for ja / zh and words otherwise, by UI language", () => {
    expect(countKindFor("ja")).toBe("chars");
    expect(countKindFor("zh-Hans")).toBe("chars");
    expect(countKindFor("en")).toBe("words");
    expect(countKindFor("ko")).toBe("words");
    expect(countKindFor("pt-BR")).toBe("words");
  });

  it("estimates reading time per language and rounds up to whole minutes", () => {
    expect(countText("").minutes).toBe(0);
    expect(countText("word").minutes).toBe(1);
    expect(countText(Array(WORDS_PER_MINUTE).fill("word").join(" ")).minutes).toBe(1);
    expect(countText(Array(WORDS_PER_MINUTE + 1).fill("word").join(" ")).minutes).toBe(2);
    expect(countText("あ".repeat(CJK_CHARS_PER_MINUTE * 3)).minutes).toBe(3);
    // half a minute of each adds up to one minute
    const mixed = "あ".repeat(CJK_CHARS_PER_MINUTE / 2) + " " + Array(WORDS_PER_MINUTE / 2).fill("w").join(" ");
    expect(countText(mixed).minutes).toBe(1);
  });
});

describe("excludes frontmatter and macro source from readableText", () => {
  it("drops the frontmatter", () => {
    expect(countDocStats("---\ntitle: Hidden words here\ntags: [a, b]\n---\nVisible text").words).toBe(2);
  });

  it("drops fenced code and data macros (fence + language tag)", () => {
    const md = "Before\n\n```mermaid\ngraph TD; A-->B; lots of source words\n```\n\n~~~js\nconst x = 1\n~~~\nAfter";
    expect(countDocStats(md).words).toBe(2);
  });

  it("keeps a directive's Markdown body but not its marker lines", () => {
    const md = ':::callout{type="note"}\n本文です\n:::';
    expect(countDocStats(md)).toMatchObject({ cjkChars: 4, words: 4, chars: 4 });
  });

  it("keeps link labels but not URLs, image alts or HTML tags", () => {
    const md = 'See [the guide](/p/abc123) and ![diagram alt](/img.png) <span class="x">ok</span> https://example.com/long/path';
    expect(readableText(md)).not.toMatch(/abc123|diagram|span|example/);
    expect(countDocStats(md).words).toBe(5); // See the guide and ok
  });

  it("ignores Markdown punctuation (headings, emphasis, lists, quotes)", () => {
    expect(countDocStats("# Title\n\n- **bold** item\n> quoted _text_").words).toBe(5);
    // the syntax characters are not counted as characters either: Title + bold + item + quoted + text
    expect(countDocStats("# Title\n\n- **bold** item\n> quoted _text_").chars).toBe(23);
    expect(countDocStats("1. 一つ目\n2. 二つ目\n- [x] 済み\n\n---\n\n`code` と ~~消し~~").chars).toBe(15);
    expect(countDocStats("snake_case stays").chars).toBe(15);
  });

  it("counts only prose and table cell text on a mixed page", () => {
    const md = [
      "---", "title: 隠れた", "---",
      "# 設計メモ",
      "",
      "```ts title=\"app.ts\"", "const hidden = 1;", "```",
      "",
      "```mermaid", "graph TD; A-->B", "```",
      "",
      ":::table", "<table><tr><th>名前</th><th>Role</th></tr><tr><td>花子</td><td>admin</td></tr></table>", ":::",
      "",
      ":::callout{type=\"note\"}", "注意してください。", ":::",
    ].join("\n");
    // heading 4 + table cells 2 + 4 + 2 + 5 + callout body 9 (its full stop included) = 26
    expect(countDocStats(md)).toMatchObject({ chars: 26, cjkChars: 16, words: 18 });
  });

  it("a GFM pipe table counts its cell text, not the pipes or the delimiter row", () => {
    expect(countDocStats("| 名前 | Role |\n| --- | --- |\n| 花子 | admin |").chars).toBe(13);
  });

  it("treats everything after an unclosed fence as code", () => {
    expect(countDocStats("prose\n```\ncode words").words).toBe(1);
  });
});
