// State-colour text (info, warning, danger, success) on tinted and solid surfaces must meet WCAG AA
// 4.5:1 in both themes, computed from the values in styles/tokens.css.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const WEB_SRC = resolve(import.meta.dirname, "..");
const TOKENS_CSS = resolve(WEB_SRC, "styles/tokens.css");

// ---- WCAG contrast (relative luminance, ratio) ----
function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
function relativeLuminance([r, g, b]: [number, number, number]): number {
  const f = (c: number) => { const n = c / 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; };
  const [R, G, B] = [f(r), f(g), f(b)];
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
function contrastRatio(hexA: string, hexB: string): number {
  const [l1, l2] = [relativeLuminance(hexToRgb(hexA)), relativeLuminance(hexToRgb(hexB))];
  const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (lighter + 0.05) / (darker + 0.05);
}
/** CSS `color-mix(in srgb, ...)`: interpolates the gamma-encoded channel values. */
function mixSrgb(hexA: string, pctA: number, hexB: string): string {
  const [a, b] = [hexToRgb(hexA), hexToRgb(hexB)];
  const pctB = 100 - pctA;
  const rgb = a.map((v, i) => Math.round((v * pctA + b[i] * pctB) / 100));
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}

// ---- values read from tokens.css ----
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function extractBlock(css: string, markerStart: string): string {
  const markerIdx = css.indexOf(markerStart);
  expect(markerIdx, `tokens.css marker not found: ${JSON.stringify(markerStart)}; was the theme block moved or renamed?`).toBeGreaterThanOrEqual(0);
  const braceOpen = css.indexOf("{", markerIdx);
  let depth = 0;
  let i = braceOpen;
  for (; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") { depth--; if (depth === 0) break; }
  }
  return css.slice(braceOpen + 1, i);
}
function parseHexTokens(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    const [, name, rawValue] = m;
    const value = rawValue.trim();
    if (HEX_RE.test(value)) out.set(name, value);
  }
  return out;
}

const tokensSrc = readFileSync(TOKENS_CSS, "utf8");
const lightBlock = extractBlock(tokensSrc, ':root,\n:root[data-theme="light"] {');
const darkBlock = extractBlock(tokensSrc, ':root[data-theme="dark"] {');
const lightTokens = parseHexTokens(lightBlock);
const darkTokens = parseHexTokens(darkBlock);

function token(map: Map<string, string>, name: string): string {
  const v = map.get(name);
  expect(v, `tokens.css: --${name} not found as a literal hex value in this theme block`).toBeDefined();
  return v!;
}

// Tint percentages from NoticeBand.tsx. warning and success have no live tint yet and use danger's.
const TINT_PCT: Record<"info" | "warning" | "danger" | "success", number> = {
  info: 10,
  warning: 12,
  danger: 12,
  success: 12,
};

// base hue, text on tint and text on solid fill per state
type StateTokens = { base: string; tintFg: string; fillFg: string };
function stateTokens(map: Map<string, string>, state: "info" | "warning" | "danger" | "success"): StateTokens {
  const baseName = state === "info" ? "accent" : state;
  const fillFgName = state === "info" ? "accent-fg" : `${state}-fg`;
  return {
    base: token(map, baseName),
    tintFg: token(map, `state-${state}-fg`),
    fillFg: token(map, fillFgName),
  };
}

const STATES = ["info", "warning", "danger", "success"] as const;
const THEMES = [
  { name: "light", tokens: lightTokens, panel2Name: "panel-2" },
  { name: "dark", tokens: darkTokens, panel2Name: "panel-2" },
] as const;

describe("state-colour contrast (tint + filled, all four states, both themes)", () => {

  for (const theme of THEMES) {
    const panel2 = token(theme.tokens, theme.panel2Name);

    for (const state of STATES) {
      const { base, tintFg, fillFg } = stateTokens(theme.tokens, state);
      const tintBg = mixSrgb(base, TINT_PCT[state], panel2);

      it(`clears 4.5:1 for ${theme.name}/${state} text on its tint`, () => {
        const ratio = contrastRatio(tintFg, tintBg);
        expect(ratio, `--state-${state}-fg (${tintFg}) vs its tint (${tintBg}) = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      });

      it(`clears 4.5:1 for ${theme.name}/${state} text directly on --panel-2`, () => {
        const ratio = contrastRatio(tintFg, panel2);
        expect(ratio, `--state-${state}-fg (${tintFg}) vs --panel-2 (${panel2}) = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      });

      it(`clears 4.5:1 for ${theme.name}/${state} text on a solid fill`, () => {
        const ratio = contrastRatio(fillFg, base);
        expect(ratio, `fill-fg (${fillFg}) vs base (${base}) = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
