import katex from "katex";

// A formula can define a command once and use it many times. KaTeX counts the uses but not how long each one
// gets, so a short formula could draw a million characters. This counts the characters too.
const MAX_TOKENS = 50_000;
// The same for all formulas of one page together.
const MAX_PAGE_TOKENS = 300_000;

/** What the commands of a page's formulas have added so far. One object per page. */
export interface FormulaTotal { tokens: number }

interface Token { text: string }
interface Expansion { tokens: Token[] }
interface Expander {
  macros: { builtins: Record<string, unknown> };
  popToken(): Token;
  pushToken(token: Token): void;
  pushTokens(tokens: Token[]): void;
  consumeArgs(count: number, delimiters?: string[][]): Token[][];
  _getExpansion(name: string): Expansion | null | undefined;
}
type Command = (cx: Expander) => Expansion;
type KatexMacros = Record<string, (macroExpander: object) => string | object>;

const limited = new WeakSet<Expander>();

/** Counts what the own commands of this one formula expand to. */
function limit(cx: Expander, page: FormulaTotal): void {
  if (limited.has(cx)) return;
  limited.add(cx);
  const { pushTokens, consumeArgs, _getExpansion } = cx;
  let total = 0, placeholders = 0;
  const check = (more: number): void => {
    if (total + more > MAX_TOKENS || page.tokens + more > MAX_PAGE_TOKENS) throw new katex.ParseError("The commands of this formula make it or its page too long");
  };
  cx.pushTokens = (tokens) => {
    total += tokens.length;
    page.tokens += tokens.length;
    check(0);
    pushTokens.call(cx, tokens);
  };
  cx._getExpansion = (name) => {
    const expansion = _getExpansion.call(cx, name);
    placeholders = expansion?.tokens.filter((token) => token.text === "#").length ?? 0;
    return expansion;
  };
  // Before KaTeX puts the arguments in all their places.
  cx.consumeArgs = (count, delimiters) => {
    const places = placeholders;
    const args = consumeArgs.call(cx, count, delimiters);
    check(places * args.reduce((longest, arg) => Math.max(longest, arg.length), 0));
    return args;
  };
}

const NAMES = ["\\def", "\\gdef", "\\edef", "\\xdef", "\\let", "\\futurelet", "\\newcommand", "\\renewcommand", "\\providecommand"];

/** KaTeX's own commands for defining a command, with the limit put in place first. */
export function definingCommands(page: FormulaTotal = { tokens: 0 }): KatexMacros {
  return Object.fromEntries(NAMES.map((name) => [name, (expander: object) => {
    const cx = expander as Expander;
    limit(cx, page);
    const own = cx.macros.builtins[name];
    return typeof own === "function" ? (own as Command)(cx) : { tokens: [Object.assign({ text: name }, { noexpand: true })], numArgs: 0 };
  }]));
}
