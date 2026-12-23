import type { MacroTier, MacroLevel, StandardLayer, MacroSource } from "./registry";

// Demote a macro to the lowest standard layer that can represent it. Pure. `cap` is a general
// ceiling and is unrelated to plans. Callers usually pass 'directive' (none).
const LAYER_RANK: Record<StandardLayer, number> = { commonmark: 0, gfm: 1, directive: 2 };

// Lowest representable level within the cap, else the highest within it (lossy). null if none.
export function targetCapLevel(tier: MacroTier, source: MacroSource, cap: StandardLayer): MacroLevel | null {
  const withinCap = tier.levels.filter((l) => LAYER_RANK[l.layer] <= LAYER_RANK[cap]);
  if (withinCap.length === 0) return null;
  const representable = withinCap.filter((l) => tier.canRepresentAt(source, l)); // levels are lowest first
  return representable[0] ?? withinCap[withinCap.length - 1]!;
}

// No-op when no level is within the cap. publishPage enforces this server-side too.
export function demoteToCapLevel(tier: MacroTier, source: MacroSource, cap: StandardLayer): MacroSource {
  const target = targetCapLevel(tier, source, cap);
  return target ? tier.toLevel(source, target) : source;
}

// Uncapped, for the editor's save path.
export function autoDemote(tier: MacroTier, source: MacroSource): MacroSource {
  return demoteToCapLevel(tier, source, "directive");
}
