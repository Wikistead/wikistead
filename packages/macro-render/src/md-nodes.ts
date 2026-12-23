// Markdown node helpers shared by the DOM and HTML renderers.

// Lezer heading node → tag name (ATX and Setext).
export const HEADINGS: Record<string, string> = {
  ATXHeading1: "h1", ATXHeading2: "h2", ATXHeading3: "h3", ATXHeading4: "h4", ATXHeading5: "h5", ATXHeading6: "h6",
  SetextHeading1: "h1", SetextHeading2: "h2",
};

// `[^label]` → `label`.
export const footnoteRefLabel = (src: string, from: number, to: number): string => src.slice(from + 2, to - 1);
