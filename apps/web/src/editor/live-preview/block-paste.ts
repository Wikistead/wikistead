// Pasting a whole fence or directive block mid-line would splice it into the line and break the
// markup (ArrowRight out of an atom leaves the caret there). Such a chunk goes on its own line.

// The text, trailing newlines stripped, if it is one complete fence or directive block. Otherwise null.
export function completeBlockChunk(raw: string): string | null {
  const text = (raw ?? "").replace(/[\r\n]+$/, "");
  if (!text.includes("\n")) return null;
  const lines = text.split("\n");
  const first = lines[0]!;
  const last = lines[lines.length - 1]!.trim();
  const fence = /^(`{3,}|~{3,})/.exec(first);
  if (fence) {
    const ch = fence[1]![0]!;
    // the close is a bare run of the same fence char, at least as long as the opener
    return new RegExp(`^\\${ch}{${fence[1]!.length},}$`).test(last) ? text : null;
  }
  const dir = /^(:{3,})\S/.exec(first);
  if (dir) {
    return new RegExp(`^:{${dir[1]!.length},}$`).test(last) ? text : null;
  }
  return null;
}

// Where the chunk goes. The returned caret lands past the block (inside it would reveal raw source);
// the caller clamps it to the doc length.
export function blockPasteInsert(
  chunk: string,
  pos: number,
  line: { from: number; to: number },
  block: { fromLineFrom: number; toLineTo: number } | null,
): { at: number; insert: string; cursor: number } {
  if (block) {
    // Never inside the block: before it when the caret is at its start, else after. In the before case the
    // caret goes to the previous line so the original block is not revealed.
    if (pos <= block.fromLineFrom) return { at: block.fromLineFrom, insert: chunk + "\n", cursor: Math.max(block.fromLineFrom - 1, 0) };
    return { at: block.toLineTo, insert: "\n" + chunk, cursor: block.toLineTo + chunk.length + 2 };
  }
  if (line.from === line.to) return { at: pos, insert: chunk, cursor: pos + chunk.length + 1 }; // an empty line is already a boundary
  if (pos === line.from) return { at: pos, insert: chunk + "\n", cursor: pos + chunk.length + 1 }; // line start: block above, line moves down
  return { at: line.to, insert: "\n" + chunk, cursor: line.to + chunk.length + 2 }; // mid/end of a text line: block below, line stays whole
}
