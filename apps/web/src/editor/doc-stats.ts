import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

// Word count and reading time. ja/zh UIs show non-whitespace characters (Japanese and Chinese have no
// word spaces). Others show words, counting each CJK character as one, as Google Docs does.
//
// Reading time is the same in every UI: 500 CJK characters or 200 words a minute, mid-to-low end of
// usual reading speeds.
export const CJK_CHARS_PER_MINUTE = 500;
export const WORDS_PER_MINUTE = 200;

export interface DocStats {
  /** Non-whitespace characters (shown in ja/zh UIs). */
  readonly chars: number;
  /** Words, with each CJK character counting as one (shown in other UIs). */
  readonly words: number;
  /** Han / Hiragana / Katakana characters, used for reading time. */
  readonly cjkChars: number;
  /** Reading time in minutes, rounded up; 0 only for an empty page. */
  readonly minutes: number;
}

export const EMPTY_DOC_STATS: DocStats = { chars: 0, words: 0, cjkChars: 0, minutes: 0 };

/** Which single count a UI language shows: characters for Japanese and Chinese, words otherwise. */
export function countKindFor(lang: string): "chars" | "words" {
  return /^(ja|zh)\b/i.test(lang) ? "chars" : "words";
}

// Leading YAML frontmatter is metadata and is not counted as prose.
const FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const DIRECTIVE_LINE = /^ {0,3}:{3,}/; // `:::name{…}` opener or `:::` closer; the body counts
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const LINK_DEFINITION = /^ {0,3}\[[^\]]+\]:\s*\S/;

// Strips quote, list, task and heading markers from a line start.
function stripLineSyntax(line: string): string {
  return line
    .replace(/^(?:[ \t]*>)+[ \t]?/, "")
    .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "")
    .replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "")
    .replace(/[ \t]+#+[ \t]*$/, ""); // closing ATX heading marker
}

/**
 * The page's prose: the source minus frontmatter, fences, directive marker lines, HTML tags, link
 * targets, URLs and Markdown syntax.
 */
export function readableText(md: string): string {
  const src = md.replace(FRONTMATTER, "");
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of src.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(FENCE_OPEN);
    if (open) { fence = open[1]!; continue; }
    if (DIRECTIVE_LINE.test(line)) continue;
    if (THEMATIC_BREAK.test(line) || SETEXT_UNDERLINE.test(line) || TABLE_DELIMITER.test(line) || LINK_DEFINITION.test(line)) continue;
    out.push(stripLineSyntax(line));
  }
  return out
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, " ") // images: alt and URL aren't body text
    .replace(/\[\^[^\]]+\]/g, " ") // footnote references
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links: keep the label, drop the target
    .replace(/<[^>]+>/g, " ") // HTML tags (table cell text stays)
    .replace(/https?:\/\/\S+/g, " ") // bare URLs
    .replace(/&nbsp;/g, " ")
    .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi, "&") // an entity is one character on screen
    .replace(/\\(?=[!-/:-@[-`{-~])/g, "") // a backslash escape shows only the escaped character
    .replace(/[*`|]|~~|==/g, "") // emphasis, code spans, table pipes, strikethrough, highlight
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1"); // `_emphasis_`, but not snake_case
}

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々]/gu;
// A word, keeping inner apostrophes, hyphens and dots ("don't", "e-mail", "3.14").
const WORD = /[\p{L}\p{N}\p{M}]+(?:['’\-.][\p{L}\p{N}\p{M}]+)*/gu;
// Excludes whitespace, combining marks and joiners, so e + U+0301 is one character.
const VISIBLE_CHAR = /[^\s\p{M}\u200b-\u200d\u2060\ufe00-\ufe0f]/gu;

export function countText(text: string): DocStats {
  const cjkChars = (text.match(CJK_CHAR) ?? []).length;
  const otherWords = (text.replace(CJK_CHAR, " ").match(WORD) ?? []).length;
  const chars = (text.match(VISIBLE_CHAR) ?? []).length;
  const raw = cjkChars / CJK_CHARS_PER_MINUTE + otherWords / WORDS_PER_MINUTE;
  return { chars, words: cjkChars + otherWords, cjkChars, minutes: raw > 0 ? Math.max(1, Math.ceil(raw)) : 0 };
}

export function countDocStats(md: string): DocStats {
  return countText(readableText(md));
}

// Debounced so typing doesn't recount a long page. Only changes are reported.
export function docStatsExtension(onDocStats: (s: DocStats) => void, delayMs = 250): Extension {
  let last: DocStats | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inited = false;
  const report = (doc: string) => {
    const s = countDocStats(doc);
    if (!last || s.chars !== last.chars || s.words !== last.words || s.minutes !== last.minutes) {
      last = s;
      onDocStats(s);
    }
  };
  return EditorView.updateListener.of((u) => {
    if (!inited) { inited = true; report(u.state.doc.toString()); return; }
    if (!u.docChanged) return;
    if (timer) clearTimeout(timer);
    const view = u.view;
    timer = setTimeout(() => { timer = null; report(view.state.doc.toString()); }, delayMs);
  });
}
