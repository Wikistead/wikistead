// Keyboard handling for the @mention list and the comment composer, as pure functions.
// Ctrl-j / Ctrl-k and the arrows move (Ctrl-n / Ctrl-p are browser-reserved), Enter confirms,
// Escape closes.

export type MentionKey =
  | { action: "move"; delta: 1 | -1 }
  | { action: "confirm" }
  | { action: "close" }
  | { action: "pass" }; // not ours, so the composer keeps its own behaviour

/** Classify a keypress while the suggestion list is open. */
export function classifyMentionKey(e: { key: string; ctrlKey: boolean; shiftKey: boolean }): MentionKey {
  if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "j")) return { action: "move", delta: 1 };
  if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "k")) return { action: "move", delta: -1 };
  // Shift+Enter stays a newline so multi-line comments still work while a mention is open.
  if (e.key === "Enter" && !e.shiftKey) return { action: "confirm" };
  if (e.key === "Escape") return { action: "close" };
  // Tab is not a confirm: it is the only keyboard way out of the composer.
  return { action: "pass" };
}

/** The next highlighted row, wrapping at both ends (a list of one stays where it is). */
export function nextMentionIndex(current: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return 0;
  return (((current + delta) % length) + length) % length;
}

// Chat convention: Enter posts, Shift-Enter breaks the line. An Enter that confirms an IME
// conversion must not post, or CJK input would send comments mid-word.
export type ComposerKey = { action: "submit" } | { action: "newline" };

export function classifyComposerKey(e: {
  key: string;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): ComposerKey {
  if (e.key !== "Enter") return { action: "newline" };
  // IME confirmation. `keyCode === 229` covers older browsers.
  if (e.isComposing === true || e.keyCode === 229) return { action: "newline" };
  if (e.shiftKey) return { action: "newline" };
  // Ctrl-Enter / Cmd-Enter also post.
  return { action: "submit" };
}

/**
 * Replaces the half-typed `@query` at the end of `text` with the chosen `@name `. The name is passed through a replacer
 * function so a `$&`, `$'` or `$$` in a display name is written as typed.
 */
export function insertMention(text: string, name: string): string {
  return text.replace(/@([\p{L}\p{N}._-]*)$/u, () => `@${name} `);
}

const NAME_CHAR = /[\p{L}\p{N}._-]/u;

/** A mention picked from the list: the name as shown in the composer maps to the stored tag and the member. */
export type PickedMention = { tag: string; sub: string };

/**
 * The composer shows `@Bob Builder`; the stored body keeps the tag `@BobBuilder`, which is what the server reads.
 * Longer names go first, so `@Bob` is not taken out of `@Bob Builder`.
 */
export function toStoredMentions(text: string, picked: ReadonlyMap<string, PickedMention>): { body: string; mentions: string[] } {
  let body = text;
  const mentions: string[] = [];
  for (const [shown, { tag, sub }] of [...picked].sort(([a], [b]) => b.length - a.length)) {
    const parts = body.split(shown);
    let found = false;
    body = parts.reduce((out, part) => {
      const whole = !NAME_CHAR.test(part.charAt(0));
      found ||= whole;
      return out + (whole ? tag : shown) + part;
    });
    if (found) mentions.push(sub);
  }
  return { body, mentions };
}

/** A stored body with each `@tag` shown as the name it stands for. */
export function withMentionNames(body: string, names: Record<string, string> | undefined): string {
  if (!names) return body;
  return body.replace(/(^|[\s([{<"'|,;:])@([\p{L}\p{N}._-]{1,64})/gu, (whole, before: string, tag: string) =>
    names[tag.toLowerCase()] !== undefined ? `${before}@${names[tag.toLowerCase()]}` : whole);
}
