import { Element, type BlockContext, type LeafBlock, type MarkdownConfig } from "@lezer/markdown";

// The `>` of the lines of a paragraph go into its tree after its inline content is read. The parser copied all
// that an element holds once for each mark inside it, so emphasis, code or a link over many lines of a quote
// took time by the square of their number. This puts the marks of one element into it together.
type Node = Element & { children: readonly Node[] };
const NewElement = Element as unknown as new (type: number, from: number, to: number, children: readonly Node[]) => Node;

function withMarks(elements: readonly Node[], marks: readonly Node[]): readonly Node[] {
  if (!marks.length) return elements;
  if (!elements.length) return marks;
  const out: Node[] = [];
  let next = 0;
  for (let i = 0; i < marks.length;) {
    const mark = marks[i]!;
    while (next < elements.length && elements[next]!.to < mark.to) out.push(elements[next++]!);
    const around = elements[next];
    if (!around || around.from >= mark.from) { out.push(mark); i++; continue; }
    const first = i;
    while (i < marks.length && marks[i]!.to <= around.to) i++;
    next++;
    out.push(around instanceof Element ? new NewElement(around.type, around.from, around.to, withMarks(around.children, marks.slice(first, i))) : around);
  }
  while (next < elements.length) out.push(elements[next++]!);
  return out;
}

type Leaf = LeafBlock & { marks: Node[] };
interface Context {
  parser: BlockContext["parser"];
  elt(type: string, from: number, to: number, children?: readonly Node[]): Node;
  addElement(elt: Node): void;
  addLeafElement(leaf: Leaf, elt: Node): void;
  finishLeaf(leaf: Leaf): void;
}
const replaced = new WeakSet<Context>();

/** Stands in for the two methods that end a paragraph, in this one parse. */
function replaceIn(cx: Context): void {
  if (replaced.has(cx)) return;
  replaced.add(cx);
  if (!cx.addLeafElement || !cx.finishLeaf) throw new Error("@lezer/markdown ends a paragraph in another way");
  cx.addLeafElement = (leaf, elt) => cx.addElement(new NewElement(elt.type, elt.from, elt.to, withMarks(elt.children, leaf.marks)));
  cx.finishLeaf = (leaf) => {
    const block = cx as unknown as BlockContext;
    if (leaf.parsers.some((rule) => rule.finish(block, leaf))) return;
    const content = cx.parser.parseInline(leaf.content, leaf.start) as unknown as readonly Node[];
    cx.addElement(cx.elt("Paragraph", leaf.start, leaf.start + leaf.content.length, withMarks(content, leaf.marks)));
  };
}

export const quoteMarksExtension: MarkdownConfig = {
  parseBlock: [{
    name: "QuoteMarks",
    // Not a rule of its own. This is the first place of a parse that sees its context.
    leaf(cx) {
      replaceIn(cx as unknown as Context);
      return null;
    },
  }],
};
